// Cross-cutting Q7 PG16 verification fixture executed across default Stoke,
// minimal build-up, and broad (1,531-param) builds.
import { SQL } from "bun";
import { capability } from "../src/engine/capability";
import { generation, parametersFor } from "../src/engine/metadata";
import { plan } from "../src/engine/query";
import { practitionerCompartmentTypes } from "../src/engine/search/compartment";
import { Engine, initialize, seed, type Access } from "../src/engine/store";
import { validateResource } from "../src/engine/wire";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Error("Assertion failed: " + msg);
}

const mode = process.argv[2] as "default" | "minimal" | "broad";
const dsn = process.env.ENGINE_TEST_DB!;
const base = "http://localhost/fhir";
const publicGrant: Access = { actor: "viewer", epoch: "1", scopes: ["public"] };
const changedEpochGrant: Access = { actor: "viewer", epoch: "2", scopes: ["public"] };
const allGrant: Access = { actor: "admin", epoch: "1", scopes: ["public", "private"] };

assert(mode === "default" || mode === "minimal" || mode === "broad", "Invalid mode: " + mode);

const cap = capability();
validateResource(cap);

// 1. CapabilityStatement parity check: EVERY advertised searchParam, sort,
//    searchInclude, and searchRevInclude must compile cleanly, and every
//    advertised searchParam must reject :invalid-probe!
const sampleVal: Record<string, string> = {
  token: "probe",
  string: "probe",
  reference: "probe",
  uri: "https://example.org/probe",
  date: "2026-01-01",
  number: "1",
  quantity: "1",
  special: "_id eq probe",
};
let advParams = 0;
let advIncludes = 0;
let advRevIncludes = 0;
for (const r of cap.rest[0].resource) {
  const installed = parametersFor(r.type);
  for (const p of r.searchParam) {
    let val = p.type === "special" && p.name === "near" ? "42.36|-71.06|5|km" : sampleVal[p.type];
    if (p.type === "composite") {
      if (p.name === "action-owner-state") {
        val = "Practitioner/probe$true";
      } else {
        const def = installed.find((x) => x.code === p.name);
        val =
          def?.component
            ?.map((c) => {
              const cp = installed.find((x) => x.url === c.definition);
              return cp ? sampleVal[cp.type] : "1";
            })
            .join("$") ?? "1$1";
      }
    }
    plan(r.type, new URLSearchParams([[p.name, val]]));
    let modRejected = false;
    try {
      plan(r.type, new URLSearchParams([[p.name + ":invalid-probe", "probe"]]));
    } catch {
      modRejected = true;
    }
    assert(modRejected, `${mode}: ${r.type}.${p.name}:invalid-probe must be rejected`);
    advParams++;
  }
  for (const inc of r.searchInclude ?? []) {
    plan(r.type, new URLSearchParams([["_include", inc]]));
    advIncludes++;
  }
  for (const rev of r.searchRevInclude ?? []) {
    plan(r.type, new URLSearchParams([["_revinclude", rev]]));
    advRevIncludes++;
  }
}

