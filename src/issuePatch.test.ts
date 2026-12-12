// bun test src/issuePatch.test.ts
import { describe, expect, test } from "bun:test";
import { issueToTask, joinTracker, taskToIssue, type Issue, type Tracker } from "./model";
import { BASIC } from "./workflow/templates";
import { applyEdit, bulkPatch, changedFields, fieldPatch, seenValue, setChanges, setOps, touchOps, unlinkPatch } from "./issuePatch";
import { PatchConflict, applyFhirPathPatch, applyJsonPatch, fhirPathPatch, prune } from "./patch";

const NOW = "2026-12-11T10:00:00.000Z";
const TR: Tracker = joinTracker({ id: "tr-sia", key: "SIA", name: "SIA", counter: 1, workflow: BASIC.workflow.id, fieldSet: "fs" }, BASIC.workflow,
  { id: "fs", key: "fs", name: "Fields", fields: [{ key: "workgroup", name: "Work Group", type: "choice", multiple: false }] });
function stored(over: Partial<Issue> = {}) {
  const i: Issue = {
    id: "t1", key: "SIA-1", tracker: "tr-sia", space: "g-sia", summary: "Fix it", description: "Base text", type: "task", status: "todo", done: false, priority: "urgent", fields: {},
    labels: ["a", "b"], links: [{ type: "blocks", target: "t2" }], rank: 3, sprint: "s1", created: "2026-01-01T00:00:00Z", updated: "2026-01-01T00:00:00Z", ...over,
  };
  const t = issueToTask(i, TR);
  t.meta = { versionId: "4" };
  return t;
}
const seen = (t: any) => taskToIssue(t);
/** What saving `patch` from `view` sends, applied to `server` (as the proxy would). */
function save(view: any, server: any, patch: Partial<Issue>) {
  const i = seen(view);
  const next = applyEdit(i, patch, "me", NOW, TR);
  const fields = changedFields(i, next);
  const sets = setChanges(i, next);
  let out = server;
  if (sets.addLabels.length || sets.removeLabels.length || sets.addLinks.length || sets.removeLinks.length || Object.keys(sets.fields ?? {}).length) out = prune(applyFhirPathPatch(out, fhirPathPatch([...setOps(sets, TR), ...touchOps(NOW)])));
  if (fields.length) out = prune(applyJsonPatch(out, fieldPatch(view, applyEdit(seen(view), patch, "me", NOW, TR), fields, NOW, TR)));
  return out;
}

