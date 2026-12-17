import { SQL } from "bun";
import assert from "node:assert/strict";
import { Engine, initialize, scopedRead, seed, type Access } from "../../src/engine/store";
import { plan } from "../../src/engine/query";
import { cursorBudget, cursorSlots } from "../../src/engine/search/cursors";
import { HitScanner, PackedHits, chunkSize } from "../../src/engine/search/hits";

const url = new URL(process.env.CONTINUATION_DB!);
assert(url.hostname === "127.0.0.1" && url.pathname === "/postgres" && url.port !== "5432");
const db = new SQL(url.href);
const packing = process.argv.includes("--packing");
const n = packing ? 2049 : 31397;
function fixture(i: number) {
  const word = i % 13 === 0 ? "terminology" : i % 5 === 2 ? "clinical" : "FHIR";
  const title = word + (i % 5 < 2 ? " minutes" : " meeting notes") + " " + i;
  const body =
    (i % 5 < 3 ? "minutes " : "") +
    "report " +
    title +
    " " +
    ("review resolution agenda discussion action item publication ballot group " + word + " ").repeat(16);
  return {
    scope: i % 11 ? "public" : "team-" + (i % 4),
    resource: {
      resourceType: "Composition",
      id: "cf-" + (500000000 + ((i * 16807) % 100000007)),
      title,
      date: new Date(Date.UTC(2026, 11, 16 - (i % 1800))).toISOString(),
      status: i % 61 === 0 ? "preliminary" : "final",
      type: { coding: [{ code: "wiki-page" }] },
      author: [{ display: "Author" }],
      subject: { reference: "Group/space-" + (i % 41) },
      ...(i % 53 === 0 ? { category: [{ coding: [{ code: "archived" }] }] } : {}),
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">' + body + "</div>" },
    },
  };
}
const sizes = [512, 1690, chunkSize - 1, chunkSize];
function packingFixture(i: number) {
  const row = fixture(i);
  row.resource.title = "minutes " + i;
  row.resource.status = "final";
  row.resource.date = new Date(Date.UTC(2026, 11, 16 - i)).toISOString();
  delete row.resource.category;
  // Keep the same imported key distribution and one visible restricted scope.
  row.scope = i % 11 ? "public" : "team-0";
  const terms = sizes
    .filter((size) => i < size)
    .map((size) => "set" + size)
    .join(" ");
  row.resource.text.div = '<div xmlns="http://www.w3.org/1999/xhtml">' + terms + "</div>";
  return row;
}
async function load() {
  const [{ fresh }] = await db`select to_regclass('public.resource') is null as fresh`;
  assert(fresh);
  await initialize(db);
  for (let i = 0; i < n; i += 1000) {
    await seed(
      db,
      Array.from({ length: Math.min(n - i, 1000) }, (_, k) => (packing ? packingFixture(i + k) : fixture(i + k))),
    );
    if (i % 5000 === 0) console.log("Seed", i, process.memoryUsage().rss >> 20);
  }
  await db.unsafe("analyze");
}

const prefix =
  "Composition?type=wiki-page&status=amended,final&category:not=archived&_sort=-date,_id&_elements=title,subject,date,category,status,author,attester,event&_total=none";
const query = (body: boolean, needle: string, count = 40, live = false) =>
  prefix +
  (body ? "&_stoke-excerpt=true&_text=" : "&title:contains=") +
  needle +
  "&_count=" +
  count +
  (live ? "&_offset=20&_maxresults=" + count : "");
