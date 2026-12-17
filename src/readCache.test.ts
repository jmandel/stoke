import { describe, expect, test } from "bun:test";
import { hasContinuation, affects, cacheWrites, depsOf, readCache, type Cached, type CacheWrite, type Dep } from "./readCache";
import { EXT, addInvolved } from "./model";

const ok = (body: string): Cached => ({ status: 200, headers: [["content-type", "application/fhir+json"]], body });
/** A loader that counts calls and answers with the current "server" value. */
function server(initial: string) {
  let value = initial, calls = 0;
  return { load: async () => { calls++; return ok(value); }, set: (v: string) => { value = v; }, get calls() { return calls; } };
}
const T = (type: string): Dep[] => [{ type }];
const deps = (p: string) => depsOf(p)!;
/** Does this write affect the answer for this path? */
const hit = (path: string, w: CacheWrite) => deps(path).some((d) => affects(d, w));

const SPACE = "https://stoke.exe.xyz/fhir/sid/project-key";
const FIELD = "https://stoke.exe.xyz/fhir/field/workgroup";
const task = (group: string, extra: any = {}) => ({ resourceType: "Task", status: "requested", extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tr-x" } }, { url: EXT.issueSpace, valueReference: { reference: `Group/g-${group.toLowerCase()}` } }, { url: EXT.issueField, extension: [{ url: "key", valueCode: "workgroup" }, { url: "index", valueCoding: { system: FIELD, code: group.toLowerCase() } }] }], ...extra });

describe("read cache: what an answer depends on", () => {
  test("shapes", () => {
    expect(depsOf("Task/abc")).toEqual([{ type: "Task", id: "abc" }]);
    expect(depsOf("Task/abc/_history?_count=50")).toEqual([{ type: "Task", id: "abc" }]);
    expect(depsOf("Task/_history?_since=2026-01-01")).toEqual([{ type: "Task" }]);
    expect(depsOf("Task?_sort=-_lastUpdated&_count=12")).toEqual([{ type: "Task" }]); // nothing narrows it
    expect(depsOf("Communication?recipient=Practitioner/u&_include=Communication:part-of")).toEqual(["*"]);
    expect(depsOf("Task?subject:Group.name=x")).toEqual(["*"]);
    expect(depsOf("Task?_filter=owner.family%20eq%20smith")).toEqual(["*"]);
    expect(depsOf("Task?_filter=_has:Communication:part-of:sender%20re%20Practitioner/p")).toEqual(["*"]);
    expect(depsOf("Task?_revinclude:iterate=Task:part-of")).toEqual(["*"]);
    expect(depsOf("Patient?_has:Observation:patient:code=1234")).toEqual(["*"]);
    expect(depsOf("?_getpages=abc&_getpagesoffset=200")).toEqual(["*"]);
    expect(depsOf("_history?_since=2026-01-01")).toEqual(["*"]);
    expect(depsOf("ValueSet/x/$expand")).toEqual(["*"]);
    expect(depsOf("metadata")).toContainEqual({ type: "SearchParameter" });
    // Not cached: Subscriptions (some held in memory, owner-specific operations), images and operations at the base.
    expect(depsOf("Subscription?status=active")).toBeUndefined();
    expect(depsOf("Subscription/abc")).toBeUndefined();
    expect(depsOf("$process-message")).toBeUndefined();
    expect(depsOf("Binary/abc")).toBeUndefined();
  });

  test("one resource: only writes of it", () => {
    expect(hit("Task/a", { type: "Task", id: "a", after: task("SIA") })).toBe(true);
    expect(hit("Task/a", { type: "Task", id: "b", after: task("SIA") })).toBe(false);
    expect(hit("Task/a", { type: "Communication", id: "a" })).toBe(false);
    expect(hit("Task/a", { type: "Task", unknownBefore: true })).toBe(true); // seen only by type
  });

  test("a space's issue list: writes of issues in that space, judged before and after", () => {
    const sia = "Task?space=Group/g-sia&_count=1000";
    expect(hit(sia, { type: "Task", id: "1", after: task("SIA") })).toBe(true); // created there
    expect(hit(sia, { type: "Task", id: "1", after: task("IPS") })).toBe(false); // elsewhere
    expect(hit(sia, { type: "Task", id: "1", before: task("SIA"), after: task("IPS") })).toBe(true); // moved out
    expect(hit(sia, { type: "Task", id: "1", before: task("SIA") })).toBe(true); // deleted
    expect(hit(sia, { type: "Task", id: "1", before: task("IPS"), unknownBefore: true, after: task("IPS") })).toBe(true); // before not known
    expect(hit(`Task?field=${encodeURIComponent(FIELD + "|sia")}`, { type: "Task", id: "1", after: task("SIA") })).toBe(true);
    expect(hit("Task?tracker=Basic/tr-y", { type: "Task", id: "1", after: task("SIA") })).toBe(false);
    expect(hit(`Task?field=${encodeURIComponent("https://other|sia")}`, { type: "Task", id: "1", after: task("SIA") })).toBe(false);
    expect(hit("Task?space=Group/g-sia,Group/g-ips", { type: "Task", id: "1", after: task("IPS") })).toBe(true);
    expect(hit("Task?space=Group/g-sia", { type: "Communication", id: "1", after: {} })).toBe(false);
  });

  test("filters it can't judge are left out: alone they match everything, beside known ones the known ones decide", () => {
    const w: CacheWrite = { type: "Task", id: "1", after: task("IPS") };
    expect(hit("Task?space:not=Group/g-sia", w)).toBe(true);
    expect(hit("Task?summary:contains=x", w)).toBe(true);
    expect(hit("Task?_text=token", w)).toBe(true);
    expect(hit("Task?owner=u1", w)).toBe(true); // not a Type/id reference
    // An issue in IPS can't be in a search for SIA issues, whatever else it asks.
    expect(hit("Task?space=Group/g-sia&_text=token", w)).toBe(false);
    expect(hit("Task?space=Group/g-sia&_lastUpdated=gt2026", w)).toBe(false);
    expect(hit("Task?space=Group/g-ips&_text=token", w)).toBe(true);
    // Site search of pages: a draft's save (preliminary) does not touch it; a published page's does.
    const draft = { resourceType: "Composition", status: "preliminary", subject: { reference: "Group/a" } };
    expect(hit("Composition?_text=kickoff&status=final,amended&_count=5&_sort=-_lastUpdated", { type: "Composition", id: "p-draft", before: draft, after: draft })).toBe(false);
    expect(hit("Composition?_text=kickoff&status=final,amended&_count=5&_sort=-_lastUpdated", { type: "Composition", id: "p", after: { ...draft, status: "final" } })).toBe(true);
  });

  test("every filter must hold: a draft save does not touch the published-pages list", () => {
    const home = encodeURIComponent("https://stoke.exe.xyz/fhir/CodeSystem/wiki|home");
    const list = `Composition?subject=Group/a,Group/b&category=${home}&status=final,amended&_count=200`;
    const cat = [{ coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/wiki", code: "home" }] }];
    const draft = { resourceType: "Composition", status: "preliminary", subject: { reference: "Group/a" }, category: cat };
    expect(hit(list, { type: "Composition", id: "p-draft", before: draft, after: draft })).toBe(false);
    const page = { ...draft, status: "final" };
    expect(hit(list, { type: "Composition", id: "p", before: page, after: page })).toBe(true);
    expect(hit(list, { type: "Composition", id: "p", after: { ...page, subject: { reference: "Group/c" } } })).toBe(false);
    expect(hit(list, { type: "Composition", id: "p", after: { ...page, category: [] } })).toBe(false);
  });

  test("references compare as Type/id: versioned and absolute ones count", () => {
    expect(hit("Provenance?target=Task/a&_count=500", { type: "Provenance", id: "p", after: { target: [{ reference: "Task/a/_history/7" }] } })).toBe(true);
    expect(hit("Provenance?target=Task/a", { type: "Provenance", id: "p", after: { target: [{ reference: "Task/b/_history/7" }] } })).toBe(false);
    expect(hit("Communication?part-of=Task/a&_sort=sent", { type: "Communication", id: "c", after: { partOf: [{ reference: "https://x/fhir/Task/a" }] } })).toBe(true);
    // Repeated parameters: both must hold.
    expect(hit("Provenance?target=Task/a&target=Task/b", { type: "Provenance", id: "p", after: { target: [{ reference: "Task/a" }] } })).toBe(false);
    expect(hit("Provenance?target=Task/a&target=Task/b", { type: "Provenance", id: "p", after: { target: [{ reference: "Task/a" }, { reference: "Task/b" }] } })).toBe(true);
  });

  test("issue links, sprints, sign-ups, forms, spaces, _id", () => {
    const link = (to: string) => ({ extension: [{ url: "https://stoke.exe.xyz/fhir/StructureDefinition/link", extension: [{ url: "type", valueCode: "blocks" }, { url: "target", valueReference: { reference: to } }] }] });
    expect(hit("Task?link-target=Task/a&_count=200", { type: "Task", id: "x", after: task("SIA", link("Task/a")) })).toBe(true);
    expect(hit("Task?link-target=Task/a&_count=200", { type: "Task", id: "x", after: task("SIA", link("Task/b")) })).toBe(false);
    const sprints = `Basic?code=${encodeURIComponent("https://stoke.exe.xyz/fhir/CodeSystem/kind|sprint")}&subject=Group/g&_count=200`;
    const sprint = { code: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/kind", code: "sprint" }] }, subject: { reference: "Group/g" } };
    expect(hit(sprints, { type: "Basic", id: "s", after: sprint })).toBe(true);
    expect(hit(sprints, { type: "Basic", id: "s", after: { ...sprint, subject: { reference: "Group/h" } } })).toBe(false);
    expect(hit(sprints, { type: "Basic", id: "f", after: { ...sprint, code: { coding: [{ system: "https://stoke.exe.xyz/fhir/CodeSystem/kind", code: "filter" }] } } })).toBe(false);
    const q = "https://stoke.exe.xyz/fhir/Questionnaire/ips";
    expect(hit(`QuestionnaireResponse?questionnaire=${encodeURIComponent(q)}&status=completed,amended&_summary=count`, { type: "QuestionnaireResponse", id: "r", after: { questionnaire: `${q}|2`, status: "completed" } })).toBe(true);
    expect(hit(`QuestionnaireResponse?questionnaire=${encodeURIComponent(q)}&status=completed,amended`, { type: "QuestionnaireResponse", id: "r", after: { questionnaire: `${q}|2`, status: "in-progress" } })).toBe(false);
    expect(hit(`Questionnaire?url=${encodeURIComponent(q)}&_count=50`, { type: "Questionnaire", id: "x", after: { url: q } })).toBe(true);
    expect(hit(`Questionnaire?url=${encodeURIComponent(q)}&_count=50`, { type: "Questionnaire", id: "x", after: { url: q + "x" } })).toBe(false);
    const spaces = `Group?identifier=${encodeURIComponent(SPACE + "|")}&_count=100`;
    expect(hit(spaces, { type: "Group", id: "g", after: { identifier: [{ system: SPACE, value: "SIA" }] } })).toBe(true);
    expect(hit(spaces, { type: "Group", id: "g", after: { identifier: [{ system: "https://other", value: "SIA" }] } })).toBe(false);
    expect(hit("Composition?_id=p-draft", { type: "Composition", id: "p-draft", after: {} })).toBe(true);
    expect(hit("Composition?_id=p-draft", { type: "Composition", id: "q-draft", after: {} })).toBe(false);
    expect(hit("Composition?_id=p-draft", { type: "Composition", unknownBefore: true })).toBe(true);
  });
});

describe("read cache", () => {
  test("never reuse expiring paging links, including the initial compressed Bundle", async () => {
    const cache = readCache();
    for (const query of ["_cursor=opaque", "_getpages=opaque"]) {
      const body = JSON.stringify({ resourceType:"Bundle", link:[{relation:"next", url:"/fhir/Task?" + query}] });
      for (const value of [ok(body), { ...ok(""), gz: Bun.gzipSync(body), transient: hasContinuation(body) }]) {
        const load = async () => value;
        expect((await cache.get("Task", T("Task"), load)).how).toBe("miss");
        expect((await cache.get("Task", T("Task"), load)).how).toBe("miss");
        expect(cache.peek("Task")).toBeUndefined();
      }
    }
    const load = async () => ok('{"resourceType":"Bundle","entry":[]}');
    await cache.get("Task", T("Task"), load);
    expect((await cache.get("Task", T("Task"), load)).how).toBe("hit");
  });

  test("a hit until a write that may change it; then the next read sees the write (read-your-writes)", async () => {
    const c = readCache();
    const s = server("v1");
    const k = "Task?space=Group/g-sia&_count=1000";
    expect((await c.get(k, deps(k), s.load)).how).toBe("miss");
    expect((await c.get(k, deps(k), s.load)).how).toBe("hit");
    s.set("v2");
    c.wroteResources([{ type: "Communication", id: "c", after: { partOf: [{ reference: "Task/a" }] } }]); // another type
    c.wroteResources([{ type: "Task", id: "b", after: task("IPS") }]); // another space
    expect((await c.get(k, deps(k), s.load)).value.body).toBe("v1");
    c.wroteResources([{ type: "Task", id: "a", before: task("SIA"), after: task("SIA", { status: "completed" }) }]);
    const r = await c.get(k, deps(k), s.load);
    expect(r.how).toBe("miss");
    expect(r.value.body).toBe("v2");
    expect(s.calls).toBe(2);
  });

  test("a write seen only by type (backstop, token records) drops everything of the type", async () => {
    const c = readCache();
    const s = server("x");
    await c.get("t", deps("Task/a"), s.load);
    await c.get("l", deps("Task?space=Group/g-sia"), s.load);
    await c.get("b", deps("Basic?subject=Group/g"), s.load);
    c.wrote(["Task"]);
    expect((await c.get("t", deps("Task/a"), s.load)).how).toBe("miss");
    expect((await c.get("l", deps("Task?space=Group/g-sia"), s.load)).how).toBe("miss");
    expect((await c.get("b", deps("Basic?subject=Group/g"), s.load)).how).toBe("hit");
  });

  test("an answer that may draw on any type is invalidated by any write", async () => {
    const c = readCache();
    const s = server("a");
    await c.get("inc", ["*"], s.load);
    expect((await c.get("inc", ["*"], s.load)).how).toBe("hit");
    c.wrote(["Basic"]);
    expect((await c.get("inc", ["*"], s.load)).how).toBe("miss");
  });

  test("identical requests in flight share one upstream request", async () => {
    const c = readCache();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const load = async () => { calls++; await gate; return ok("x"); };
    const all = [c.get("k", T("Task"), load), c.get("k", T("Task"), load), c.get("k", T("Task"), load)];
    release();
    const rs = await Promise.all(all);
    expect(calls).toBe(1);
    expect(rs.map((r) => r.how).sort()).toEqual(["coalesced", "coalesced", "miss"]);
  });

  test("a write while a read is in flight: later readers don't join it, and its answer is not kept", async () => {
    const c = readCache();
    const k = "Task?space=Group/g-sia";
    let value = "old";
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const slow = async () => { const v = value; await gate; return ok(v); }; // read before the write landed
    const first = c.get(k, deps(k), slow);
    value = "new";
    c.wroteResources([{ type: "Task", id: "a", after: task("SIA") }]);
    const second = c.get(k, deps(k), async () => ok(value));
    expect((await second).value.body).toBe("new");
    release();
    expect((await first).value.body).toBe("old"); // that reader asked before the write
    expect((await c.get(k, deps(k), async () => ok(value))).value.body).toBe("new");
  });

  test("a write that can't change a read in flight neither stops others joining it nor its answer being kept", async () => {
    const c = readCache();
    const k = "Task?space=Group/g-sia";
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const load = async () => { calls++; await gate; return ok("x"); };
    const first = c.get(k, deps(k), load);
    c.wroteResources([{ type: "Task", id: "b", after: task("IPS") }]);
    const second = c.get(k, deps(k), load);
    release();
    expect([(await first).how, (await second).how]).toEqual(["miss", "coalesced"]);
    expect((await c.get(k, deps(k), load)).how).toBe("hit");
    expect(calls).toBe(1);
  });

  test("a read in flight that a write affects, with other reads and writes around it", async () => {
    const c = readCache();
    const a = "Task?space=Group/g-sia", b = "Task?space=Group/g-ips";
    const gates: (() => void)[] = [];
    const slow = (v: string) => () => new Promise<Cached>((r) => gates.push(() => r(ok(v))));
    const pa = c.get(a, deps(a), slow("a-old"));
    const pb = c.get(b, deps(b), slow("b"));
    c.wroteResources([{ type: "Task", id: "1", after: task("IPS") }]); // touches b only
    c.wroteResources([{ type: "Basic", id: "2", after: {} }]);
    gates.forEach((g) => g());
    await Promise.all([pa, pb]);
    expect((await c.get(a, deps(a), async () => ok("a-new"))).how).toBe("hit"); // kept
    expect((await c.get(b, deps(b), async () => ok("b-new"))).value.body).toBe("b-new"); // not kept
  });

  test("warming: a hot answer a write drops is fetched again at once (fresh), a cold one is not", async () => {
    const c = readCache();
    const k = "Task?space=Group/g-sia";
    const s = server("v1");
    await c.get(k, deps(k), s.load);
    for (let i = 0; i < 3; i++) expect((await c.get(k, deps(k), s.load)).how).toBe("hit");
    const cold = "Task?space=Group/g-sia&_count=5";
    const sc = server("c1");
    await c.get(cold, deps(cold), sc.load);
    s.set("v2"); sc.set("c2");
    c.wroteResources([{ type: "Task", id: "a", after: task("SIA") }]);
    await Bun.sleep(5); // the warm-up runs on the next tick
    expect(s.calls).toBe(2); // fetched again without anyone asking
    expect(sc.calls).toBe(1); // read once: not warmed
    const r = await c.get(k, deps(k), s.load);
    expect([r.how, r.value.body]).toEqual(["hit", "v2"]);
    expect(c.stats().warmed).toBe(1);
    // It stays hot: the next write warms it again.
    s.set("v3");
    c.wroteResources([{ type: "Task", id: "b", after: task("SIA") }]);
    await Bun.sleep(5);
    expect((await c.get(k, deps(k), s.load)).value.body).toBe("v3");
    expect(s.calls).toBe(3);
  });

  test("put: an answer known to be current is kept, until a write that may change it", async () => {
    const c = readCache();
    c.put("d", deps("Composition/p-draft"), ok("v7"));
    expect((await c.get("d", deps("Composition/p-draft"), async () => ok("from HAPI"))).value.body).toBe("v7");
    c.wroteResources([{ type: "Composition", id: "p-draft", after: {} }]);
    expect((await c.get("d", deps("Composition/p-draft"), async () => ok("v8"))).value.body).toBe("v8");
  });

  test("bounded: least recently used answers go first; big answers and errors are not kept", async () => {
    const c = readCache({ maxBytes: 5000, maxEntryBytes: 3000 });
    const body = "x".repeat(1000); // ~2.2 kB counted
    await c.get("a", T("Task"), async () => ok(body));
    await c.get("b", T("Task"), async () => ok(body));
    await c.get("a", T("Task"), async () => ok(body)); // a is now the most recent
    await c.get("c", T("Task"), async () => ok(body)); // over 5000: b goes
    expect((await c.get("a", T("Task"), async () => ok(body))).how).toBe("hit");
    expect((await c.get("b", T("Task"), async () => ok(body))).how).toBe("miss");
    expect(c.stats().bytes).toBeLessThanOrEqual(5000);
    await c.get("big", T("Task"), async () => ok("y".repeat(2000)));
    expect((await c.get("big", T("Task"), async () => ok("y"))).how).toBe("miss");
    await c.get("err", T("Task"), async () => ({ ...ok("{}"), status: 404 }));
    expect((await c.get("err", T("Task"), async () => ok("{}"))).how).toBe("miss");
  });

  test("a TTL is the safety net for writes nobody reported; no-store bypasses", async () => {
    const c = readCache({ ttlMs: 30 });
    const s = server("1");
    await c.get("k", T("Task"), s.load);
    await Bun.sleep(40);
    expect((await c.get("k", T("Task"), s.load)).how).toBe("miss");
    expect((await c.get("k", T("Task"), s.load, true)).how).toBe("bypass");
    expect(c.stats().hits + c.stats().misses).toBe(2);
  });
});

describe("read cache: refresh ahead", () => {
  test("a hot answer near the end of its lifetime is fetched again in the background; readers keep getting answers at once", async () => {
    const c = readCache({ ttlMs: 60_300 }); // refresh-ahead starts 60 s before expiry: here after 300 ms
    const s = server("v1");
    await c.get("k", T("Task"), s.load);
    await Bun.sleep(350);
    for (let i = 0; i < 2; i++) expect((await c.get("k", T("Task"), s.load)).value.body).toBe("v1");
    s.set("v2");
    expect((await c.get("k", T("Task"), s.load)).value.body).toBe("v1"); // the third hit: answered at once, re-fetch starts
    await Bun.sleep(10);
    expect(s.calls).toBe(2); // one background re-fetch, on the third hit
    const r = await c.get("k", T("Task"), s.load);
    expect(r.how).toBe("hit");
    expect(r.value.body).toBe("v2");
    expect(c.stats().refreshed).toBe(1);
  });
  test("a write while the re-fetch is out keeps the answer out (it may be stale)", async () => {
    const c = readCache({ ttlMs: 60_300 });
    let release!: () => void, calls = 0;
    const load = async () => { calls++; if (calls === 2) await new Promise<void>((r) => { release = r; }); return ok(`v${calls}`); };
    await c.get("k", T("Task"), load);
    await Bun.sleep(350);
    for (let i = 0; i < 3; i++) await c.get("k", T("Task"), load);
    c.wrote(["Task"]);
    release(); await Bun.sleep(10);
    // Not the re-fetch's answer (v2, read before the write); the write's own warm-up fetches v3.
    await Bun.sleep(10);
    expect((await c.get("k", T("Task"), load)).value.body).not.toBe("v2");
    expect(c.stats().refreshed).toBe(0);
  });
  test("a cold answer just expires", async () => {
    const c = readCache({ ttlMs: 60_300 });
    const s = server("v1");
    await c.get("k", T("Task"), s.load);
    await Bun.sleep(350);
    await c.get("k", T("Task"), s.load);
    await Bun.sleep(10);
    expect(s.calls).toBe(1);
  });
});

describe("read cache: counts change only by membership", () => {
  const ST = "https://stoke.exe.xyz/fhir/CodeSystem/workflow-state";
  const task = (state: string, extra: any = {}) => ({ resourceType: "Task", id: "t1", status: "in-progress", businessStatus: { coding: [{ system: ST, code: state }] }, extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } }], ...extra });
  const count = depsOf(`Task?tracker=Basic/tracker-fhir&business-status=${encodeURIComponent(`${ST}|triaged`)}&_summary=count`)!;
  const list = depsOf(`Task?tracker=Basic/tracker-fhir&business-status=${encodeURIComponent(`${ST}|triaged`)}&_count=50`)!;
  const hit = (deps: Dep[], w: CacheWrite) => deps.some((d) => affects(d, w));
  test("an edit that keeps the issue in the state leaves the count, not the list", () => {
    const w = { type: "Task", id: "t1", before: task("triaged"), after: task("triaged", { owner: { reference: "Practitioner/p1" } }) };
    expect(hit(count, w)).toBe(false);
    expect(hit(list, w)).toBe(true);
  });
  test("entering or leaving the state, a create and a delete change the count", () => {
    expect(hit(count, { type: "Task", id: "t1", before: task("submitted"), after: task("triaged") })).toBe(true);
    expect(hit(count, { type: "Task", id: "t1", before: task("triaged"), after: task("applied") })).toBe(true);
    expect(hit(count, { type: "Task", id: "t1", after: task("triaged") })).toBe(true);
    expect(hit(count, { type: "Task", id: "t1", before: task("triaged") })).toBe(true);
    expect(hit(count, { type: "Task", id: "t1", unknownBefore: true, after: task("triaged") })).toBe(true);
    expect(hit(count, { type: "Task", id: "t1", before: task("submitted"), after: task("applied") })).toBe(false);
  });
  test("a count with a filter the cache can't judge changes on any matching write", () => {
    const fuzzy = depsOf(`Task?tracker=Basic/tracker-fhir&_text=bundle&_summary=count`)!;
    expect(hit(fuzzy, { type: "Task", id: "t1", before: task("triaged"), after: task("triaged") })).toBe(true);
  });
  test("status:not is judged as none of its values", () => {
    const open = depsOf(`Task?tracker=Basic/tracker-fhir&status:not=completed,cancelled&_summary=count`)!;
    expect(hit(open, { type: "Task", id: "t1", before: task("triaged"), after: task("triaged", { owner: { reference: "Practitioner/p2" } }) })).toBe(false);
    expect(hit(open, { type: "Task", id: "t1", before: task("triaged"), after: task("applied", { status: "completed" }) })).toBe(true);
  });
});

describe("membership inference boundaries", () => {
  const task = { status: "requested", priority: "routine", owner: { reference: "Practitioner/p1" },
    code: { coding: [{system:"sys",code:"task"}] }, extension:[{url:EXT.involved,valueReference:{reference:"Practitioner/p2"}}] };
  const edit = { type:"Task",id:"t",before:task,after:{...task,description:"edited"} };
  test("unsupported, ambiguous or partially judged filters still invalidate counts", () => {
    for (const filter of ["status:not:extra=closed","status:not=sys|requested","status:not=completed,","code:not=sys|task",
      "code=sys|task|other","_text=a?b","_summary=data","owner:missing=true","_filter=priority%20eq%20routine","constructor=x"]) {
      expect(hit("Task?priority=routine&"+filter+"&_summary=count",edit)).toBe(true);
    }
    expect(hit("Task?status=requested&_summary=count",{type:"Task",id:"t"})).toBe(true);
    // Canonical URLs may be matched without judging version. Keep the broad invalidation.
    expect(hit("QuestionnaireResponse?questionnaire=urn:form|2&_summary=count",{type:"QuestionnaireResponse",
      before:{questionnaire:"urn:form|1"},after:{questionnaire:"urn:form|2"}})).toBe(true);
  });
  test("membership follows the complete set of involvement references", () => {
    const path="Task?involves=Practitioner/p2&code=sys|task&_summary=count";
    expect(hit(path,edit)).toBe(false);
    expect(hit(path,{...edit,after:{...task,extension:[]}})).toBe(true);
    expect(hit(path,{...edit,after:{...task,owner:{reference:"Practitioner/p2"},extension:[]}})).toBe(false);
    expect(hit(path,{...edit,after:{...task,code:{coding:[{system:"other",code:"task"}]}}})).toBe(true);
  });
});

test("a comment's conditional Task update keeps status totals and changes participant totals", async () => {
  const cache = readCache({ warm: false });
  const current = task("FHIR", { id: "t1", meta: { versionId: "3" } });
  const { meta, ...rest } = current;
  addInvolved(rest, ["p1"]);
  addInvolved(rest, ["p2"]);
  const paths = ["Task?status=requested&_summary=count", "Task?involves=Practitioner/p2&_summary=count",
    "Task?status=requested&_count=20", "Task?space=Group/g-other&_count=20"];
  for (const path of paths) cache.put(path, deps(path), ok("cached"));
  const tx = { entry: [
    { request: {method:"POST",url:"Communication"}, resource: {resourceType:"Communication"} },
    { request: {method:"PUT",url:"Task/t1",ifMatch:'W/"3"'}, resource: rest },
  ] };
  const res = { entry: [{response:{location:"Communication/c1/_history/1"}},{response:{location:"Task/t1/_history/4"}}] };
  const changes = cacheWrites(tx,res,[{type:"Task",id:"t1",current}]);
  cache.wroteResources(changes);
  expect(paths.map(path=>!!cache.peek(path))).toEqual([true,false,false,true]);
  const unknown = cacheWrites(tx,res,[]);
  cache.wroteResources(unknown);
  expect(cache.stats().entries).toBe(0);
});
