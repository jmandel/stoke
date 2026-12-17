// Private offline rehearsal. Materialize a placement snapshot into a fresh,
// disposable PG16 database. Never mutate the source or publish the results.
import { SQL } from "bun";
import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { COMMUNITY, EXT, SYS_ISSUE_KEY, SYS_SOURCE, basicToTracker, fieldSystem, fieldToken, groupToSpace, joinTrackers, statusLabel, taskToIssue, TRACKERS_QUERY } from "../src/model";
import { profileFixture } from "./engine-snapshot-profile";
import { startBridge } from "./engine-bridge";
import { checkCommunityIssue, checkCommunitySpace } from "../src/engine/validation/community";
import { checkStoredReferences, insertTerms, projectRevision } from "../src/engine/commit";
import { requireGeneration } from "../src/engine/generations";
import { parametersFor } from "../src/engine/metadata";
import { Engine, initialize } from "../src/engine/store";
import { parseResource, validateResource } from "../src/engine/wire";
import { bundleReader } from "./community-dependents";
import { snapshotUpdates, type UpdatePins } from "./community-snapshot-updates";
import { replayReconciliation } from "./community-reconcile";
import { checkPacket } from "./community-packet-check";
import { digest, records } from "./community-resources";
import { JIRA } from "../src/workflow/replay";
import { reserveIssueNumbers } from "../src/port/communityIntake";
import { newHomeScope, type Head } from "../src/port/communityResources";

const hash = (body: string) => createHash("sha256").update(body).digest("hex");
const base = "http://localhost/fhir";
const reader = { actor: "anonymous", epoch: "public", scopes: ["public"] };

// Reuse the public history audit's corrected wire bytes. Bind every chain
// to the matching source head, including held issues and unchanged Groups.
// Intake also needs the precise public heads for its actors, workflow and forms.
export async function snapshotHistory(heads: string, directory: string, manifestSHA: string, support = new Set<string>()) {
  const retained = new Map<string, Head>();
  const chains = new Map<string, { version: number; digest: string; earlier: Head[] }>();
  for (const { key, scope, version, body } of records(heads) as Generator<Head>) {
    assert(scope === "public" && Number.isSafeInteger(version) && version > 0, "Invalid public head");
    if (version > 1) {
      assert(!chains.has(key), "Duplicate source head");
      chains.set(key, { version, digest: hash(body), earlier: [] });
    }
  }
  const scan = bundleReader(directory, manifestSHA);
  await scan("credential-fixes", () => false, () => {});
  const missing = new Set(chains.keys());
  await scan("core.public", (key, body) => {
    if (support.has(key)) {
      assert(/^(Practitioner\/|Questionnaire\/|Basic\/(?:workflow|fields)-)/.test(key) && !retained.has(key), "Unexpected supporting head");
      const version = Number(parseResource(body).meta.versionId);
      assert(Number.isSafeInteger(version) && version >= 1 && !chains.has(key));
      retained.set(key, Object.freeze({ key, version, scope: "public", body }));
      if (version > 1) chains.set(key, { version, digest: hash(body), earlier: [] });
      return true;
    }
    const chain = chains.get(key);
    if (!chain) return false;
    assert(missing.delete(key) && hash(body) === chain.digest, "History belongs to a different head");
    return true;
  }, r => {
    const key = r.resourceType + "/" + r.id;
    assert.equal(r.meta.versionId, String((retained.get(key) ?? chains.get(key))!.version));
  });
  assert.equal(retained.size, support.size, "Missing public Practitioner, definition or form");
  assert(!missing.size, "Missing source head in public history");
  let count = 0;
  await scan("versions.public", (key, body) => {
    const chain = chains.get(key);
    if (!chain) return false;
    const r = parseResource(body);
    validateResource(r);
    const version = Number(r.meta.versionId);
    assert(Number.isSafeInteger(version) && version > 0 && version < chain.version &&
      String(version) === r.meta.versionId && Number.isFinite(Date.parse(r.meta.lastUpdated)),
      "Invalid predecessor revision");
    chain.earlier.push({ key, version, scope: "public", body });
    count++;
    return true; // bundleReader verifies identity, timestamp and absence of security labels
  }, () => {});
  for (const { version, earlier } of chains.values()) {
    earlier.sort((a, b) => a.version - b.version);
    assert(earlier.length === version - 1 && earlier.every((h, i) => h.version === i + 1),
      "Incomplete or duplicate predecessor history");
  }
  // Keep the verified bytes separate from materialized placement objects.
  for (const chain of chains.values()) {
    for (const row of chain.earlier) Object.freeze(row);
    Object.freeze(chain.earlier);
    Object.freeze(chain);
  }
  return Object.freeze({ count, retained: Object.freeze([...retained.values()]), chains: { size: chains.size, get: (key: string) => chains.get(key) } });
}