const user = (i: number): Access => ({ actor: "reader-" + i, epoch: "0", scopes: ["public", "team-" + (i % 4)] });
const samples = new Map<string, number[]>();
const bounds = [10, 25, 50, 100, 250, 500, 1000, 2000, 4000, Infinity];
function add(name: string, ms: number) {
  const row = samples.get(name) ?? [];
  row.push(ms);
  samples.set(name, row);
}
function report() {
  for (const [name, row] of samples) {
    row.sort((a, b) => a - b);
    const q = (p: number) => Math.round(row[Math.ceil(p * row.length) - 1] * 10) / 10;
    console.log(
      JSON.stringify({
        name,
        n: row.length,
        p50: q(0.5),
        p95: q(0.95),
        max: q(1),
        bins: bounds.map((v, i) => row.filter((t) => t > (bounds[i - 1] ?? -1) && t <= v).length),
      }),
    );
  }
  samples.clear();
}
async function run() {
  const grants = Array.from({ length: 16 }, (_, i) => user(i));
  const engine = new Engine(db, "http://localhost/fhir");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (r) => engine.handle(r, grants[Number(r.headers.get("reader"))]),
  });
  async function read(i: number, path: string, metric: string, status = 200) {
    const url = new URL("/fhir/" + path, server.url);
    const start = performance.now();
    const res = await fetch(url, { headers: { reader: String(i) } });
    const json: any = await res.json();
    if (metric) add(metric, performance.now() - start);
    assert.equal(res.status, status, JSON.stringify(json.issue));
    const next = json.link?.find((l: any) => l.relation === "next")?.url;
    return { json, next: next ? "Composition" + new URL(next).search : "" };
  }
  try {
    for (const body of [false, true]) {
      const path = query(body, "minutes");
      await scopedRead(db, user(0), async (tx, _g, _s, _v, indexes) => {
        const p = plan("Composition", new URLSearchParams(path.split("?")[1]), undefined, true, indexes);
        const rows = await tx.unsafe("explain (analyze,buffers,timing off) " + p.sql, p.values);
        console.log(rows.map((r: any) => r["QUERY PLAN"]).join("\n"));
      });
    }
    for (const threads of [1, 4]) {
      const start = performance.now();
      await Promise.all(
        Array.from({ length: threads }, async (_, i) => {
          for (let k = 0; k < 6; k++) {
            const term = (k + i) % 3 === 2 ? "terminology" : "minutes";
            const metric = threads + " " + term + " ";
            const paths = [false, true];
            const open = async () => {
              const t = performance.now();
              const results = await Promise.all(
                paths.map((b) => read(i, query(b, term), metric + (b ? "body" : "title"))),
              );
              add(metric + "pair", performance.now() - t);
              return results;
            };
            const live = () => Promise.all(paths.map((b) => read(i, query(b, term, 21, true), metric + "offset")));
            const first = (i + k) % 2 ? undefined : await live();
            const results = await open();
            const offsets = first ?? (await live());
            for (let j = 0; j < 2; j++) {
              const ids = (r: any) => r.json.entry.map((e: any) => e.resource.id);
              let page = results[j];
              const expected = ids(offsets[j]);
              assert.deepEqual(ids(page).slice(20), expected.slice(0, 20));
              const seen = new Set(ids(page));
              const first = page.next;
              for (let loop = 0; loop < 4; loop++) {
                page = await read(i, page.next, metric + "resume");
                if (!loop) assert.equal(ids(page)[0], expected[20]);
                for (const id of ids(page)) {
                  assert(!seen.has(id));
                  seen.add(id);
                }
              }
              grants[i] = { ...grants[i], epoch: String(k + 1) + "-" + j, scopes: ["public"] };
              await read(i, first, "expired", 410);
              grants[i] = user(i);
            }
          }
        }),
      );
      console.log("wave ms", Math.round(performance.now() - start), "rss", process.memoryUsage().rss >> 20);
      report();
    }
    // The same public order can be reused by distinct actors. The cursor
    // itself remains principal-bound. Keep this wave separate from the
    // heterogeneous restricted readers above.
    grants.forEach((g, i) => (grants[i] = { ...g, scopes: ["public"] }));
    for (let i = 0; i < 12; i++) {
      const t = performance.now();
      const [title] = await Promise.all([false, true].map((b) => read(i, query(b, "minutes"), "public source")));
      add("public pair", performance.now() - t);
      await read((i + 1) % 12, title.next, "wrong actor", 410);
    }
    report();
  } finally {
    await server.stop(true);
  }
}
async function diverse() {
  const engine = new Engine(db, "http://localhost/fhir");
  const tests = [
    ["body0", "_text=absent"],
    ["title0", "title:contains=absent"],
    ["rare", "title:contains=minutes+255"],
    ["scoped", "title:contains=minutes&subject=Group/space-2"],
    ["scopedText", "_text=minutes&subject=Group/space-2"],
    ["phrase", "_text=%22terminology+minutes%22"],
    ["title-alt", "title:contains=terminology,clinical&title:contains=notes"],
    ["short", "title:contains=11"],
    ["repeated", "_text=minutes&_text=clinical"],
    ["mixed", "_text=minutes&title:contains=notes"],
    ["short-literal", "title:contains=%25"],
    ["other-order", "title:contains=minutes&_sort=date,_id"],
    ["negative", "_text=minutes&status:not=preliminary"],
    ["key", "title:contains=minutes&_id=cf-500016807"],
  ];
  for (let k = 0; k < 4; k++) {
    for (const [name, params] of tests) {
      const path =
        (params.includes("_sort=") ? prefix.replace("&_sort=-date,_id", "") : prefix) + "&_count=40&" + params;
      const grant = k === 3 ? { ...user(0), only: ["Composition/cf-500739508"] } : user(k);
      const start = performance.now();
      const bundle = await engine.search(grant, path);
      add(name, performance.now() - start);
      const reference = await engine.search(grant, path.replace("_total=none", "_total=accurate"));
      assert.deepEqual(bundle.entry, reference.entry, name);
      assert.equal(bundle.total, reference.total, name);
    }
  }
  report();
}

