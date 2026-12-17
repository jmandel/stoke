// Run from src/engine/search/contained-optin.test.ts inside a temporary source
// tree whose src/engine/metadata/r4.json was built by generateProfile() with
// `"contained": true`.
// Modes:
//   - "unit": fast no-PG checks (distinct generation, CapabilityStatement, 10-hop chain bounds, shared sort compiler)
//   - "stoke-pg": full PG16 verification (all 14/14 independent Woodear probes, BinaryFiles isolation,
//                 parent/sibling chains, 10-hop live PG16 chain, forward _include, composites,
//                 text/modifiers, decimal cloneResource, live revocation, stale-503 -> rebuildGeneration -> verifyIndex)
//   - "broad-pg": PG16 verification on broad+contained profile (shared sort compiler on quantity/Range/special,
//                 contained phonetic multi-word correlation, Location.near, generalized composites, stale-503 -> rebuild)
import { SQL } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NS } from "../src/model";
import { authorityScope, policyResource, resolveAccess } from "../src/engine/access";
import { verifyIndex } from "../src/engine/archive";
import { BinaryFiles } from "../src/engine/blobs";
import { digestUrl } from "../src/engine/blobs/pointer";
import { controls } from "../src/engine/conformance/inventory";
import { capability } from "../src/engine/capability";
import { append, transaction } from "../src/engine/commit";
import { rebuildGeneration, requireGeneration, rollbackGeneration } from "../src/engine/generations";
import { containedEnabled, generation } from "../src/engine/metadata";
import { plan } from "../src/engine/query";
import { Engine, initialize, seed, type Access, type AccessSource } from "../src/engine/store";
import { parseResource, serializeResource, validateResource } from "../src/engine/wire";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Error("Assertion failed: " + msg);
}
function eq(actual: unknown, expected: unknown, msg: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw Error(`${msg}: expected ${e}, got ${a}`);
}

const mode = process.argv[2] as "unit" | "stoke-pg" | "broad-pg";
const defaultGen = process.argv[3]!;

assert(containedEnabled === true, "containedEnabled must be true in opt-in build");
assert(generation !== defaultGen, "contained:true build must have a distinct generation fingerprint");

const cap = capability();
validateResource(cap);
const controlNames = controls.map((c) => c.name);
assert(controlNames.includes("_contained"), "controls must advertise _contained when enabled");
assert(controlNames.includes("_containedType"), "controls must advertise _containedType when enabled");
assert(cap.rest[0].documentation.includes("_contained —"), "CapabilityStatement must document _contained when enabled");
assert(cap.rest[0].documentation.includes("_containedType —"), "CapabilityStatement must document _containedType when enabled");

if (mode === "unit") {
  // 1. Woodear 10-hop chain reproducer must remain strictly linear (never exponential 1.4MB / 5,118 binds!)
  const tenHop = plan("Task", new URLSearchParams([["part-of:Task.".repeat(10) + "status", "requested"]]));
  assert(
    tenHop.sql.length <= 15_000,
    `10-hop chain SQL length exploded: ${tenHop.sql.length} chars (expected <= 15000)`
  );
  assert(
    tenHop.values.length <= 50,
    `10-hop chain bind count exploded: ${tenHop.values.length} binds (expected <= 50)`
  );

  // 2. Also verify 10-hop chain starting from a contained root stays strictly linear!
  const tenHopContained = plan(
    "Task",
    new URLSearchParams([
      ["_contained", "true"],
      ["_containedType", "contained"],
      ["part-of:Task.".repeat(10) + "status", "requested"],
    ])
  );
  assert(
    tenHopContained.sql.length <= 15_000,
    `10-hop contained chain SQL length exploded: ${tenHopContained.sql.length} chars`
  );
  assert(
    tenHopContained.values.length <= 50,
    `10-hop contained chain bind count exploded: ${tenHopContained.values.length} binds`
  );

  // 3. Shared sort compiler checks (composite rejected in both ordinary & contained)
  for (const qs of ["_sort=characteristic-value", "_contained=true&_sort=characteristic-value"]) {
    let threw = false;
    try {
      plan("Group", new URLSearchParams(qs));
    } catch {
      threw = true;
    }
    assert(threw, `Composite sort must be rejected: ${qs}`);
  }

  // Counts skip sort SQL, but the same field count limit still applies.
  for (const control of ["_summary=count", "_count=0"]) {
    const qs = "_contained=true&" + control + "&_sort=" + Array(12).fill("family").join(",");
    plan("Practitioner", new URLSearchParams(qs));
    let rejected = false;
    try {
      plan("Practitioner", new URLSearchParams(qs + ",given"));
    } catch {
      rejected = true;
    }
    assert(rejected, `Count-only sort must reject a thirteenth key: ${control}`);
  }

  console.log(
    JSON.stringify({
      ok: "CONTAINED_UNIT_OK",
      generation,
      tenHopSqlLen: tenHop.sql.length,
      tenHopBinds: tenHop.values.length,
      tenHopContainedSqlLen: tenHopContained.sql.length,
      tenHopContainedBinds: tenHopContained.values.length,
    })
  );
  process.exit(0);
}