type History = Awaited<ReturnType<typeof snapshotHistory>>;

export function snapshot(
  heads: string, packet: string, summary: ReturnType<typeof checkPacket>,
  refreshed?: ReturnType<typeof replayReconciliation>, history?: History, updates?: Awaited<ReturnType<typeof snapshotUpdates>>
) {
  const path = (name: string) => join(packet, name);
  function integrity() {
    for (const file of ["inputs.ndjson", "proposals.ndjson", "conflicts.ndjson", "outside-snapshot.ndjson"])
      assert.equal(digest(path(file)), summary.files[file], "Changed proposal file");
  }
  integrity();
  const holds = new Set<string>();
  for (const { key, reason } of records(path("conflicts.ndjson"))) {
    if (refreshed?.changes.has(key) || updates?.changes.has(key)) assert.equal(reason, "issue-drift");
    assert(!holds.has(key), "Duplicate hold");
    holds.add(key);
  }
  if (updates) {
    assert(refreshed && history && updates.changes.size === refreshed.receipt.reviewed - refreshed.changes.size,
      "Incomplete existing issue intake");
    for (const key of updates.changes.keys())
      assert(holds.has(key) && !refreshed.changes.has(key), "Update outside remaining source drift");
  }
  const byUnit = new Map<string, Set<string>>();
  const homes = new Map<string, string>();
  const protectedHomes = new Map<string, string>();
  const restrictedUnits = new Set<string>();
  const previous = new Map<string, Head>();
  const corrections = new Map<string, { before: Head; after: string; historyOnly?: boolean }>();
  const units = new Map<string, any>();
  const modified = new Map<string, number>();
  const revisions = new Map<string, { version: number; hash: string; changed: boolean }>();
  const counters = new Map<string, Head>();
  const referencedTrackers = new Set<string>();
  const totals = { heads: 0, heldTasks: 0, assigned: 0, unassigned: 0, added: 0 };
  function placeIssue(key: string, resource: any, head?: Head) {
    const { responsibleUnit, tracker } = checkCommunityIssue(resource);
    referencedTrackers.add(tracker);
    if (!responsibleUnit) {
      totals.unassigned++;
      return false;
    }
    assert(!restrictedUnits.has(responsibleUnit), "Public issue identifies a private unit");
    const ids = byUnit.get(responsibleUnit);
    assert(ids, "Task refers to a unit without a home");
    ids.add(key);
    const time = resource.lastModified ? Date.parse(resource.lastModified) : -Infinity;
    assert(!Number.isNaN(time), "Unrecognized Task modification time");
    modified.set(key, time);
    totals.assigned++;
    if (head && !previous.has(responsibleUnit)) previous.set(responsibleUnit, head);
    return true;
  }
  function* rows() {
    let predecessors = 0;
    const receipts = records(path("inputs.ndjson"));
    const changes = records(path("proposals.ndjson"));
    let change = changes.next();
    const groups = new Map<string, any>();
    const organizations = new Set<string>();
    while (!change.done && !change.value.key.startsWith("Task/")) {
      const { key, body, before, contract, scope } = change.value;
      assert.equal(contract, COMMUNITY.version);
      const resource = parseResource(body);
      assert.equal(resource.resourceType + "/" + resource.id, key);
      assert(!holds.has(key));
      if (resource.resourceType === "Organization") {
        assert(!before && !organizations.has(key));
        organizations.add(key);
        units.set(key, resource);
        assert.equal(resource.active, true);
        totals.added++;
        if (scope !== undefined) {
          assert.equal(scope, newHomeScope(resource.id));
          restrictedUnits.add(key);
        }
        yield { key, resource, version: 1, scope };
      } else {
        const unit = checkCommunitySpace(resource).homeUnit;
        assert(unit && !homes.has(unit) && !groups.has(key));
        homes.set(unit, key);
        byUnit.set(unit, new Set());
        if (scope !== undefined) {
          assert.equal(scope, newHomeScope(unit.slice("Organization/".length)));
          assert(!before && !resource.member && !resource.meta && !resource.managingEntity);
          protectedHomes.set(unit, scope);
          yield { key, resource, version: 1, scope };
        } else {
          assert(before, "New homes must remain restricted");
          groups.set(key, change.value);
        }
      }
      change = changes.next();
    }
    assert.deepEqual(new Set(homes.keys()), organizations);
    for (const unit of restrictedUnits) assert(protectedHomes.has(unit));
    for (const head of records(heads) as Generator<Head>) {
      const { key, version, body, scope } = head;
      const receipt = { key, version, scope, sha256: hash(body) };
      assert.equal(scope, "public");
      assert.deepEqual(receipts.next().value, receipt, "Snapshot no longer matches proposal inputs");
      if (history && version > 1) {
        const chain = history.chains.get(key);
        assert(chain && chain.version === version && chain.digest === receipt.sha256, "Different history input");
        predecessors += chain.earlier.length;
      }
      totals.heads++;
      const task = key.startsWith("Task/");
      let proposal = groups.get(key);
      if (updates?.high.has(key)) {
        // Rebuild the reservation from the exact receipt-bound head inside the
        // write fence. A counter already beyond the whole range stays unchanged.
        const project = key.slice("Basic/tracker-".length).toUpperCase();
        const advance = reserveIssueNumbers(head, project, updates.high.get(key)!);
        assert(isDeepStrictEqual(advance, updates.reservations.get(key)), "Changed tracker reservation");
        counters.set(key, head);
        if (advance)
          proposal = { contract: COMMUNITY.version, before: receipt, body: JSON.stringify(advance.resource) };
      } else if (task && !holds.delete(key)) {
        assert(!change.done && change.value.key === key, "Missing or reordered Task proposal");
        proposal = change.value;
        change = changes.next();
      } else if (task) {
        const update = refreshed?.changes.get(key) ?? updates?.changes.get(key);
        if (update) {
          proposal = { ...update, contract: COMMUNITY.version, key };
          corrections.set(key, { before: head, after: update.body });
        } else totals.heldTasks++;
      }
      assert(!revisions.has(key), "Duplicate source head");
      revisions.set(key, { version, hash: receipt.sha256, changed: !!proposal });
      if (!proposal) {
        yield { key, resource: parseResource(body), version, unchanged: body };
        continue;
      }
      assert.equal(proposal.contract, COMMUNITY.version);
      assert.equal(proposal.scope, undefined, "Existing visibility must be preserved");
      assert.deepEqual(proposal.before, receipt);
      const resource = parseResource(proposal.body);
      if (task) {
        const assigned = placeIssue(key, resource, head);
        if (!assigned && proposal.removed?.some((e: any) => e.url === EXT.issueField)) {
          assert(version === 1 || history, "Historical placement requires authenticated predecessor history");
          corrections.set(key, { before: head, after: proposal.body, historyOnly: true });
        }
      } else groups.delete(key);
      yield { key, resource, version: version + 1, prior: head };
    }
    assert.equal(counters.size, updates?.high.size ?? 0, "Missing intake tracker");
    for (const key of updates?.held.keys() ?? [])
      assert(!revisions.has(key) && !updates!.creates.has(key), "Held source issue exists");
    for (const [key, body] of updates?.creates ?? []) {
      assert(!revisions.has(key), "Existing Task ID");
      const resource = parseResource(body);
      placeIssue(key, resource);
      yield { key, resource, version: 1 };
    }
    // Export order is arbitrary. Some Tasks precede their tracker in the snapshot.
    for (const tracker of referencedTrackers)
      assert(tracker.startsWith("Basic/tracker-") && revisions.has(tracker), "Missing tracker");
    assert(change.done && receipts.next().done && !groups.size);
    assert([...holds].every((key) => key.startsWith("Organization/")));
    for (const { key, version, body } of history?.retained ?? []) {
      assert(!revisions.has(key));
      revisions.set(key, { version, hash: hash(body), changed: false });
      predecessors += history!.chains.get(key)?.earlier.length ?? 0;
      yield { key, resource: parseResource(body), version, unchanged: body };
    }
    for (const [key, body] of updates?.dependents ?? []) {
      assert(!revisions.has(key), "Existing dependent ID");
      yield { key, resource: parseResource(body), version: 1 };
    }
    assert.equal(predecessors, history?.count ?? 0, "Unmatched predecessor history");
    assert.equal(totals.heads, summary.heads);
    const intake = updates?.changes.size ?? 0;
    const converted = totals.assigned + totals.unassigned - intake - (updates?.creates.size ?? 0);
    assert.equal(converted, (summary.proposed.Task ?? 0) + (refreshed?.changes.size ?? 0));
    if (refreshed) {
      assert.equal(converted, refreshed.receipt.tasks);
      assert.equal(totals.heldTasks + intake, refreshed.receipt.held);
    }
    assert.equal(homes.size, summary.proposed.Group);
    assert.equal(totals.added, summary.proposed.Organization);
    integrity();
  }
  return { rows, history, updates, counters, corrections, byUnit, homes, protectedHomes, restrictedUnits, previous, totals, units, modified, revisions };
}

