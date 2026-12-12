import { afterAll, expect, test } from "bun:test";
import { sweepBinaries } from "./sweep";

// A stand-in FHIR server with what the sweeper asks: Binary and type searches (with
// _lastUpdated=ge… as HAPI does it), Provenance search, the delete transaction and $expunge.
const old = "2026-01-01T00:00:00Z";
const state = {
  binaries: [] as string[],
  resources: [] as { type: string; text: string; lastUpdated: string }[],
  deleted: [] as string[],
  failRecheck: false,
};
const bundle = (entry: any[]) => Response.json({ resourceType: "Bundle", type: "searchset", entry });
const fake = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const type = url.pathname.slice(1);
    if (req.method === "POST" && url.pathname === "/") {
      const tx = await req.json();
      for (const e of tx.entry) if (e.request.url.startsWith("Binary/")) state.deleted.push(e.request.url.slice(7));
      return Response.json({ resourceType: "Bundle", type: "transaction-response", entry: [] });
    }
    if (req.method === "POST" && url.pathname.endsWith("/$expunge")) return Response.json({ resourceType: "Parameters" });
    if (type === "Binary") return bundle(state.binaries.map((id) => ({ resource: { resourceType: "Binary", id, meta: { lastUpdated: old } } })));
    if (type === "Provenance") return bundle([]);
    const since = url.searchParams.get("_lastUpdated")?.replace(/^ge/, "");
    if (since && state.failRecheck) return new Response("boom", { status: 500 });
    return bundle(state.resources.filter((r) => r.type === type && (!since || r.lastUpdated >= since)).map((r, i) => ({ resource: { resourceType: type, id: `r${i}`, meta: { lastUpdated: r.lastUpdated }, text: r.text } })));
  },
});
afterAll(() => fake.stop(true));
const upstream = `http://localhost:${fake.port}`;
const reset = () => { state.binaries = ["kept-1", "race-1", "gone-1"]; state.resources = [{ type: "Task", text: "see /fhir/Binary/kept-1", lastUpdated: old }]; state.deleted = []; state.failRecheck = false; };

test("an image that gains a reference between the scan and the delete is kept", async () => {
  reset();
  const logs: string[] = [];
  const s = await sweepBinaries({
    upstream, minAgeMs: 0, log: (m) => logs.push(m),
    // A comment pasting the image is saved after the scan read every Communication.
    afterScan: async () => { state.resources.push({ type: "Communication", text: "![x](/fhir/Binary/race-1)", lastUpdated: new Date().toISOString() }); },
  });
  expect(s.deleted).toEqual(["gone-1"]);
  expect(s.kept.sort()).toEqual(["kept-1", "race-1"]);
  expect(state.deleted).toEqual(["gone-1"]);
  expect(logs.some((l) => /kept Binary\/race-1: referenced by a resource written during the sweep/.test(l))).toBe(true);
});

test("if the re-check before a delete fails, nothing is deleted", async () => {
  reset();
  state.failRecheck = true;
  const logs: string[] = [];
  const s = await sweepBinaries({ upstream, minAgeMs: 0, log: (m) => logs.push(m) });
  expect(s.deleted).toEqual([]);
  expect(state.deleted).toEqual([]);
  expect(logs.filter((l) => /re-check before deleting failed/.test(l)).length).toBe(2);
});

test("without a new reference, unreferenced images are deleted as before", async () => {
  reset();
  const s = await sweepBinaries({ upstream, minAgeMs: 0, log: () => {} });
  expect(s.deleted.sort()).toEqual(["gone-1", "race-1"]);
  expect(s.kept).toEqual(["kept-1"]);
});

test("an attachment linked through a DocumentReference survives the orphan sweep", async () => {
  reset();
  state.resources.push({ type: "DocumentReference", text: "/fhir/Binary/race-1", lastUpdated: old });
  const s = await sweepBinaries({ upstream, minAgeMs: 0, log: () => {} });
  expect(s.deleted).toEqual(["gone-1"]);
  expect(s.kept.sort()).toEqual(["kept-1", "race-1"]);
});
