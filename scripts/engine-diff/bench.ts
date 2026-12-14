import { strict as assert } from "node:assert";
import { SQL } from "bun";
import { plan } from "../../src/engine/query";
import { Engine, initialize, seed } from "../../src/engine/store";

const hapi = "http://hapi:8080/fhir";
const stoke = "http://engine:8080/fhir";
const db = () => new SQL("postgres://postgres:" + process.env.POSTGRES_PASSWORD + "@engine-db/postgres");
const people = ["Vale", "Park"].map((family) => ({
  resourceType: "Practitioner",
  id: "person-" + family,
  name: [{ family }],
}));
const owner = (i: number) => ({ reference: "Practitioner/" + people[i % 3 === 0 ? 0 : 1].id });
const page = {
  resourceType: "Composition",
  id: "minutes",
  title: "Working group minutes",
  status: "final",
  date: "2026-09-01T12:00:00Z",
  type: { text: "Minutes" },
  author: [owner(0)],
  section: [
    {
      title: "Agenda",
      text: {
        status: "generated",
        div:
          '<div xmlns="http://www.w3.org/1999/xhtml">' +
          Array.from(
            { length: 300 },
            (_, i) => "<p>Discuss item " + i + ". Record the decision in the issue tracker.</p>"
          ).join("") +
          "</div>",
      },
    },
  ],
};
const tasks = Array.from({ length: 2000 }, (_, i) => ({
  resourceType: "Task",
  id: "item-" + i,
  intent: "order",
  status: i % 2 === 0 ? "requested" : "completed",
  owner: owner(i),
  authoredOn: new Date(Date.UTC(2026, 8, 1, 12, i)).toISOString(),
  description: "Review example " + i + " and report back to the work group.",
}));
const key = (r: any) => r.resourceType + "/" + r.id;
async function load(explain = false) {
  const conn = db();
  const resources = process.env.ENGINE_BENCH_MODE?.startsWith("text") ? (await import("./text")).corpus : [...people, page, ...tasks];
  await initialize(conn);
  await seed(
    conn,
    resources.map((resource) => ({ scope: "public", resource }))
  );
  if (explain) {
    await explainSearch(conn);
    await conn.close();
    return;
  }
  await conn.close();
  async function put(batch: any[]) {
    const entry = batch.map((resource) => ({ resource, request: { method: "PUT", url: key(resource) } }));
    const res = await fetch(hapi, {
      method: "POST",
      headers: { "content-type": "application/fhir+json" },
      redirect: "error",
      body: JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }),
    });
    const data: any = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data).slice(0, 700));
    assert.equal(data.entry.length, entry.length);
    assert(data.entry.every((e: any) => e.response.status.startsWith("2")));
  }
  if(process.env.ENGINE_BENCH_MODE==="text"){
    for(let i=0;i<resources.length;i+=100)await put(resources.slice(i,i+100));
    console.log("Seeded", resources.length, "resources in each database");
    return;
  }
  await put(people);
  await put([page]);
  for (let i = 0; i < tasks.length; i += 100) await put(tasks.slice(i, i + 100));
  console.log("Seeded", resources.length, "resources in each database");
}
switch (process.argv[2]) {
  case "explain":
    await load(true);
    break;
  case "seed":
    await load();
    break;
  case "serve": {
    const engine = new Engine(db(), stoke);
    Bun.serve({
      port: 8080,
      hostname: "0.0.0.0",
      fetch: (req) => engine.handle(req, { actor: "reader", scopes: ["public"], epoch: "1" }),
    });
    break;
  }
  case "compare":
    if(process.env.ENGINE_BENCH_MODE==="text")await (await import("./text")).compareText(hapi,stoke);
    else await compare();
    break;
  default:
    throw Error("Unknown operation");
}

