import { expect, test } from "bun:test";
import { readCache } from "./readCache";
import { taskSearchWithTotal } from "./readCacheTotals";

const path = "Task?status=requested&_count=1&_offset=0&_sort=-modified&_total=accurate";
const page2 = path.replace("_offset=0", "_offset=1");
const task = { status: "requested" };
const leave = { type: "Task", id: "1", before: task, after: { status: "completed" } };

function fixture() {
  const cache = readCache({ warm: false });
  const accurate: string[] = [],
    rows: string[] = [];
  let total = 2;
  function respond(url: string, n?: number) {
    const skip = Number(new URL("https://example.invalid/" + url).searchParams.get("_offset"));
    const bundle = {
      resourceType: "Bundle",
      type: "searchset",
      total: n,
      link: [
        { relation: "self", url: "https://example.invalid/" + url },
        ...(skip + 1 < total ? [{ relation: "next", url: "?page=2" }] : []),
      ],
      entry:
        skip >= total
          ? []
          : [
              {
                resource: {
                  resourceType: "Task",
                  id: String(skip + 1),
                  extension: [{ valueDecimal: 0.2 }],
                  description: "?_total=none",
                },
                search: { mode: "match" },
              },
            ],
    };
    return new Response(JSON.stringify(bundle).replace("0.2", "0.2000"), {
      headers: { "content-type": "application/fhir+json", etag: 'W/"id"' },
    });
  }
  const load = async (url: string) => {
    accurate.push(url);
    return respond(url, total);
  };
  const page = async (url: string) => {
    rows.push(url);
    return respond(url);
  };
  const search = (url = path, scope = "site\njson\n\n", bypass = false) =>
    taskSearchWithTotal(cache, url, scope, bypass, load, page);
  return { cache, accurate, rows, search, load, page, setTotal: (n: number) => (total = n) };
}

test("only cold reads count, including after a Task's membership changes", async () => {
  const f = fixture();
  expect((await (await f.search()).json()).total).toBe(2);
  const second = await f.search(page2);
  expect(second.headers.has("etag")).toBe(false);
  const text = await second.text();
  expect(text).toContain("0.2000");
  const b = JSON.parse(text);
  expect(b.total).toBe(2);
  expect(b.link[0].url).toContain("_total=accurate");
  expect(b.entry[0].resource.description).toBe("?_total=none");
  expect(b.entry[0].resource.id).toBe("2");
  f.cache.wroteResources([{ type: "Task", id: "1", before: task, after: { ...task, description: "edited" } }]);
  await f.search(path.replace("-modified", "_id"));
  expect(f.accurate).toHaveLength(1);
  expect(f.rows).toHaveLength(2);
  expect(f.rows[0]).toContain("_total=none");
  f.cache.wroteResources([leave]);
  f.setTotal(1);
  expect((await (await f.search()).json()).total).toBe(1);
  expect(f.accurate).toHaveLength(2);
});

test("no sharing between origins or formats, and no-store bypasses both directions", async () => {
  const f = fixture();
  await f.search(path, undefined, true);
  await f.search();
  await f.search(path, undefined, true);
  await f.search(path, "other\njson\n\n");
  await f.search(path, "site\nxml\n\n");
  expect(f.accurate).toHaveLength(5);
  expect(f.rows).toHaveLength(0);
});

test("other resources, count-only, includes, fuzzy filters and ambiguous requests stay on the original path", async () => {
  const f = fixture();
  for (const url of [
    path.replace("Task", "Composition"),
    path.replace("_count=1", "_count=0"),
    path + "&_summary=count",
    path + "&_include=Task:owner",
    path + "&_text=test",
    path + "&_total=none",
    path + "&_format=xml",
  ]) {
    await f.search(url);
    await f.search(url);
  }
  expect(f.cache.stats().entries).toBe(0);
  expect(f.rows).toHaveLength(0);
});

test("never combine a stale total and current rows if membership changes in flight", async () => {
  const f = fixture();
  await f.search();
  const r = await taskSearchWithTotal(f.cache, path, "site\njson\n\n", false, f.load, async (url) => {
    f.cache.wroteResources([leave]);
    f.setTotal(1);
    return f.page(url);
  });
  expect((await r.json()).total).toBe(1);
  expect(f.rows).toHaveLength(1);
  expect(f.accurate).toHaveLength(2);
});

test("do not seed a total if a write raced its read, or HAPI returned no total", async () => {
  const f = fixture();
  const read = () =>
    taskSearchWithTotal(
      f.cache,
      path,
      "site\njson\n\n",
      false,
      async (url) => {
        const r = await f.load(url);
        f.cache.wroteResources([leave]);
        return r;
      },
      f.page,
    );
  await read();
  await taskSearchWithTotal(f.cache, path, "site\njson\n\n", false, f.page, f.page);
  expect(f.cache.stats().entries).toBe(0);
});

test("empty and out of range pages use the actual total, unrelated errors pass through unchanged", async () => {
  const f = fixture();
  f.setTotal(0);
  await f.search();
  expect((await (await f.search(page2)).json()).total).toBe(0);
  const err = () => Promise.resolve(new Response("upstream unavailable", { status: 503 }));
  const response = await taskSearchWithTotal(f.cache, path, "site\njson\n\n", false, err, err);
  expect(response.status).toBe(503);
  expect(await response.text()).toBe("upstream unavailable");
});