const dsn = process.env.ENGINE_TEST_DB!;
const base = "http://localhost/fhir";

async function withDb<T>(prefix: string, run: (db: SQL) => Promise<T>): Promise<T> {
  const dbName = `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 14)}`;
  const admin = new SQL(dsn);
  await admin.unsafe("create database " + dbName);
  const u = new URL(dsn);
  u.pathname = "/" + dbName;
  const db = new SQL(u.href, { max: 4 });
  try {
    await initialize(db);
    return await run(db);
  } finally {
    await db.close();
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.close();
  }
}

if (mode === "stoke-pg") {
  // --- Part A: Exact 14 independent Woodear review probes (contained-review.test.ts) ---
  await withDb("f1_review", async (db) => {
    const engine = new Engine(db, base);
    const auth = (user: string, issue?: string): AccessSource => (tx) =>
      resolveAccess(
        tx,
        user
          ? {
              actor: user,
              epoch: "1",
              practitioner: "Practitioner/" + user,
              ...(issue ? { delegation: { scope: "ops", issue: "Task/" + issue } } : {}),
            }
          : null
      );
    const anon = auth(""),
      full = auth("named"),
      del = auth("named", "one"),
      denied = auth("stranger", "one");
    const child = "_contained=true&_containedType=contained";

    function parent(id: string, frag: string, family: string) {
      return {
        resourceType: "Task",
        id,
        status: "requested",
        intent: "order",
        owner: { reference: "#" + frag },
        contained: [
          {
            resourceType: "Practitioner",
            id: frag,
            name: [{ family }],
            identifier: [{ assigner: { reference: "#org" } }],
          },
          { resourceType: "Organization", id: "org", name: "Org " + id, partOf: { reference: "#top" } },
          { resourceType: "Organization", id: "top", name: "Top " + id },
          { resourceType: "Organization", id: "extra", name: "Extra" },
        ],
      };
    }

    const pack = (scope: string, ...rs: any[]) => rs.map((resource) => ({ scope, resource }));
    await seed(db, [
      ...pack(
        "public",
        parent("a", "z", "Visible"),
        parent("b", "a", "Visible"),
        parent("c", "a", "Visible"),
        { resourceType: "Practitioner", id: "shared", active: true },
        { resourceType: "Organization", id: "shared", active: true },
        {
          resourceType: "Task",
          id: "standalone",
          status: "requested",
          intent: "order",
          owner: { reference: "Practitioner/shared" },
        },
        { resourceType: "Practitioner", id: "named", active: true },
        { resourceType: "Practitioner", id: "stranger", active: true }
      ),
      ...pack(
        "ops",
        { resourceType: "Basic", id: "ops", code: { text: "Tracker" } },
        parent("one", "sec1", "Secret"),
        parent("two", "sec2", "Secret")
      ),
      ...pack(
        authorityScope,
        policyResource({
          id: "ops-access",
          scope: "ops",
          root: "Basic/ops",
          managers: ["Practitioner/demo"],
          readers: [{ kind: "person", reference: "Practitioner/named" }],
        }),
        parent("auth", "never", "Secret")
      ),
    ]);

    async function get(user: AccessSource, q: string, kind = "Practitioner", method: "GET" | "POST" = "GET") {
      const url = base + "/" + kind + (method === "GET" ? "?" + q : "/_search");
      const request = new Request(
        url,
        method === "POST"
          ? { method, headers: { "content-type": "application/x-www-form-urlencoded" }, body: q }
          : {}
      );
      const res = await engine.handle(request, user);
      return { status: res.status, body: (await res.json()) as any };
    }
    const names = (b: any) => (b.entry ?? []).map((e: any) => e.resource.id);

    // Case 1: Live grants GET, POST, count, children, deduplicated containers
    for (const method of ["GET", "POST"] as const)
      for (const [g, expected] of [
        [anon, []],
        [full, ["sec1", "sec2"]],
        [del, ["sec1"]],
        [denied, []],
      ] as const) {
        const r = await get(g, child + "&family=Secret&_total=accurate", "Practitioner", method);
        eq(r.status, 200, "case 1 status");
        eq(names(r.body), [...expected], "case 1 names");
        eq(r.body.total, expected.length, "case 1 total");
        const count = await get(g, "_contained=true&family=Secret&_summary=count", "Practitioner", method);
        eq(count.body.total, expected.length, "case 1 count total");
        eq(names(count.body), [], "case 1 count entries");
      }

    // Case 2: Cursor rechecks delegation, stable duplicate fragment IDs across parents
    const first = await get(full, child + "&_count=1");
    const next = first.body.link.find((l: any) => l.relation === "next").url;
    eq((await engine.handle(new Request(next), del)).status, 410, "case 2 del 410");
    eq((await engine.handle(new Request(next), anon)).status, 410, "case 2 anon 410");
    const seen = [first.body.entry[0].fullUrl];
    let url = next;
    while (url && seen.length < 8) {
      const page = (await (await engine.handle(new Request(url), full)).json()) as any;
      seen.push(...page.entry.map((e: any) => e.fullUrl));
      url = page.link.find((l: any) => l.relation === "next")?.url;
    }
    eq(new Set(seen).size, 5, "case 2 unique fullUrls");
    eq(seen.length, 5, "case 2 total fullUrls");

    // Case 3: Container projection preserves transitive fragments only
    const c3 = await get(anon, "_contained=true&family=Visible&_elements=Task.owner");
    eq(c3.body.total, 3, "case 3 total");
    eq(c3.body.entry[0].resource.contained.map((c: any) => c.id), ["z", "org", "top"], "case 3 transitive");
    validateResource(c3.body);

    // Case 4: Contained result with retained sibling ref passes wire validation
    const c4 = await get(anon, child + "&family=Visible&_elements=identifier");
    eq(c4.body.total, 3, "case 4 total");
    validateResource(c4.body);

    // Case 5: Child order by _id uses child IDs
    eq(names((await get(anon, child + "&_sort=_id")).body), ["a", "a", "z"], "case 5 sort _id");

    // Case 6: Summary count held regardless of parameter order
    eq(names((await get(anon, child + "&_count=1&_summary=count")).body), [], "case 6 order A");
    eq(names((await get(anon, child + "&_summary=count&_count=1")).body), [], "case 6 order B");

    // Case 7: Repeated _elements allowed
    eq((await get(anon, child + "&_elements=name&_elements=identifier")).status, 200, "case 7 repeated _elements");

    // Case 8: Bare reference ambiguity checks apply to both
    eq((await get(anon, "owner=shared", "Task")).status, 400, "case 8 normal");
    eq((await get(anon, "_contained=both&owner=shared", "Task")).status, 400, "case 8 both");

    // Case 9: Chain on local contained refs
    const c9 = await get(anon, "owner:Practitioner.family=Visible", "Task");
    eq(c9.status, 200, "case 9 status");
    eq(names(c9.body), ["a", "b", "c"], "case 9 names");
    // Each parent has the same child IDs and occurrence numbers. Only A's
    // organization points at a sibling named "Top a".
    const sibling = await get(anon, child + "&partof:Organization.name=Top%20a", "Organization");
    eq(sibling.status, 200, "case 9 sibling status");
    eq(sibling.body.entry.map((e: any) => e.fullUrl), [base + "/Task/a#org"], "case 9 sibling parent");

    // Case 10: Read-only batch returns delegated private match
    const c10Req = new Request(base, {
      method: "POST",
      headers: { "content-type": "application/fhir+json" },
      body: JSON.stringify({
        resourceType: "Bundle",
        type: "batch",
        entry: [{ request: { method: "GET", url: "Practitioner?" + child + "&family=Secret" } }],
      }),
    });
    const c10 = (await (await engine.handle(c10Req, del)).json()) as any;
    eq(names(c10.entry[0].resource), ["sec1"], "case 10 batch");

    // Case 11: Temporal date filters match contained terms
    await seed(db, [
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "dates",
          status: "requested",
          intent: "order",
          focus: { reference: "#lib" },
          contained: [
            { resourceType: "Library", id: "lib", type: { text: "Library" }, status: "active", date: "2026-01-02",
              url: "http://example.org/lib", version: "1" },
          ],
        },
      },
    ]);
    eq(names((await get(anon, child, "Library")).body), ["lib"], "case 11 unfiltered");
    eq(names((await get(anon, child + "&date=2026", "Library")).body), ["lib"], "case 11 date=2026");
    eq(names((await get(anon, child + "&url=http://example.org/lib", "Library")).body), ["lib"], "case 11 url");
    eq(names((await get(anon, child + "&url=http://example.org/lib|1", "Library")).body), ["lib"], "case 11 url|version");

    // Case 12: Typed Group container carries restrictedResult marker
    await seed(db, [
      {
        scope: "ops",
        resource: {
          resourceType: "Group",
          id: "private-group",
          type: "practitioner",
          actual: true,
          member: [{ entity: { reference: "#inside" } }],
          contained: [{ resourceType: "Practitioner", id: "inside", name: [{ family: "Isolated" }] }],
        },
      },
    ]);
    const direct = await get(full, "_id=private-group", "Group");
    const c12 = await get(full, "_contained=true&family=Isolated");
    eq(c12.body.entry[0].resource.id, "private-group", "case 12 group id");
    eq(direct.body.entry[0].search.extension?.length, 1, "case 12 direct marker");
    eq(c12.body.entry[0].search.extension, direct.body.entry[0].search.extension, "case 12 container marker");

    // Case 13: Unsupported Task _facet returns 400
    eq((await get(anon, "_contained=true&_facet=status", "Task")).status, 400, "case 13 facet 400");

    // Case 14: Unsupported token :text returns 400 in normal and _contained=true
    eq((await get(anon, "status:text=requested", "Task")).status, 400, "case 14 normal");
    eq((await get(anon, "_contained=true&status:text=requested", "Task")).status, 400, "case 14 contained");
  });

  // --- Part B: BinaryFiles isolation, 10-hop live chain, parent/sibling chains, _include, composites,
  //             lossless decimal cloneResource, live revocation, stale-503 -> rebuildGeneration -> verifyIndex ---
  const blobDir = await mkdtemp(join(tmpdir(), "f1-blobs-"));
  try {
    await withDb("f1_full", async (db) => {
      const files = new BinaryFiles(blobDir);
      const engine = new Engine(db, base, files);
      const pub: Access = { actor: "pub", epoch: "1", scopes: ["public"] };
      const priv: Access = { actor: "priv", epoch: "1", scopes: ["public", "ops"] };
      const liveAuth = (user: string): AccessSource => (tx) =>
        resolveAccess(tx, { actor: user, epoch: "1", practitioner: "Practitioner/" + user });

      async function req(grant: AccessSource, path: string, init?: RequestInit) {
        const res = await engine.handle(new Request(base + path, init), grant);
        return { status: res.status, body: (await res.json()) as any };
      }
      const fullUrls = (b: any) => (b.entry ?? []).map((e: any) => e.fullUrl);
      const includeUrls = (b: any) =>
        (b.entry ?? []).filter((e: any) => e.search?.mode === "include").map((e: any) => e.fullUrl);

      // Stage real on-disk private & public Binary files
      await transaction(
        db,
        { actor: "setup", scope: "ops", files },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: "PUT", url: "Binary/secret-bin" },
              resource: {
                resourceType: "Binary",
                id: "secret-bin",
                contentType: "text/plain",
                data: Buffer.from("TOP-SECRET-BYTES").toString("base64"),
              },
            },
          ],
        }
      );
      await transaction(
        db,
        { actor: "setup", scope: "public", files },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: "PUT", url: "Binary/pub-bin" },
              resource: {
                resourceType: "Binary",
                id: "pub-bin",
                contentType: "text/plain",
                data: Buffer.from("PUBLIC-BYTES").toString("base64"),
              },
            },
          ],
        }
      );
      const [storedSecret] = await db`select body from revision where key='Binary/secret-bin' and version=1`;
      const secretBlobHash = parseResource(storedSecret.body)._data.extension.find(
        (e: any) => e.url === digestUrl
      ).valueString;

      // Build a 10-hop chain mixing standalone Tasks (h0..h8) and a contained Task (#h10) at the tail!
      const chainTasks: any[] = [];
      for (let i = 0; i <= 8; i++) {
        chainTasks.push({
          resourceType: "Task",
          id: `hop-${i}`,
          status: "draft",
          intent: "order",
          partOf: [{ reference: `Task/hop-${i + 1}` }],
        });
      }
      chainTasks.push({
        resourceType: "Task",
        id: "hop-9",
        status: "draft",
        intent: "order",
        partOf: [{ reference: "#hop-10" }],
        contained: [{ resourceType: "Task", id: "hop-10", status: "requested", intent: "order" }],
      });

      await seed(db, [
        ...chainTasks.map((resource) => ({ scope: "public", resource })),
        { scope: "public", resource: { resourceType: "Practitioner", id: "p-stand", active: true } },
        { scope: "public", resource: { resourceType: "Practitioner", id: "revocable", active: true } },
        { scope: "public", resource: { resourceType: "Organization", id: "org-vis", name: "VisibleOrg" } },
        { scope: "ops", resource: { resourceType: "Organization", id: "org-priv", name: "PrivateOrg" } },
        { scope: "ops", resource: { resourceType: "Basic", id: "ops-root", code: { text: "Tracker" } } },
        {
          scope: authorityScope,
          resource: policyResource({
            id: "ops-policy",
            scope: "ops",
            root: "Basic/ops-root",
            managers: ["Practitioner/p-stand"],
            readers: [{ kind: "person", reference: "Practitioner/revocable" }],
          }),
        },
        {
          scope: "ops",
          resource: {
            resourceType: "Task",
            id: "t-priv-1",
            status: "requested",
            intent: "order",
            owner: { reference: "#sec-1" },
            contained: [{ resourceType: "Practitioner", id: "sec-1", name: [{ family: "RevokeTarget" }] }],
          },
        },
        {
          scope: "ops",
          resource: {
            resourceType: "Task",
            id: "t-priv-2",
            status: "requested",
            intent: "order",
            owner: { reference: "#sec-2" },
            contained: [{ resourceType: "Practitioner", id: "sec-2", name: [{ family: "RevokeTarget" }] }],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "DocumentReference",
            id: "doc-forged",
            status: "current",
            content: [{ attachment: { url: "#forged-bin" } }],
            contained: [
              {
                resourceType: "Binary",
                id: "forged-bin",
                contentType: "text/plain",
                _data: { extension: [{ url: digestUrl, valueString: secretBlobHash }] },
              },
            ],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "DocumentReference",
            id: "doc-inline",
            status: "current",
            content: [{ attachment: { url: "#inline-bin" } }],
            contained: [
              {
                resourceType: "Binary",
                id: "inline-bin",
                contentType: "text/plain",
                data: Buffer.from("INLINE-BYTES").toString("base64"),
              },
            ],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Practitioner",
            id: "parent-p",
            active: true,
            contained: [
              {
                resourceType: "PractitionerRole",
                id: "role-sib",
                practitioner: { reference: "#" },
                organization: { reference: "#sib-org" },
              },
              { resourceType: "Organization", id: "sib-org", name: "SiblingOrg" },
              {
                resourceType: "PractitionerRole",
                id: "role-ext-vis",
                practitioner: { reference: "#" },
                organization: { reference: "Organization/org-vis" },
              },
              {
                resourceType: "PractitionerRole",
                id: "role-ext-priv",
                practitioner: { reference: "#" },
                organization: { reference: "Organization/org-priv" },
              },
            ],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Task",
            id: "t-comp",
            status: "requested",
            intent: "order",
            focus: { reference: "#g-comp" },
            contained: [
              {
                resourceType: "Group",
                id: "g-comp",
                type: "person",
                actual: true,
                characteristic: [
                  { code: { coding: [{ system: "urn:c", code: "eligible" }] }, valueBoolean: true, exclude: false },
                  { code: { coding: [{ system: "urn:c", code: "verified" }] }, valueBoolean: false, exclude: false },
                ],
              },
              {
                resourceType: "Composition",
                id: "c-action",
                status: "final",
                type: { text: "minutes" },
                date: "2026-04-01",
                author: [{ reference: "Practitioner/p-stand" }],
                title: "Action",
                extension: [
                  {
                    url: NS + "/StructureDefinition/action-item",
                    extension: [
                      { url: "owner", valueReference: { reference: "Practitioner/p-stand" } },
                      { url: "done", valueBoolean: true },
                    ],
                  },
                  {
                    url: NS + "/StructureDefinition/action-item",
                    extension: [
                      { url: "owner", valueReference: { reference: "Practitioner/revocable" } },
                      { url: "done", valueBoolean: false },
                    ],
                  },
                ],
              },
              {
                resourceType: "Communication",
                id: "comm-inner",
                status: "completed",
                text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">quorum check</div>' },
                payload: [{ contentString: "ballot review approved" }],
              },
            ],
          },
        },
        {
          scope: "public",
          resource: {
            resourceType: "Patient",
            id: "pat-container",
            generalPractitioner: [{ reference: "#pat-prac" }],
            contained: [
              { resourceType: "Practitioner", id: "pat-prac", name: [{ family: "PatientDoctor" }] },
              parseResource(
                '{"resourceType":"Observation","id":"obs-1","status":"final","code":{"text":"d"},"valueQuantity":{"value":1.50,"unit":"mg"}}'
              ),
              parseResource(
                '{"resourceType":"Observation","id":"obs-2","status":"final","code":{"text":"d"},"valueQuantity":{"value":2.00,"unit":"mg"}}'
              ),
            ],
          },
        },
      ]);

      // 1. Live 10-hop chain on PG16 mixing standalone hops 0..9 + contained #hop-10!
      const r10 = await req(pub, `/Task?${"part-of:Task.".repeat(10)}status=requested`);
      eq(r10.status, 200, "10-hop live PG16 status");
      eq(fullUrls(r10.body), [`${base}/Task/hop-0`], "10-hop live PG16 hit");

      // 2. Real on-disk BinaryFiles isolation (ingress 400 + egress GET/POST/batch zero-leak)
      let rejectedSmuggle = false;
      try {
        await transaction(
          db,
          { actor: "attacker", scope: "public", files },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              {
                request: { method: "PUT", url: "DocumentReference/doc-smuggle" },
                resource: {
                  resourceType: "DocumentReference",
                  id: "doc-smuggle",
                  status: "current",
                  content: [{ attachment: { url: "#smuggled" } }],
                  contained: [
                    {
                      resourceType: "Binary",
                      id: "smuggled",
                      contentType: "text/plain",
                      _data: { extension: [{ url: digestUrl, valueString: secretBlobHash }] },
                    },
                  ],
                },
              },
            ],
          }
        );
      } catch (e: any) {
        rejectedSmuggle = String(e.message).includes("Reserved Binary extension");
      }
      assert(rejectedSmuggle, "Ingress must reject forged digestUrl inside contained Binary");

      const rBin = await req(pub, "/Binary?_contained=both&_containedType=contained");
      eq(rBin.status, 200, "binary search status");
      const binByUrl = new Map<string, any>(rBin.body.entry.map((e: any) => [e.fullUrl, e.resource]));
      eq(binByUrl.get(`${base}/Binary/pub-bin`)?.data, Buffer.from("PUBLIC-BYTES").toString("base64"), "standalone Binary hydrated");
      eq(binByUrl.get(`${base}/DocumentReference/doc-inline#inline-bin`)?.data, Buffer.from("INLINE-BYTES").toString("base64"), "inline contained Binary intact");
      eq(binByUrl.get(`${base}/DocumentReference/doc-forged#forged-bin`)?.data, undefined, "forged contained Binary NOT hydrated");
      assert(!JSON.stringify(rBin.body).includes(Buffer.from("TOP-SECRET-BYTES").toString("base64")), "secret blob never leaked");

      // 3. Parent (#) and sibling (#sib-org) reference chains + container-aware wire validation
      const rSib = await req(
        pub,
        "/PractitionerRole?_contained=true&_containedType=contained&organization:Organization.name=SiblingOrg"
      );
      eq(fullUrls(rSib.body), [`${base}/Practitioner/parent-p#role-sib`], "sibling chain");
      validateResource(rSib.body);
      const rParentRef = await req(
        pub,
        "/PractitionerRole?_contained=true&_containedType=contained&practitioner:Practitioner.active=true&_sort=_id"
      );
      eq(fullUrls(rParentRef.body), [
        `${base}/Practitioner/parent-p#role-ext-priv`,
        `${base}/Practitioner/parent-p#role-ext-vis`,
        `${base}/Practitioner/parent-p#role-sib`,
      ], "parent # reference chain");

      // 4. Direct forward _include from _containedType=contained respects RLS
      eq(
        includeUrls(
          (await req(pub, "/PractitionerRole?_contained=true&_containedType=contained&_include=PractitionerRole:organization")).body
        ),
        [`${base}/Organization/org-vis`],
        "forward _include public RLS"
      );
      eq(
        includeUrls(
          (await req(priv, "/PractitionerRole?_contained=true&_containedType=contained&_include=PractitionerRole:organization")).body
        ).sort(),
        [`${base}/Organization/org-priv`, `${base}/Organization/org-vis`],
        "forward _include private RLS"
      );

      // 5. Contained composites & crossed-pair rejection
      eq(
        fullUrls((await req(pub, "/Group?_contained=true&_containedType=contained&characteristic-value=eligible$true")).body),
        [`${base}/Task/t-comp#g-comp`],
        "contained Group composite match"
      );
      eq(
        fullUrls((await req(pub, "/Group?_contained=true&_containedType=contained&characteristic-value=eligible$false")).body),
        [],
        "contained Group composite crossed rejection"
      );
      eq(
        fullUrls((await req(pub, "/Composition?_contained=true&_containedType=contained&action-owner-state=Practitioner/p-stand$true")).body),
        [`${base}/Task/t-comp#c-action`],
        "contained Composition composite match"
      );
      eq(
        fullUrls((await req(pub, "/Composition?_contained=true&_containedType=contained&action-owner-state=Practitioner/p-stand$false")).body),
        [],
        "contained Composition composite crossed rejection"
      );

      // 6. Contained Communication text (_text, payload-text, _content) & lossless decimal cloneResource
      eq(
        fullUrls((await req(pub, '/Communication?_contained=true&_containedType=contained&payload-text="ballot review"')).body),
        [`${base}/Task/t-comp#comm-inner`],
        "contained payload-text phrase"
      );
      eq(
        fullUrls((await req(pub, "/Communication?_contained=true&_containedType=contained&_content=approved")).body),
        [`${base}/Task/t-comp#comm-inner`],
        "contained _content"
      );
      const obsRes = await engine.handle(
        new Request(base + "/Observation?_contained=true&_containedType=contained&_elements=valueQuantity&_sort=_id"),
        pub
      );
      const obsText = await obsRes.text();
      assert(obsText.includes('"value":1.50') && obsText.includes('"value":2.00'), "lossless decimal cloneResource");

      // 7. Live revocation invalidates contained cursor (410)
      const revP1 = await req(
        liveAuth("revocable"),
        "/Practitioner?_contained=true&_containedType=contained&family=RevokeTarget&_count=1"
      );
      eq(revP1.status, 200, "revoke page 1");
      const revNext = revP1.body.link.find((l: any) => l.relation === "next").url;
      await db.begin(async (tx) => {
        const [r] = await tx`update resource set current_version=current_version+1
          where key='Basic/ops-policy' returning current_version`;
        await requireGeneration(tx, true);
        await append(
          tx,
          policyResource({
            id: "ops-policy",
            scope: "ops",
            root: "Basic/ops-root",
            managers: ["Practitioner/p-stand"],
            readers: [],
          }),
          r.current_version
        );
      });
      eq((await engine.handle(new Request(revNext), liveAuth("revocable"))).status, 410, "live revocation 410");

      // 8. Stale generation 15 -> 503 -> rebuildGeneration(db) (with concurrent Observation write) -> verifyIndex -> rollback -> 200
      await db.begin(async (tx) => {
        await tx`set local row_security=off`;
        await tx`delete from indexed_term where code like '@contained:%' or code like '@c:%' or code like '@c-%' or code like '@cc:%' or code like '@cc-%'`;
        await tx`update index_build set definition=${defaultGen}`;
      });
      eq((await req(pub, "/Practitioner?_contained=true&family=PatientDoctor")).status, 503, "stale gen 15 must return 503");

      let wroteConcurrent = false;
      const rebuilt = await rebuildGeneration(db, {
        batchSize: 4,
        onBatch: async () => {
          if (wroteConcurrent) return;
          wroteConcurrent = true;
          await db.begin(async (tx) => {
            await tx`set local row_security=off`;
            const body = serializeResource({
              resourceType: "Observation",
              id: "obs-conc",
              status: "final",
              code: { text: "c" },
              performer: [{ reference: "#c-conc" }],
              contained: [{ resourceType: "Practitioner", id: "c-conc", name: [{ family: "ConcurrentDoc" }] }],
              meta: { versionId: "1", lastUpdated: new Date().toISOString() },
            });
            await tx`insert into resource(key,kind,scope,current_version,deleted) values ('Observation/obs-conc','Observation','public',1,false)`;
            await tx`insert into revision(key,scope,version,body) values ('Observation/obs-conc','public',1,${body})`;
          });
        },
      });
      eq(rebuilt.generation, generation, "rebuildGeneration publishes contained generation");
      assert(wroteConcurrent, "concurrent write executed");
      await verifyIndex(db);
      eq(
        fullUrls((await req(pub, "/Practitioner?_contained=true&_containedType=contained&family=PatientDoctor")).body),
        [`${base}/Patient/pat-container#pat-prac`],
        "Patient container indexed after rebuild"
      );
      eq(
        fullUrls((await req(pub, "/Practitioner?_contained=true&_containedType=contained&family=ConcurrentDoc")).body),
        [`${base}/Observation/obs-conc#c-conc`],
        "concurrent Observation container indexed after rebuild"
      );
      await rebuildGeneration(db, { batchSize: 8 });
      await rollbackGeneration(db, { batchSize: 8 });
      await verifyIndex(db);
    });
  } finally {
    await rm(blobDir, { recursive: true, force: true });
  }
  console.log(`CONTAINED_STOKE_PG_OK:${generation}`);
  process.exit(0);
}

