// Offline release boundary. Inputs and reviews live outside the checkout.
// Never use a rehearsal ledger or a directory of proposed matches here.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { validateResource } from "../src/engine/wire";
import { contactPolicy, isValidSiteOrigin, type DirectoryContacts, type SiteName } from "../src/port/sitePolicy";
import { propose } from "./community-continuity";
import { projectDirectory, type SiteDirectoryData } from "./directory-demo";
import { buildProfiles } from "./leader-profiles";
import { run as auditDuplicates } from "./community-duplicates";
import { projectRoles, writeRoles } from "./community-roles";
import { rehearse as projectIssues, records } from "./community-resources";
import { decisionFile, sealCredits } from "../src/port/sourceCredits";
import { profileNavigation } from "./community-navigation";
import { evaluate as reviewOfficers, officerAuditInputs, verifyOfficerLinks } from "./community-officers";
import { run as recoverParents } from "./recover-jira-parents";
import { buildReconciliation } from "./community-reconcile";
import { canonical } from "./community-compare";
import config from "../deploy/ingestion.json";

// The release receipt covers Community audiences and plans. Other parts of
// the ingestion configuration (e.g. form redaction) have independent checks.
// Keep the original field order so earlier Community packets replay unchanged.
export function communityPolicy() {
  const { format, plans, sites } = config;
  return {
    format,
    plans,
    sites: Object.fromEntries(Object.entries(sites).map(([key, site]) => {
      const { origin, audience, demoSuperAdmin, directoryContacts } = site;
      return [key, { origin, audience, demoSuperAdmin, directoryContacts }];
    })),
  };
}
type Site = keyof typeof config.sites;
export function sitePolicy(site: string) {
  assert(
    config.format === 1 && Object.hasOwn(config.sites, site),
    "Unknown community site"
  );
  const { origin, audience, directoryContacts } = config.sites[site as Site];
  assert(isValidSiteOrigin(audience, origin), "Invalid site audience");
  const fields = contactPolicy(audience as "public" | "tailnet", directoryContacts);
  return { origin, audience, directoryContacts: fields } as {
    directoryContacts: DirectoryContacts;
    origin: string;
    audience: "public" | "tailnet";
  };
}
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const digest = (value: Buffer | string) =>
  createHash("sha256").update(value).digest("hex");
const hashFile = async (file: string) => {
  const hash = createHash("sha256");
  for await (const bytes of Bun.file(file).stream()) hash.update(bytes);
  return hash.digest("hex");
};
export function inspectProfiles(people: ReturnType<typeof buildProfiles>) {
  let portraits = 0,
    links = 0,
    roster = 0,
    affiliations = 0;
  for (const p of people.index) {
    const bundle = people.shared.get(p.id)!;
    validateResource(bundle);
    const [first, ...facts] = bundle.entry as any[];
    assert(
      first.resource.id === p.id && first.resource.name[0].text === p.name
    );
    assert(
      !/("email"|"phone"|"address"|"identifier"|"contact"|"sourceId"|mailto:|tel:|@|self-reported)/i.test(
        JSON.stringify(bundle)
      ),
      "Unexpected private data in shared profile"
    );
    if (p.board) {
      const photo = first.resource.photo[0];
      assert(
        photo.contentType === "image/png" &&
          Buffer.from(photo.data, "base64").subarray(0, 8).toString("hex") ===
            "89504e470d0a1a0a",
        "Missing board portrait"
      );
      portraits++;
    }
    for (const t of first.resource.telecom ?? []) {
      assert(t.system === "url" && t.value.startsWith("https://"));
      links++;
    }
    for (const { resource: r } of facts) {
      if (r.resourceType === "List") continue;
      assert(
        r.resourceType === "PractitionerRole" &&
          r.meta.source.startsWith("https://www.hl7.org/") &&
          r.practitioner.reference === first.fullUrl
      );
      if (r.code[0].text === "Affiliation") affiliations++;
      else roster++;
    }
  }
  return {
    profiles: people.index.length,
    portraits,
    links,
    roster,
    affiliations,
  };
}
// A preset is a complete invocation. Reject extra switches rather than
// silently weakening checks or changing which audience is exported.
export function buildPlan(argv: string[]) {
  const preset = argv.find((s) => s.startsWith("--plan="));
  const name = preset?.slice(7);
  if (preset)
    assert(
      argv.length === 1 && name && Object.hasOwn(config.plans, name),
      "Unknown or mixed Community plan"
    );
  const args = name ? config.plans[name as keyof typeof config.plans] : argv;
  assert(new Set(args).size === args.length, "Duplicate Community argument");
  const options = {
    refresh: args.includes("--refresh"),
    audit: args.includes("--audit"),
    migration: args.includes("--migration"),
    officers: args.includes("--officers"),
    recover: args.includes("--recover"),
    reconcile: args.includes("--reconcile"),
  };
  const selected = args.filter(
    (a) => !Object.keys(options).some((k) => a === "--" + k)
  );
  const sites = selected.length ? selected : Object.keys(config.sites);
  const targets = sites.map((site) => ({ site, ...sitePolicy(site) }));
  if (options.reconcile) assert(options.recover, "Reconciliation requires recovered issue heads");
  if (options.recover)
    assert(
      options.migration && !options.refresh,
      "Restore the exact frozen snapshot before refreshing"
    );
  if (options.officers)
    assert(
      options.audit &&
        options.migration &&
        targets.some((t) => t.audience === "tailnet"),
      "Officer review requires audit, migration and the private directory"
    );
  return { plan: name ?? "custom", options, sites, targets };
}

