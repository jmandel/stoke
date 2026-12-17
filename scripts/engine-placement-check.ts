// The expected queues come from the pinned proposal, not the database or
// its search projection. Probe through the packaged HTTP application.
import assert from "node:assert/strict";
import { checkCommunityIssue, checkCommunitySpace } from "../src/engine/validation/community";
import { parseResource } from "../src/engine/wire";
import { SYS_ISSUE_KEY } from "../src/model";

type Row = { key: string; scope: string; version: number; body: string };
type Home = { key: string; hidden: boolean };
type Example = { key: string; tracker: string; ticket: string; version: number };

export function placementExpectations(rows: Iterable<Row>) {
  const units = new Map<string, boolean>(), homes = new Map<string, Home>();
  const issues = new Map<string, Set<string>>(), examples = new Map<string, Example>();
  const assigned = new Set<string>();
  for (const { key, scope, body, version } of rows) {
    if (!/^(Organization|Group|Task)\//.test(key)) continue;
    const value = parseResource(body);
    assert.equal(value.resourceType + "/" + value.id, key);
    if (value.resourceType === "Organization") {
      assert(!units.has(key), "Duplicate responsible unit");
      units.set(key, scope !== "public");
    } else if (value.resourceType === "Group") {
      const unit = checkCommunitySpace(value).homeUnit;
      assert(unit && !homes.has(unit), "Missing or duplicate home assignment");
      homes.set(unit, { key, hidden: scope !== "public" });
    } else {
      const { responsibleUnit: unit, tracker } = checkCommunityIssue(value);
      if (!unit) continue;
      assert(scope === "public" && !assigned.has(key), "Unexpected assignment");
      assigned.add(key);
      if (!issues.has(unit)) issues.set(unit, new Set());
      issues.get(unit)!.add(key);
      if (!examples.has(unit)) {
        const ticket = value.identifier.find((v:any) => v.system === SYS_ISSUE_KEY).value;
        examples.set(unit, { key, tracker, ticket, version });
      }
    }
  }
  assert(units.size && assigned.size && units.size === homes.size);
  for (const unit of units.keys()) assert(homes.has(unit), "Unit without an official home");
  for (const unit of issues.keys()) assert(units.get(unit) === false, "Invisible or missing responsible unit");
  return { units, homes, issues, examples, count: assigned.size };
}

export async function verifyServedPlacement(
  plan: ReturnType<typeof placementExpectations>, transport: string, canonical: string, pageSize = 500
) {
  let pages = 0, assignments = 0, hidden = 0, history = 0;
  async function read(path: string, status = 200) {
    // Map only this installation's own paging links back onto loopback.
    const url = new URL(path, canonical + "/");
    assert(url.href.startsWith(canonical + "/"), "Unexpected paging destination");
    const response = await fetch(transport + url.href.slice(canonical.length), {
      headers: { accept: "application/fhir+json" }, redirect: "error", signal: AbortSignal.timeout(30000)
    });
    assert.equal(response.status,status,"Unexpected placement response");
    return await response.json() as any;
  }
  const assigned = await read("Task?responsible-unit:missing=false&_summary=count");
  assert.equal(assigned.total,plan.count,"Unexpected assignment outside unit queues");
  for (const [unit, home] of plan.homes) {
    const privateUnit = plan.units.get(unit);
    const resource = await read(unit, privateUnit ? 404 : 200);
    if (!privateUnit) assert.equal("Organization/" + resource.id, unit);
    const groups = await read("Group?home-unit=" + unit + "&_total=accurate");
    assert.equal(groups.total, home.hidden ? 0 : 1);
    assert.deepEqual((groups.entry ?? []).map((e:any) => "Group/" + e.resource.id),home.hidden ? [] : [home.key]);
    if (home.hidden) {
      await read(home.key,404);
      await read(home.key + "/_history/1",404);
      hidden++;
    } else assert.equal(checkCommunitySpace(await read(home.key)).homeUnit,unit);
    const remaining = new Set(plan.issues.get(unit));
    let path = "Task?responsible-unit=" + unit + "&_elements=id&_sort=_id&_count=" + pageSize + "&_total=accurate";
    const total = remaining.size;
    do {
      const bundle = await read(path);
      assert.equal(bundle.resourceType,"Bundle");
      if (remaining.size === total) assert.equal(bundle.total,total);
      const before = remaining.size;
      for (const {resource:task} of bundle.entry ?? []) {
        assert(task.resourceType === "Task" && remaining.delete("Task/" + task.id), "Unexpected or repeated issue");
        assignments++;
      }
      path = bundle.link?.find((l:any) => l.relation === "next")?.url;
      assert(!path || remaining.size < before, "Empty continuation");
      pages++;
    } while (path);
    assert(!remaining.size, "Incomplete responsible group queue");
    const sample = plan.examples.get(unit);
    if (!sample) continue;
    const current = await read(sample.key);
    const assignment = checkCommunityIssue(current);
    assert.equal(assignment.responsibleUnit, unit);
    assert.equal(assignment.tracker, sample.tracker);
    assert.equal(current.meta.versionId,String(sample.version));
    const ticket = (r:any) => r.identifier.find((i:any) => i.system === SYS_ISSUE_KEY)?.value;
    assert.equal(ticket(current),sample.ticket);
    if (sample.version > 1) {
      const previous = await read(sample.key + "/_history/" + (sample.version - 1));
      assert.equal(previous.meta.versionId,String(sample.version - 1));
      assert.equal(ticket(previous),sample.ticket);
      history++;
    }
    const result = await read("Task?identifier=" + encodeURIComponent(SYS_ISSUE_KEY + "|" + sample.ticket));
    assert.deepEqual((result.entry ?? []).map((e:any) => "Task/" + e.resource.id),[sample.key]);
  }
  assert.equal(assignments,plan.count);
  return { homes:plan.homes.size, hidden, assignments, pages, history };
}
