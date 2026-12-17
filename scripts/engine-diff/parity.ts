// Runs only inside bench.sh's disposable network. HAPI receives the same R4
// bodies, including the labels, policy roots and rosters. The principal is
// selected by this test harness, never by an application HTTP header.
import { strict as assert } from "node:assert";
import { SQL } from "bun";
import type { TransactionSQL } from "bun";
import { authorityScope, policyResource } from "../../src/engine/access";
import { viewer } from "../../src/engine/service";
import { Engine, initialize, seed } from "../../src/engine/store";

assert.equal(process.env.ENGINE_BENCH_MODE, "parity");
const hapi = "http://hapi:8080/fhir";
const stoke = "http://engine:8080/fhir";
const connect = () => new SQL("postgres://postgres:" + process.env.POSTGRES_PASSWORD + "@engine-db/postgres");
const system = "https://example.org/visibility";
const scopes = ["public", "alpha", "beta"];
const key = (r: any) => r.resourceType + "/" + r.id;
const person = (i: number) => "Practitioner/p" + i;
const people = Array.from({ length: 24 }, (_, i) => ({
  resourceType: "Practitioner",
  id: "p" + i,
  active: true,
  name: [{ family: i % 3 ? "Park" : "Vale", given: ["Reader" + i] }],
}));
const policy = scopes.slice(1).flatMap((scope, i) => [
  { scope, resource: { resourceType: "Basic", id: scope, code: { text: "Team" } } },
  {
    scope: authorityScope,
    resource: {
      resourceType: "Group",
      id: scope,
      active: true,
      actual: true,
      type: "practitioner",
      member: [0, i + 1].map((n) => ({ entity: { reference: person(n) } })),
    },
  },
  {
    scope: authorityScope,
    resource: policyResource({
      scope,
      id: "policy-" + scope,
      root: "Basic/" + scope,
      managers: [person(23)],
      readers: [{ kind: "group", reference: "Group/" + scope }],
    }),
  },
]);
const tasks = Array.from({ length: 4000 }, (_, i) => {
  const scope = ["public", "alpha", "public", "beta"][i % 4];
  return {
    scope,
    resource: {
      resourceType: "Task",
      id: "issue-" + i,
      intent: "order",
      meta: { security: [{ system, code: scope }] },
      status: i % 5 === 0 ? "completed" : i % 5 === 1 ? "in-progress" : "requested",
      authoredOn: new Date(Date.UTC(2026, 6, 1, 12, i)).toISOString(),
      owner: { reference: person(Math.floor(i / 5) % people.length) },
      description:
        "Clarification request " + i + " for the specification. Review the wording with the work group.",
    },
  };
});

// Keep each comment in its parent's scope. HAPI only checks _security on
// primary matches. This comparison cannot model narrower child permissions.
const threads = process.env.ENGINE_BENCH_THREADS === "1";
const comments = threads ? tasks.flatMap(({ scope, resource }, i) => {
  const bucket = (i * 73 + 13) % 101;
  const count = bucket < 40 ? 0 : bucket < 80 ? 1 : bucket < 97 ? 2 : 7;
  return Array.from({ length: count }, (_, j) => ({
    scope,
    resource: {
      resourceType: "Communication",
      id: "comment-" + i + "-" + j,
      status: "completed",
      meta: { security: [{ system, code: scope }] },
      sender: { reference: person((Math.floor(i / 7) + j * 5) % people.length) },
      partOf: [{ reference: key(resource) }],
      payload: [{ contentString: "Review note " + j + " for issue " + i }],
    },
  }));
}) : [];
const byID = new Map(comments.map(c => [key(c.resource), c.resource]));
const children = new Map<string, typeof comments>();
for (const child of comments) {
  const ref = child.resource.partOf[0].reference;
  if (!children.has(ref)) children.set(ref, []);
  children.get(ref)!.push(child);
}

async function load() {
  const fixtures = [...people.map((resource) => ({ scope: "public", resource })), ...policy, ...tasks, ...comments];
  const db = connect();
  await initialize(db);
  await seed(db, fixtures);
  await db.close();
  for (let i = 0; i < fixtures.length; i += 100) {
    const entry = fixtures
      .slice(i, i + 100)
      .map(({ resource }) => ({ resource, request: { method: "PUT", url: key(resource) } }));
    const res = await fetch(hapi, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/fhir+json" },
      body: JSON.stringify({ resourceType: "Bundle", type: "transaction", entry }),
    });
    const body: any = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body.issue)?.slice(0, 400));
    assert.equal(body.entry.length, entry.length);
    assert(body.entry.every((e: any) => e.response.status.startsWith("201")));
  }
  console.log("Created the same", fixtures.length, "resources on both endpoints.");
}

