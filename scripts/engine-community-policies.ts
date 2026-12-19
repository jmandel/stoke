// Offline policy coverage. No imported person ever receives a grant. Use one
// converted issue per actual tracker/unit pair and synthetic chairs in PG16.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { basicToTracker } from "../src/model";
import { type Review } from "../src/port/communityOrganizations";
import { authorizeDecision, decisionPolicy, verifiedChair } from "../src/community/authority";
import { FHIR_FEEDBACK_ACTIONS as decisions } from "../src/workflow/hl7";
import { withRuntimeRoles } from "../src/engine/roles/fixture";
import { seed } from "../src/engine/store";
import { parseResource } from "../src/engine/wire";
import { checkCommunityIssue } from "../src/engine/validation/community";
import { reconciledSnapshot } from "./engine-community-snapshot";
import { provisionDecisions } from "./engine-decision-provision";

const [run, pin] = process.argv.slice(2);
assert(run && pin && new URL(process.env.ENGINE_TEST_DB!).hostname === "127.0.0.1");
const { replay, plan } = await reconciledSnapshot(run, pin);
function pinned(file: string, expected: string) {
  const bytes = readFileSync(file);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), expected);
  return JSON.parse(bytes.toString());
}
const packet = pinned(join(replay.issues, "summary.json"), replay.receipt.conversionPin);
const review: Review = pinned(join(run, "../../inputs/units/review.json"), packet.packet["review.json"]);
const boards = new Map<string, any>();
const samples = new Map<string, Map<string, any>>();
let assigned = 0;
for (const { key, resource, prior } of plan.rows()) {
  if (key.startsWith("Basic/tracker-")) boards.set(key, resource);
  if (!prior || !key.startsWith("Task/")) continue;
  const { tracker, responsibleUnit } = checkCommunityIssue(resource);
  if (!responsibleUnit) continue;
  assigned++;
  if (!samples.has(tracker)) samples.set(tracker, new Map());
  const group = samples.get(tracker)!;
  if (!group.has(responsibleUnit)) group.set(responsibleUnit, resource);
}
assert.equal(assigned, plan.totals.assigned);
const expected = new Map<string, Set<string>>();
for (const unit of review.units) for (const { tracker } of unit.routes) {
  const keys = [...boards].filter(([, board]) => basicToTracker(board).key === tracker);
  assert.equal(keys.length, 1);
  const key = keys[0][0];
  assert.equal(basicToTracker(boards.get(key)).workflow, "workflow-fhir-feedback");
  if (!expected.has(key)) expected.set(key, new Set());
  expected.get(key)!.add("Organization/" + unit.id);
}
assert(expected.size && assigned);
assert.deepEqual(new Map([...samples].map(([t, group]) => [t, new Set(group.keys())])), expected);
const units = [...new Set([...expected.values()].flatMap(set => [...set]))];
const actor = (id: string) => "Practitioner/synthetic-chair-" + units.indexOf(id);
const now = new Date("2026-06-01T00:00:00Z");
let checks = 0;
await withRuntimeRoles(async (owner, _reader, workflow) => {
  const records = [...samples].flatMap(([tracker, group]) => [boards.get(tracker), ...group.values()]);
  for (const unit of units) {
    assert(!plan.restrictedUnits.has(unit));
    records.push(plan.units.get(unit), { resourceType: "Practitioner", id: actor(unit).split("/")[1], active: true });
  }
  await seed(owner, [
    ...records.map(resource => ({ scope: "public", resource })),
    ...units.map((unit, i) => ({ scope: "authority", resource: verifiedChair({
      id: "synthetic-role-" + i, practitioner: actor(unit), unit, start: "2026-01-01", end: "2026-12-31",
    }) })),
  ]);
  for (const [index, mode] of (["assigned-unit", "any-eligible-chair"] as const).entries()) {
    const entry = [...expected].flatMap(([tracker, routes], i) => decisions.map(action => {
      const id = "check-" + i + "-" + action;
      return {
        request: { method: "PUT", url: "Basic/" + id, ...(index ? { ifMatch: 'W/"1"' } : { ifNoneMatch: "*" }) },
        resource: decisionPolicy({ id, action, tracker, eligible: [...routes], mode }),
      };
    }));
    await provisionDecisions(owner, actor(units[0]), JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }), false);
    await workflow.begin("isolation level repeatable read read only", async tx => {
      for (const [tracker, group] of samples) for (const [source, issue] of group) {
        const [stored] = await tx`select body from revision where key=${"Task/" + issue.id} and version=1`;
        const task = parseResource(stored.body);
        const other = [...group.keys()].find(k => k !== source);
        const outside = units.find(k => !group.has(k));
        for (const action of decisions) for (const chair of [source, other, outside]) {
          if (!chair) continue;
          const allowed = source === chair || (mode === "any-eligible-chair" && expected.get(tracker)!.has(chair));
          const result = authorizeDecision(tx, actor(chair), task, action, now, false);
          if (allowed) await result;
          else await assert.rejects(result, { status: 403, message: "Decision unavailable" });
          checks++;
        }
      }
    });
    console.log({ mode, policyCount: entry.length, cumulativeChecks: checks });
  }
});
console.log({ assigned, units: units.length, samples: [...samples].map(([key,g]) => [key,g.size]) });
