import { expect, test } from "bun:test";
import { workflowServer } from "./server";
import { FHIR_FEEDBACK } from "./hl7";
import { CS_STATE, EXT, fieldSetToBasic, trackerToBasic, workflowToBasic } from "../model";

// Search Bundles deliberately omit next links. The migration must use all
// offset pages and verify the result against an independent count.
function fixture(count: number, problem?: "truncate" | "wrong" | "no-count" | "stale") {
  const wf = { ...FHIR_FEEDBACK.workflow, source: undefined, transitions: [] };
  const old = workflowToBasic(wf);
  old.meta.versionId = "11";
  const workflow = workflowToBasic({ ...wf, states: wf.states.filter((s) => s.code !== "triaged") });
  if (problem === "stale") workflow.meta.versionId = "9";
  const fs = fieldSetToBasic(FHIR_FEEDBACK.fieldSet);
  const track = (id: string, uses: boolean) =>
    trackerToBasic({ id, key: id, name: id, counter: 0, workflow: uses ? wf.id : "other", fieldSet: fs.id });
  const trackers = [...Array.from({ length: 500 }, (_, i) => track("other" + i, false)), track("target", true)];
  const pages: number[] = [];
  const transactions: any[][] = [];
  const api = workflowServer({
    read: async (path) => {
      if (path === "Basic/" + wf.id) return old;
      const [type, params] = path.split("?");
      const q = new URLSearchParams(params);
      const offset = Number(q.get("_offset")),
        size = Number(q.get("_count"));
      const total = type === "Basic" ? trackers.length : count;
      if (q.get("_summary") === "count")
        return type === "Task" && problem === "no-count" ? undefined : { resourceType: "Bundle", total };
      if (type === "Task") {
        expect(q.get("tracker")).toBe("Basic/target");
        pages.push(offset);
      }
      const chunk =
        type === "Basic"
          ? trackers.slice(offset, offset + size)
          : Array.from(
              { length: problem === "truncate" && offset >= 500 ? 0 : Math.min(size, total - offset) },
              (_, i) => ({
                resourceType: "Task",
                id: "i-" + (i + offset),
                meta: { versionId: "4" },
                businessStatus: { coding: [{ system: CS_STATE, code: problem === "wrong" ? "applied" : "triaged" }] },
                extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/target" } }],
              }),
            );
      return { resourceType: "Bundle", entry: chunk.map((resource) => ({ resource })) };
    },
    readCached: async () => fs,
    practitionerName: async () => "Tester",
    isAdmin: async (who) => who === "test",
    deny: (status, msg) => new Error(status + " " + msg),
    send: async (writes) => {
      transactions.push(writes);
      return new Response();
    },
  });
  return {
    pages,
    transactions,
    run: (map = true) =>
      api.updateWorkflow(
        wf.id,
        { workflow, map: map ? [{ from: "triaged", to: "submitted" }] : [] },
        { practitioner: "test" },
      ),
  };
}
test("a tracker beyond the first page moves all its issues in a single guarded transaction", async () => {
  const f = fixture(1501);
  await f.run();
  expect(f.pages).toEqual([0, 500, 1000, 1500]);
  expect(f.transactions).toHaveLength(1);
  const writes = f.transactions[0];
  expect(writes).toHaveLength(1502);
  expect(writes[0].ifMatch).toBe('W/"11"');
  expect(
    writes.slice(1).every((w) => w.ifMatch === 'W/"4"' && w.resource.businessStatus.coding[0].code === "submitted"),
  ).toBe(true);
});
test("oversized or unmapped migrations fail before fetching issue bodies", async () => {
  for (const [count, map] of [
    [2001, true],
    [1200, false],
  ] as const) {
    const f = fixture(count);
    await expect(f.run(map)).rejects.toThrow(String(count));
    expect(f.pages).toHaveLength(0);
    expect(f.transactions).toHaveLength(0);
  }
});
test("stale definitions, missing counts, changed states and incomplete pages never reach send", async () => {
  for (const problem of ["stale", "no-count", "wrong", "truncate"] as const) {
    const f = fixture(1001, problem);
    await expect(f.run()).rejects.toThrow(/409|503/);
    expect(f.transactions).toHaveLength(0);
  }
});