const readers = [
  { name: "all", actor: person(0), allowed: scopes },
  { name: "member", actor: person(1), allowed: ["public", "alpha"] },
  { name: "public", actor: person(3), allowed: ["public"] },
];
// Exercise every fixture identity, including both managers and readers
// belonging to only one of the two teams. Derive expectations directly
// from the fixture, independent of the resolver used on both paths.
const variedReaders = people.map((p, i) => ({
  name: p.id,
  actor: person(i),
  allowed: i === 0 || i === 23 ? scopes : i === 1 ? ["public", "alpha"] : i === 2 ? ["public", "beta"] : ["public"],
}));
const identities = [...readers, ...variedReaders];

function serve() {
  const db = connect();
  Bun.serve({
    hostname: "0.0.0.0",
    port: 8080,
    async fetch(req) {
      const reader = identities.find((r) => r.name === req.headers.get("fixture-reader"));
      if (!reader) {
        if (new URL(req.url).pathname === "/fhir/metadata")
          return new Engine(db, stoke).handle(req, { actor: "anonymous", epoch: "1", scopes: ["public"] });
        return new Response(null, { status: 400 });
      }
      const variant = req.headers.get("fixture-grants");
      let ms = 0;
      const resolve = async (tx: TransactionSQL) => {
        const start = performance.now();
        const grant = await viewer(tx, reader.actor);
        ms = performance.now() - start;
        assert.deepEqual([...grant.scopes].sort(), [...reader.allowed].sort());
        return grant;
      };
      if (variant === "hapi-live") {
        // Read-only sidecar control. Resolve the very same grants against the
        // same authority tables, then pass their union to HAPI. The fixture
        // never changes while testing. This does NOT bind two DB snapshots.
        const grant = await db.begin("isolation level repeatable read read only", resolve);
        const url = new URL(hapi + "/Task");
        url.search = new URL(req.url).search;
        url.searchParams.set("_security", grant.scopes.map((s) => system + "|" + s).join(","));
        const res = await fetch(url, { headers: commonHeaders, redirect: "error" });
        return new Response(await res.arrayBuffer(), {
          status: res.status,
          headers: { "fixture-grant-ms": String(ms) },
        });
      }
      // A fresh cursor store each request avoids result reuse. The SQL pool stays warm.
      const res = await new Engine(db, stoke).handle(
        req,
        variant === "live" ? resolve : { actor: reader.actor, epoch: "1", scopes: reader.allowed }
      );
      if (ms) res.headers.set("fixture-grant-ms", String(ms));
      return res;
    },
  });
}

const commonHeaders = {
  accept: "application/fhir+json",
  "accept-encoding": "identity",
  "cache-control": "no-cache",
};
switch (process.argv[2]) {
  case "seed":
    await load();
    break;
  case "serve":
    serve();
    break;
  case "varied":
    await varied();
    break;
  case "compare":
    await compare();
    break;
  default:
    throw Error("Unknown operation");
}

function searchCases() {
  return [
    { name: "latest", terms: "", matches: (_: any) => true, include: false },
    { name: "status", terms: "&status=requested", matches: (t: any) => t.status === "requested", include: false },
    {
      name: "include",
      terms: "&status=requested&_include=Task:owner",
      matches: (t: any) => t.status === "requested",
      include: true,
    },
    {
      name: "chain",
      terms: "&owner:Practitioner.family=Vale&_include=Task:owner",
      matches: (t: any) => Number(t.owner.reference.slice("Practitioner/p".length)) % 3 === 0,
      include: true,
    },
  ];
}

