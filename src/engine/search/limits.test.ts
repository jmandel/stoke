import { SQL } from "bun";
import { expect, test } from "bun:test";
import { atIngress } from "../../server/ingress";
import { maxSearchParameters, plan, type SearchError } from "../query";
import { Engine, initialize, seed } from "../store";
import { scheduleHistory, scheduleSearch } from "./admission";
import { ownerSlots } from "./cursors";

const status = (run: () => unknown) => {
  try {
    run();
  } catch (e) {
    return (e as SearchError).status;
  }
};

test("a search is refused before it can exceed the database's value limit", () => {
  const repeated = (n: number) => new URLSearchParams(Array.from({ length: n }, (_, i) => ["identifier", String(i)]));
  expect(status(() => plan("Task", repeated(20)))).toBeUndefined();
  const start = performance.now();
  expect(status(() => plan("Task", repeated(maxSearchParameters + 1)))).toBe(422);
  expect(status(() => plan("Task", repeated(20_000)))).toBe(422);
  // One comma-separated list has its own limit. Many allowed lists must not add up.
  const list = Array.from({ length: 100 }, (_, i) => i).join(",");
  const lists = (n: number) => new URLSearchParams(Array.from({ length: n }, () => ["identifier", list]));
  expect(status(() => plan("Task", lists(5)))).toBeUndefined();
  expect(status(() => plan("Task", lists(maxSearchParameters)))).toBe(422);
  expect(performance.now() - start).toBeLessThan(2000);
});

test("histories and scans ordered only by time wait their turn with other searches", async () => {
  const db = { options: { max: 2 } } as any;
  const signal = new AbortController().signal;
  const release = Promise.withResolvers<void>();
  const busy = scheduleSearch(db, "Task", new URLSearchParams("_sort=_id"), signal, () => release.promise);
  const started: string[] = [];
  const waiting: Promise<unknown>[] = [];
  const start = (name: string) => async () => void started.push(name);
  const search = (query: string) => waiting.push(scheduleSearch(db, "Task", new URLSearchParams(query), signal, start(query)));
  const history = (path: string, query = "") =>
    waiting.push(scheduleHistory(db, path, new URLSearchParams(query), signal, start(path + query)));
  for (const q of ["_lastUpdated=gt2020-01-01", "_lastUpdated:missing=false", "near=1|2|3", "code-value=a$b"]) search(q);
  history("_history");
  history("Task/_history", "_since=2020-01-01T00:00:00Z");
  await Bun.sleep(5);
  expect(started).toEqual([]);
  // Bounded reads must not wait behind them.
  search("status=requested");
  history("Task/a/_history");
  history("Task/_history", "_cursor=x");
  await Bun.sleep(5);
  expect(started).toEqual(["status=requested", "Task/a/_history", "Task/_history_cursor=x"]);
  release.resolve();
  await Promise.all([busy, ...waiting]);
  expect(started).toHaveLength(9);
});

const url = process.env.ENGINE_TEST_DB;
test.skipIf(!url)("one anonymous address cannot exhaust search or history continuations", async () => {
  const dsn = new URL(url!);
  dsn.pathname = "/limits_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  await admin.unsafe("create database " + dsn.pathname.slice(1));
  await admin.close();
  const db = new SQL(dsn.href, { max: 4 });
  try {
    await initialize(db);
    await seed(db, ["a", "b", "c"].map(id => ({
      scope: "public", resource: { resourceType: "Task", id, status: "requested", intent: "order" },
    })));
    const base = "http://localhost/fhir";
    const engine = new Engine(db, base);
    const anonymous = { actor: "anonymous", epoch: "public", scopes: ["public"] };
    const signedIn = { actor: "Practitioner/p", epoch: "1", scopes: ["public"] };
    const get = (path: string, ip: string, access = anonymous) => {
      const req = new Request(path.startsWith("http") ? path : base + "/" + path, { headers: { "x-forwarded-for": ip } });
      return atIngress(req, () => ip, () => engine.handle(req, access));
    };
    const next = async (res: Response) => ((await res.json()) as any).link.find((l: any) => l.relation === "next").url as string;
    const search = "Task?_sort=-_lastUpdated&_count=1";
    const theirs = await next(await get(search, "198.51.100.2"));
    const reader = await next(await get("Task/_history?_count=1", "198.51.100.1", signedIn));
    const first = await next(await get(search, "198.51.100.1"));
    // Far fewer than the pool holds, so check the share directly.
    for (let i = 0; i < ownerSlots; i++) {
      const res = await get(i % 2 ? "Task/_history?_count=1" : search, "198.51.100.1");
      expect(res.status).toBe(200);
      await res.body?.cancel();
    }
    expect((await get(first, "198.51.100.1")).status).toBe(410);
    expect((await get(theirs, "198.51.100.2")).status).toBe(200);
    expect((await get(reader, "198.51.100.1", signedIn)).status).toBe(200);

    const form = (body: string) => engine.handle(new Request(base + "/Task/_search", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
    }), anonymous);
    const ids = Array.from({ length: 20_000 }, (_, i) => i);
    expect((await form(ids.map(i => "identifier=" + i).join("&"))).status).toBe(422);
    const list = ids.slice(0, 100).join(",");
    expect((await form(Array(500).fill("identifier=" + list).join("&"))).status).toBe(422);
    expect((await form("_id=a,b&status=requested")).status).toBe(200);
  } finally {
    await db.close();
  }
}, 60_000);