async function compare() {
  const queries = [
    { path: key(page), read: page },
    { path: key(tasks[10]), read: tasks[10] },
    { path: "Task?_sort=-authored-on&_count=50&_total=accurate", hits: tasks },
    {
      path: "Task?status=requested&_sort=-authored-on&_count=50&_total=accurate",
      hits: tasks.filter((t) => t.status === "requested"),
    },
    {
      path: "Task?status=requested&_sort=-authored-on&_count=50&_total=accurate&_include=Task:owner",
      hits: tasks.filter((t) => t.status === "requested"),
    },
    {
      path: "Task?owner:Practitioner.family=Vale&_sort=-authored-on&_count=50&_total=accurate&_include=Task:owner",
      hits: tasks.filter((t) => t.owner.reference === "Practitioner/person-Vale"),
    },
  ];
  const bases = [hapi, stoke];
  const rounds = 40;
  for (const [i, q] of queries.entries()) {
    console.log(q.path);
    const times: number[][] = [[], []];
    const sizes: number[] = [];
    const matches = q.hits?.slice(-50).reverse() ?? [];
    const includes = q.path.includes("_include=")
      ? [...new Set(matches.map((t) => t.owner.reference))].sort()
      : [];
    for (let n = 0; n <= rounds; n++) {
      for (const j of (i + n) % 2 ? [1, 0] : [0, 1]) {
        const url = bases[j] + "/" + q.path;
        const start = performance.now();
        const response = await fetch(url, {
          headers: {
            accept: "application/fhir+json",
            "accept-encoding": "identity",
            "cache-control": "no-cache",
          },
          redirect: "error",
        });
        const body = await response.arrayBuffer();
        times[j].push(performance.now() - start);
        sizes[j] = body.byteLength;
        const data = JSON.parse(new TextDecoder().decode(body));
        assert.equal(response.status, 200, url + " " + JSON.stringify(data.issue));
        if (q.read) {
          assert.equal(key(data), key(q.read));
          if (q.read.resourceType === "Composition")
            assert.equal(data.section[0].text.div.replace(/>\s+</g, "><"), page.section[0].text.div);
          else assert.equal(data.description, tasks[10].description);
        } else {
          assert.equal(data.type, "searchset");
          assert.equal(data.total, q.hits.length, url);
          assert(data.link.some((l: any) => l.relation === "next"));
          const ids = (mode: string) =>
            data.entry.filter((e: any) => e.search.mode === mode).map((e: any) => key(e.resource));
          assert.deepEqual(ids("match"), matches.map(key), url);
          assert.deepEqual(ids("include").sort(), includes, url);
        }
      }
    }
    for (const [j, [first, ...warm]] of times.entries()) {
      warm.sort((a, b) => a - b);
      const p = (q: number) => warm[Math.ceil(rounds * q) - 1].toFixed(2);
      console.log(bases[j], {
        first: first.toFixed(2),
        n: warm.length,
        p50: p(0.5),
        p95: p(0.95),
        max: p(1),
        bytes: sizes[j],
      });
    }
  }
}
async function explainSearch(conn: SQL) {
  await conn`analyze`;
  const filters = process.env.ENGINE_BENCH_MODE === "text-plan" ? ["_text=minutes","_text=review"] : ["", "status=requested", "owner:Practitioner.family=Vale"];
  await conn.begin(async (tx) => {
    await tx`set transaction isolation level repeatable read read only`;
    await tx`set local role engine_reader`;
    await tx`set local time zone 'UTC'`;
    await tx`select set_config('engine.access','{"actor":"reader","scopes":["public"],"epoch":"1"}',true)`;
    for (const f of filters) {
      const query = plan("Task", new URLSearchParams(f + "&_sort=-authored-on&_count=50&_total=accurate"));
      console.log("Search", f || "all", query.sql, query.values);
      for (const nested of ["on", "off"]) {
        // Only change the transaction-local planner preference for comparison.
        await tx.unsafe("set local enable_nestloop=" + nested);
        console.log("Nested loops", nested);
        const rows = await tx.unsafe(
          "explain (analyze,buffers,settings,timing off) " + query.sql,
          query.values
        );
        console.log(rows.map((r: any) => r["QUERY PLAN"]).join("\n"));
      }
    }
  });
}
