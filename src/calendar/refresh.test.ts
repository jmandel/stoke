import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { reconcile, verifyProof } from "../../scripts/calendar-refresh";
import { fromAppointment } from "./model";
import { appointment, prepare } from "../../scripts/import-calls";
import { catalog } from "./store";
const owner = { id: "1", name: "Example", lists: ["Planning"] };
const row = {
  id: 7,
  group_id: 1,
  group_name: owner.name,
  listserv: "Planning",
  title: "Weekly call",
  start_et: "2026-04-07T10:00",
  minutes: 60,
  status: "",
};
const entry = appointment(row, owner);
const prior = { ...entry, meta: { versionId: "1" } };
const oldSeed = { ...prior, extension: entry.extension.slice(0, -1) };
const future = appointment(
  { ...row, start_et: "2026-04-07T11:00", minutes: 30, status: "CANCEL" },
  owner
);
const hosts = catalog([owner], []);
const oldHosts = { ...hosts, meta: { versionId: "5" } };
const never = async () => {
  throw Error("Unexpected history request");
};

test("proof rejects changed ids, changed data and stale collection", () => {
  const sha = (v: unknown) =>
    createHash("sha256").update(JSON.stringify(v)).digest("hex");
  const proof = { idHash: sha([7]), sha256: sha([Object.values(row)]) };
  verifyProof([row], [7], proof);
  expect(() =>
    verifyProof([row], [7], { ...proof, seriesHash: sha([]) }, [{ ids: [7] }])
  ).toThrow("stale");
  expect(() => verifyProof([row], [8], proof)).toThrow("stale");
  expect(() => verifyProof([{ ...row, title: "Changed" }], [7], proof)).toThrow(
    "stale"
  );
  expect(() => verifyProof([row], [7])).toThrow("stale");
});
test("preflight refuses lost anonymous proof and withdrawn historical metadata", async () => {
  for (const rows of [
    [],
    [appointment({ ...row, title: "New public name" }, owner)],
  ]) {
    const p = await reconcile(rows, hosts, [prior], oldHosts, never);
    expect(p.resetRequired).toBe(true);
  }
  const removed = await reconcile(
    [entry],
    catalog([], []),
    [prior],
    oldHosts,
    never
  );
  expect(removed.resetRequired).toBe(true);
});
test("reschedules and cancellation update only seeded records and use versions", async () => {
  for (const initial of [prior, oldSeed]) {
    const p = await reconcile([future], hosts, [initial], oldHosts, never);
    expect(p.resetRequired).toBe(false);
    expect(p.pending).toEqual([future]);
    expect(p.versions.get(entry.id)).toBe("1");
    expect(p.catalogChanged).toBe(false);
    const again = await reconcile(
      [future],
      hosts,
      [{ ...future, meta: { versionId: "2" } }],
      oldHosts,
      never
    );
    expect(again.stats.unchanged).toBe(1);
  }
});
test("preserve local work but check originating public text on local edits", async () => {
  for (const before of [oldSeed, prior]) {
    const edited = {
      ...before,
      description: "Local change",
      meta: { versionId: "2" },
    };
    const history = async (path: string) => {
      expect(path).toBe("Appointment/hl7-call-7/_history/1");
      return before;
    };
    const p = await reconcile([future], hosts, [edited], oldHosts, history);
    expect(p.stats.keptLocal).toBe(1);
    expect(p.pending).toHaveLength(0);
    const q = await reconcile(
      [appointment({ ...row, title: "Removed previous name" }, owner)],
      hosts,
      [edited],
      oldHosts,
      history
    );
    expect(q.resetRequired).toBe(true);
  }
});
test("fresh import leaves other appointments alone", async () => {
  const p = await reconcile([entry], hosts, [{ id: "call-123" }], null, never);
  expect(p.catalogChanged).toBe(true);
  expect(p.pending).toEqual([entry]);
  expect(p.stats.added).toBe(1);
});
test("verified sequences bind the rule to a stable source ID, never array order", async () => {
  const second = { ...row, id: 3, start_et: "2026-04-14T10:00" };
  const load = (ids: number[]) =>
    prepare([second, row], new Set([3, 7]), new Map(), new Map(), {}, [
      { ids, frequency: "weekly", until: "2026-04-14" },
    ]);
  const result = load([7, 3]);
  const [later, first, template] = result.resources.map((r) =>
    fromAppointment(r, "")
  );
  expect(template).toMatchObject({
    id: "hl7-series-7",
    isTemplate: true,
    cancelled: false,
    rule: { frequency: "weekly", until: "2026-04-14" },
  });
  expect(template?.source).toBeUndefined();
  expect(template?.series).toBeUndefined();
  expect(template?.recurrenceId).toBeUndefined();
  expect(first?.rule).toBeUndefined();
  expect(later?.rule).toBeUndefined();
  expect(first).toMatchObject({
    series: "hl7-series-7",
    recurrenceId: 1,
    id: entry.id,
  });
  expect(later).toMatchObject({
    series: "hl7-series-7",
    id: "hl7-call-3",
    recurrenceId: 2,
  });
  expect(() => load([7, 7])).toThrow("ambiguous");
  expect(() => load([3, 5])).toThrow("Unverified");
  const plan = await reconcile(
    result.resources,
    hosts,
    [oldSeed],
    oldHosts,
    never
  );
  expect(plan.stats.updated).toBe(1);
  expect(plan.versions.get(entry.id)).toBe("1");
  expect(plan.stats.added).toBe(2);
  expect(plan.resetRequired).toBe(false);
  const persisted = result.resources.map((r) => ({
    ...r,
    meta: { versionId: "3" },
  }));
  const repeated = await reconcile(
    result.resources,
    hosts,
    persisted,
    oldHosts,
    never
  );
  expect(repeated.stats.unchanged).toBe(3);
  expect(repeated.pending).toHaveLength(0);
  expect(
    (
      await reconcile(
        result.resources.slice(0, 2),
        hosts,
        persisted,
        oldHosts,
        never
      )
    ).resetRequired
  ).toBe(true);
});
test("a cancelled first occurrence retains a proposed, active template", () => {
  const first = { ...row, status: "CANCEL" };
  const next = { ...row, id: 8, start_et: "2026-04-14T10:00" };
  const records = prepare(
    [first, next],
    new Set([7, 8]),
    new Map(),
    new Map(),
    {},
    [{ ids: [7, 8], frequency: "weekly", until: "2026-04-14" }]
  ).resources;
  expect(records.map((r) => r.status)).toEqual([
    "cancelled",
    "proposed",
    "booked",
  ]);
  expect(records[1].identifier).toBeUndefined();
  expect(records[1].start).toBeUndefined();
  expect(records[1].requestedPeriod[0].start).toBe(records[0].start);
});