type Snapshot = ReturnType<typeof snapshot>;

export async function loadSnapshot(db: SQL, plan: Snapshot) {
  // As with seed(), use the native projector. Preserve the exact input
  // revision alongside each changed head. No earlier history is fabricated.
  await db.begin(async (tx) => {
    // Stop ordinary decisions and other migration loads before observing emptiness.
    await tx`lock table write_gate, resource in access exclusive mode nowait`;
    await requireGeneration(tx, true);
    const [state] = await tx`select exists(select from resource) or exists(select from receipt) as populated`;
    assert(!state.populated, "Use a fresh empty placement database");
    const migratedAt = new Date().toISOString();
    const batch: ReturnType<typeof projectRevision>[] = [];
    const old: ReturnType<typeof projectRevision>["revision"][] = [];
    let bytes = 0,
      loaded = 0;
    async function flush() {
      if (!batch.length) return;
      await tx`insert into resource ${tx(
        batch.map(({ revision: r }) => ({
          key: r.key,
          scope: r.scope,
          current_version: r.version,
          kind: r.key.split("/")[0],
        }))
      )}`;
      await tx`insert into revision ${tx([...old, ...batch.map((b) => b.revision)])}`;
      await insertTerms(
        tx,
        batch.flatMap((b) => b.rows)
      );
      loaded += batch.length;
      if (loaded % 8192 < batch.length) console.log({ loaded });
      batch.length = old.length = bytes = 0;
    }
    for (const { key, resource, version, prior, unchanged, scope } of plan.rows()) {
      const row = projectRevision(
        prior ? { ...resource, meta: { ...resource.meta, lastUpdated: migratedAt } } : resource,
        version,
        scope ?? "public"
      );
      assert.equal(row.revision.key, key);
      const earlier = plan.history?.chains.get(key)?.earlier ?? [];
      for (const source of prior ? [...earlier, prior] : earlier) {
        assert(source.scope === "public" && source.key === key && source.version < version);
        const original = parseResource(source.body);
        assert.equal(original.meta.versionId, String(source.version));
        assert.equal(original.resourceType + "/" + original.id, key);
        assert(original.meta.lastUpdated, "Missing prior timestamp");
        old.push({ ...source, recorded: original.meta.lastUpdated });
        bytes += Buffer.byteLength(source.body);
      }
      if (unchanged !== undefined) {
        // The standard projector can change JSON key order. Keep the exact
        // original bytes and use the projector only for terms here.
        assert.equal(resource.meta.versionId, String(version));
        assert(resource.meta.lastUpdated, "Missing source timestamp");
        row.revision.body = unchanged;
      }
      batch.push(row);
      bytes += Buffer.byteLength(row.revision.body);
      if (batch.length >= 128 || bytes >= 2 * 1024 * 1024) await flush();
    }
    await flush();
    if (plan.updates)
      await checkStoredReferences(tx, [...plan.updates.changes.keys(), ...plan.updates.creates.keys(),
        ...plan.updates.reservations.keys(), ...plan.updates.dependents.keys()], "public", base);
  });
  await db`analyze`;
}

