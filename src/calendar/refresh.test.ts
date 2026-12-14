import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { reconcile, verifyProof } from "../../scripts/calendar-refresh";
import { appointment } from "../../scripts/import-calls";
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
