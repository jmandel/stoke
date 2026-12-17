import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { importSourceExt } from "../connectathon/model";
import { subsettedTag } from "../engine/wire";
import {
  CS_KIND,
  CS_STATE,
  CS_RESOLUTION,
  EXT,
  COMMUNITY,
  SYS_ISSUE_KEY,
  SYS_SOURCE,
  SYS_SPACE_KEY,
  SYS_TRACKER_KEY,
  fieldExtension,
} from "../model";
import { inventory, prepareUnits, reviewHash, type IssueRoute } from "./communityOrganizations";
import { shadowResources, stageResources, type Head } from "./communityResources";

const source = inventory([], [{ key: "PC", name: "Patient Care" }]);
const units = [
  {
    id: "unit-pc",
    name: "Patient Care",
    kind: "workgroup",
    home: "PC",
    routes: [{ tracker: "FHIR", code: "pc" }],
  },
];
const review = { version: source.version, reviewer: "Synthetic", reason: "Offline test", units };
const plan = prepareUnits(source, review);
const jira = "https://jira.hl7.org";
const uri = jira + "/browse/FHIR-1";
const wiki = "https://confluence.hl7.org/display/PC";
const imported = "2020-03-01";
const updated = "2020-02-02T12:00:00.000Z";
const decimal = "0.123456789123456789";
const ref = (url: string, reference: string) => ({ url, valueReference: { reference } });
function head(r: any): Head {
  const body = JSON.stringify({ ...r, meta: { ...r.meta, versionId: "3" } }).replace('"DECIMAL"', decimal);
  return { key: r.resourceType + "/" + r.id, version: 3, scope: "public", body };
}
function fixture(assigned = true) {
  const group: any = {
    resourceType: "Group",
    id: "cf-pc",
    actual: true,
    type: "practitioner",
    name: "Patient Care",
    identifier: [{ system: SYS_SPACE_KEY, value: "PC" }],
    extension: [
      { url: EXT.projectSource, valueUrl: wiki },
      importSourceExt({ url: wiki, imported, title: "Patient Care", note: "Confluence space" }),
    ],
    member: [{ entity: { reference: "Practitioner/example" } }],
  };
  const fallback: any = {
    resourceType: "Group",
    id: "jira-other",
    actual: true,
    type: "practitioner",
    name: "Other",
    identifier: [{ system: SYS_SPACE_KEY, value: "JIRA" }],
    extension: [{ url: EXT.projectSource, valueUrl: jira }],
  };
  const tracker: any = {
    resourceType: "Basic",
    id: "tracker-fhir",
    code: { coding: [{ system: CS_KIND, code: "tracker" }] },
    identifier: [{ system: SYS_TRACKER_KEY, value: "FHIR" }],
    extension: [{ url: EXT.trackerSource, valueUrl: jira + "/projects/FHIR" }],
  };
  const row = plan.issue(
    { key: "FHIR-1", project: "FHIR", work_group: assigned ? ["pc"] : [], updated_at: updated },
    "123"
  );
  const task: any = {
    resourceType: "Task",
    id: "jira-fhir-1",
    status: "requested",
    description: "Fixture",
    code: { text: "Issue" },
    priority: "routine",
    businessStatus: { text: "Open" },
    intent: "order",
    identifier: [
      { system: SYS_ISSUE_KEY, value: "FHIR-1" },
      { system: SYS_SOURCE, value: uri },
    ],
    owner: { reference: "Practitioner/example" },
    extension: [
      ref(EXT.issueTracker, "Basic/tracker-fhir"),
      ref(EXT.issueSpace, assigned ? "Group/cf-pc" : "Group/jira-other"),
      importSourceExt({ url: uri, title: "FHIR-1", lastEdited: updated, imported, note: "mirror-jira v4" }),
      { url: "https://example.org/decimal", valueDecimal: "DECIMAL" },
      fieldExtension({ key: "other", type: "text" }, "A"),
      ...(assigned ? [fieldExtension({ key: "workgroup", type: "text" }, "Patient Care")] : []),
    ],
  };
  const heads = () => [group, fallback, tracker, task].map(head);
  const run = () => shadowResources(source, review, heads(), [row]);
  return { group, fallback, tracker, task, row, heads, run };
}