// Read the new head and its predecessor through the same FHIR surface a
// user sees. Check both newly present and removed grouping search tokens.
export async function verifyCorrections(db: SQL, plan: Snapshot) {
  const engine = new Engine(db, base);
  const get = async (path: string, granted = true, status = granted ? 200 : 404) => {
    const response = await engine.handle(new Request(base + "/" + path),
      granted ? reader : { actor: "ungranted", epoch: "none", scopes: [] });
    assert.equal(response.status, status);
    if (status === 200) return parseResource(await response.text());
  };
  const tokens = (r: any) => new Set((taskToIssue(r).fields.grouping ?? []).map(fieldToken));
  for (const [key, { before, after, historyOnly }] of plan.corrections) {
    const history = key + "/_history/" + before.version;
    await get(key, false);
    await get(history, false);
    const prior = parseResource(before.body);
    assert(isDeepStrictEqual(await get(history), prior), "Original Task changed");
    const current = await get(key);
    const expected = parseResource(after);
    assert.equal(current.meta.versionId, String(before.version + 1));
    expected.meta = { ...expected.meta, versionId: current.meta.versionId, lastUpdated: current.meta.lastUpdated };
    assert(isDeepStrictEqual(current, expected), "Unexpected change to refreshed Task");
    if (historyOnly) {
      for (const source of plan.history?.chains.get(key)?.earlier ?? []) {
        const path = key + "/_history/" + source.version;
        await get(path, false);
        assert(isDeepStrictEqual(await get(path), parseResource(source.body)), "Earlier Task changed");
      }
      const old = taskToIssue(prior).fields.workgroup;
      assert.equal(old?.length, 1);
      assert.deepEqual(current.owner, prior.owner);
      assert.equal(checkCommunityIssue(current).responsibleUnit, undefined);
      const field = encodeURIComponent(fieldSystem("workgroup") + "|" + fieldToken(old[0]));
      const query = "Task?_id=" + current.id + "&_summary=count&";
      assert.equal((await get(query + "field=" + field)).total, 0);
      assert.equal((await get(query + "responsible-unit:missing=true")).total, 1);
    }
    const now = tokens(expected);
    for (const token of new Set([...tokens(prior), ...now])) {
      const field = encodeURIComponent(fieldSystem("grouping") + "|" + token);
      const result = await get("Task?_id=" + expected.id + "&field=" + field + "&_summary=count");
      assert.equal(result.total, Number(now.has(token)), "Grouping search disagrees with refreshed Task");
    }
  }
  for (const [key, before] of plan.counters) {
    const old = key + "/_history/" + before.version;
    await get(old, false);
    await get(key, false);
    const prior = parseResource(before.body);
    assert(isDeepStrictEqual(await get(old), prior), "Original tracker changed");
    const next = await get(key);
    const reservation = plan.updates!.reservations.get(key);
    const expected = reservation ? parseResource(JSON.stringify(reservation.resource)) : prior;
    if (reservation)
      expected.meta = { ...expected.meta, versionId: String(before.version + 1), lastUpdated: next.meta.lastUpdated };
    assert(isDeepStrictEqual(next, expected), "Unexpected tracker changes");
    assert(basicToTracker(next).counter >= plan.updates!.high.get(key)!, "Unreserved source number");
  }
  async function aliases(issue: string, expected: number) {
    for (const [system, value] of [[SYS_ISSUE_KEY, issue], [SYS_SOURCE, JIRA + "/browse/" + issue]]) {
      const result = await get("Task?_summary=count&identifier=" + encodeURIComponent(system + "|" + value));
      assert.equal(result.total, expected, "Issue key or source ownership mismatch");
    }
  }
  for (const [key, issue] of plan.updates?.held ?? []) {
    await get(key, true, 404);
    await get(key + "/_history/1", true, 404);
    await aliases(issue, 0);
  }
  if (!plan.updates) return;
  for (const [key, body] of [...plan.updates.creates, ...plan.updates.dependents]) {
    const history = key + "/_history/1";
    await get(key, false);
    await get(history, false);
    const current = await get(key);
    const { meta, ...actual } = current;
    assert.equal(meta.versionId, "1");
    assert(isDeepStrictEqual(actual, parseResource(body)), "Unexpected intake create");
    assert(isDeepStrictEqual(await get(history), current), "Changed intake history");
    if (actual.resourceType === "Task") {
      await aliases(taskToIssue(actual).key, 1);
      const tracker = checkCommunityIssue(actual).tracker;
      assert.equal((await get("Task?_id=" + actual.id + "&_summary=count&tracker=" + tracker)).total, 1);
      continue;
    }
    const relation = actual.resourceType === "QuestionnaireResponse" ? "subject" :
      actual.resourceType === "Communication" ? "part-of" : "target";
    const refs = actual.target ?? actual.partOf ?? [actual.subject];
    for (const ref of refs) {
      const search = actual.resourceType + "?_id=" + actual.id + "&_summary=count&" + relation + "=";
      assert.equal((await get(search + encodeURIComponent(ref.reference))).total, 1, "Missing intake search result");
    }
  }
}