if (mode === "broad-pg") {
  // Verify shared sort compiler (quantity, Range number, special rejection), phonetic multi-word
  // correlation, Location.near, and generalized composites on broad + contained:true!
  await withDb("f1_broad", async (db) => {
    const engine = new Engine(db, base);
    const pub: Access = { actor: "pub", epoch: "1", scopes: ["public"] };
    async function req(path: string) {
      const res = await engine.handle(new Request(base + path), pub);
      return { status: res.status, body: (await res.json()) as any };
    }
    const ids = (b: any) => (b.entry ?? []).map((e: any) => e.resource.id);

    await seed(db, [
      {
        scope: "public",
        resource: {
          resourceType: "Encounter",
          id: "enc-1",
          status: "finished",
          class: { code: "AMB" },
          contained: [
            // Quantity sort across UCUM kg vs g (500 g < 1 kg < 2500 g) on ChargeItem.quantity (installed in broad on 6d01842)
            {
              resourceType: "ChargeItem",
              id: "q-mid",
              status: "billable",
              code: { text: "mass" },
              subject: { reference: "#pat-smith" },
              quantity: { value: 1, system: "http://unitsofmeasure.org", code: "kg" },
            },
            {
              resourceType: "ChargeItem",
              id: "q-low",
              status: "billable",
              code: { text: "mass" },
              subject: { reference: "#pat-smith" },
              quantity: { value: 500, system: "http://unitsofmeasure.org", code: "g" },
            },
            {
              resourceType: "ChargeItem",
              id: "q-high",
              status: "billable",
              code: { text: "mass" },
              subject: { reference: "#pat-smith" },
              quantity: { value: 2500, system: "http://unitsofmeasure.org", code: "g" },
            },
            // Number Range sort on RiskAssessment.probability
            {
              resourceType: "RiskAssessment",
              id: "risk-hi",
              status: "final",
              subject: { reference: "#pat-smith" },
              prediction: [{ probabilityRange: { low: { value: 0.6 }, high: { value: 0.9 } } }],
            },
            {
              resourceType: "RiskAssessment",
              id: "risk-lo",
              status: "final",
              subject: { reference: "#pat-smith" },
              prediction: [{ probabilityDecimal: 0.25 }],
            },
            // Multi-word phonetic: #pat-smith has "John Smith"; #pat-john has "John Doe"; #pat-smyth-only has "Alice Smyth"
            { resourceType: "Patient", id: "pat-smith", name: [{ given: ["John"], family: "Smith" }] },
            { resourceType: "Patient", id: "pat-john", name: [{ given: ["John"], family: "Doe" }] },
            { resourceType: "Patient", id: "pat-smyth-only", name: [{ given: ["Alice"], family: "Smyth" }] },
            // Location.near (special)
            {
              resourceType: "Location",
              id: "loc-boston",
              name: "Boston",
              position: { longitude: -71.0589, latitude: 42.3601 },
            },
            {
              resourceType: "Location",
              id: "loc-sf",
              name: "SF",
              position: { longitude: -122.4194, latitude: 37.7749 },
            },
            // Generalized composite Library.context-type-quantity
            {
              resourceType: "Library",
              id: "lib-comp",
              status: "active",
              type: { text: "logic" },
              useContext: [
                {
                  code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "age" },
                  valueQuantity: { value: 18, system: "http://unitsofmeasure.org", code: "a" },
                },
                {
                  code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "focus" },
                  valueQuantity: { value: 50, system: "http://unitsofmeasure.org", code: "a" },
                },
              ],
            },
          ],
        },
      },
    ]);

    // 1. Shared sort compiler: quantity UCUM sort (asc & desc)
    const rQtyAsc = await req("/ChargeItem?_contained=true&_containedType=contained&_sort=quantity");
    eq(rQtyAsc.status, 200, "contained quantity sort asc status");
    eq(ids(rQtyAsc.body), ["q-low", "q-mid", "q-high"], "contained quantity sort asc");
    const rQtyDesc = await req("/ChargeItem?_contained=true&_containedType=contained&_sort=-quantity");
    eq(rQtyDesc.status, 200, "contained quantity sort desc status");
    eq(ids(rQtyDesc.body), ["q-high", "q-mid", "q-low"], "contained quantity sort desc");

    // 2. Shared sort compiler: number Range sort
    eq(
      ids((await req("/RiskAssessment?_contained=true&_containedType=contained&_sort=probability")).body),
      ["risk-lo", "risk-hi"],
      "contained Range number sort asc"
    );
    eq(
      ids((await req("/RiskAssessment?_contained=true&_containedType=contained&_sort=-probability")).body),
      ["risk-hi", "risk-lo"],
      "contained Range number sort desc"
    );

    // 3. Shared sort compiler: special Location.near rejected in BOTH ordinary & contained, while near search matches!
    eq((await req("/Location?_sort=near")).status, 400, "ordinary special sort 400");
    eq((await req("/Location?_contained=true&_sort=near")).status, 400, "contained special sort 400");
    eq(
      ids((await req("/Location?_contained=true&_containedType=contained&near=42.36|-71.06|5|km")).body),
      ["loc-boston"],
      "contained Location.near match"
    );

    // 4. Multi-word phonetic correlates strictly on ONE contained Patient (never crosses #pat-john + #pat-smyth-only!)
    eq(
      ids((await req("/Patient?_contained=true&_containedType=contained&phonetic=Jon+Smyth")).body),
      ["pat-smith"],
      "contained multi-word phonetic same-child correlation"
    );

    // 5. Generalized quantity composite inside contained Library (and crossed pair rejection!)
    eq(
      ids((await req("/Library?_contained=true&_containedType=contained&context-type-quantity=age$18||a")).body),
      ["lib-comp"],
      "contained generalized quantity composite match"
    );
    eq(
      ids((await req("/Library?_contained=true&_containedType=contained&context-type-quantity=age$50||a")).body),
      [],
      "contained generalized quantity composite crossed rejection"
    );

    // 6. Stale generation 503 -> rebuildGeneration(db) -> verifyIndex(db) -> 200
    await db`update index_build set definition=${defaultGen}`;
    eq((await req("/Location?_contained=true&near=42.36|-71.06|5|km")).status, 503, "broad stale 503");
    await rebuildGeneration(db, { batchSize: 4 });
    await verifyIndex(db);
    eq((await req("/Location?_contained=true&near=42.36|-71.06|5|km")).status, 200, "broad rebuilt 200");
  });
  console.log(`CONTAINED_BROAD_PG_OK:${generation}`);
  process.exit(0);
}

throw Error("Unknown mode: " + mode);
