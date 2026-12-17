// Offline only. Read two pinned runs so identity decisions can be reviewed
// independently of the much larger historical conversion.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { JIRA } from "../src/workflow/replay";
import { SYS_ISSUE_KEY, SYS_SOURCE } from "../src/model";
import { packetCredits } from "../src/port/sourceCredits";
import { intakePlanner, reserveIssueNumbers } from "../src/port/communityIntake";
import { prepareUnits } from "../src/port/communityOrganizations";
import { reviewedLinks, settleLinks, type SharedAccount } from "../src/port/communityLinks";
import { jiraAccountSystem, jiraHandleSystem } from "../src/port/jiraAccounts";
import { intakeReceipts } from "../src/port/communityTransactions";
import { updatePlanner } from "../src/port/communityUpdate";
import type { PriorPlacement } from "../src/port/communityRefresh";
import type { Head, Mapping } from "../src/port/communityResources";
import { checkPacket } from "./community-packet-check";
import { bundleReader } from "./community-dependents";
import { frozen } from "./community-refresh";
import { digest, records } from "./community-resources";

function pinned(path: string, sha: string) {
  const bytes = readFileSync(path);
  assert(createHash("sha256").update(bytes).digest("hex") === sha, "Changed intake evidence");
  return JSON.parse(bytes.toString("utf8"));
}

// Check every create ID against all historical revisions, including earlier
// versions of deleted resources. The placement replay already checked the
// proposed public units. Check all other external references in the export.
async function checkReferences(directory: string, pin: string, created: Set<string>, resources: any[],
  expected = new Map<string, Head>(), held = new Map<string, string>()) {
  const previous = new Map(expected);
  const identifiers = new Map<string, string>();
  const alias = (system: string, value: string) => JSON.stringify([system, value.toUpperCase()]);
  function claim(system: string, value: string, owner: string) {
    const key = alias(system, value);
    assert(!identifiers.has(key), "Conflicting issue identifiers in packet");
    identifiers.set(key, owner);
  }
  for (const [subject, issueKey] of held) {
    claim(SYS_ISSUE_KEY, issueKey, subject);
    claim(SYS_SOURCE, JIRA + "/browse/" + issueKey, subject);
  }
  for (const task of resources) if (task.resourceType === "Task") {
    for (const id of task.identifier) if ([SYS_ISSUE_KEY, SYS_SOURCE].includes(id.system)) {
      claim(id.system, id.value, "Task/" + task.id);
    }
  }
  const manifest = join(directory, "bundles.sha256");
  const scan = bundleReader(directory, pin);
  const needed = new Set<string>(), forms = new Set<string>();
  function visit(value: any) {
    if (!value || typeof value !== "object") return;
    if (typeof value.reference === "string") {
      const key = value.reference.replace(/\/_history\/\d+$/, "");
      if (!created.has(key) && !key.startsWith("Organization/")) needed.add(key);
    }
    for (const v of Object.values(value)) visit(v);
  }
  for (const r of resources) {
    visit(r);
    if (r.resourceType === "QuestionnaireResponse") forms.add(r.questionnaire);
  }
  const counts = { references: needed.size, forms: forms.size, rows: 0 };
  const names = readFileSync(manifest, "utf8").trim().split("\n").map(line => {
    const name = /^[a-f0-9]{64}  ([a-z0-9.-]+)\.zst$/.exec(line)?.[1];
    assert(name, "Invalid bundle inventory");
    return name;
  });
  assert.equal(digest(manifest), pin);
  assert(names.includes("credential-fixes"));
  await scan("credential-fixes", () => false, () => {});
  for (const name of names) if (name !== "credential-fixes") {
    await scan(name, key => {
      counts.rows++;
      assert(!created.has(key), "Intake would replace an existing resource");
      assert(!held.has(key), "Held issue ID already has history");
      return key.startsWith("Task/") || needed.has(key) || expected.has(key) || key.startsWith("Questionnaire/");
    }, r => {
      const key = r.resourceType + "/" + r.id;
      if (r.resourceType === "Task") for (const id of r.identifier ?? []) {
        if (![SYS_ISSUE_KEY, SYS_SOURCE].includes(id.system) || typeof id.value !== "string") continue;
        const owner = identifiers.get(alias(id.system, id.value));
        assert(!owner || owner === key, "Issue key or source belongs to another historical Task");
      }
      if (expected.has(key)) {
        const old = previous.get(key);
        assert(old && Number(r.meta.versionId) === old.version, "Unexpected Task revision");
        assert.deepStrictEqual(r, JSON.parse(old.body), "Task differs from pinned public history");
        previous.delete(key);
      }
      needed.delete(key);
      if (r.resourceType === "Questionnaire" && r.status === "active") {
        forms.delete(r.url);
        forms.delete(r.url + "|" + r.version);
      }
    });
  }
  assert(!previous.size && !needed.size && !forms.size, "Missing intake dependencies");
  return counts;
}

