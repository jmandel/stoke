import { describe, expect, test } from "bun:test";
import { CHUNK, EXT_TOTAL_AT_LEAST, MAX_WINDOW, orSearch, sortPlan } from "./orSearch";

/** A fake HAPI over `n` Tasks: owner=a matches ids [a0, a1), requester=b matches [b0, b1); _lastUpdated descends with the id number. */
function fakeHapi(n: number, a: [number, number], b: [number, number]) {
  const tasks = Array.from({ length: n }, (_, i) => ({
    resourceType: "Task",
    id: `t${i}`,
    meta: { lastUpdated: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString() },
    description: `issue ${i}`,
  }));
  const calls: string[] = [];
  const get = async (path: string) => {
    calls.push(path);
    const u = new URL(`http://x/${path}`);
    const ids = u.searchParams.get("_id");
    if (ids)
      return { resourceType: "Bundle", entry: ids.split(",").map((id) => ({ resource: tasks[Number(id.slice(1))] })) };
    const range = u.searchParams.get("owner") ? a : b;
    if (u.searchParams.has("_summary")) return { resourceType: "Bundle", total: range[1] - range[0] };
    const all = tasks.slice(range[0], range[1]).sort((x, y) => y.meta.lastUpdated.localeCompare(x.meta.lastUpdated));
    const count = Number(u.searchParams.get("_count") ?? 50),
      off = Number(u.searchParams.get("_getpagesoffset") ?? u.searchParams.get("_offset") ?? 0);
    const page = all
      .slice(off, off + count)
      .map((t) => (u.searchParams.get("_elements") ? { resourceType: "Task", id: t.id, meta: t.meta } : t));
    const nextUrl =
      off + count < all.length
        ? `http://x/fhir/${path.replace(/&_getpagesoffset=\d+/, "")}&_getpagesoffset=${off + count}`
        : undefined;
    return {
      resourceType: "Bundle",
      total: u.searchParams.get("_total") ? all.length : undefined,
      link: nextUrl ? [{ relation: "next", url: nextUrl }] : [],
      entry: page.map((resource) => ({ resource })),
    };
  };
  return { get, calls };
}

describe("OR searches run in the proxy", () => {
  test("a union of 9,000 matches (7,000 issues): the first page, sorted, without any id list", async () => {
    const io = fakeHapi(7000, [0, 5000], [2000, 7000]);
    const out = await orSearch(
      io,
      ["Task?owner=Practitioner/x", "Task?requester=Practitioner/x"],
      "-_lastUpdated",
      50,
      0,
    );
    const ids = out.bundle.entry.map((e: any) => e.resource.id);
    expect(ids.length).toBe(50);
    expect(ids[0]).toBe("t6999");
    expect(ids[49]).toBe("t6950");
    // Over EXACT_TOTAL: a lower bound (the largest branch), not a scan of every id.
    expect(out.bundle.total).toBeUndefined();
    expect(out.bundle.extension[0]).toEqual({ url: EXT_TOTAL_AT_LEAST, valueInteger: 5000 });
    expect(out.bundle.link[0].relation).toBe("next");
    expect(io.calls.some((c) => c.includes("_elements=id&_sort=_id"))).toBe(false);
    // Each request is small: no request names more than CHUNK ids.
    for (const c of io.calls)
      expect((new URL(`http://x/${c}`).searchParams.get("_id") ?? "").split(",").length).toBeLessThanOrEqual(CHUNK);
  });

  test("overlapping matches are counted once, and later pages continue the order", async () => {
    const io = fakeHapi(7000, [0, 5000], [2000, 7000]);
    const p = await orSearch(
      io,
      ["Task?owner=Practitioner/x", "Task?requester=Practitioner/x"],
      "-_lastUpdated",
      50,
      950,
    );
    const ids = p.bundle.entry.map((e: any) => e.resource.id);
    expect(ids[0]).toBe("t6049");
    expect(new Set(ids).size).toBe(50);
    // Paging stops at MAX_WINDOW.
    expect(p.bundle.link).toEqual([]);
    expect(950 + 50).toBe(MAX_WINDOW);
  });

  test("small branches: the exact total of the union", async () => {
    const io = fakeHapi(100, [0, 40], [30, 60]);
    const out = await orSearch(
      io,
      ["Task?owner=Practitioner/x", "Task?requester=Practitioner/x"],
      "-_lastUpdated",
      25,
      0,
    );
    expect(out.bundle.total).toBe(60);
    expect(out.bundle.entry[0].resource.id).toBe("t59");
  });
});

test("exact unions page past the preview and preserve the mode in next links", async () => {
  for (const n of [2000, 7000]) {
    const io = fakeHapi(n, [0, n - 100], [100, n]);
    const result = await orSearch(io, ["Task?owner=a", "Task?requester=b"], "-_lastUpdated", 50, 1050, n > 5000);
    expect(result.total).toBe(n);
    expect(result.bundle.entry[0].resource.id).toBe("t" + (n - 1051));
    expect(result.capped).toBe(false);
    if (n > 5000) expect(result.bundle.link[0].url).toContain("_total=accurate");
  }
});

test("scoped full text follows HAPI pages, ignores candidate counts and orders the actual matches", async () => {
  const {get}=fakeHapi(5,[0,5],[0,5]);
  const calls:string[]=[];
  const page=(ids:number[],more:boolean)=>({resourceType:"Bundle",total:850,
    entry:ids.map(i=>({resource:{resourceType:"Task",id:"t"+i,lastModified:"2025-01-0"+(i+1)}})),
    link:more?[{relation:"next",url:"https://hapi.invalid/fhir?_getpages=local-id&_getpagesoffset=2"}]:[]});
  const result=await orSearch({get:async path=>{
    calls.push(path);
    if(path.startsWith("Task?_id="))return get(path);
    if(path.startsWith("?_getpages="))return page([4],false);
    return page([0,1],true);
  }},["Task?space=Group/a&_text=minutes"],"-modified",2,0);
  expect(result.total).toBe(3);
  expect(result.bundle.entry.map((e:any)=>e.resource.id)).toEqual(["t4","t1"]);
  expect(calls[0]).not.toContain("_offset");
  expect(calls[1]).toBe("?_getpages=local-id&_getpagesoffset=2");
});

test("sortPlan orders timezone-offset dates by UTC instant and sorts missing fields NULLS LAST", () => {
  const rows = [
    { id: "tz-earlier", lastModified: "2026-01-01T00:30:00+02:00", description: "beta" }, // 2025-12-31T22:30:00Z
    { id: "utc-later", lastModified: "2025-12-31T23:30:00Z", description: "alpha" }, // 2025-12-31T23:30:00Z
    { id: "missing", description: undefined },
    { id: "partial", lastModified: "2025", description: "gamma" }, // 2025-01-01T00:00:00Z
  ];
  expect([...rows].sort(sortPlan("-modified").cmp).map((r) => r.id)).toEqual([
    "utc-later",
    "tz-earlier",
    "partial",
    "missing",
  ]);
  expect([...rows].sort(sortPlan("modified").cmp).map((r) => r.id)).toEqual([
    "partial",
    "tz-earlier",
    "utc-later",
    "missing",
  ]);
  expect([...rows].sort(sortPlan("summary").cmp).map((r) => r.id)).toEqual([
    "utc-later",
    "tz-earlier",
    "partial",
    "missing",
  ]);
  expect([...rows].sort(sortPlan("-summary").cmp).map((r) => r.id)).toEqual([
    "partial",
    "tz-earlier",
    "utc-later",
    "missing",
  ]);
});