async function compare() {
  const queries = searchCases();
  const cases = readers.flatMap((reader) =>
    queries.map((query) => {
      const expected = tasks
        .filter((t) => reader.allowed.includes(t.scope) && query.matches(t.resource))
        .reverse();
      const sample = expected.slice(0, 50).map((t) => t.resource);
      const owners = query.include ? Array.from(new Set(sample.map((t) => t.owner.reference))).sort() : [];
      return { reader, query, expected, sample, owners };
    })
  );
  const warmup = 4,
    measured = 24;
  const samples = new Map<string, number[]>();
  const grants: number[] = [];
  let checks = 0;
  for (let n = 0; n < warmup + measured; n++) {
    for (let c = 0; c < cases.length; c++) {
      const { reader, query, expected, sample, owners } = cases[(c + n) % cases.length];
      const variants =
        reader.name === "all"
          ? ["hapi-raw", "hapi-labels", "fixed", "live"]
          : ["hapi-labels", "fixed", "hapi-live", "live"];
      for (let k = 0; k < variants.length; k++) {
        const variant = variants[(k + n) % variants.length];
        const labels =
          variant === "hapi-labels"
            ? "&_security=" + encodeURIComponent(reader.allowed.map((s) => system + "|" + s).join(","))
            : "";
        const path = "/Task?_sort=-authored-on&_count=50&_total=accurate" + query.terms + labels;
        const url = (variant === "hapi-raw" || variant === "hapi-labels" ? hapi : stoke) + path;
        const name = [reader.name, query.name, variant].join("/");
        const start = performance.now();
        const response = await fetch(url, {
          redirect: "error",
          headers: {
            ...commonHeaders,
            "fixture-reader": reader.name,
            "fixture-grants": variant,
          },
        });
        const body = await response.arrayBuffer();
        const elapsed = performance.now() - start;
        if (variant.endsWith("live")) {
          const ms = Number(response.headers.get("fixture-grant-ms"));
          assert(ms > 0, name + " missing grant timing, response " + response.status);
          if (n >= warmup) grants.push(ms);
        }
        verify(response, body, name, expected.length, sample, owners);
        checks++;
        if (!samples.has(name)) samples.set(name, []);
        if (n >= warmup) samples.get(name)!.push(elapsed);
      }
    }
    if (n === 0) console.log("First rotation verified");
  }
  for (const [name, values] of samples) {
    values.sort((a, b) => a - b);
    const pct = (p: number) => Number(values[Math.ceil(values.length * p) - 1].toFixed(2));
    const [reader, query, variant] = name.split("/");
    const count = cases.find((c) => c.query.name === query && c.reader.name === reader)!.expected.length;
    console.log(
      JSON.stringify({ reader, query, variant, count, n: values.length, p50: pct(0.5), p95: pct(0.95) })
    );
  }
  grants.sort((a, b) => a - b);
  console.log(
    "Grant resolver",
    grants.length,
    grants[Math.ceil(grants.length * 0.5) - 1],
    grants[Math.ceil(grants.length * 0.95) - 1]
  );
  console.log("Verified", checks, "responses");
}


function verify(response: Response, body: ArrayBuffer, name: string, count: number,
  sample: typeof tasks[number]["resource"][], relatedKeys: string[]) {
  const data = JSON.parse(new TextDecoder().decode(body));
  assert.equal(response.status, 200, name + " " + JSON.stringify(data.issue)?.slice(0, 400));
  assert.equal(data.type, "searchset", name);
  assert.equal(data.total, count, name);
  const entries = data.entry ?? [];
  const hits = entries.filter((e: any) => e.search.mode === "match").map((e: any) => e.resource);
  const included = entries
    .filter((e: any) => e.search.mode === "include")
    .map((e: any) => key(e.resource))
    .sort();
  assert.equal(entries.length, sample.length + relatedKeys.length, name);
  assert.deepEqual(hits.map(key), sample.map(key), name);
  assert.deepEqual(included, relatedKeys, name);
  for (const {resource} of entries) {
    if (resource.resourceType !== "Communication") continue;
    const expected = byID.get(key(resource));
    assert(expected, name + " unexpected comment");
    assert.equal(resource.status, expected.status, name);
    assert.equal(resource.sender.reference, expected.sender.reference, name);
    assert.equal(resource.partOf[0].reference, expected.partOf[0].reference, name);
    assert.equal(resource.payload[0].contentString, expected.payload[0].contentString, name);
    assert.equal(resource.meta.security[0].code, expected.meta.security[0].code, name);
  }
  for (const [i, t] of sample.entries()) {
    assert.equal(hits[i].status, t.status, name);
    assert.equal(hits[i].description, t.description, name);
    assert.equal(hits[i].owner.reference, t.owner.reference, name);
    assert.equal(hits[i].meta.security[0].code, t.meta.security[0].code, name);
  }
}