// Build a site's complete directory & profiles projection directly in memory
// from a verified Community run (community.db + reviewed bindings + leaders + declarations).
export function buildSiteDirectory(
  site: SiteName,
  opts: { run: string; communityDb?: string; inputsDir?: string; unitsReview?: string },
): SiteDirectoryData {
  const policy = sitePolicy(site);
  const run = opts.run;
  const inputsDir = opts.inputsDir ?? join(run, "../../inputs");
  const packet = join(run, "review");
  const db =
    opts.communityDb ??
    (existsSync(join(run, "community.db")) ? join(run, "community.db") : join(inputsDir, "community.db"));
  const people = join(inputsDir, "people.json");
  const board = join(inputsDir, "board");
  const leaders = join(inputsDir, "leaders.json");
  const declarations = join(inputsDir, "declarations.json");
  const unitsReview = opts.unitsReview ?? (existsSync(join(inputsDir, "units/review.json")) ? join(inputsDir, "units/review.json") : undefined);
  const roles = existsSync(declarations)
    ? projectRoles(db, people, packet, unitsReview, declarations)
    : undefined;
  const projection = buildProfiles(
    db,
    board,
    leaders,
    people,
    join(packet, "bindings.json"),
    roles?.result.memberships,
  );
  inspectProfiles(projection);
  const accounts: string[] = read(people).map((p: { id: string }) => p.id);
  const approvals = join(inputsDir, "profile-navigation.json");
  const current = join(inputsDir, "profile-practitioners.ndjson");
  const imported = join(inputsDir, "confluence-practitioners.ndjson");
  const navigation = existsSync(approvals)
    ? profileNavigation(
        records(join(inputsDir, "public-heads.ndjson")),
        read(join(packet, "resolved.json")),
        projection.index,
        read(approvals),
        {
          current: existsSync(current) ? records(current) : undefined,
          imported: existsSync(imported) ? records(imported) : undefined,
        },
      )
    : undefined;
  return projectDirectory(
    db,
    policy.audience,
    { people: projection, accounts, redirects: navigation?.redirects },
    policy.directoryContacts,
  );
}