// Check every public source version in order. Compare digests in SQL so
// high precision decimals and JSON object order survive the comparison.
export async function verifySnapshotHistory(db: SQL, plan: Snapshot) {
  let heads = 0, predecessors = 0;
  await db.begin(async (tx) => {
    await tx`declare originals no scroll cursor for
      select v.key,v.version,r.current_version,
        encode(sha256(convert_to(v.body, 'UTF8')), 'hex') as digest
      from revision v join resource r using(key)
      where v.scope='public' order by v.key,v.version`;
    for (;;) {
      const rows = await tx`fetch forward 512 from originals`;
      if (!rows.length) break;
      for (const r of rows) {
        if (plan.units.has(r.key) || plan.updates?.creates.has(r.key) || plan.updates?.dependents.has(r.key)) continue;
        const prior = plan.revisions.get(r.key);
        assert(prior && r.current_version === prior.version + Number(prior.changed), "Unexpected source version");
        if (r.version < prior.version) {
          const source = plan.history?.chains.get(r.key)?.earlier[r.version - 1];
          assert(source && hash(source.body) === r.digest, "Predecessor revision drift");
          predecessors++;
        } else if (r.version === prior.version) {
          assert.equal(prior.hash, r.digest, "Prior revision drift");
          heads++;
        } else assert.equal(r.version, r.current_version);
      }
    }
    await tx`close originals`;
  });
  assert.equal(heads, plan.revisions.size, "Missing source revision");
  assert.equal(predecessors, plan.history?.count ?? 0, "Missing predecessor revision");
}