// Two disjoint sets, each replayed through both readers in opposite
// orders. Identical concurrency, fresh query URLs and no writes.
async function varied() {
  const concurrency = 6;
  function casesFor(i: number) {
    if (!threads) return searchCases();
    const sender = person(Math.floor(i / 4) % people.length);
    const sent = (task: any) => (children.get(key(task)) ?? []).some(c => c.resource.sender.reference === sender);
    const has = "&_has:Communication:part-of:sender=" + encodeURIComponent(sender);
    const related = "&_revinclude=Communication:part-of";
    return [
      {name: "reverse", terms: has, matches: sent, include: false},
      {name: "comments", terms: related, matches: () => true, include: false},
      {name: "discussion", terms: has + related, matches: sent, include: false},
      {name: "both", terms: "&status=requested&_include=Task:owner" + related,
        matches: (t: any) => t.status === "requested", include: true},
    ];
  }
  const urls = new Set<string>();
  function build(i: number) {
    const reader = variedReaders[(i * 7) % variedReaders.length];
    const queries = casesFor(i);
    const query = queries[(i + Math.floor(i / variedReaders.length)) % queries.length];
    const from = (i * 137) % 2603;
    const until = from + 128 + (i * 281) % 1200;
    const ascending = Math.floor(i / 3) % 2 === 1;
    const path = "/Task?_sort=" + (ascending ? "" : "-") + "authored-on&_count=50&_total=accurate" +
      "&authored-on=ge" + encodeURIComponent(tasks[from].resource.authoredOn) +
      "&authored-on=lt" + encodeURIComponent(tasks[until].resource.authoredOn) + query.terms;
    assert(!urls.has(path));
    urls.add(path);
    const expected = tasks.slice(from, until)
      .filter(t => reader.allowed.includes(t.scope) && query.matches(t.resource));
    if (!ascending) expected.reverse();
    const sample = expected.slice(0, 50).map(t => t.resource);
    const relatedKeys = query.include ? Array.from(new Set(sample.map(t => t.owner.reference))).sort() : [];
    if (threads && query.terms.includes("&_revinclude=")) {
      for (const task of sample) {
        for (const child of children.get(key(task)) ?? []) {
          assert(reader.allowed.includes(child.scope));
          relatedKeys.push(key(child.resource));
        }
      }
      relatedKeys.sort();
    }
    return { path, reader, query, sample, count: expected.length, relatedKeys };
  }
  async function block(variant: string, cases: ReturnType<typeof build>[], round: number) {
    let next = 0;
    const timings: number[] = [];
    const byOperation = new Map<string, number[]>();
    const start = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (next < cases.length) {
        const index = next++;
        const { path, reader, sample, relatedKeys, count, query } = cases[index];
        const at = performance.now();
        const res = await fetch(stoke + path, {
          headers: { ...commonHeaders, "fixture-reader": reader.name, "fixture-grants": variant },
          redirect: "error", signal: AbortSignal.timeout(15000),
        });
        const bytes = await res.arrayBuffer();
        const elapsed = performance.now() - at;
        timings.push(elapsed);
        if (!byOperation.has(query.name)) byOperation.set(query.name, []);
        byOperation.get(query.name)!.push(elapsed);
        assert(Number(res.headers.get("fixture-grant-ms")) > 0, "Missing live grant timing");
        verify(res, bytes, [round, index, variant, query.name, reader.name].join("/"), count, sample, relatedKeys);
      }
    }));
    const elapsed = performance.now() - start;
    assert.equal(timings.length, cases.length);
    if (threads) for (const [operation, values] of byOperation) {
      values.sort((a, b) => a - b);
      const pct = (p: number) => Number(values[Math.ceil(values.length * p) - 1].toFixed(2));
      console.log(JSON.stringify({round, variant, operation, n: values.length, p50: pct(.5), p95: pct(.95)}));
    }
    timings.sort((a,b) => a - b);
    const pct = (p: number) => Number(timings[Math.ceil(timings.length * p) - 1].toFixed(2));
    console.log(JSON.stringify({ round, variant, concurrency, n: timings.length,
      p50: pct(.5), p95: pct(.95), p99: pct(.99), searchesPerSecond: Math.round(1000 * cases.length / elapsed) }));
  }
  for (const round of [0, 1, 2]) {
    const cases = Array.from({length: round ? 96 : 24}, () => build(urls.size));
    for (const variant of round === 2 ? ["live", "hapi-live"] : ["hapi-live", "live"]) {
      await block(variant, cases, round);
    }
  }
  console.log("Verified", urls.size * 2, "responses including warmups across", urls.size, "different searches");
}