async function run() {
  process.umask(0o077);
  const [path, name, ...args] = process.argv.slice(2);
  assert(
    path && /^[a-z0-9][a-z0-9_-]*$/i.test(name ?? ""),
    "Expected a private root and fresh run name"
  );
  const { plan, options, sites, targets } = buildPlan(args);
  const { refresh, audit, migration } = options;
  const root = realpathSync(path),
    repo = realpathSync(resolve(import.meta.dir, ".."));
  assert(
    root !== repo &&
      !root.startsWith(repo + sep) &&
      !(statSync(root).mode & 0o077),
    "Use a private root outside the repo"
  );
  const source = join(root, "inputs"),
    run = join(root, "runs", name);
  mkdirSync(join(root, "runs"), { recursive: true });
  mkdirSync(run);
  const db = join(refresh ? run : source, "community.db");
  if (refresh) {
    const capture = Bun.spawnSync(
      [
        "python3",
        join(import.meta.dir, "community-snapshot.py"),
        join(source, "source.db"),
        db,
        "private",
      ],
      { stdout: "inherit", stderr: "inherit" }
    );
    assert.equal(capture.exitCode, 0, "Source capture failed");
  }
  const files = [
    "community.db",
    "policy.sqlite",
    "people.json",
    "leaders.json",
    "board/leaders.fhir.json",
    "board/observations.json",
    "board/chairs.json",
  ];
  const declarations = join(source, "declarations.json");
  if (migration || existsSync(declarations)) files.push("declarations.json");
  if (migration)
    files.push(
      ...(options.recover ? [] : ["issue-heads.ndjson"]),
      ...[
        "review.json",
        "inventory.json",
        "units.json",
        "summary.json",
        "issues.ndjson",
      ].map((f) => "units/" + f)
    );
  if (options.recover)
    files.push("recovery/review.json", "recovery/expected.json");
  if (options.reconcile) files.push("recovery/earlier.db");
  // Seal the private attribution policy alongside the people bindings.
  // Shared accounts have no login or Practitioner in the site projection.
  if (existsSync(join(source, "recovery/shared-accounts.json"))) files.push("recovery/shared-accounts.json");
  const approvals = join(source, "profile-navigation.json");
  const navigationEnabled = existsSync(approvals);
  const current = "profile-practitioners.ndjson", imported = "confluence-practitioners.ndjson";
  if (navigationEnabled) {
    files.push("profile-navigation.json");
    for (const name of [current, imported]) if (existsSync(join(source, name))) files.push(name);
  }
  if (existsSync(join(source, decisionFile))) {
    files.push(decisionFile);
    if (!files.includes(current)) files.push(current);
  }
  if (audit || navigationEnabled) files.push("public-heads.ndjson");
  // Keep the officer evidence pinned even on site-only builds, where the
  // original duplicate queue is no longer present. Compare the same inputs
  // before and after an officer review when the files are available.
  if (plan === "sites" && existsSync(join(source, "units/review.json"))) files.push("units/review.json");
  for (const file of officerAuditInputs(join(source, "policy.sqlite")))
    if (!files.includes(file)) files.push(file);

  type FileStatSnap = { size: bigint; ino: bigint; mtimeNs: bigint; ctimeNs: bigint };
  const filePathFor = (file: string) => (file === "community.db" ? db : join(source, file));
  const checkSqliteClosed = (file: string, path: string) => {
    if (file.endsWith(".db") || file.endsWith(".sqlite")) {
      assert(
        [path, realpathSync(path)].every(
          (f) => !Bun.file(f + "-wal").size && !Bun.file(f + "-journal").size
        ),
        "Use a closed SQLite backup"
      );
    }
  };
  const snapStat = (path: string): FileStatSnap => {
    const s = statSync(path, { bigint: true });
    return { size: s.size, ino: s.ino, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs };
  };
  const initialStats = new Map<string, FileStatSnap>();
  const fingerprints = async () => {
    const entries = await Promise.all(
      files.map(async (file): Promise<[string, string, FileStatSnap]> => {
        const path = filePathFor(file);
        checkSqliteClosed(file, path);
        const before = snapStat(path);
        const hash = await hashFile(path);
        const after = snapStat(path);
        assert.deepEqual(after, before, "Source or decisions changed while hashing " + file);
        return [file, hash, after];
      }),
    );
    const hashes: Record<string, string> = {};
    for (const [file, hash, st] of entries) {
      hashes[file] = hash;
      initialStats.set(file, st);
    }
    return hashes;
  };
  const verifyInputsUnchanged = async (expected: Record<string, string>) => {
    await Promise.all(
      files.map(async (file) => {
        const path = filePathFor(file);
        checkSqliteClosed(file, path);
        const cur = snapStat(path);
        const prev = initialStats.get(file);
        if (
          prev &&
          cur.size === prev.size &&
          cur.ino === prev.ino &&
          cur.mtimeNs === prev.mtimeNs &&
          cur.ctimeNs === prev.ctimeNs
        ) {
          return;
        }
        assert.equal(await hashFile(path), expected[file], "Source or decisions changed during generation");
      }),
    );
  };
  const inputs = await fingerprints();
  const people = join(source, "people.json"),
    board = join(source, "board");
  copyFileSync(join(source, "policy.sqlite"), join(run, "policy.sqlite"));
  const replay = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "reconcile-people.ts"),
      run,
      db,
      people,
      board,
      "review",
      ...(audit ? ["--audit"] : []),
    ],
    { stdout: "inherit", stderr: "inherit" }
  );
  assert(replay.exitCode === 0, "Reconciliation failed (" + (replay.signalCode ?? "exit " + replay.exitCode) + ")");
  const packet = join(run, "review");
  const verifiedOfficerLinks = verifyOfficerLinks(source, db, packet, inputs);
  const review = propose(run, people, packet, "continuity");
  const aliases = audit ? read(join(packet, "aliases.json")) : undefined;
  const eventSummary = audit ? read(join(packet, "eventSummary.json")) : undefined;
  const roles = files.includes("declarations.json")
    ? projectRoles(db, people, packet, migration ? join(source, "units/review.json") : undefined, declarations)
    : undefined;
  const projection = buildProfiles(
    db,
    board,
    join(source, "leaders.json"),
    people,
    join(packet, "bindings.json"),
    roles?.result.memberships
  );
  const accounts = read(people).map((p: { id: string }) => p.id);
  const counts = inspectProfiles(projection);
  const navigation = navigationEnabled ? profileNavigation(
    records(join(source, "public-heads.ndjson")), read(join(packet, "resolved.json")),
    projection.index, read(approvals), {
      current: files.includes(current) ? records(join(source, current)) : undefined,
      imported: files.includes(imported) ? records(join(source, imported)) : undefined,
    }
  ) : undefined;
  if (navigation) writeFileSync(join(run, "profile-navigation.json"), JSON.stringify(navigation.candidates), {
    flag: "wx", mode: 0o600,
  });
  const profileLinks = navigation && {
    matches: navigation.matches,
    candidates: navigation.candidates.length,
    approved: navigation.redirects.size,
    withheld: navigation.withheld,
  };
  const outputs = [];
  const directoryFile = join(run, "display.json");
  let displayHash: string | undefined;
  const sharedDigests = new Map<string, { json: string; canonical: string }>();
  const sharedDigestFor = (id: string) => {
    let hit = sharedDigests.get(id);
    if (!hit) {
      const sharedBundle = projection.shared.get(id);
      assert(sharedBundle, "Missing shared profile");
      hit = { json: digest(JSON.stringify(sharedBundle)), canonical: digest(canonical(sharedBundle)) };
      sharedDigests.set(id, hit);
    }
    return hit;
  };
  for (const target of targets) {
    const { audience } = target;
    const projected = projectDirectory(
      db,
      audience,
      {
        people: projection,
        accounts,
        redirects: navigation?.redirects,
      },
      target.directoryContacts,
    );
    const json = JSON.stringify(projected.display);
    assert(!/("email"|"phone"|mailto:|tel:|@)/i.test(json), "Unexpected contact in shared directory");
    if (!displayHash) {
      displayHash = digest(json);
      writeFileSync(directoryFile, json, { flag: "wx" });
    } else assert.equal(digest(json), displayHash, "Site projections disagree");
    const hashes: Record<string, string> = {};
    for (const { id } of projection.index) {
      // projectDirectory already returns fresh per-site clones; avoid a second structuredClone.
      const bundle = projected.bundles.get(id);
      assert(bundle, "Missing projected profile");
      if (audience === "public") {
        const person = bundle.entry[0].resource;
        const points = person.telecom ?? [];
        let hasContactPoints = false;
        for (const point of points) {
          if (point.system === "email" || point.system === "phone") {
            assert.equal(point.value, "REDACTED", "Unexpected contact value");
            hasContactPoints = true;
          }
        }
        const shared = sharedDigestFor(id);
        if (!hasContactPoints) {
          // Identical to already-validated projection.shared: verify JSON parity and reuse canonical hash.
          assert.equal(digest(JSON.stringify(bundle)), shared.json);
          hashes[id] = shared.canonical;
        } else {
          validateResource(bundle);
          hashes[id] = digest(canonical(bundle));
          const links = points.filter((p: any) => p.system !== "email" && p.system !== "phone");
          if (links.length) person.telecom = links;
          else delete person.telecom;
          assert.equal(digest(JSON.stringify(bundle)), shared.json);
        }
      } else {
        validateResource(bundle);
        hashes[id] = digest(canonical(bundle));
      }
    }
    outputs.push({
      ...target,
      contactCounts: projected.contactCounts,
      entries: projected.entries,
      roles: projected.roles,
      profiles: projected.profiles.length,
      hashes,
      directory: digest(JSON.stringify(projected.directory)),
      index: digest(JSON.stringify(projected.profiles)),
    });
  }
  // One source inventory and one set of decisions for both projections.
  // The native migration stays in the private run, outside all site trees.
  const units = join(source, "units");
  let issueHeads = join(source, "issue-heads.ndjson");
  let recovery: (Awaited<ReturnType<typeof recoverParents>> & { audit: unknown; combined: string }) | undefined;
  if (options.recover) {
    // Replay previously reviewed missing parents against the original export.
    // Keep original bytes and receipts distinct from reconstructed records.
    const evidence = join(source, "recovery");
    const expected = read(join(evidence, "expected.json"));
    const output = join(run, "recovery");
    // A benchmark clone can contain unrelated test issues with the same
    // human-readable keys as new Jira issues. Bind restore to the export.
    issueHeads = join(run, "export-heads.ndjson");
    const history = (action: "extract" | "audit", path: string) => {
      const job = Bun.spawnSync(
        [
          "python3",
          join(import.meta.dir, "audit-public-history.py"),
          action,
          evidence,
          path,
          inputs["recovery/expected.json"],
        ],
        { stdout: "pipe", stderr: "inherit" }
      );
      assert.equal(job.exitCode, 0, "Public history " + action + " failed");
      return job.stdout.toString().trim();
    };
    const extracted = JSON.parse(history("extract", issueHeads));
    assert.equal(
      extracted.sha256,
      expected.inputs.heads,
      "Reviewed heads differ from the original export"
    );
    const replayed = await recoverParents(
      source,
      join(evidence, "bundles"),
      join(evidence, "review.json"),
      expected.inputs.review,
      output,
      db,
      issueHeads
    );
    assert.deepEqual(
      replayed,
      expected,
      "Recovery differs from the reviewed trial"
    );
    const audit = JSON.parse(history("audit", output));
    assert.equal(audit.receipt, inputs["recovery/expected.json"]);
    const combined = join(output, "issue-heads.ndjson");
    copyFileSync(issueHeads, combined);
    assert.equal(await hashFile(combined), replayed.inputs.heads);
    const snapshot = Bun.file(combined);
    assert.equal(
      (await snapshot.slice(snapshot.size - 1, snapshot.size).bytes())[0],
      10,
      "Expected newline-terminated snapshot"
    );
    const owners = readFileSync(join(output, "heads.ndjson"));
    assert.equal(digest(owners), replayed.heads);
    appendFileSync(combined, owners);
    recovery = { ...replayed, audit, combined: await hashFile(combined) };
    issueHeads = combined;
  }
  const rehearsal = migration
    ? {
        roles: writeRoles(run, "roles", roles!),
        issues: projectIssues(run, db, units, issueHeads, "issues"),
      }
    : undefined;
  if (recovery)
    assert.equal(
      await hashFile(issueHeads),
      recovery.combined,
      "Recovered inputs changed"
    );
  let reconciliation;
  if (options.reconcile) {
    assert(recovery);
    reconciliation = buildReconciliation(run, { options, inputs, recovery });
  }
  const duplicates = audit
    ? auditDuplicates(
        run,
        people,
        directoryFile,
        join(source, "public-heads.ndjson"),
        "duplicates"
      )
    : undefined;
  const bindings = await hashFile(join(packet, "bindings.json"));
  const sourceCredits = inputs[decisionFile]
    ? sealCredits(packet, source, inputs[decisionFile], records(join(source, current)))
    : undefined;
  if (sourceCredits) assert.equal(sourceCredits.bindings, bindings);
  let pairedAccounts;
  if (audit && inputs[imported]) {
    const { auditBuildPairs } = await import("./community-pairs");
    pairedAccounts = auditBuildPairs(run, { inputs, options, bindings, eventSummary });
  }
  let officers;
  if (options.officers) {
    const cases = reviewOfficers(root, name, {
      inputs,
      options,
      displayHash,
      bindings,
    });
    const evidence = JSON.stringify(cases, null, 2) + "\n";
    writeFileSync(join(run, "officers.json"), evidence, {
      flag: "wx",
      mode: 0o600,
    });
    const candidates = cases.filter((row) => "stamp" in row).length;
    officers = {
      candidates,
      held: cases.length - candidates,
      digest: digest(evidence),
    };
  }
  await verifyInputsUnchanged(inputs);
  const policy = digest(JSON.stringify(communityPolicy()));
  const manifest = {
    inputs,
    verifiedOfficerLinks,
    plan,
    options,
    officers,
    profileLinks,
    aliases,
    eventSummary,
    pairedAccounts,
    sourceCredits,
    recovery,
    reconciliation,
    policy,
    displayHash,
    duplicates,
    rehearsal,
    counts,
    review,
    bindings,
    outputs,
  };
  writeFileSync(join(run, "manifest.json"), JSON.stringify(manifest, null, 2), {
    flag: "wx",
  });
  console.log({
    plan,
    sites,
    verifiedOfficerLinks,
    counts,
    officers,
    profileLinks,
    aliases,
    eventSummary,
    pairedAccounts,
    linked: review.linked,
    rehearsal,
    reconciliation,
  });
}
if (import.meta.main) await run();
