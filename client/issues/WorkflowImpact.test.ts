import { test, expect } from "bun:test";
import { CS_STATE, joinTracker, type Tracker } from "../../src/model";
import { FHIR_FEEDBACK } from "../../src/workflow/hl7";
import { compile } from "./query";
import { loadImpact, previewRemoval } from "./WorkflowImpact.model";

const wf = FHIR_FEEDBACK.workflow;
const tracker = (key: string, id = wf.id): Tracker =>
  joinTracker(
    {
      id: "tracker-" + key.toLowerCase(),
      key,
      name: key,
      workflow: id,
      fieldSet: FHIR_FEEDBACK.fieldSet.id,
      counter: 0,
    },
    wf,
    FHIR_FEEDBACK.fieldSet,
  );
const trackers = [tracker("SECOND"), tracker("OTHER", "other"), tracker("FHIR")];

function fixture(overrides: Record<string, number | undefined> = {}) {
  const counts: Record<string, number | undefined> = {
    "fhir:triaged": 1998,
    "fhir:submitted": 1,
    "second:triaged": 2,
    "fhir:total": 1999,
    "second:total": 2,
    ...overrides,
  };
  const paths: string[] = [];
  const read = async (path: string) => {
    const q = new URLSearchParams(path.split("?")[1]);
    const key = q.get("tracker")!.slice("Basic/tracker-".length);
    const state = q.get("business-status")?.split("|").at(-1) ?? "total";
    expect(q.get("_summary")).toBe("count");
    expect(key).not.toBe("other");
    paths.push(path);
    const id = key + ":" + state;
    return { resourceType: "Bundle", type: "searchset", total: id in counts ? counts[id] : 0 };
  };
  return { paths, run: (signal = new AbortController().signal) => loadImpact(wf, trackers, read, signal) };
}

test("impact enumerates each tracker using the workflow, counts every state, links to the exact issue query", async () => {
  const f = fixture();
  const impact = await f.run();
  expect(f.paths).toHaveLength((wf.states.length + 1) * 2);
  expect(impact.total).toBe(2001);
  expect(impact.trackers).toEqual(["FHIR", "SECOND"]);
  for (const row of impact.rows)
    for (const count of row.counts) {
      expect(count.url).toBeDefined();
      const q = new URL(count.url!, "https://example.invalid").searchParams.get("q")!;
      const compiled = compile(q, { trackers, me: "", users: new Map(), spaces: [] });
      const params = new URLSearchParams(compiled.query.split("?")[1]);
      expect(params.get("business-status")).toBe(CS_STATE + "|" + row.code);
      expect(params.get("tracker")).toBe("Basic/tracker-" + count.tracker.toLowerCase());
    }
});

test("two thousand is allowed, unused states need no map, transitions count once", async () => {
  const impact = await fixture().run();
  const first = previewRemoval(impact, new Set(["triaged", "duplicate"]));
  expect(first).toMatchObject({ moves: 2000, mappings: 1, overLimit: false, all: false });
  const second = previewRemoval(impact, new Set(["triaged", "submitted"]));
  expect(second).toMatchObject({ moves: 2001, mappings: 2, overLimit: true });
  expect(second.transitions.filter((t) => t.code === "triage")).toHaveLength(1);
  expect(previewRemoval(impact, new Set(wf.states.map((s) => s.code))).all).toBe(true);
});

test("missing counts, inconsistent totals and abandoned reads fail closed", async () => {
  await expect(fixture({ "fhir:triaged": undefined }).run()).rejects.toThrow(/unavailable/);
  await expect(fixture({ "second:total": 0 }).run()).rejects.toThrow(/do not add up/);
  const f = fixture();
  await expect(f.run(AbortSignal.abort())).rejects.toThrow();
  expect(f.paths).toHaveLength(0);
});