export async function verifyPlacement(db: SQL, plan: Snapshot, read: SQL, browser?: URL, profile?: Awaited<ReturnType<typeof profileFixture>>) {
  let issueKey: string | undefined;
  // Reuse the first two verified queue pages from the busiest home.
  const selected = browser && [...plan.byUnit].filter(([unit]) => !plan.protectedHomes.has(unit)).sort((a, b) => b[1].size - a[1].size)[0]?.[0];
  const sample: ReturnType<typeof taskToIssue>[] = [];
  let homeKey: string | undefined, otherKey: string | undefined;
  const restrictedExamples: { key: string; name: string }[] = [];
  const engine = new Engine(read, base);
  await verifySnapshotHistory(db, plan);
  const denied = { actor: "ungranted", epoch: "none", scopes: [] as string[] };
  async function unavailable(path: string, access = denied) {
    const response = await engine.handle(new Request(base + "/" + path), access);
    assert.equal(response.status, 404, "Unexpected ungranted read");
  }
  let pages = 0,
    queuePages = 0;
  async function get(path: string, access = reader) {
    const url = new URL(path, base + "/");
    assert(url.href.startsWith(base + "/"));
    const r = await engine.handle(new Request(url), access);
    assert.equal(r.status, 200, "Search or read failed");
    return r.json() as Promise<any>;
  }
  await verifyCorrections(read, plan);
  const absent = await get("Task?responsible-unit:missing=true&_summary=count");
  assert.equal(absent.total, plan.totals.heldTasks + plan.totals.unassigned);
  for (const [unit, expected] of plan.byUnit) {
    const scope = plan.protectedHomes.get(unit);
    const homeId = plan.homes.get(unit)!;
    const allowed = scope ? { actor: "reviewer", epoch: scope, scopes: ["public", scope] } : reader;
    if (scope) {
      await unavailable(homeId, reader);
      await unavailable(homeId + "/_history/1", reader);
      const result = await get("Group?home-unit=" + unit + "&_total=accurate");
      assert.equal(result.total, 0);
      assert.equal(result.entry?.length ?? 0, 0);
    }
    if (plan.restrictedUnits.has(unit)) {
      assert.equal(expected.size, 0);
      await unavailable(unit, reader);
      const result = await get("Organization?_id=" + unit.split("/")[1] + "&_total=accurate");
      assert.equal(result.total, 0);
    } else {
      assert.equal((await get(unit)).id, unit.split("/")[1]);
    }
    const { meta, ...organization } = await get(unit, allowed);
    assert.deepEqual(organization, plan.units.get(unit));
    await unavailable(unit);
    await unavailable(plan.homes.get(unit)!);
    const home = await get("Group?home-unit=" + unit, allowed);
    assert.deepEqual(
      (home.entry ?? []).map((e: any) => "Group/" + e.resource.id),
      [plan.homes.get(unit)]
    );
    if (selected === unit) homeKey = groupToSpace(home.entry[0].resource).key;
    if (profile?.expected.unit === unit)
      assert.equal(groupToSpace(home.entry[0].resource).key, profile.expected.homeKey);
    const path = "Task?responsible-unit=" + unit;
    const empty = await engine.handle(new Request(base + "/" + path + "&_total=accurate"), denied);
    assert.equal(empty.status, 200);
    const hidden: any = await empty.json();
    assert.equal(hidden.total, 0);
    assert.equal(hidden.entry?.length ?? 0, 0);
    const ordered = [...expected].sort(
      (a, b) => plan.modified.get(b)! - plan.modified.get(a)! || (a < b ? -1 : a > b ? 1 : 0)
    );
    let queue = path + "&_sort=-modified&_count=5";
    for (let offset = 0; offset < 10; offset += 5) {
      const result = await get(queue);
      queuePages++;
      assert.deepEqual(
        (result.entry ?? []).map((e: any) => "Task/" + e.resource.id),
        ordered.slice(offset, offset + 5)
      );
      if (scope && !offset && expected.size)
        restrictedExamples.push({ key: taskToIssue(result.entry[0].resource).key, name: organization.name });
      if (!offset && profile?.expected.unit === unit && expected.size)
        issueKey = taskToIssue(result.entry[0].resource).key;
      if (selected === unit) {
        for (const entry of result.entry) sample.push(taskToIssue(entry.resource));
      } else if (selected && !otherKey && expected.size) {
        otherKey = taskToIssue(result.entry[0].resource).key;
      }
      queue = result.link?.find((l: any) => l.relation === "next")?.url;
      assert.equal(!!queue, expected.size > offset + 5);
      if (!queue) break;
    }
    const seen = new Set<string>();
    let next = path + "&_elements=id&_count=500&_sort=_id&_total=accurate";
    while (next) {
      const page = await get(next);
      if (!seen.size) assert.equal(page.total, expected.size);
      const before = seen.size;
      for (const e of page.entry ?? []) {
        const key = "Task/" + e.resource.id;
        assert(expected.has(key) && !seen.has(key), "Unexpected or repeated assigned issue");
        seen.add(key);
      }
      next = page.link?.find((l: any) => l.relation === "next")?.url;
      assert(!next || seen.size > before, "Empty next page");
      pages++;
    }
    assert.equal(seen.size, expected.size);
    const prior = plan.previous.get(unit);
    if (prior) {
      await unavailable(prior.key);
      await unavailable(prior.key + "/_history/" + prior.version);
      const history = await engine.handle(
        new Request(base + "/" + prior.key + "/_history/" + prior.version),
        reader
      );
      assert.equal(history.status, 200);
      assert(
        isDeepStrictEqual(parseResource(await history.text()), parseResource(prior.body)),
        "Source revision changed"
      );
    }
  }
  const [stats] = await db`select pg_database_size(current_database()) as bytes,
    (select count(*) from resource) as heads, (select count(*) from revision) as revisions`;
  const created = plan.updates?.creates.size ?? 0;
  assert.equal(Number(stats.heads), plan.revisions.size + plan.totals.added + plan.protectedHomes.size +
    created + (plan.updates?.dependents.size ?? 0));
  assert.equal(
    Number(stats.revisions),
    Number(stats.heads) + (plan.history?.count ?? 0) + plan.homes.size - plan.protectedHomes.size +
      plan.totals.assigned + plan.totals.unassigned - created + (plan.updates?.reservations.size ?? 0)
  );
  console.log({
    ...plan.totals, ...updateCounts(plan),
    pages,
    queuePages,
    homes: plan.homes.size,
    protectedHomes: plan.protectedHomes.size,
    restrictedUnits: plan.restrictedUnits.size,
    historySamples: plan.previous.size,
    predecessors: plan.history?.count ?? 0,
    corrections: plan.corrections.size,
    stats,
  });
  if (!browser) return;
  assert(selected && sample.length >= 6, "Browser check needs an official home with at least six assigned issues");
  const name = plan.units.get(selected)?.name?.trim();
  assert(name && homeKey, "Browser check needs a named Organization and a space key for the busiest home");
  const { trackers } = joinTrackers(((await get(TRACKERS_QUERY)).entry ?? []).map((e: any) => e.resource));
  const rows = sample.map(issue => {
    const tracker = trackers.find(t => t.id === issue.tracker);
    assert(tracker && /^[A-Z][A-Z0-9]*-\d+$/.test(issue.key) && issue.key.startsWith(tracker.key + "-"),
      "Browser check needs issue keys backed by visible trackers");
    return {
      key: issue.key, summary: issue.summary, status: statusLabel(tracker, issue),
      state: statusLabel(tracker, issue, { stateOnly: true }),
    };
  });
  if (profile) {
    assert(issueKey, "The author's home needs an assigned issue");
    await profile.install(db, plan.homes.get(profile.expected.unit)!);
  }
  const counts = async () => (await db`select count(*) as heads, (select count(*) from revision) as revisions from resource`)[0];
  const before = profile ? await counts() : stats;
  await browse(db, browser.href, {
    profile: profile && { ...profile.expected, issueKey },
    restrictedExamples, unit: selected, name, homeKey, total: plan.byUnit.get(selected)!.size, rows, otherKey,
  }, !!profile);
  const after = await counts();
  assert(after.heads === before.heads && after.revisions === before.revisions, "Unexpected write during navigation");
}

