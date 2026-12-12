import { afterAll, expect, test } from "bun:test";
import { backstop, type Found } from "./backstop";
import type { Actor } from "./bus";

// A fake HAPI: server-wide _history pages and Provenance searches, counting what is asked.
let history: any[] = [];
let provenance: any[] = [];
const asked: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const u = new URL(req.url);
    asked.push(u.pathname.replace(/^\/fhir\//, "") + u.search);
    if (u.pathname.endsWith("/_history")) return Response.json({ resourceType: "Bundle", type: "history", entry: history });
    if (u.pathname.endsWith("/Provenance")) {
      const want = new Set(decodeURIComponent(u.searchParams.get("target") ?? "").split(","));
      return Response.json({ resourceType: "Bundle", type: "searchset", entry: provenance.filter((p) => p.target.some((t: any) => want.has(t.reference))).map((resource) => ({ resource })) });
    }
    return new Response("not found", { status: 404 });
  },
});
afterAll(() => server.stop(true));
const base = `http://localhost:${server.port}/fhir`;

const prov = (id: string, who: string, targets: string[]) => ({
  resourceType: "Provenance", id, target: targets.map((reference) => ({ reference })),
  agent: [{ type: { coding: [{ code: "author" }] }, who: { reference: `Practitioner/${who}` } }],
});
const version = (type: string, id: string, v: string, resource?: any) => ({ request: { method: v === "1" ? "POST" : "PUT", url: `${type}/${id}/_history/${v}` }, resource: resource ?? { resourceType: type, id } });

test("a bulk write's actors come from the Provenance in the same history, not one search per version", async () => {
  const emitted: [Found, Actor][] = [];
  const b = backstop(base, async (f, a) => { emitted.push([f, a]); });
  const tasks = Array.from({ length: 120 }, (_, i) => version("Task", `jira-${i}`, "2"));
  const p = prov("p1", "jira-mirror", tasks.map((t) => t.request.url));
  history = [...tasks, version("Provenance", "p1", "1", p)];
  provenance = [p];
  asked.length = 0;
  await b.poll(); // first sighting: pending (the proxy may still be emitting)
  await b.poll(); // second: emitted
  expect(emitted.length).toBe(120);
  expect(emitted.every(([, a]) => a.practitioner === "jira-mirror")).toBe(true);
  expect(asked.filter((x) => x.startsWith("Provenance")).length).toBe(0);
});

test("versions whose Provenance is not in the window are looked up 50 a search", async () => {
  const emitted: [Found, Actor][] = [];
  const b = backstop(base, async (f, a) => { emitted.push([f, a]); });
  const tasks = Array.from({ length: 120 }, (_, i) => version("Communication", `c-${i}`, "1"));
  history = tasks;
  provenance = [prov("p2", "ana", tasks.slice(0, 60).map((t) => t.request.url)), prov("p3", "ben", tasks.slice(60).map((t) => t.request.url))];
  asked.length = 0;
  await b.poll();
  await b.poll();
  expect(emitted.length).toBe(120);
  expect(emitted.filter(([, a]) => a.practitioner === "ana").length).toBe(60);
  expect(emitted.filter(([, a]) => a.practitioner === "ben").length).toBe(60);
  expect(asked.filter((x) => x.startsWith("Provenance")).length).toBe(3);
});

test("a version the proxy emitted is not emitted again, and a delete is the server's", async () => {
  const emitted: [Found, Actor][] = [];
  const b = backstop(base, async (f, a) => { emitted.push([f, a]); });
  history = [version("Task", "mine", "3"), { request: { method: "DELETE", url: "Task/gone/_history/4" } }];
  provenance = [];
  b.mark("Task", "mine", "3");
  await b.poll();
  await b.poll();
  expect(emitted.map(([f]) => `${f.type}/${f.id}`)).toEqual(["Task/gone"]);
  expect(emitted[0][1]).toEqual({ method: "server" });
});

test("the read cache hears of every version the proxy did not write, once, at first sight (silent types too)", async () => {
  const heard: Found[][] = [];
  const b = backstop(base, async () => {}, (ws) => { heard.push(ws); });
  const p = prov("p9", "jira-mirror", ["Task/t1/_history/2"]);
  history = [version("Task", "t1", "2"), version("Provenance", "p9", "1", p), version("Task", "mine", "5")];
  b.mark("Task", "mine", "5");
  await b.poll();
  await b.poll();
  expect(heard.length).toBe(1);
  expect(heard[0].map((f) => `${f.type}/${f.id}/${f.version}`).sort()).toEqual(["Provenance/p9/1", "Task/t1/2"]);
  expect(heard[0].find((f) => f.type === "Task")?.resource).toEqual({ resourceType: "Task", id: "t1" });
});
