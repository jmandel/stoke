import { SQL } from "bun";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { cases, records } from "../../src/engine/oracle";
import { Engine, initialize, seed } from "../../src/engine/store";

const [, , container, host, endpoint] = process.argv;
assert.match(container, /^enginediff-\d+-\d+-pg$/);
assert.equal(host, container.slice(0, -2) + "app");
assert.match(endpoint, /^127\.0\.0\.1:\d+$/);
const db = new SQL("postgres://postgres:" + process.env.POSTGRES_PASSWORD + "@" + endpoint + "/postgres");
const base = "http://" + host + ":8080/fhir";
const engine = new Engine(db, base);
const key = (r: any) => r.resourceType + "/" + r.id;
type Case = typeof cases[number];

// Use the postgres container's BusyBox nc inside the test network. HTTP/1.0
// avoids chunked encoding, and no next link can redirect to a different host.
function hapi(url: string, transaction?: any) {
  const u = new URL(url);
  assert.equal(u.origin, new URL(base).origin);
  assert.match(u.pathname, /^\/fhir(?:\/|$)/);
  const data = transaction ? JSON.stringify(transaction) : "";
  const input = [
    (data ? "POST" : "GET") + " " + u.pathname + u.search + " HTTP/1.0",
    "Host: " + u.host,
    "Accept: application/fhir+json",
    "Content-Type: application/fhir+json",
    "Content-Length: " + Buffer.byteLength(data),
    "",
    data,
  ].join("\r\n");
  const raw = execFileSync("docker", ["exec", "-i", container, "nc", host, "8080"], {
    input,
    encoding: "utf8",
    timeout: 30000,
  });
  const offset = raw.indexOf("\r\n\r\n");
  assert.match(raw.slice(0, offset), /^HTTP\/1\.[01] 200 /, raw.slice(0, 700));
  return JSON.parse(raw.slice(offset + 4));
}

let loaded = new Set<string>();
function projected(c: Case, dataset = records) {
  return dataset.filter(
    (r) => c.scopes.includes(r.scope) && (!c.only || r.scope === "public" || c.only.includes(key(r.resource)))
  );
}
function project(c: Case, dataset = records) {
  const visible = projected(c, dataset);
  const next = new Set(visible.map((r) => key(r.resource)));
  const entry: any[] = [];
  for (const url of [...loaded].reverse())
    if (!next.has(url))
      hapi(base, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { method: "DELETE", url } }],
      });
  for (const { resource } of visible) {
    const url = key(resource);
    if (!loaded.has(url)) entry.push({ resource, request: { method: "PUT", url } });
  }
  if (entry.length) {
    const response = hapi(base, { resourceType: "Bundle", type: "transaction", entry });
    assert.equal(response.type, "transaction-response");
    assert.equal(response.entry.length, entry.length);
    assert(response.entry.every((e: any) => e.response.status.startsWith("2")));
  }
  loaded = next;
}

async function collect(c: Case, useHapi: boolean) {
  const access = { actor: c.name, epoch: "1", scopes: c.scopes, only: c.only };
  const params = new URLSearchParams(c.path.split("?")[1]);
  const count = Number(params.get("_count") ?? 50);
  const follow = params.get("_include")?.split(":")[1];
  const visible = new Map(projected(c).map(({ resource: r }) => [key(r), r]));
  const ids: string[] = [];
  const includes = new Set<string>();
  let url = base + "/" + c.path;
  let pages = 0;
  while (url) {
    assert(++pages <= records.length, "pagination loop");
    let page;
    if (useHapi) page = hapi(url);
    else {
      const response = await engine.handle(new Request(url), access);
      assert.equal(response.status, 200);
      page = await response.json();
    }
    assert.equal(page.type, "searchset");
    assert.equal(page.total, c.expected.length, c.name + " total");
    const expectedPage = Math.min(count, c.expected.length - ids.length);
    const seenPage = new Set<string>();
    const expectedPageIncludes = new Set<string>();
    let primary = 0;
    for (const entry of page.entry ?? []) {
      if (entry.search.mode === "include") {
        seenPage.add(key(entry.resource));
        includes.add(key(entry.resource));
      } else {
        assert.equal(entry.search.mode, "match");
        primary++;
        ids.push(key(entry.resource));
        if (follow) {
          const target = visible.get(key(entry.resource))[follow];
          for (const ref of [target].flat())
            if (visible.has(ref.reference)) expectedPageIncludes.add(ref.reference);
        }
      }
    }
    assert.equal(primary, expectedPage, c.name + " page size");
    assert.deepEqual(seenPage, expectedPageIncludes, c.name + " related people on page");
    url = page.link?.find((l: any) => l.relation === "next")?.url;
  }
  assert.deepEqual([...ids].sort(), [...c.expected].sort(), c.name + " matches");
  assert.deepEqual([...includes].sort(), [...(c.includes ?? [])].sort(), c.name + " includes");
  return { ids, pages };
}