async function weights() {
  for (const term of ["minutes", "terminology", "FHIR", "clinical"]) {
    let pair = 0;
    for (const body of [false, true]) {
      const info = await scopedRead(db, user(0), async (tx, _, _s, _v, indexes) => {
        const path = query(body, term);
        const q = plan("Composition", new URLSearchParams(path.split("?")[1]), undefined, true, indexes);
        const rows = await new HitScanner().scan(tx, q.sql, q.values, { probe: false });
        const packed = rows instanceof PackedHits ? rows : new PackedHits();
        if (!(rows instanceof PackedHits)) packed.append(rows);
        const cost = (rows instanceof PackedHits ? Math.ceil(packed.bytes / 128) : rows.length) + Number(body);
        return { len: rows.length, bytes: packed.bytes, cost };
      });
      pair += info.cost;
      console.log("weight", term, body ? "body" : "title", info);
    }
    console.log(
      "max identical pairs without expiry",
      term,
      Math.min(cursorSlots / 2, Math.floor(cursorBudget / pair)),
    );
  }
}
// Isolate CPU from the SQL plan difference between engine modes.
function measurePacking() {
  for (const size of sizes) {
    const rows = Array.from({ length: size }, (_, i) => ({
      key: "Composition/" + packingFixture(i).resource.id,
      version: 1,
    }));
    for (let i = 0; i < 100; i++) {
      const packed = new PackedHits();
      const start = performance.now();
      packed.append(rows);
      const mid = performance.now();
      const second = packed.slice(40, 80);
      const end = performance.now();
      assert.deepEqual(second, rows.slice(40, 80));
      if (i === 0) console.log({ size, bytes: packed.bytes });
      add("append", mid - start);
      add("slice", end - mid);
    }
    report();
  }
}
async function pressure(size: number, mode: "packed" | "array") {
  const grant = user(0);
  const engine = new Engine(db, "http://localhost/fhir", undefined, "indexed", mode);
  const path = packing
    ? "Composition?_sort=-date,_id&_count=40&_total=none&_elements=title&_stoke-excerpt=true&_text=set" + size
    : query(true, "clinical") + "&date=ge2025-06-01";
  const first = await engine.search(grant, path);
  assert.equal(first.total, size);
  const link = first.link.find((l) => l.relation === "next")!.url;
  const cost = await scopedRead(db, grant, async (tx, _, _s, _v, indexes) => {
    const q = plan("Composition", new URLSearchParams(path.split("?")[1]), undefined, true, indexes);
    const rows = await new HitScanner().scan(tx, q.sql, q.values, { probe: false });
    assert.equal(rows.length, size);
    return (mode === "packed" && rows instanceof PackedHits ? Math.ceil(rows.bytes / 128) : size) + 1;
  });
  const max = Math.min(cursorSlots, Math.floor(cursorBudget / cost));
  const started = performance.now();
  for (let i = 1; i < max; i++) {
    const t = performance.now();
    await engine.search(grant, path);
    add("open", performance.now() - t);
  }
  const elapsed = Math.round(performance.now() - started);
  const req = (url: string) => new Request(new URL(url, "http://localhost/fhir/"));
  assert.equal((await engine.handle(req(path), grant)).status, 503);
  assert.equal((await engine.handle(req(link), user(1))).status, 410);
  assert.equal((await engine.handle(req(link), { ...grant, epoch: "2" })).status, 410);
  for (let i = 0; i < 60; i++) {
    const t = performance.now();
    const replay = await engine.search(grant, link);
    add("resume", performance.now() - t);
    assert.equal(replay.entry.length, 40);
    if (packing)
      assert.deepEqual(
        replay.entry.map((e) => e.resource.id),
        Array.from({ length: 40 }, (_, k) => packingFixture(40 + k).resource.id),
      );
  }
  const live = await engine.search(grant, query(false, "minutes", 21, true));
  assert.equal(live.entry.length, 21);
  Bun.gc(true);
  console.log({ mode, size, cost, max, elapsed, rssMiB: Math.round(process.memoryUsage().rss / 1048576) });
  report();
}
try {
  await load();
  if (packing) {
    measurePacking();
    // Below the portal boundary array mode reproduces the old representation
    // and cost. It uses a direct SELECT, so opening times include plan differences.
    for (const size of sizes) {
      if (size < chunkSize) await pressure(size, "array");
      await pressure(size, "packed");
    }
  } else {
    await run();
    await diverse();
    await weights();
    await pressure(1690, "array");
  }
} finally {
  await db.close();
}
