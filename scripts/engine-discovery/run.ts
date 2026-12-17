import { SQL } from "bun";
import { createReadStream } from "node:fs";
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { join } from "node:path";
import assert from "node:assert/strict";
import { Engine, initialize, seed } from "../../src/engine/store";
import { rankMatches, titleWindow } from "../../client/rank";
import protocol from "./queries.json";
const dir = process.argv[2];
const url = new URL(process.env.ENGINE_TEST_DB!);
assert.equal(url.hostname, "127.0.0.1");
assert.deepEqual(await Bun.file(join(dir, "queries.json")).json(), protocol);
const check = Bun.spawnSync(["sha256sum", "-c", "SHA256SUMS"], { cwd: dir });
assert.equal(check.exitCode, 0);
const db = new SQL(url.href);
async function* records() {
  for (const file of ["export", "calendar"]) {
    const input = createReadStream(join(dir, file + ".ndjson.gz")).pipe(
      createGunzip()
    );
    for await (const line of createInterface({ input }))
      yield { scope: "public", resource: JSON.parse(line) };
  }
}
const engine = new Engine(db, "http://localhost/fhir");
const now = Date.parse(protocol.now);
async function search(
  kind: string,
  params: Record<string, string>,
  terms?: string[]
) {
  const q = new URLSearchParams({ _count: "32", ...params });
  for (const word of terms ?? [])
    q.append(kind === "Task" ? "summary:contains" : "title:contains", word);
  const bundle = await engine.search(
    { actor: "public", epoch: "1", scopes: ["public"] },
    kind + "?" + q
  );
  return (bundle.entry ?? []).map(({ resource: r }: any) => r);
}
async function page({ query, space }: typeof protocol.queries[number]) {
  const words = query.split(/\s+/);
  const [titles, summaries, body, details, scheduled, exact] =
    await Promise.all([
      search("Composition", { _sort: "-date", _count: String(titleWindow(query, 32)) }, words),
      search("Task", { _sort: "-modified" }, words),
      search("Composition", { _text: query, _sort: "-date" }),
      search("Task", { _text: query, _sort: "-modified" }),
      search("Appointment", {
        _text: query,
        date: "ge" + protocol.now,
        _sort: "date",
      }),
      /^[a-z]+-\d+$/i.test(query)
        ? search("Task", { identifier: query.toUpperCase() })
        : [],
    ]);
  function ranked(items: any[]) {
    return rankMatches(
      items.map((r) => ({
        id: r.id,
        to: "/" + r.id,
        title: r.title ?? r.description,
        date: r.date ?? r.lastModified,
        context: r.subject?.reference ?? r.identifier?.[0]?.value,
        direct: r.identifier?.[0]?.value === query.toUpperCase(),
        local: !!space && r.subject?.reference === "Group/" + space,
      })),
      query.toLowerCase(),
      [],
      now
    )
      .slice(0, 10)
      .map(({ id, title, date, context }) => ({ id, title, date, context }));
  }
  return {
    issues: ranked([...exact, ...summaries, ...details]),
    pages: ranked([...titles, ...body]),
    calls: scheduled
      .slice(0, 10)
      .map((r: any) => ({
        id: r.id,
        title: r.description,
        date: r.start,
        context: r.participant[0].actor.display,
        status: r.status,
      })),
  };
}
try {
  await initialize(db);
  await seed(db, records(), 1000);
  await db`analyze`;
  console.log(await db`select kind,count(*) from resource group by kind`);
  const timings: Record<string, number[]> = {};
  const results: Record<string, any> = {};
  const qs = protocol.queries;
  for (let pass = 0; pass <= 10; pass++) {
    for (let i = 0; i < qs.length; i++) {
      const q = qs[(i + pass) % qs.length];
      const start = performance.now();
      const result = await page(q);
      (timings[q.id] ??= []).push(+(performance.now() - start).toFixed(2));
      if (!pass) results[q.id] = result;
    }
    if (!pass)
      await Bun.write(
        join(dir, "results.json"),
        JSON.stringify(results, null, 2)
      );
    console.log(
      pass,
      Object.values(timings).map((t) => t.at(-1))
    );
  }
  const ms = Object.values(timings)
    .flatMap((t) => t.slice(1))
    .sort((a, b) => a - b);
  console.log({ p50: ms[39], p95: ms[75] });
  await Bun.write(join(dir, "timings.json"), JSON.stringify(timings));
} finally {
  await db.close();
}