export async function reviewIntake(run: string, pin: string, identities: string, policyPin: string, asOf: string, updates = false, protectOutside = false) {
  const build = pinned(join(run, "manifest.json"), pin);
  const peopleBuild = pinned(join(identities, "manifest.json"), policyPin);
  assert(build.options?.reconcile && build.reconciliation?.conversionPin && build.recovery?.combined);
  for (const file of ["people.json", "community.db"])
    assert(build.inputs[file] && build.inputs[file] === peopleBuild.inputs[file], "Different identity snapshot");

  const inputs = join(run, "../../inputs");
  const heads = join(run, "recovery/issue-heads.ndjson");
  const people = pinned(join(inputs, "people.json"), build.inputs["people.json"]);
  const bindings = pinned(join(identities, "review/bindings.json"), peopleBuild.bindings);

  const credits = packetCredits(join(identities,"review/bindings.json"), bindings, peopleBuild);
  const outside: { mapping: Mapping; reason?: string }[] = [];
  const held = new Map<string, Mapping>(), original = new Map<string, Head>();
  const placements = new Map<string, PriorPlacement>();
  const prior = new Map<string, Mapping>();
  const units = join(inputs, "units");
  let earlier = new Map<string, import("../src/port/communityRefresh").SourceRevision>();
  if (updates) {
    const report = pinned(join(run, "recovery/reconciliation.json"), build.reconciliation.evidence);
    assert(report.earlier === build.inputs["recovery/earlier.db"] &&
      report.current === build.inputs["community.db"] && report.combined === build.recovery.combined);
    const pending = new Set(report.results.filter((r: any) => r.hold).map((r: any) => r.key));
    assert.equal(pending.size, build.reconciliation.reviewed - build.reconciliation.proposed);
    const unitFile = (name: string) => pinned(join(units, name), build.inputs["units/" + name]);
    const routes = prepareUnits(unitFile("inventory.json"), unitFile("review.json"));
    for (const row of records(join(units, "issues.ndjson"))) if (pending.has(row.subject)) held.set(row.subject, row);
    for (const row of records(heads)) if (pending.has(row.key)) original.set(row.key, row);
    assert.equal(held.size, pending.size);
    assert.equal(original.size, pending.size);
    earlier = frozen(join(inputs, "recovery/earlier.db"), report.earlier, [...held.values()]);
    for (const [key, rev] of earlier) prior.set(key, routes.issue(rev.doc, rev.raw.id));
  }
  assert.equal(digest(heads), build.recovery.combined);
  // Only the validated replay, never an edited list of absent keys, can
  // establish absence, eligibility and uniqueness across the old snapshot.
  checkPacket(heads, join(run, "issues"), join(inputs, "units"),
    build.reconciliation.conversionPin, updates ? {
      rows: prior, reviewTransfers: true,
      candidate(historical, prior, current) {
        assert(!placements.has(historical.key));
        placements.set(historical.key, { historical, prior, current });
      },
    } : undefined, (_, mapping, reason) => outside.push({ mapping, reason }));
  const high = new Map<string, number>();
  for (const { mapping } of outside) {
    const match = /^(FHIR|CDA)-([1-9]\d*)$/.exec(mapping.key);
    if (!match) continue;
    high.set(match[1], Math.max(high.get(match[1]) ?? 0, Number(match[2])));
  }
  const reservations = [];
  if (high.size) for (const head of records(heads)) {
    const project = /^Basic\/tracker-(fhir|cda)$/.exec(head.key)?.[1].toUpperCase();
    if (!project || !high.has(project)) continue;
    const proposed = reserveIssueNumbers(head, project, high.get(project)!);
    if (proposed) reservations.push(proposed);
    high.delete(project);
    if (!high.size) break;
  }
  assert(!high.size, "Missing tracker for number reservation");
  assert.equal(digest(heads), build.recovery.combined);
  const wanted = [...held.values(), ...outside.map(x => x.mapping)];
  const revisions = wanted.length
    ? frozen(join(inputs, "community.db"), build.inputs["community.db"], wanted)
    : new Map();
  // Build both creation and update plans against the same active form
  // versions the restored tracker will use, including historical revisions.
  const scan = bundleReader(join(inputs, "recovery/bundles"), build.recovery.manifest);
  const forms = new Map<string, any>();
  await scan("credential-fixes", () => false, () => {});
  await scan("core.public", key => key.startsWith("Questionnaire/"), r => {
    if (r.status !== "active" || !r.url) return;
    const old = forms.get(r.url);
    if (!old) forms.set(r.url, r);
    else {
      assert([r.version, old.version].every(v => /^[1-9]\d*$/.test(v)), "Ambiguous version order");
      if (Number(old.version) < Number(r.version)) forms.set(r.url, r);
      else if (old.version === r.version) assert.deepStrictEqual(old, r, "Ambiguous active form");
    }
  });
  const plan = intakePlanner(bindings, people, asOf, forms, credits);
  const results = outside.map(({ mapping, reason }) => plan(mapping, revisions.get(mapping.subject), reason));
  const changed = new Map<string, Head>();
  const replacements = [];
  if (updates && held.size) {
    const file = "recovery/shared-accounts.json";
    const shared: SharedAccount[] = Object.hasOwn(peopleBuild.inputs, file)
      ? pinned(join(identities, "../../inputs", file), peopleBuild.inputs[file]) : [];
    const links = reviewedLinks(held, original, earlier, revisions, shared);
    for (const binding of bindings) {
      const [system, key] = JSON.parse(binding.key);
      if (system !== jiraAccountSystem && system !== jiraHandleSystem) continue;
      assert(!shared.some(account => (system === jiraAccountSystem && key === account.key) ||
        binding.handles.some((name: string) => name.toLowerCase() === account.name.toLowerCase())),
        "Shared Jira actor conflicts with a personal binding");
    }
    const refresh = updatePlanner(bindings, people, asOf, forms, links, credits);
    const proposed = Array.from(held, ([key, row]) =>
      refresh(original.get(key)!, row, earlier.get(key), revisions.get(key), placements.get(key)));
    for (const result of settleLinks(links, proposed)) {
      replacements.push(result);
      if ("resources" in result) changed.set(result.subject, original.get(result.subject)!);
    }
  }
  const keys = new Set<string>();
  const holds: Record<string, number> = {}, types: Record<string, number> = {};
  const all = [...results, ...replacements];
  for (const row of all) {
    if ("hold" in row) holds[row.hold] = (holds[row.hold] ?? 0) + 1;
    else for (const r of row.resources) {
      const key = r.resourceType + "/" + r.id;
      assert(!keys.has(key), "Duplicate resource across issues");
      keys.add(key);
      types[r.resourceType] = (types[r.resourceType] ?? 0) + 1;
    }
  }
  const used = new Set(all.flatMap(row => "resources" in row ?
    row.resources.filter((r:any) => r.resourceType === "QuestionnaireResponse").map((r:any) => r.questionnaire) : []));
  const questionnaires = [...forms.values()].filter(r => used.has(r.url + "|" + r.version));
  assert.equal(used.size, questionnaires.length, "Unmatched form version");
  // During a fenced rehearsal, uncreated subjects must still be unowned.
  // Account for the recovered heads and for earlier or deleted owners in the archive.
  const uncreated = new Map<string, string>();
  if (protectOutside) for (const { mapping, reason } of outside) {
    assert(reason !== "existing-identifier", "Source identifier is already owned");
    if (!keys.has(mapping.subject)) uncreated.set(mapping.subject, mapping.key);
  }
  const graph = keys.size || uncreated.size ? await checkReferences(join(inputs, "recovery/bundles"), build.recovery.manifest,
    new Set([...keys].filter(key => !changed.has(key))), all.flatMap(row => "resources" in row ? row.resources : []), changed, uncreated) : undefined;
  const transactions = intakeReceipts(all.flatMap(row => "resources" in row ? [row] : []));
  const totals = { graph, transactions: transactions.length, outside: outside.length, proposed: (types.Task ?? 0) - changed.size,
    ...(updates ? { pending: held.size, replacements: changed.size } : {}), types, holds };
  return {
    ...(updates ? { replacements } : {}),
    purpose: "Private import proposals only. Recheck every ID, owner, scope and version against the destination before writing.",
    pin, policyPin, asOf, totals, results, questionnaires, reservations, transactions,
  };
}

if (import.meta.main) {
  process.umask(0o077);
  const [run, pin, identities, policyPin, asOf, output, ...extra] = process.argv.slice(2);
  if (!output || (extra.length && (extra.length !== 1 || extra[0] !== "--updates")))
    throw Error("Expected reconciliation run, digest, identity run, digest, ISO import instant and private output [--updates]");
  const dir = realpathSync(dirname(output));
  const root = realpathSync(join(import.meta.dir, ".."));
  const stat = statSync(dir);
  assert(dir !== root && !dir.startsWith(root + sep) && stat.uid === process.getuid?.() && !(stat.mode & 0o077),
    "Expected private storage outside the repository");
  const report = await reviewIntake(run, pin, identities, policyPin, asOf, extra.length === 1);
  writeFileSync(output, JSON.stringify(report) + "\n", { flag: "wx", mode: 0o600 });
  console.log(report.totals);
}