// The ordinary scoped proxy runs on loopback. Pass only display expectations
// on stdin to the browser process, with no inherited database credentials.
async function browse(db: SQL, dsn: string, fixture: unknown, tailnet = false) {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port, origin } = socket.url;
  await socket.stop(true);
  const { backend, engine } = startBridge(db, origin + "/fhir");
  const { PATH, HOME, TMPDIR, CHROMIUM } = process.env;
  const proxy = Bun.spawn([process.execPath, "--no-env-file", "server.ts"], {
    stdout: "ignore", stderr: "ignore",
    env: {
      PATH, HOME, TMPDIR, PORT: port, PUBLIC_URL: origin, SESSION_SECRET: randomUUID(), FHIR_UPSTREAM: engine.base,
      STOKE_DEMO: "1", STOKE_DEMO_BIND: "127.0.0.1", STOKE_ENGINE_REHEARSAL: dsn, STOKE_BINARY_SWEEP: "off",
      STOKE_ENGINE_MIXED: "1",
      ...(tailnet && { STOKE_TAILNET_URL: "http://snapshot.test.ts.net:" + port }),
    },
  });
  try {
    for (let i = 0; ; i++) {
      if (proxy.exitCode !== null || i >= 100) throw Error("Local snapshot proxy did not start");
      if (await fetch(origin + "/auth/me").then(r => r.ok).catch(() => false)) break;
      await Bun.sleep(100);
    }
    const run = Bun.spawn(["node", "scripts/engine-community-snapshot.cjs", origin], {
      stdin: "pipe", stdout: "inherit", stderr: "inherit", env: { PATH, HOME, TMPDIR, CHROMIUM },
    });
    run.stdin.write(JSON.stringify(fixture));
    await run.stdin.end();
    assert.equal(await run.exited, 0, "Snapshot browser check failed");
  } finally {
    proxy.kill();
    await proxy.exited;
    await backend.stop(true);
  }
}

