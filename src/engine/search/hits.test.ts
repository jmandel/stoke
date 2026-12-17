import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { chunkSize, HitScanner, PackedHits, packFrom } from "./hits";
import { seed } from "../store";
import { idsOf, searchFixture } from "./search-fixture";

const url = process.env.ENGINE_TEST_DB;
test.skipIf(!url)("changing bindings across the fetch boundary preserves exact ordered hits", async () => {
  const db = new SQL(url!);
  const scanner = new HitScanner();
  const sql = "select 'Task/' || i as key, i as version from generate_series(1, $1::int) i order by i desc";
  try {
    for (const count of [0, 3, packFrom - 1, packFrom, chunkSize - 1, chunkSize, 1, chunkSize + 1, 2 * chunkSize + 3]) {
      const hits = await db.begin(tx => scanner.scan(tx, sql, [String(count)]));
      expect(hits.length).toBe(count);
      expect(hits instanceof PackedHits).toBe(count >= packFrom);
      expect(hits.slice(0, count)).toEqual(Array.from({length: count}, (_, i) => ({
        key: "Task/" + (count - i), version: count - i,
      })));
    }
  } finally {
    await db.close();
  }
});

test("snapshot windows agree with flat ordered references around chunk boundaries", () => {
  const rows = Array.from({ length: 2 * chunkSize + 17 }, (_, i) => ({
    key: "Task/" + crypto.randomUUID(),
    version: i + 1,
  }));
  const hits = new PackedHits();
  for (let i = 0; i < rows.length; i += chunkSize)
    hits.append(rows.slice(i, i + chunkSize));
  expect(hits.length).toBe(rows.length);
  expect(hits.bytes).toBeLessThan(JSON.stringify(rows).length);
  for (const start of [
    0,
    1,
    chunkSize - 1,
    chunkSize,
    chunkSize + 1,
    2 * chunkSize - 11,
    rows.length,
    rows.length + 1,
  ]) {
    for (const width of [0, 1, 50, 1000, rows.length])
      expect(hits.slice(start, start + width)).toEqual(
        rows.slice(start, start + width)
      );
  }
  expect(() => hits.append(rows.slice(0, 1))).toThrow("boundary");
});

test.skipIf(!url)("portals and learned SELECTs retain identical medium-sized snapshots", async () => {
  const db = new SQL(url!);
  const scanner = new HitScanner();
  const sql = "select 'Composition/cf-' || i as key, i%19+1 as version from generate_series(1, $1::int) i order by i";
  try {
    const read = (n: number, probe: boolean) =>
      db.begin(tx => scanner.scan(tx, sql, [String(n)], {probe, batch:true}));
    // Learn that this shape fits in one fetch, then change its bindings.
    expect(await read(10, true)).toBeArray();
    for (const n of [packFrom - 1, packFrom, 1690, chunkSize - 1]) {
      const portal = await read(n, false);
      const bounded = await read(n, true);
      expect(portal instanceof PackedHits).toBe(n >= packFrom);
      expect(bounded instanceof PackedHits).toBe(n >= packFrom);
      if (portal instanceof PackedHits && bounded instanceof PackedHits) {
        expect(portal.bytes).toBe(bounded.bytes);
        expect(Math.ceil(portal.bytes / 128)).toBeLessThan(n);
      }
      for (const start of [0, 40, n - 11]) {
        const expected = Array.from({ length: Math.min(40, n - start) }, (_, k) => ({
          key: "Composition/cf-" + (start + k + 1), version: (start + k + 1) % 19 + 1,
        }));
        expect(portal.slice(start, start + 40)).toEqual(expected);
        expect(bounded.slice(start, start + 40)).toEqual(expected);
      }
    }
  } finally {
    await db.close();
  }
});

describe.skipIf(!url)("packed medium search continuations", () => {
  const fixture = searchFixture();
  test("a key-limited pinned page cannot be replayed by a changed grant", async () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({
      scope: i === 41 || i === 42 ? "private" : "public",
      resource: {
        resourceType: "Composition", id: "p" + i, title: "Notes " + i, status: "final",
        type: { coding: [{ code: "wiki-page" }] }, author: [{ display: "Author" }],
        date: new Date(Date.UTC(2026, 11, 16 - i)).toISOString(),
      },
    }));
    await seed(fixture.db, rows);
    const grant = { actor: "reader", epoch: "1", scopes: ["public", "private"], only: ["Composition/p41"] };
    const path = "Composition?title:contains=notes&_sort=-date,_id&_count=40&_total=none";
    const first = await fixture.engine.search(grant, path);
    expect(first.total).toBe(299);
    const next = first.link.find(l => l.relation === "next")!.url;
    const expected = rows.slice(40, 81).filter(r => r.resource.id !== "p42").map(r => r.resource.id);
    expect(idsOf(await fixture.engine.search(grant, next))).toEqual(expected);
    for (const changed of [{ only: [] }, { actor: "other" }, { scopes: ["public"] }, { epoch: "2" }]) {
      const response = await fixture.engine.handle(new Request(next), { ...grant, ...changed });
      expect(response.status).toBe(410);
    }
    expect(idsOf(await fixture.engine.search(grant, next))).toEqual(expected);
  });
});