const dbName = `q7_${mode}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
const admin = new SQL(dsn);
await admin.unsafe("create database " + dbName);
const url = new URL(dsn);
url.pathname = "/" + dbName;
const db = new SQL(url.href, { max: 4 });

try {
  await initialize(db);
  const engine = new Engine(db, base);

  async function req(
    path: string,
    params: [string, string][] = [],
    opts: {
      grant?: Access;
      method?: "GET" | "POST";
      headers?: Record<string, string>;
      contentType?: string;
    } = {}
  ) {
    const grant = opts.grant ?? publicGrant;
    const method = opts.method ?? "GET";
    const qs = new URLSearchParams(params);
    const hdrs: Record<string, string> = { ...(opts.headers ?? {}) };
    let request: Request;
    if (method === "GET") {
      const target = path ? `${base}/${path}` : base;
      const full = qs.toString() ? `${target}?${qs.toString()}` : target;
      request = new Request(full, { headers: hdrs });
    } else {
      hdrs["content-type"] = opts.contentType ?? "application/x-www-form-urlencoded; charset=utf-8";
      const target = path ? `${base}/${path}/_search` : `${base}/_search`;
      request = new Request(target, {
        method: "POST",
        headers: hdrs,
        body: qs.toString(),
      });
    }
    const res = await engine.handle(request, grant);
    return {
      status: res.status,
      headers: res.headers,
      body: (await res.json()) as any,
    };
  }

  const idsOf = (body: any) =>
    (body.entry ?? [])
      .filter((e: any) => e.search?.mode !== "outcome" && e.search?.mode !== "include")
      .map((e: any) => e.resource.id);

  const includedOf = (body: any) =>
    (body.entry ?? [])
      .filter((e: any) => e.search?.mode === "include")
      .map((e: any) => `${e.resource.resourceType}/${e.resource.id}`)
      .sort();

  async function assertGetPostParity(
    path: string,
    params: [string, string][],
    expectedIds: string[],
    grant: Access = publicGrant,
    label = `${path}?${new URLSearchParams(params).toString()}`
  ) {
    for (const method of ["GET", "POST"] as const) {
      const res = await req(path, params, { grant, method });
      assert(res.status === 200, `${mode} ${method} ${label} expected 200, got ${res.status}`);
      assert(
        JSON.stringify(idsOf(res.body)) === JSON.stringify(expectedIds),
        `${mode} ${method} ${label} expected ${JSON.stringify(expectedIds)}, got ${JSON.stringify(idsOf(res.body))}`
      );
    }
  }

  // Common terminology + core fixtures used across all 3 profiles
  const sharedFixtures: { scope: string; resource: Record<string, any> }[] = [
    {
      scope: "public",
      resource: {
        resourceType: "CodeSystem",
        id: "cs-q7",
        url: "http://example.org/cs/q7",
        status: "active",
        content: "complete",
        hierarchyMeaning: "is-a",
        concept: [
          {
            code: "root",
            display: "Root Concept",
            concept: [
              { code: "child-a", display: "Child Alpha" },
              { code: "child-b", display: "Child Beta" },
            ],
          },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "ValueSet",
        id: "vs-q7",
        url: "http://example.org/vs/q7",
        version: "1.0",
        status: "active",
        compose: {
          include: [
            {
              system: "http://example.org/cs/q7",
              concept: [{ code: "child-a" }],
            },
          ],
        },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Practitioner",
        id: "pr-smith",
        meta: {
          lastUpdated: "2026-03-15T10:00:00Z",
          profile: ["https://example.org/profiles/prac|1.0"],
          source: "https://example.org/src/dir/a",
          tag: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Alpha Tag" }],
        },
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Review notes Smith</div>' },
        active: true,
        identifier: [
          {
            type: { coding: [{ system: "http://example.org/id-type", code: "NPI" }], text: "National Provider" },
            system: "urn:q7:npi",
            value: "NPI-100",
          },
        ],
        name: [{ family: "Smith", given: ["José"] }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Practitioner",
        id: "pr-other",
        meta: {
          lastUpdated: "2024-01-10T08:00:00Z",
          profile: ["https://example.org/profiles/prac|2.0"],
          source: "https://example.org/src/other/b",
          tag: [{ system: "http://example.org/cs/q7", code: "child-b", display: "Beta Tag" }],
        },
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Other record Jones</div>' },
        active: false,
        identifier: [{ system: "urn:q7:npi", value: "NPI-200" }],
        name: [{ family: "O'Brien", given: ["Mary"] }],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Practitioner",
        id: "pr-hid",
        meta: {
          lastUpdated: "2026-03-15T10:00:00Z",
          profile: ["https://example.org/profiles/prac|1.0"],
          source: "https://example.org/src/dir/a",
          tag: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Alpha Tag" }],
        },
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Review notes Smith hidden</div>' },
        active: true,
        identifier: [{ system: "urn:q7:npi", value: "NPI-100" }],
        name: [{ family: "Smith", given: ["José"] }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "pat-1",
        meta: {
          lastUpdated: "2026-03-15T10:00:00Z",
          tag: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Alpha Tag" }],
        },
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Clinical patient alpha</div>' },
        identifier: [
          {
            type: { coding: [{ system: "http://example.org/id-type", code: "MRN" }], text: "Medical Record" },
            system: "urn:q7:mrn",
            value: "MRN-1",
          },
        ],
        name: [{ family: "Rivera", given: ["Ana"] }],
        birthDate: "1985-04-10",
        gender: "female",
        deceasedBoolean: true,
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Patient",
        id: "pat-2",
        meta: {
          lastUpdated: "2026-03-20T12:00:00Z",
          tag: [{ system: "http://example.org/cs/q7", code: "child-b", display: "Beta Tag" }],
        },
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Clinical patient beta</div>' },
        identifier: [{ system: "urn:q7:mrn", value: "MRN-2" }],
        name: [{ family: "Rivera", given: ["Luis"] }],
        birthDate: "1992-08-20",
        gender: "male",
        deceasedBoolean: false,
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Patient",
        id: "pat-hid",
        meta: {
          lastUpdated: "2026-03-15T10:00:00Z",
          tag: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Alpha Tag" }],
        },
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Clinical patient hidden</div>' },
        identifier: [{ system: "urn:q7:mrn", value: "MRN-1" }],
        name: [{ family: "Rivera", given: ["Secret"] }],
        birthDate: "1985-04-10",
        gender: "female",
        deceasedBoolean: true,
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Device",
        id: "dev-1",
        manufacturer: "Acme, Inc | North",
        patient: {
          reference: "Patient/pat-1",
          identifier: { system: "urn:q7:refid", value: "REF-PAT-1" },
        },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Device",
        id: "dev-2",
        manufacturer: "BetaCorp",
        patient: { reference: "Patient/pat-2" },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Device",
        id: "dev-hid",
        manufacturer: "Acme, Inc | North",
        patient: {
          reference: "Patient/pat-hid",
          identifier: { system: "urn:q7:refid", value: "REF-PAT-1" },
        },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "List",
        id: "list-1",
        status: "current",
        mode: "working",
        source: { reference: "Practitioner/pr-smith" },
        entry: [
          { item: { reference: "Patient/pat-1" } },
          { item: { reference: "Patient/pat-2" }, deleted: true },
          { item: { reference: "Patient/pat-hid" } },
        ],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Task",
        id: "t-1",
        meta: {
          lastUpdated: "2026-03-15T10:00:00Z",
          tag: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Alpha Tag" }],
        },
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Review notes interoperability</div>' },
        status: "requested",
        intent: "order",
        code: { coding: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Child Alpha" }], text: "Alpha Task" },
        authoredOn: "2026-03-15T10:00:00Z",
        lastModified: "2026-03-15T10:00:00Z",
        owner: { reference: "Practitioner/pr-smith", identifier: { system: "urn:q7:refid", value: "REF-PR-1" } },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Task",
        id: "t-2",
        meta: {
          lastUpdated: "2026-03-20T10:00:00Z",
          tag: [{ system: "http://example.org/cs/q7", code: "child-b", display: "Beta Tag" }],
        },
        text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">Other task</div>' },
        status: "draft",
        intent: "order",
        code: { text: "Text Only Concept" },
        authoredOn: "2026-03-20T10:00:00Z",
        lastModified: "2026-03-20T10:00:00Z",
        partOf: [{ reference: "Task/t-1" }],
        owner: { reference: "Practitioner/pr-other" },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Task",
        id: "t-hid",
        meta: {
          lastUpdated: "2026-03-15T10:00:00Z",
          tag: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Alpha Tag" }],
        },
        status: "requested",
        intent: "order",
        code: { coding: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Child Alpha" }] },
        authoredOn: "2026-03-15T10:00:00Z",
        owner: { reference: "Practitioner/pr-hid" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-1",
        status: "final",
        code: { coding: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Child Alpha" }] },
        subject: { reference: "Patient/pat-1" },
        effectivePeriod: { start: "2026-03-10", end: "2026-03-18" },
        valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "266919005" }] },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "Observation",
        id: "obs-2",
        status: "final",
        code: { coding: [{ system: "http://example.org/cs/q7", code: "child-b", display: "Child Beta" }] },
        subject: { reference: "Patient/pat-2" },
        effectiveDateTime: "2026-03-25T10:00:00Z",
        valueCodeableConcept: { coding: [{ system: "http://snomed.info/sct", code: "999999" }] },
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "Observation",
        id: "obs-hid",
        status: "final",
        code: { coding: [{ system: "http://example.org/cs/q7", code: "child-a", display: "Child Alpha" }] },
        subject: { reference: "Patient/pat-hid" },
        effectivePeriod: { start: "2026-03-10", end: "2026-03-18" },
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "PlanDefinition",
        id: "pd-1",
        status: "active",
        action: [{ definitionCanonical: "http://example.org/PlanDefinition/target|1.2" }],
      },
    },
    {
      scope: "public",
      resource: {
        resourceType: "PlanDefinition",
        id: "pd-2",
        status: "active",
        action: [{ definitionCanonical: "http://example.org/PlanDefinition/target|2.0" }],
      },
    },
    {
      scope: "private",
      resource: {
        resourceType: "PlanDefinition",
        id: "pd-hid",
        status: "active",
        action: [{ definitionCanonical: "http://example.org/PlanDefinition/target|1.2" }],
      },
    },
  ];
  await seed(db, sharedFixtures);

  // 2. Common parameters, HTTP parity, Content-Type rules (HTTP-01..05, COM-01..05, WIRE-01..05)
  await assertGetPostParity("Practitioner", [["_id", "pr-smith,pr-other"], ["_sort", "_id"]], ["pr-other", "pr-smith"]);
  await assertGetPostParity("Practitioner", [["_id", "pr-smith"], ["_id", "pr-other"]], []);
  await assertGetPostParity("Practitioner", [["_id:not", "pr-smith"], ["_sort", "_id"]], ["pr-other"]);
  await assertGetPostParity("Practitioner", [["_id:missing", "true"]], []);
  await assertGetPostParity("Practitioner", [["_lastUpdated", "gt2026-03-12T00:00:00Z"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_lastUpdated", "ge2026-03-15T10:00:00Z"], ["_lastUpdated", "le2026-03-15T10:00:00Z"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_lastUpdated", "ne2026-03-15T10:00:00Z"]], ["pr-other"]);
  await assertGetPostParity("Practitioner", [["_lastUpdated", "sa2026-03-12T00:00:00Z"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_lastUpdated", "eb2026-03-12T00:00:00Z"]], ["pr-other"]);
  await assertGetPostParity("Practitioner", [["_lastUpdated", "ap2026-03-15T10:00:00Z"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_profile:below", "https://example.org/profiles/prac|1"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_source:below", "https://example.org/src/dir"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_source:above", "https://example.org/src/dir/a/leaf"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_tag:text", "alpha"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_tag:in", "http://example.org/vs/q7|1.0"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_tag:not-in", "http://example.org/vs/q7|1.0"]], ["pr-other"]);
  await assertGetPostParity("Practitioner", [["_tag:below", "http://example.org/cs/q7|root"], ["_sort", "_id"]], ["pr-other", "pr-smith"]);
  await assertGetPostParity("Practitioner", [["_tag:above", "http://example.org/cs/q7|child-a"]], ["pr-smith"]);
  await assertGetPostParity("Practitioner", [["_text", '"Review notes"']], ["pr-smith"]);
  // RLS check on common parameter
  await assertGetPostParity("Practitioner", [["_tag", "http://example.org/cs/q7|child-a"], ["_sort", "_id"]], ["pr-hid", "pr-smith"], allGrant);

  // Empty search omits empty entry array (WIRE-01..03) and validates against wire schema
  const emptyBundle = await req("Practitioner", [["_id", "no-such-id"]]);
  assert(emptyBundle.status === 200 && emptyBundle.body.total === 0 && !("entry" in emptyBundle.body), `${mode} WIRE-01 empty entry omitted`);
  validateResource(emptyBundle.body);

  // HTTP-03/04 case-insensitive form Content-Type & empty ordinary param ignored (R4-004)
  const ctPost = await req("Practitioner", [["_id", "pr-smith"]], {
    method: "POST",
    contentType: "Application/X-WWW-Form-Urlencoded ; charset=utf-8",
  });
  assert(ctPost.status === 200 && JSON.stringify(idsOf(ctPost.body)) === JSON.stringify(["pr-smith"]), `${mode} HTTP-03/04 mixed-case form CT`);
  const emptyParam = await req("Practitioner", [["_tag", ""], ["_id", "pr-smith"]]);
  assert(emptyParam.status === 200 && JSON.stringify(idsOf(emptyParam.body)) === JSON.stringify(["pr-smith"]), `${mode} R4-004 empty param ignored`);
  const selfUrl = new URL(emptyParam.body.link.find((l: any) => l.relation === "self").url, base);
  assert(!selfUrl.searchParams.has("_tag"), `${mode} R4-004 empty param omitted from self link`);

  // HTTP-06/07/10 rejected media types & formats
  assert((await req("Practitioner", [["_id", "pr-smith"]], { headers: { accept: "application/fhir+xml" } })).status === 406, `${mode} XML accept 406`);
  assert((await req("Practitioner", [["_id", "pr-smith"]], { method: "POST", contentType: "text/plain" })).status === 415, `${mode} text/plain POST 415`);

  // 3. Prefer: handling=strict vs Prefer: handling=lenient (GET & POST & count-only)
  const unknownParam = mode === "minimal" ? "status" : mode === "broad" ? "address-city" : "nonexistentParam";
  const unknownTarget = mode === "minimal" ? "Task" : "Practitioner";
  assert((await req(unknownTarget, [[unknownParam, "foo"]])).status === 400, `${mode} default strict rejects unknown ${unknownParam}`);
  assert(
    (await req(unknownTarget, [[unknownParam, "foo"]], { headers: { prefer: "handling=strict" } })).status === 400,
    `${mode} Prefer: handling=strict rejects unknown ${unknownParam}`
  );
  for (const method of ["GET", "POST"] as const) {
    const lenient = await req(unknownTarget, [[unknownParam, "foo"], ["_sort", "_id"]], {
      method,
      headers: { prefer: "handling=lenient" },
    });
    assert(lenient.status === 200, `${mode} ${method} lenient returns 200`);
    assert(lenient.headers.get("preference-applied")?.includes("handling=lenient"), `${mode} ${method} Preference-Applied header`);
    const self = new URL(lenient.body.link.find((l: any) => l.relation === "self").url, base);
    assert(!self.searchParams.has(unknownParam), `${mode} ${method} lenient omits ignored param from self link`);
    const outcomes = (lenient.body.entry ?? []).filter((e: any) => e.search?.mode === "outcome");
    assert(outcomes.length === 1 && outcomes[0].resource.resourceType === "OperationOutcome", `${mode} ${method} lenient emits warning OperationOutcome`);
  }
  const lenientCount = await req(unknownTarget, [[unknownParam, "foo"], ["_summary", "count"]], {
    headers: { prefer: "handling=lenient" },
  });
  assert(lenientCount.status === 200 && !("entry" in lenientCount.body), `${mode} lenient _summary=count omits outcome entry`);
  // Unsupported modifier on a KNOWN parameter MUST STILL fail 400 under lenient!
  assert(
    (await req("Practitioner", [["_lastUpdated:exact", "2026-03-15"]], { headers: { prefer: "handling=lenient" } })).status === 400,
    `${mode} lenient still rejects unsupported modifier on known parameter`
  );

  // 4. Nested _filter + Prefer: filter-profile=r4
  await assertGetPostParity(
    "Practitioner",
    [["_filter", '(_tag eq "http://example.org/cs/q7|child-a" or _id eq pr-other) and not (_id eq pr-other)']],
    ["pr-smith"]
  );
  const portableOk = await req("Practitioner", [["_filter", '_tag eq "http://example.org/cs/q7|child-a"']], {
    headers: { prefer: "filter-profile=r4" },
  });
  assert(
    portableOk.status === 200 &&
      portableOk.headers.get("preference-applied")?.includes("filter-profile=r4") &&
      JSON.stringify(idsOf(portableOk.body)) === JSON.stringify(["pr-smith"]),
    `${mode} Prefer: filter-profile=r4 succeeds on portable _filter`
  );
  const portableRejected = await req("Practitioner", [["_filter", '_tag exact "http://example.org/cs/q7|child-a"']], {
    headers: { prefer: "filter-profile=r4" },
  });
  assert(
    portableRejected.status === 400 && portableRejected.body.resourceType === "OperationOutcome",
    `${mode} Prefer: filter-profile=r4 rejects Stoke exact extension`
  );

  // 5. _summary, _elements, _total, and continuation pagination + epoch revocation (410)
  for (const sum of ["true", "text", "data"] as const) {
    const r = await req("Practitioner", [["_id", "pr-smith"], ["_summary", sum]]);
    assert(r.status === 200 && r.body.entry.length === 1, `${mode} _summary=${sum} returns 1`);
    validateResource(r.body.entry[0].resource);
    assert(r.body.entry[0].resource.meta.tag.some((t: any) => t.code === "SUBSETTED"), `${mode} _summary=${sum} SUBSETTED tag`);
  }
  const sumCount = await req("Practitioner", [["_summary", "count"]]);
  assert(sumCount.status === 200 && sumCount.body.total === 2 && !("entry" in sumCount.body), `${mode} _summary=count total=2`);
  const totNone = await req("Practitioner", [["_total", "none"], ["_sort", "_id"]]);
  assert(totNone.status === 200 && !("total" in totNone.body) && idsOf(totNone.body).length === 2, `${mode} _total=none omits total`);
  const totAcc = await req("Practitioner", [["_total", "accurate"], ["_sort", "_id"]]);
  assert(totAcc.status === 200 && totAcc.body.total === 2, `${mode} _total=accurate total=2`);
  const elms = await req("Practitioner", [["_id", "pr-smith"], ["_elements", "name"]]);
  assert(elms.status === 200 && elms.body.entry[0].resource.name?.[0]?.family === "Smith", `${mode} _elements=name`);
  validateResource(elms.body.entry[0].resource);

  // Stable continuation (_count=1) + invalid cursor 410 + changed epoch 410
  const pg1 = await req("Practitioner", [["_sort", "_id"], ["_count", "1"]]);
  assert(pg1.status === 200 && pg1.body.total === 2 && JSON.stringify(idsOf(pg1.body)) === JSON.stringify(["pr-other"]), `${mode} page 1`);
  const nextUrl = pg1.body.link.find((l: any) => l.relation === "next")?.url;
  assert(nextUrl, `${mode} page 1 has next link`);
  const pg2Res = await engine.handle(new Request(nextUrl), publicGrant);
  const pg2Body = (await pg2Res.json()) as any;
  assert(pg2Res.status === 200 && JSON.stringify(idsOf(pg2Body)) === JSON.stringify(["pr-smith"]), `${mode} page 2`);
  assert(!pg2Body.link.some((l: any) => l.relation === "next"), `${mode} final page has no next link`);
  const revokedCursor = await engine.handle(new Request(nextUrl), changedEpochGrant);
  assert(revokedCursor.status === 410, `${mode} changed access epoch returns 410`);
  assert((await req("Practitioner", [["_cursor", "invalidtoken"]])).status === 410, `${mode} invalid cursor returns 410`);

  // _list works across all 3 profiles
  await assertGetPostParity("Patient", [["_list", "list-1"], ["_sort", "_id"]], ["pat-1"]);

  // System search /?_type=... works across all 3 profiles
  await assertGetPostParity("", [["_type", "Practitioner,Patient"], ["_tag", "http://example.org/cs/q7|child-a"], ["_sort", "_id"]], ["pat-1", "pr-smith"]);

  // 6. Profile-specific modifiers, chains, includes, compartments & Q7 regression checks
  if (mode === "default") {
    // Frozen R4-cases spot checks on Default Stoke: string folding/exact/contains, identifier :of-type, reference :identifier, chains, _has, _include/_revinclude/:iterate, compartment
    await assertGetPostParity("Practitioner", [["family", "smi"]], ["pr-smith"]);
    await assertGetPostParity("Practitioner", [["family:exact", "Smith"]], ["pr-smith"]);
    await assertGetPostParity("Practitioner", [["family:exact", "smith"]], []);
    await assertGetPostParity("Practitioner", [["given", "Jose"]], ["pr-smith"]);
    await assertGetPostParity("Practitioner", [["family", "OBrien"]], ["pr-other"]);
    await assertGetPostParity("Practitioner", [["identifier:of-type", "http://example.org/id-type|NPI|NPI-100"]], ["pr-smith"]);
    await assertGetPostParity("Task", [["owner:identifier", "urn:q7:refid|REF-PR-1"]], ["t-1"]);
    await assertGetPostParity("Task", [["owner:Practitioner", "pr-smith"]], ["t-1"]);
    await assertGetPostParity("Task", [["code:missing", "true"]], []); // t-2 has text-only CodeableConcept -> present!
    await assertGetPostParity("Task", [["owner:Practitioner.family", "Smith"]], ["t-1"]);
    await assertGetPostParity("Task", [["_has:Task:part-of:status", "draft"]], ["t-1"]);
    const inc = await req("Task", [["_id", "t-1"], ["_include", "Task:owner"], ["_revinclude", "Task:part-of"]]);
    assert(JSON.stringify(includedOf(inc.body)) === JSON.stringify(["Practitioner/pr-smith", "Task/t-2"]), "default _include + _revinclude");
    const compAll = await req("Practitioner/pr-smith/*", [["_sort", "_id"]]);
    assert(compAll.status === 200 && idsOf(compAll.body).includes("list-1") && idsOf(compAll.body).includes("pr-smith"), "default Practitioner/* compartment");
    assert(practitionerCompartmentTypes.length === 10, "default exposes all 10 Practitioner compartment types");
  } else if (mode === "minimal") {
    // Minimal build-up: exact, contains, escaped comma/pipe, :identifier, :Type, chains, _has, _include/_revinclude, narrowed compartment
    await assertGetPostParity("Device", [["manufacturer:contains", "Inc \\| North"]], ["dev-1"]);
    await assertGetPostParity("Device", [["manufacturer:exact", "Acme\\, Inc \\| North"]], ["dev-1"]);
    await assertGetPostParity("Device", [["manufacturer:exact", "acme\\, inc \\| north"]], []);
    await assertGetPostParity("Device", [["patient:identifier", "urn:q7:refid|REF-PAT-1"]], ["dev-1"]);
    await assertGetPostParity("Device", [["patient:Patient", "pat-1"]], ["dev-1"]);
    await assertGetPostParity("Device", [["patient:Patient.name", "Rivera"], ["_sort", "_id"]], ["dev-1", "dev-2"]);
    await assertGetPostParity("Patient", [["_has:Device:patient:manufacturer", "Acme"]], ["pat-1"]);
    const inc = await req("Device", [["_id", "dev-1"], ["_include", "Device:patient:Patient"]]);
    assert(JSON.stringify(includedOf(inc.body)) === JSON.stringify(["Patient/pat-1"]), "minimal _include");
    const rev = await req("Patient", [["_id", "pat-1"], ["_revinclude", "Device:patient"]]);
    assert(JSON.stringify(includedOf(rev.body)) === JSON.stringify(["Device/dev-1"]), "minimal _revinclude");
    assert(JSON.stringify(practitionerCompartmentTypes) === JSON.stringify(["List", "Practitioner"]), "minimal narrowed compartment");
    assert((await req("Practitioner/pr-smith/List")).status === 200, "minimal Practitioner/List 200");
    assert((await req("Practitioner/pr-smith/Appointment")).status === 400, "minimal Practitioner/Appointment 400");
  } else {
    // Broad 1,531-param profile: Period date prefixes, Observation terminology :in/:below, chains, _has, _include/_revinclude, PLUS all 3 Q7 bug fixes!
    await assertGetPostParity("Observation", [["date", "ge2026-03-15"], ["date", "le2026-03-15"]], ["obs-1"]);
    await assertGetPostParity("Observation", [["date", "sa2026-03-20"]], ["obs-2"]);
    await assertGetPostParity("Observation", [["code:in", "http://example.org/vs/q7|1.0"]], ["obs-1"]);
    await assertGetPostParity("Observation", [["code:below", "http://example.org/cs/q7|root"], ["_sort", "_id"]], ["obs-1", "obs-2"]);
    await assertGetPostParity("Observation", [["subject:Patient.name", "Rivera"], ["subject:Patient.gender", "female"]], ["obs-1"]);
    await assertGetPostParity("Patient", [["_has:Observation:subject:code", "child-a"]], ["pat-1"]);
    const rev = await req("Patient", [["_id", "pat-1"], ["_revinclude", "Observation:subject"]]);
    assert(JSON.stringify(includedOf(rev.body)) === JSON.stringify(["Observation/obs-1"]), "broad _revinclude Observation:subject");

    // Q7 Bug Fix #1: Patient.deceased R4-005 bare-boolean token enforcement (no pipe syntax!)
    await assertGetPostParity("Patient", [["deceased", "true"]], ["pat-1"]);
    await assertGetPostParity("Patient", [["deceased:not", "true"]], ["pat-2"]);
    assert((await req("Patient", [["deceased", "urn:sys|true"]])).status === 400, "broad Patient.deceased rejects system|true (R4-005)");
    assert((await req("Patient", [["deceased", "|true"]])).status === 400, "broad Patient.deceased rejects |true (R4-005)");
    assert((await req("Patient", [["_filter", 'deceased eq "urn:sys|true"']])).status === 400, "broad _filter Patient.deceased rejects pipe");

    // Q7 Bug Fix #2: PlanDefinition.definition (canonical | uri) treated as canonical ref, never local include or :identifier
    await assertGetPostParity("PlanDefinition", [["definition:below", "http://example.org/PlanDefinition/target|1"]], ["pd-1"]);
    await assertGetPostParity("PlanDefinition", [["definition:below", "http://example.org/PlanDefinition/target|1"], ["_sort", "_id"]], ["pd-1", "pd-hid"], allGrant);
    assert((await req("PlanDefinition", [["definition:identifier", "urn:sys|1"]])).status === 400, "broad PlanDefinition.definition rejects :identifier");
    assert((await req("PlanDefinition", [["_include", "PlanDefinition:definition"]])).status === 400, "broad PlanDefinition:definition rejected as _include");
    assert((await req("PlanDefinition", [["_filter", 'definition re "PlanDefinition/target"']])).status === 400, "broad _filter PlanDefinition.definition rejects re");
    const pdCap = cap.rest[0].resource.find((r) => r.type === "PlanDefinition")!;
    assert(!(pdCap.searchInclude ?? []).includes("PlanDefinition:definition"), "broad CapabilityStatement omits PlanDefinition:definition from searchInclude");

    // Q7 Bug Fix #3: Hub types with >64 reverse refs omit unexecutable "*" from CapabilityStatement searchRevInclude,
    //                while explicit ?_revinclude=* cleanly returns 422 traversal budget exceeded.
    const patCap = cap.rest[0].resource.find((r) => r.type === "Patient")!;
    assert(!(patCap.searchRevInclude ?? []).includes("*"), "broad CapabilityStatement omits unexecutable * revInclude on Patient");
    assert((await req("Patient", [["_id", "pat-1"], ["_revinclude", "*"]])).status === 422, "broad explicit Patient?_revinclude=* returns 422");
  }

  console.log(
    JSON.stringify({
      ok: true,
      mode,
      generation: generation.slice(0, 16),
      advParams,
      advIncludes,
      advRevIncludes,
    })
  );
} finally {
  await db.close();
  await admin.unsafe("drop database if exists " + dbName + " with (force)");
  await admin.close();
}