// Keep the tracker fixture separate so existing unconstrained cases retain
// the original graph. Stoke sees all four. HAPI receives only A, B and C.
async function identifierCases() {
  const system = { system: "urn:members" };
  const fixture = [
    [system],
    [system, { system: "urn:other", value: "42" }],
    [{ ...system, value: "42" }],
    [system],
  ].map((identifier, i) => ({
    scope: i === 3 ? "ops" : "public",
    resource: { resourceType: "Practitioner", id: "token-" + "abcd"[i], identifier },
  }));
  await seed(db, fixture);
  // The last column pins observed HAPI 9.0.0 differences separately from
  // the R4 expectation. A change on either side requires review.
  const checks: [string, string, string?][] = [
    ["identifier=urn:members|", "abc", "c"],
    ["identifier=urn:members|42", "c"],
    ["identifier=42", "bc"],
    ["identifier:missing=false", "abc", "bc"],
    ["identifier:not=urn:members|", "", "ab"],
    ["identifier=urn:other|42", "b"],
    ["identifier=|42", ""],
    ["identifier=urn:members|&identifier=urn:other|42", "b", ""],
  ];
  const keys = (letters: string) => [...letters].map(id => "Practitioner/token-" + id);
  for (const [name, letters, baseline = letters] of checks) {
    const c = {
      name, scopes: ["public"],
      path: "Practitioner?_id=token-a,token-b,token-c,token-d&_sort=_id&_count=2&" + name,
      expected: keys(letters),
    };
    project(c, fixture);
    const stoke = await collect(c, false);
    assert.deepEqual(stoke.ids, c.expected, name + " engine order");
    const other = await collect({ ...c, expected: keys(baseline) }, true);
    assert.deepEqual(other.ids, keys(baseline), name + " HAPI order");
    console.log(letters === baseline ? "Match" : "Known difference", name,
      { stoke: stoke.ids, hapi: other.ids });
  }
}

const dates = new Map(records.map(({ resource: r }) => [key(r), r.date ?? r.authoredOn]));
let skipped = 0,
  ties = 0,
  pages = 0;
try {
  await initialize(db);
  await seed(db, records);
  // Load the complete graph first. Partial delegations with missing
  // reference targets run last, after all full-scope cases.
  const rank = (c: Case) => (c.only ? 0 : projected(c).length);
  for (const c of [...cases].sort((a, b) => rank(b) - rank(a))) {
    const actual = await collect(c, false);
    assert.deepEqual(actual.ids, c.expected, c.name + " engine order");
    if (/[?&](tracker|space)=/.test(c.path)) {
      console.log("Stoke-only parameter", c.name);
      skipped++;
      continue;
    }
    project(c);
    const other = await collect(c, true);
    pages += other.pages;
    assert.deepEqual(
      actual.ids.map((id) => dates.get(id)),
      other.ids.map((id) => dates.get(id)),
      c.name + " sort dates"
    );
    if (actual.ids.join() !== other.ids.join()) {
      ties++;
      console.log("Equal dates", c.name, other.ids.join(","));
    } else console.log("Match", c.name, other.pages);
  }
  console.log({ engine: cases.length, hapi: cases.length - skipped, pages, ties, skipped });
  await identifierCases();
} finally {
  await db.close();
}