function updateCounts(plan: Snapshot) {
  return plan.updates ? {
    refreshed: plan.updates.changes.size, dependents: plan.updates.dependents.size,
    supportingHeads: plan.history!.retained.length, intakeTransactions: plan.updates.transactions,
    ...(plan.updates.high.size && { created: plan.updates.creates.size, outsideHeld: plan.updates.held.size,
      reservations: plan.updates.reservations.size }),
  } : {};
}

// A reconciled build already pins the history bundles. Use the same source
// for the issue, browser and chair-policy rehearsals.
export async function reconciledSnapshot(run: string, pin: string, options?: UpdatePins) {
  const replay = replayReconciliation(run, pin);
  const manifest = replay.historyManifest;
  assert(typeof manifest === "string" && /^[0-9a-f]{64}$/.test(manifest), "Missing history manifest");
  const updates = options && await snapshotUpdates(run, pin, options);
  const history = await snapshotHistory(replay.heads, join(run, "../../inputs/recovery/bundles"), manifest, updates?.support);
  return { replay, plan: snapshot(replay.heads, replay.issues, replay.packet, replay, history, updates) };
}

if (import.meta.main) {
  if (!parametersFor("Task").some((p) => p.code === "responsible-unit") ||
      !parametersFor("Group").some((p) => p.code === "home-unit"))
    throw Error("Requires the placement search catalog");
  const args = process.argv.slice(2);
  const browser = args[0] === "--browser";
  if (browser) args.shift();
  const profile = browser && args[0] === "--profile" ? args.splice(0, 2)[1] : undefined;
  const check = args[0] === "--check-only";
  if (check) args.shift();
  const intake = args[0] === "--intake";
  const updates = intake || args[0] === "--updates" ? args.splice(0, 5).slice(1) : undefined;
  if (updates) assert(!browser && updates.length === 4 && args[0] === "--reconciled",
    "Expected [--check-only] (--updates | --intake) IDENTITIES POLICY_SHA AS_OF REPORT_SHA --reconciled RUN MANIFEST_SHA");
  const history = args[0] === "--history" ? args.splice(0, 3).slice(1) : undefined;
  const [heads, packet, reviewDir, summarySHA] = args;
  assert(
    !(check && browser) && (heads === "--reconciled" ? !history && args.length === 3 : args.length === 4 && summarySHA),
    "Expected [--check-only | --browser [--profile directory]] followed by --reconciled RUN MANIFEST_SHA or [--history BUNDLES_DIR BUNDLES_SHA] HEADS PACKET UNITS SUMMARY_SHA"
  );
  const plan = heads === "--reconciled"
    ? (await reconciledSnapshot(packet, reviewDir, updates && {
        intake, identities: updates[0], policyPin: updates[1], asOf: updates[2], reportPin: updates[3],
      })).plan
    : snapshot(heads, packet, checkPacket(heads, packet, reviewDir, summarySHA), undefined,
      history && await snapshotHistory(heads, history[0], history[1]));
  if (check) {
    for (const _ of plan.rows()) { /* check every head and proposed revision */ }
    console.log({ ...plan.totals, ...updateCounts(plan), ...(plan.history && { predecessors: plan.history.count }) });
    process.exit(0);
  }
  const url = new URL(process.env.ENGINE_TEST_DB!);
  assert.equal(url.hostname, "127.0.0.1");
  const name = "journey_" + randomUUID().replaceAll("-", "");
  const admin = new SQL(url.href);
  await admin.unsafe("create database " + name);
  url.pathname = "/" + name;
  const db = new SQL(url.href);
  try {
    await initialize(db);
    await loadSnapshot(db, plan);
    await verifyPlacement(db, plan, db, browser ? url : undefined, profile ? await profileFixture(profile) : undefined);
  } finally {
    await db.close();
    await admin.unsafe("drop database " + name);
    await admin.close();
  }
}