test("shadow preserves unrelated data and exact numbers, records old routing and replays deterministically", () => {
  const { heads, run, group, task } = fixture();
  const before = heads();
  const result = run();
  expect(result.conflicts).toEqual([]);
  expect(result).toEqual(run());
  expect(heads()).toEqual(before);
  expect(result.proposals.map((r) => r.key)).toEqual([
    "Organization/unit-pc",
    "Group/cf-pc",
    "Task/jira-fhir-1",
  ]);
  const [, space, issue] = result.proposals;
  expect(JSON.parse(space.body)).toMatchObject({
    ...group,
    extension: [...group.extension, plan.homes[0].home],
  });
  expect(issue.contract).toBe(COMMUNITY.version);
  expect(issue.before).toMatchObject({
    scope: "public",
    version: 3,
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(issue.removed).toEqual([task.extension[1], task.extension[5]]);
  expect(issue.body).toContain(decimal);
  const t = JSON.parse(issue.body);
  expect(t.owner).toEqual(task.owner);
  expect(t.identifier).toEqual(task.identifier);
  expect(t.extension).toEqual([
    task.extension[0],
    task.extension[2],
    { ...task.extension[3], valueDecimal: Number(decimal) },
    task.extension[4],
    ref(COMMUNITY.responsibleUnit, "Organization/unit-pc"),
  ]);
});
test("empty source and exact fallback produce triage with no invented unit or related space", () => {
  const { run, task } = fixture(false);
  const result = run();
  expect(result.conflicts).toEqual([]);
  expect(result.proposals[2].removed).toEqual([task.extension[1]]);
  expect(JSON.parse(result.proposals[2].body).extension.map((e: any) => e.url)).toEqual(
    task.extension.filter((e: any) => e.url !== EXT.issueSpace).map((e: any) => e.url)
  );
});

const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
  ["home name", (f) => (f.group.name = "Renamed")],
  ["home key", (f) => (f.group.identifier[0].value = "NEW")],
  ["space stamp", (f) => f.group.extension.pop()],
  ["tracker", (f) => (f.task.extension[0].valueReference.reference = "Basic/tracker-cda")],
  ["tracker key", (f) => (f.tracker.identifier[0].value = "CDA")],
  ["source URI", (f) => (f.task.identifier[1].value = uri + "2")],
  ["source timestamp", (f) => (f.row.updated = "2021-03-17T01:00:00Z")],
  ["unfinalized snapshot", (f) => (f.task.extension[2].extension.at(-1).valueString += " (replaying)")],
  ["workgroup", (f) => (f.task.extension[5].extension[1].valueString = "Other")],
  ["duplicate field", (f) => f.task.extension.push(f.task.extension[5])],
  ["extra info on removed field", (f) => (f.task.extension[5].id = "keep")],
  ["space", (f) => (f.task.extension[1].valueReference.reference = "Group/jira-other")],
  [
    "unreviewed route",
    (f) =>
      Object.assign(
        f.row,
        plan.issue({ key: "FHIR-1", project: "FHIR", work_group: ["fmg"], updated_at: updated }, "123")
      ),
  ],
  ["forged route", (f) => (f.row.responsibility!.valueReference.reference = "Organization/bad")],
  ["already migrated", (f) => f.task.extension.push(f.row.responsibility)],
  ["duplicate home", (f) => f.fallback.extension.push(plan.homes[0].home)],
];
for (const [label, modify] of cases)
  test("blocks drift or ambiguity in " + label, () => {
    const f = fixture();
    modify(f);
    const { proposals, conflicts } = f.run();
    expect(proposals.some((p) => p.key === f.row.subject)).toBe(false);
    expect(conflicts.some((c) => c.key === f.row.subject)).toBe(true);
  });

test("rejects stale versions, out-of-scope and duplicate identity inputs", () => {
  const f = fixture(),
    heads = f.heads();
  const run = (h: Head[]) => shadowResources(source, review, h, [f.row]);
  for (const patch of [{ scope: "authority" }, { scope: "room" }, { key: "Group/else" }, { version: 4 }])
    expect(() => run([{ ...heads[0], ...patch }, ...heads.slice(1)])).toThrow();
  expect(() => run([...heads, heads[0]])).toThrow();
  expect(() =>
    shadowResources(source, review, heads, [f.row, { ...f.row, subject: "Task/jira-fhir-2" }])
  ).toThrow();
  expect(() => shadowResources(source, { ...review, version: "stale" }, heads, [f.row])).toThrow();
});
test("no candidates for existing Organization IDs, absent homes or unresolved parents", () => {
  const f = fixture(),
    heads = f.heads();
  const run = (h: Head[]) => shadowResources(source, review, h, [f.row]);
  expect(run(heads.slice(1)).proposals).toEqual([]);
  expect(run([...heads, head(plan.organizations[0])]).proposals).toEqual([]);
  const hierarchy = {
    ...review,
    units: [
      { ...units[0], parent: "u2" },
      { id: "u2", name: "Parent", kind: "committee", routes: [] },
    ],
  };
  expect(
    shadowResources(
      source,
      hierarchy,
      [...heads, head({ resourceType: "Organization", id: "u2", name: "Occupied" })],
      [f.row]
    ).proposals
  ).toEqual([]);
});

test("an optional-home committee still needs public identity evidence for this public-only rehearsal", () => {
  const f = fixture();
  const { home, ...committee } = units[0];
  const result = shadowResources(
    source,
    { ...review, units: [{ ...committee, kind: "committee" }] },
    f.heads(),
    [f.row]
  );
  expect(result.proposals).toEqual([]);
  expect(result.conflicts.map((c) => c.reason)).toEqual(["public-identity-unverified", "unresolved-unit"]);
});

test("refuses ambiguous space and tracker keys or a second issue with the same source", () => {
  const f = fixture();
  for (const r of [f.group, f.tracker, f.task]) {
    const result = shadowResources(source, review, [...f.heads(), head({ ...r, id: "duplicate" })], [f.row]);
    expect(result.proposals.some((p) => p.key === f.row.subject)).toBe(false);
  }
});

test("an extra work group field cannot silently outlive the migration", () => {
  const f = fixture();
  f.task.extension.push(fieldExtension({ key: "work-group", type: "text" }, "Other"));
  expect(f.run().conflicts).toEqual([{ key: f.row.subject, reason: "workgroup-drift" }]);
});

test("an existing policy marker vetoes conversion", () => {
  const f = fixture();
  const heads = f.heads();
  const body = JSON.parse(heads[0].body);
  body.meta.security = [{ code: "R" }];
  heads[0].body = JSON.stringify(body);
  expect(shadowResources(source, review, heads, [f.row]).proposals).toEqual([]);
});

const scenarioTag = { system: "urn:stoke:synthetic", code: "scenario-only" };
test("all snapshot and supplemental inputs must be complete and free of implicit rules", () => {
  const { heads, row } = fixture();
  const [home, ...others] = heads();
  const proposals: string[] = [];
  const output = { propose(p: { key: string }) { proposals.push(p.key); }, hold() {} };
  for (const input of [home, ...others, head(plan.organizations[0])]) {
    for (const patch of [
      { meta: { versionId: "3", tag: [scenarioTag, subsettedTag] } },
      { meta: { versionId: "3", tag: [{ code: "SUBSETTED" }] } },
      { implicitRules: "https://example.org/rules" },
      { _implicitRules: { extension: [{ url: "https://example.org/rules", valueString: "unknown" }] } },
    ]) {
      const invalid = { ...input, body: JSON.stringify({ ...JSON.parse(input.body), ...patch }) };
      const baseline = heads().filter(h => h.key !== input.key);
      expect(() => stageResources(source, review, () => [...baseline, invalid], [row], output))
        .toThrow("complete public heads");
      if (input === home)
        expect(() => stageResources(source, review, () => others, [row], output, [invalid]))
          .toThrow("complete public heads");
    }
  }
  expect(proposals).toEqual([]);
});

test("unrelated tags survive supplemental home and Task conversion", () => {
  const { heads, row, task, group } = fixture();
  task.extension[1].valueReference.reference = "Group/jira-other";
  group.meta = task.meta = { tag: [scenarioTag] };
  const [home, ...baseline] = heads();
  const tags: unknown[] = [];
  stageResources(source, review, () => baseline, [row], {
    propose(p) { if (p.before) tags.push(JSON.parse(p.body).meta.tag); },
    hold() {},
  }, [home]);
  expect(tags).toEqual([[scenarioTag], [scenarioTag]]);
});

test("migration holds a non-person assignee and keeps evidence intact", () => {
  const f = fixture();
  f.task.owner.reference = "Organization/unit-pc";
  const result = f.run();
  expect(result.conflicts).toEqual([{ key: f.row.subject, reason: "issue-contract" }]);
  expect(result.proposals.some((p) => p.key === f.row.subject)).toBe(false);
  expect(f.task.extension[1].url).toBe(EXT.issueSpace);
});

test("two-pass conversion rejects changed, reordered, missing and additional heads", () => {
  const { heads, row } = fixture();
  const first = heads();
  for (const changed of [
    first.slice(0, -1), first.toReversed(), [...first, first[0]],
    ...[{ version: 4 }, { scope: "staff" }, { body: first[0].body + " " }]
      .map(diff => [{ ...first[0], ...diff }, ...first.slice(1)]),
  ]) {
    let calls = 0;
    expect(() => stageResources(source, review, () => calls++ ? changed : first, [row], {
      propose() {}, hold() {},
    })).toThrow("Snapshot changed");
    expect(calls).toBe(2);
  }
});

test("coverage separates absent source Tasks, unmapped Jira Tasks and other records", () => {
  const { row, heads, task } = fixture();
  const absent: string[] = [];
  const reasons: string[] = [];
  const only = heads().slice(0, -1);
  only.push(head({ ...task, id: "other" }));
  only.push(head({ ...task, id: "local", identifier: undefined }));
  stageResources(source, review, () => only, [row], {
    propose() {},
    hold(conflict) { reasons.push(conflict.reason); },
    outsideSnapshot(subject) { absent.push(subject); },
  });
  expect(absent).toEqual([row.subject]);
  expect(reasons).toEqual(["missing-mapping", "unmapped-without-jira-identifier"]);
});

test("a supplemental official home cannot rewrite the historical Jira routing inventory", () => {
  const { heads, task, row, group } = fixture();
  task.extension[1].valueReference.reference = "Group/jira-other";
  const home = head(group);
  const baseline = heads().slice(1);
  const run = (additional: Head[]) => {
    const proposed: string[] = [], held: string[] = [];
    const receipts = [...stageResources(source, review, () => baseline, [row], {
      propose: proposal => proposed.push(proposal.key),
      hold: conflict => held.push(conflict.reason),
    }, additional)];
    return { proposed, held, receipts };
  };
  expect(run([]).held).toEqual(["missing-home", "unresolved-unit"]);
  expect(shadowResources(source, review, heads(), [row]).conflicts[0].reason).toBe("space-drift");
  const withHome = run([home]);
  expect(withHome.held).toEqual([]);
  expect(withHome.proposed).toEqual(["Organization/unit-pc", home.key, "Task/jira-fhir-1"]);
  expect(withHome.receipts.map(r => r.key)).toEqual([...baseline.map(h => h.key), home.key]);
  expect(() => run([{ ...home, scope: "private" }])).toThrow("Expected unique");
  expect(() => run([home, home])).toThrow();
  expect(() => run([baseline[1]])).toThrow("Expected only reviewed");
  expect(run([head({ ...group, name: "Unverified" })]).held).toEqual(["home-drift", "unresolved-unit"]);
  task.extension[1].valueReference.reference = "Group/cf-pc";
  baseline[baseline.length - 1] = head(task);
  expect(run([home]).held).toEqual(["space-drift"]);
  baseline.unshift(home);
  expect(() => run([home])).toThrow("Expected unique");
});

function separateHome(organization: "public" | "restricted") {
  const state = fixture();
  const { fallback, tracker, task, row } = state;
  task.extension.find((e:any)=>e.url===EXT.issueSpace).valueReference.reference="Group/jira-other";
  const decision = {
    ...review,
    sources: [{ space: "PC", page: "9", version: 3, hash: "1".repeat(64), isHome: true }],
    units: units.map(u => ({
      ...u,
      newHome: { scope: "restricted" as const, organization, reason: "Reviewed home assignment" },
    })),
  };
  const records = [fallback,tracker,task];
  return {
    decision, state, records,
    run: ()=>shadowResources(source, decision, records.map(head), [row]),
  };
}

test("an explicitly public unit can take a public issue without exposing its restricted home",()=>{
  const {run}=separateHome("public");
  const result=run();
  expect(result.conflicts).toEqual([]);
  const [org,home,issue]=result.proposals;
  expect(org.scope).toBeUndefined();
  expect(home).toMatchObject({key:"Group/cf-pc",scope:"home-unit-pc"});
  expect(home.before).toBeUndefined();
  expect(JSON.parse(home.body).member).toBeUndefined();
  expect(JSON.parse(home.body).extension).toContainEqual(ref(COMMUNITY.homeUnit,org.key));
  expect(issue.removed).toContainEqual(ref(EXT.issueSpace,"Group/jira-other"));
  expect(JSON.parse(issue.body).extension).toContainEqual(ref(COMMUNITY.responsibleUnit,org.key));
  expect(issue.body).not.toContain(home.key);
  expect(org.body).not.toContain(home.key);
  expect(run()).toEqual(result);
});

test("private units and homes have the same audience and public assignments stay held",()=>{
  const {run}=separateHome("restricted");
  const result=run();
  expect(result.proposals.map(p=>p.scope)).toEqual(["home-unit-pc","home-unit-pc"]);
  expect(result.conflicts).toEqual([{key:"Task/jira-fhir-1",reason:"restricted-unit"}]);
});

test("a new restricted home requires evidence, explicit audiences and a vacant identity",()=>{
  const f=separateHome("public");
  f.records.push(f.state.group);
  expect(f.run).toThrow(/inventory/);
  f.state.group.id="someone-else";
  expect(f.run).toThrow(/inventory/);
  f.records.pop();
  const placement = f.decision.units[0].newHome;
  Object.assign(placement, { scope: "public" });
  expect(f.run).toThrow(/decision/);
  placement.scope="restricted";
  f.decision.sources[0].isHome=false;
  expect(f.run).toThrow(/source/);
});

test("at-import proposals need an exact, original placement and cannot change the ordinary output", () => {
  for (const assigned of [true, false]) {
    function historical(options: { version?: number; earlier?: string; current?: string; change?: (t: any) => void } = {}) {
      const f = fixture(assigned);
      options.change?.(f.task);
      const heads = f.heads().map(h => {
        if (!h.key.startsWith("Task/")) return h;
        const version = options.version ?? 1;
        return { ...h, version, body: h.body.replace('"versionId":"3"', '"versionId":"' + version + '"') };
      });
      const prior = { ...f.row, updated: options.earlier ?? updated };
      const current = { ...f.row, updated: options.current ?? "2020-02-03T12:00:00.000Z" };
      const proposals: any[] = [], holds: any[] = [], candidates: any[] = [];
      stageResources(source, review, () => heads, [current], {
        propose: row => proposals.push(row),
        hold: row => holds.push(row),
        earlier: { rows: new Map([[prior.subject, prior]]), candidate: row => candidates.push(row) },
      });
      const ordinary = shadowResources(source, review, heads, [current]);
      expect(proposals).toEqual(ordinary.proposals);
      expect(holds).toEqual(ordinary.conflicts);
      expect(holds).toEqual([{ key: current.subject, reason: "issue-drift" }]);
      return candidates;
    }
    expect(historical()).toHaveLength(1);
    expect(historical({ version: 2 })).toEqual([]);
    expect(historical({ earlier: "2020-02-01T12:00:00Z" })).toEqual([]);
    expect(historical({ current: "2020-02-01T12:00:00Z" })).toEqual([]);
    expect(historical({ change: t => { t.meta = { security: [{ code: "R" }] }; } })).toEqual([]);
    expect(historical({ change: t => { t.extension[1].valueReference.reference = "Group/other"; } })).toEqual([]);
    expect(historical({ change: t => { t.extension.push(fieldExtension({ key: "workgroup", type: "text" }, "Other")); } })).toEqual([]);
  }
});

test("a transfer requires an independently valid old and new route and remains outside ordinary proposals", () => {
  const f = fixture(false);
  const before = f.row;
  const after = plan.issue({ key: before.key, project: "FHIR", work_group: ["pc"],
    updated_at: "2020-02-03T12:00:00.000Z" }, before.jiraId);
  function run(reviewTransfers: boolean, prior = before, current = after) {
    const heads = f.heads().map(h => h.key !== prior.subject ? h : {
      ...h, version: 1, body: h.body.replace('"versionId":"3"', '"versionId":"1"'),
    });
    const found: string[] = [];
    stageResources(source, review, () => heads, [current], {
      earlier: { reviewTransfers, rows: new Map([[prior.subject, prior]]), candidate(r, a, b) {
        expect(a).toEqual(before);
        expect(b).toEqual(after);
        expect(r.body).not.toContain(COMMUNITY.responsibleUnit);
        found.push(r.key);
      } },
      hold() {},
      propose(r) { expect(r.key).not.toBe(before.subject); },
    });
    return found;
  }
  expect(run(false)).toEqual([]);
  expect(run(true)).toEqual([before.subject]);
  expect(run(true, { ...before, jiraId: "100000" })).toEqual([]);
  expect(run(true, { ...before, values: ["pc"] })).toEqual([]);
  expect(run(true, before, { ...after, responsibility: undefined })).toEqual([]);
});

function closedReview(code = "director", label = "HL7 Director", change?: (task: any) => void, version = 1) {
  const { heads, task } = fixture(false);
  const row = plan.issue({ key: "FHIR-1", project: "FHIR", updated_at: updated, work_group: [code] }, "123");
  task.status = "completed";
  task.businessStatus = { coding: [{ system: CS_STATE, code: "published" }] };
  task.statusReason = { coding: [{ system: CS_RESOLUTION, code: "persuasive" }] };
  task.executionPeriod = { end: updated };
  task.extension.push(fieldExtension({ key: "workgroup", type: "choice" }, label));
  change?.(task);
  const input = heads();
  const old = input.find(h => h.key === row.subject)!;
  old.version = version;
  old.body = old.body.replace('"versionId":"3"', '"versionId":"' + version + '"');
  const decision = {
    key: row.key, code, jiraId: "123", updated, headSHA256: createHash("sha256").update(old.body).digest("hex"),
  };
  const historyOnly = { reviewer: "Reviewer", reason: "Historical option without a current route", issues: [decision] };
  const run = () => shadowResources(source, { ...review, historyOnly }, input, [row]);
  return { row, old, input, historyOnly, decision, run };
}

test("reviewed closed issues retain their old placement in history without granting current authority", () => {
  for (const [code, label] of [["director", "HL7 Director"], ["mnm", "Modeling & Methodology"]]) {
    const { run, old, row, input } = closedReview(code, label);
    const baseline = shadowResources(source, review, input, [row]);
    expect(baseline.conflicts).toEqual([{ key: row.subject, reason: "source-" + row.status }]);
    const result = run();
    expect(result.conflicts).toEqual([]);
    const issue = result.proposals.at(-1)!;
    expect(issue.before).toEqual(result.inputs.find(i => i.key === row.subject)!);
    expect(issue.removed).toEqual([
      ref(EXT.issueSpace, "Group/jira-other"),
      fieldExtension({ key: "workgroup", type: "choice" }, label),
    ]);
    const prior = JSON.parse(old.body);
    expect(JSON.parse(issue.body)).toEqual({
      ...prior, extension: prior.extension.filter((e: any) => !issue.removed!.some(r => JSON.stringify(r) === JSON.stringify(e))),
    });
    expect(issue.body).toContain(decimal);
    expect(result).toEqual(run());
  }
});

test("a signed-off head alone cannot archive open work, incomplete publication or ambiguous dispositions", () => {
  for (const change of [
    (t: any) => { t.status = "in-progress"; },
    (t: any) => { delete t.executionPeriod; },
    (t: any) => { t.businessStatus.coding[0].code = "applied"; },
    (t: any) => { t.businessStatus.coding[0].code = "duplicate"; },
    (t: any) => { t.businessStatus.coding[0].system = "https://example.org"; },
    (t: any) => { t.statusReason.coding.push(t.statusReason.coding[0]); },
    (t: any) => { delete t.statusReason; },
  ]) {
    expect(closedReview("director", "HL7 Director", change).run().conflicts[0].reason).toBe("history-review");
  }
  expect(closedReview("director", "HL7 Director", undefined, 2).run().conflicts[0].reason).toBe("history-review");
  expect(closedReview("director", "Other").run().conflicts[0].reason).toBe("workgroup-drift");
  expect(closedReview("director", "HL7 Director", t => {
    t.status = "cancelled";
    t.businessStatus.coding[0].code = "duplicate";
    t.statusReason.coding[0].code = "duplicate";
  }).run().conflicts).toEqual([]);
});

test("historical routing requires the exact reviewed issue, head, source ID, revision and code", () => {
  for (const change of [{ headSHA256: "a".repeat(64) }, { jiraId: "456" }, { updated: imported }, { code: "mnm" }]) {
    const { decision, run } = closedReview();
    Object.assign(decision, change);
    expect(run().conflicts[0].reason).toBe("history-review");
  }
  const { historyOnly, decision, run } = closedReview();
  decision.key = "FHIR-2";
  expect(run().conflicts[0].reason).toBe("source-title");
  historyOnly.issues.push({ ...decision });
  expect(run).toThrow("conflicting historical issue");
  expect(closedReview("pc", "Patient Care").run).toThrow("conflicting historical issue");
});

test("a mixed-case wiki source keeps its exact URL and its normalized Stoke key", () => {
  const wiki = "https://confluence.hl7.org/display/Pc";
  const mixed = inventory([], [{ key: "Pc", name: "Patient Care" }]);
  const policy = { ...review, version: mixed.version, units: [{ ...units[0], home: "Pc" }] };
  const f = fixture();
  const run = () => shadowResources(mixed, policy, f.heads(), [f.row]);
  expect(run().conflicts[0].reason).toBe("home-drift");
  f.group.extension[0].valueUrl = wiki;
  expect(run().conflicts[0].reason).toBe("home-drift");
  f.group.extension[1] = importSourceExt({ url: wiki, imported, title: "Patient Care", note: "Confluence space" });
  expect(run().conflicts).toEqual([]);
  f.group.identifier[0].value = "Pc";
  expect(run().conflicts[0].reason).toBe("home-drift");
});

test("source-reviewed exceptions retain the exact resolution, status and version without changing normal workflow", () => {
  const final = {
    state: "duplicate", version: 2, resolution: null, reviewer: "Reviewer", reason: "Deferred link",
    rawSHA256: "a".repeat(64), docSHA256: "b".repeat(64),
  };
  const { decision, run, old } = closedReview("director", "HL7 Director", t => {
    t.status = "cancelled";
    t.businessStatus.coding[0].code = "duplicate";
    delete t.statusReason;
  }, 2);
  expect(run().conflicts[0].reason).toBe("history-review");
  Object.assign(decision, { finalStatus: final });
  const proposed = run().proposals.at(-1)!;
  expect(proposed.before?.version).toBe(2);
  expect(proposed.before?.sha256).toBe(createHash("sha256").update(old.body).digest("hex"));
  expect(JSON.parse(proposed.body).statusReason).toBeUndefined();
  for (const change of [{ resolution: "duplicate" }, { version: 1 }]) {
    Object.assign(decision, { finalStatus: { ...final, ...change } });
    expect(run().conflicts[0].reason).toBe("history-review");
  }
  for (const change of [{ reviewer: "" }, { state: "applied" }, { state: "published" }, { version: 3 },
      { resolution: "unknown" }, { rawSHA256: "" }, { docSHA256: null }]) {
    Object.assign(decision, { finalStatus: { ...final, ...change } });
    expect(run).toThrow("Invalid final status review");
  }
  for (const [state, status, ok] of [["published", "completed", true], ["duplicate", "completed", false],
      ["published", "in-progress", false], ["applied", "completed", false]] as const) {
    const trial = closedReview("director", "HL7 Director", t => {
      t.status = status;
      t.businessStatus.coding[0].code = state;
      t.statusReason.coding[0].code = "considered-no-action-required";
    });
    Object.assign(trial.decision, { finalStatus: { ...final, version: 1, state: "published",
      resolution: "considered-no-action-required" } });
    expect(!trial.run().conflicts.length).toBe(ok);
  }
});

test("a witnessed non-final route is specific to one title or legacy issue and never changes the assignee or disposition", () => {
  for (const legacy of [false, true]) {
    const code = legacy ? "cbcc" : "director";
    const label = legacy ? "Community-Based Care and Privacy" : "HL7 Director";
    const state = legacy ? "applied" : "triaged";
    const { input, old, decision, row } = closedReview(code, label, t => {
      t.businessStatus.coding[0].code = state;
      if (legacy) t.extension[1].valueReference.reference = "Group/cf-cbcp";
      else {
        t.status = "accepted";
        delete t.statusReason;
        delete t.executionPeriod;
      }
    });
    const spaces = [{ key: "PC", name: "Patient Care" }];
    if (legacy) {
      spaces.push({ key: "CBCP", name: label });
      const { group } = fixture();
      const url = jira.replace("jira.", "confluence.") + "/display/CBCP";
      group.id = "cf-cbcp";
      group.name = label;
      group.identifier[0].value = "CBCP";
      group.extension = [{ url: EXT.projectSource, valueUrl: url },
        importSourceExt({ url, imported, title: label, note: "Confluence space" })];
      input.push(head(group));
    }
    const inventoryNow = inventory([], spaces);
    const route: IssueRoute = { ...decision, version: 1, unit: units[0].id, unitSHA256: reviewHash(units[0]),
      state, resolution: legacy ? "persuasive" : null, rawSHA256: "b".repeat(64), docSHA256: "c".repeat(64),
      reviewer: "Reviewer", reason: "Approved transfer", decisionReference: "Fixture authorization 7" };
    const reviewed = { ...review, version: inventoryNow.version, issueRoutes: [route] };
    const run = (change = {}) => shadowResources(inventoryNow, { ...reviewed, issueRoutes: [{ ...route, ...change }] }, input, [row]);
    expect(prepareUnits(inventoryNow, reviewed).issue(
      { key: "FHIR-2", project: "FHIR", work_group: [code], updated_at: updated }, "124"
    ).responsibility).toBeUndefined();
    const result = run();
    expect(result.conflicts).toEqual([]);
    const issue = result.proposals.find(p => p.key === old.key)!;
    expect(issue.before).toMatchObject({ version: 1, sha256: decision.headSHA256 });
    const prior = JSON.parse(old.body);
    const extension = prior.extension.filter((e: any) => !issue.removed!.some(r => JSON.stringify(r) === JSON.stringify(e)));
    extension.push(ref(COMMUNITY.responsibleUnit, "Organization/unit-pc"));
    expect(JSON.parse(issue.body)).toEqual({ ...prior, extension });
    expect(result).toEqual(run());
    for (const stale of [{ jiraId: "456" }, { updated: imported }, { code: "mnm" },
      { state: "waiting-for-input" }, { resolution: "duplicate" }, { headSHA256: "a".repeat(64) }])
      expect(run(stale).conflicts).toEqual([{ key: row.subject, reason: "route-review" }]);
    expect(() => run({ version: 2 })).toThrow("issue route");
    expect(() => run({ decisionReference: "" })).toThrow("issue route");
    old.scope = "restricted";
    expect(() => run()).toThrow("public heads");
    old.scope = "public";
    old.version = 2;
    old.body = old.body.replace('"versionId":"1"', '"versionId":"2"');
    expect(run({ headSHA256: createHash("sha256").update(old.body).digest("hex") }).conflicts[0].reason).toBe("route-review");
  }
});