describe("field patches", () => {
  test("a status change touches only status elements and tests them", () => {
    const t = stored();
    const i = seen(t);
    const ops = fieldPatch(t, applyEdit(i, { status: "done", resolution: "wontdo" }, "me", NOW, TR), ["status"], NOW, TR);
    const paths = new Set(ops.map((o) => o.path));
    expect([...paths].sort()).toEqual(["/businessStatus", "/executionPeriod", "/lastModified", "/status", "/statusReason"]);
    expect(ops.filter((o) => o.op === "test").map((o) => o.path).sort()).toEqual(["/businessStatus", "/executionPeriod", "/status"]);
    const r = taskToIssue(applyJsonPatch(t, ops));
    expect([r.status, r.done]).toEqual(["done", true]);
    expect(r.resolution).toBe("wontdo");
    expect(r.resolved).toBe(NOW);
  });
  test("each field round-trips", () => {
    const t = stored();
    const edits: Partial<Issue>[] = [
      { assignee: "u1" }, { priority: "stat" }, { type: "bug" }, { summary: "New" }, { description: "New text" }, { description: "" },
      { parent: "ep1" }, { due: "2027-01-02" }, { sprint: undefined }, { sprint: "s2" }, { points: 5 }, { rank: 1.5 }, { status: "inprogress" }, { space: "g-other" }, { fields: { workgroup: ["FHIR-I"] } },
    ];
    for (const e of edits) {
      const r = taskToIssue(save(t, t, e));
      for (const [k, v] of Object.entries(e)) expect([k, (r as any)[k] ?? (k === "description" ? "" : undefined)]).toEqual([k, v]);
      // Nothing else changed.
      const before = seen(t);
      for (const k of ["summary", "priority", "labels", "links", "rank", "sprint", "assignee", "type"] as const) if (!(k in e)) expect([k, r[k]]).toEqual([k, before[k]]);
    }
  });
  test("two people editing different fields both apply, in either order", () => {
    const base = stored();
    const a = save(base, base, { priority: "stat" });
    const ab = save(base, a, { points: 8 }); // B's view is the base; the server has A's edit
    const ba = save(base, save(base, base, { points: 8 }), { priority: "stat" });
    for (const r of [ab, ba].map(taskToIssue)) { expect(r.priority).toBe("stat"); expect(r.points).toBe(8); }
  });
  test("the same field is a conflict, naming the element", () => {
    const base = stored();
    const a = save(base, base, { priority: "stat" });
    let err: any;
    try { save(base, a, { priority: "routine" }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PatchConflict);
    expect(err.path).toBe("/priority");
  });
  test("a description edit tests the base text", () => {
    const base = stored();
    const a = save(base, base, { description: "Theirs" });
    expect(() => save(base, a, { description: "Mine" })).toThrow(PatchConflict);
  });
  test("an extension field guarded by index fails when positions shift (the app then re-reads and retries)", () => {
    const base = stored();
    const a = save(base, base, { sprint: undefined }); // removes the sprint extension, shifting the rank's position
    expect(() => save(base, a, { rank: 9 })).toThrow(PatchConflict);
    // …and re-read, the same intent applies cleanly.
    const fresh = taskToIssue(a);
    expect(seenValue("rank", fresh)).toBe(seenValue("rank", seen(base)));
    expect(taskToIssue(save(a, a, { rank: 9 })).rank).toBe(9);
  });
  test("label and link changes never conflict", () => {
    const base = stored();
    const a = save(base, base, { labels: ["a", "b", "c"] });
    const ab = save(base, a, { labels: ["b"] }); // B removed "a" from what they saw
    expect(taskToIssue(ab).labels.sort()).toEqual(["b", "c"]);
    const l = save(base, ab, { links: [{ type: "blocks", target: "t2" }, { type: "relates to", target: "Questionnaire/q1" }] });
    expect(taskToIssue(l).links).toEqual([{ type: "blocks", target: "t2" }, { type: "relates to", target: "Questionnaire/q1" }]);
    const l2 = save(base, l, { links: [] });
    expect(taskToIssue(l2).links).toEqual([{ type: "relates to", target: "Questionnaire/q1" }]);
  });
  test("adding a first extension to a Task without any", () => {
    const t = stored();
    delete t.extension;
    const r = taskToIssue(prune(applyJsonPatch(t, fieldPatch(t, { ...seen(t), points: 3 }, ["points"], NOW, TR))));
    expect(r.points).toBe(3);
  });
});

describe("bulk and unlink patches", () => {
  test("bulk overwrites without preconditions", () => {
    const base = stored({ assignee: "x" });
    const other = save(base, base, { assignee: "y", priority: "stat" });
    const i = seen(base);
    const next = applyEdit(i, { assignee: "me", labels: [...i.labels, "bulk"] }, "me", NOW, TR);
    const r = taskToIssue(prune(applyFhirPathPatch(other, bulkPatch(i, next, changedFields(i, next), NOW, TR))));
    expect(r.assignee).toBe("me");
    expect(r.priority).toBe("stat"); // untouched
    expect(r.labels).toContain("bulk");
    expect(r.updated).toBe(NOW);
  });
  test("bulk status, due and parent", () => {
    const base = stored();
    const i = seen(base);
    const next = applyEdit(i, { status: "done", due: "2027-03-01", parent: "ep" }, "me", NOW, TR);
    const r = taskToIssue(prune(applyFhirPathPatch(base, bulkPatch(i, next, changedFields(i, next), NOW, TR))));
    expect([r.status, r.done, r.resolution, r.due, r.parent]).toEqual(["done", true, "done", "2027-03-01", "ep"]);
  });
  test("unlink removes every link to the target", () => {
    const base = stored({ links: [{ type: "blocks", target: "t2" }, { type: "relates to", target: "t2" }, { type: "blocks", target: "t3" }] });
    const r = taskToIssue(prune(applyFhirPathPatch(base, unlinkPatch(seen(base), "t2", NOW))));
    expect(r.links).toEqual([{ type: "blocks", target: "t3" }]);
  });
});
