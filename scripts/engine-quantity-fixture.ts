// Run from quantity.test.ts in a temporary tree with its own generated candidate r4.json.
import { SQL } from "bun";
import { verifyIndex } from "../src/engine/archive";
import { capability } from "../src/engine/capability";
import { transaction } from "../src/engine/commit";
import { filterRules } from "../src/engine/conformance/inventory";
import { rebuildGeneration, rollbackGeneration } from "../src/engine/generations";
import { backfillContent } from "../src/engine/generations/content";
import { generation } from "../src/engine/metadata";
import { plan } from "../src/engine/query";
import { filterPreference } from "../src/engine/search/filter-profile";
import { UCUM_SYSTEM as U } from "../src/engine/search/quantity";
import { filterQuery, idsOf, searchClient } from "../src/engine/search/search-fixture";
import { Engine, initialize, seed, type Access } from "../src/engine/store";
import { parseResource, validateResource } from "../src/engine/wire";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw Error("Assertion failed: " + msg);
}
function assertEq<T>(actual: T, expected: T, label: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw Error(`Assertion failed (${label}):\n  actual:   ${a}\n  expected: ${e}`);
}

const dsn = process.env.ENGINE_TEST_DB!;
const base = "http://localhost/fhir";
const pub: Access = { actor: "reader", epoch: "1", scopes: ["public"] };
const staff: Access = { actor: "staff", epoch: "1", scopes: ["public", "restricted"] };
const writer = { actor: "editor", scope: "public" };
const defaultGen = process.argv[2]!;
assert(generation !== defaultGen, "candidate r4.json must produce a distinct generation fingerprint");

// 1. Wire-valid CapabilityStatement advertises candidate quantity parameters accurately
const cap = capability();
validateResource(cap);
for (const [kind, code] of [
  ["Library", "context-quantity"],
  ["Questionnaire", "context-quantity"],
  ["Encounter", "length"],
  ["Condition", "onset-age"],
  ["ChargeItem", "quantity"],
] as const) {
  const resCap = cap.rest[0].resource.find((r) => r.type === kind);
  const paramCap = resCap?.searchParam.find((p) => p.name === code);
  assert(paramCap?.type === "quantity", `${kind}.${code} advertised as quantity`);
  assert(paramCap?.documentation.includes("UCUM"), `${kind}.${code} documentation mentions UCUM`);
}

// Every advertised _filter quantity operator compiles for both Library and Questionnaire
for (const kind of ["Library", "Questionnaire"]) {
  for (const op of filterRules.Quantity) {
    plan(kind, new URLSearchParams({ _filter: `context-quantity ${op} "5.4|ucum|mg"` }));
  }
}

const q = (value: number, code: string, extra: Record<string, any> = {}) => ({
  value, code, system: U, ...extra,
});
function library(id: string, ...items: any[]) {
  return {
    resourceType: "Library",
    id,
    status: "active",
    type: { coding: [{ code: "logic-library" }] },
    ...(items.length
      ? {
          useContext: items.map((v) => ({
            code: { code: "ctx" },
            ...("low" in v || "high" in v ? { valueRange: v } : { valueQuantity: v }),
          })),
        }
      : {}),
  };
}
function questionnaire(id: string, ...items: any[]) {
  return {
    resourceType: "Questionnaire",
    id,
    status: "active",
    ...(items.length
      ? {
          useContext: items.map((v) => ({
            code: { code: "age" },
            ...("low" in v || "high" in v ? { valueRange: v } : { valueQuantity: v }),
          })),
        }
      : {}),
  };
}

const dbName = "qty_cand_" + crypto.randomUUID().replaceAll("-", "");
const admin = new SQL(dsn);
await admin.unsafe("create database " + dbName);
const url = new URL(dsn);
url.pathname = "/" + dbName;
const db = new SQL(url.href, { max: 4 });

try {
  await initialize(db);
  const engine = new Engine(db, base);
  const client = searchClient(() => engine);

  // Guard check: backfillContent refuses candidate generation (must use full rebuild)
  let backfillRejected = false;
  try {
    await db.begin(async (tx) => {
      const [s] = await tx`select active from index_state`;
      await backfillContent(tx, s.active);
    });
  } catch (err) {
    backfillRejected = /Unknown content transition/.test((err as Error).message);
  }
  assert(backfillRejected, "backfillContent must reject unknown candidate generation");

  // Advertised probe on empty candidate DB for all 5 enabled scalar quantity parameters (GET & POST + invalid modifier)
  for (const [kind, code] of [
    ["Library", "context-quantity"],
    ["Questionnaire", "context-quantity"],
    ["Encounter", "length"],
    ["Condition", "onset-age"],
    ["ChargeItem", "quantity"],
  ] as const) {
    for (const method of ["GET", "POST"] as const) {
      const ok = await client.req(pub, method, kind, `${code}=${encodeURIComponent("7|" + U + "|mg")}`);
      assert(ok.status === 200 && ok.body.resourceType === "Bundle", `${method} ${kind}?${code} empty 200`);
      const bad = await client.req(pub, method, kind, `${code}:invalid-probe=${encodeURIComponent("7|" + U + "|mg")}`);
      assert(bad.status === 400 && bad.body.resourceType === "OperationOutcome", `${method} ${kind}?${code}:invalid-probe 400`);
    }
  }

  // Seed comprehensive Library, Questionnaire, Encounter, Condition, and ChargeItem fixtures
  const fixtures: { scope: string; resource: any }[] = [
    // Library: full Woodear review + extended UCUM dimensions + boundaries + malformed ranges + comparators
    { scope: "public", resource: library("cel", q(20, "Cel")) },
    { scope: "public", resource: library("cel-neg", q(-40, "Cel")) },
    { scope: "public", resource: library("cel-zero", q(0, "Cel")) },
    { scope: "public", resource: library("warm", q(45, "Cel")) },
    { scope: "public", resource: library("pressure", q(1, "mm[Hg]")) },
    { scope: "public", resource: library("length-ft", q(1, "[ft_i]")) },
    { scope: "public", resource: library("vol-m3", q(1, "m3")) },
    { scope: "public", resource: library("conc-dl", q(100, "mg/dL")) },
    { scope: "public", resource: library("ratio-pct", q(50, "%")) },
    { scope: "public", resource: library("time-yr", q(1, "a")) },
    { scope: "public", resource: library("mass", q(5.4, "mg", { unit: "milligrams" })) },
    { scope: "public", resource: library("same", q(5400, "ug")) },
    { scope: "public", resource: library("min", q(0.00535, "g")) },
    { scope: "public", resource: library("max", q(0.00545, "g")) },
    { scope: "public", resource: library("gram", q(1, "g")) },
    { scope: "public", resource: library("near", q(1.4, "g")) },
    { scope: "public", resource: library("plain", { value: 5.4 }) },
    { scope: "public", resource: library("volume", q(5.4, "mL")) },
    { scope: "public", resource: library("empty", { unit: "mg" }) },
    { scope: "public", resource: library("ext-only", { _value: { extension: [{ url: "urn:x", valueCode: "y" }] } }) },
    { scope: "public", resource: library("absent") },
    { scope: "public", resource: library("unknown", q(9, "constructor")) },
    { scope: "public", resource: library("unsupported-ucum", q(3.5, "mmol/L")) },
    { scope: "public", resource: library("custom", { value: 42, code: "pts", unit: "Points", system: "urn:score" }) },
    { scope: "public", resource: library("other-sys", { value: 5.4, code: "mg", system: "urn:other" }) },
    { scope: "public", resource: library("band", { low: q(500, "mg"), high: q(1, "g") }) },
    { scope: "public", resource: library("temp-band", { low: q(20, "Cel"), high: q(77, "[degF]") }) },
    { scope: "public", resource: library("reversed", { low: q(1, "g"), high: q(500, "mg") }) },
    { scope: "public", resource: library("incompatible", { low: q(1, "mg"), high: q(2, "mL") }) },
    { scope: "public", resource: library("under", q(1, "g", { comparator: "<" })) },
    { scope: "public", resource: library("at-most", q(1, "g", { comparator: "<=" })) },
    { scope: "public", resource: library("over", q(1, "g", { comparator: ">" })) },
    { scope: "public", resource: library("at-least", q(1, "g", { comparator: ">=" })) },
    { scope: "public", resource: library("above", { low: q(0.9, "g") }) },
    { scope: "public", resource: library("below", { high: q(0.2, "g") }) },
    { scope: "restricted", resource: library("hidden", q(5.4, "mg")) },
    { scope: "restricted", resource: library("hidden-gram", q(1, "g")) },

    // Questionnaire: both Quantity and Range contexts, match, visible nonmatch, hidden restricted match, open bounds
    { scope: "public", resource: questionnaire("q-adult", { low: q(18, "a", { unit: "years" }), high: q(65, "a", { unit: "years" }) }) },
    { scope: "public", resource: questionnaire("q-peds", { low: q(24, "mo"), high: q(17, "a") }) },
    { scope: "public", resource: questionnaire("q-dose", q(250, "mg", { unit: "milligrams" })) },
    { scope: "public", resource: questionnaire("q-dose-ug", q(250000, "ug")) },
    { scope: "public", resource: questionnaire("q-open-low", { high: q(10, "a") }) },
    { scope: "public", resource: questionnaire("q-empty-qty", { unit: "years" }) },
    { scope: "public", resource: questionnaire("q-no-ctx") },
    { scope: "restricted", resource: questionnaire("q-hidden", q(250, "mg")) },

    // Additional scalar quantity types: Encounter.length (Duration), Condition.onset-age (Age | Range), ChargeItem.quantity (Quantity)
    { scope: "public", resource: { resourceType: "Encounter", id: "enc-short", status: "finished", class: { code: "AMB" }, length: q(30, "min") } },
    { scope: "public", resource: { resourceType: "Encounter", id: "enc-hour", status: "finished", class: { code: "AMB" }, length: q(1, "h") } },
    { scope: "restricted", resource: { resourceType: "Encounter", id: "enc-hidden", status: "finished", class: { code: "AMB" }, length: q(60, "min") } },

    { scope: "public", resource: { resourceType: "Condition", id: "cond-age", subject: { reference: "Patient/p1" }, onsetAge: q(40, "a") } },
    { scope: "public", resource: { resourceType: "Condition", id: "cond-range", subject: { reference: "Patient/p1" }, onsetRange: { low: q(36, "mo"), high: q(5, "a") } } },
    { scope: "public", resource: { resourceType: "Condition", id: "cond-dt", subject: { reference: "Patient/p1" }, onsetDateTime: "2020-01-01" } },
    { scope: "restricted", resource: { resourceType: "Condition", id: "cond-hidden", subject: { reference: "Patient/p1" }, onsetAge: q(480, "mo") } },

    {
      scope: "public",
      resource: parseResource(
        '{"resourceType":"ChargeItem","id":"ci-exact","status":"billable","code":{"text":"dose"},"subject":{"reference":"Patient/p1"},"quantity":{"value":5.400000000000000001,"system":"http://unitsofmeasure.org","code":"mg"}}'
      ),
    },
    { scope: "public", resource: { resourceType: "ChargeItem", id: "ci-five", status: "billable", code: { text: "dose" }, subject: { reference: "Patient/p1" }, quantity: q(5.4, "mg") } },
  ];
  await seed(db, fixtures);

  const libQuery = (v: string, sort = "_id") => "context-quantity=" + encodeURIComponent(v) + "&_sort=" + sort;
  const libHits = (v: string, sort?: string, grant = pub, method: "GET" | "POST" = "GET") =>
    client.matchIds(grant, "Library", libQuery(v, sort), method);
  const libFilter = (expr: string, grant = pub, method: "GET" | "POST" = "GET") =>
    client.matchIds(grant, "Library", filterQuery("context-quantity " + expr), method);

  // 2. Woodear review-original.test.ts reproducers (all 8 bugs verified fixed)
  assertEq(await libHits("ap20|" + U + "|Cel"), ["cel", "temp-band"], "ap20 Cel stated-unit approx (excludes warm 45 Cel)");
  assertEq(await libFilter('eq "1|ucum|g"'), ["gram"], "_filter eq compares value and unit");
  assertEq(await libFilter('eq "1.0|UCUM|g"'), ["gram"], "_filter UCUM case-insensitive shortcut + numeric equality");
  assert(!(await libHits("gt0.1|" + U + "|g")).includes("reversed"), "reversed range never matches gt0.1 g");
  assert(!(await libHits("ge1|" + U + "|g")).includes("under"), "comparator <1g excludes ge1 g");
  assert(!(await libHits("lt10")).includes("reversed"), "unitless lt10 excludes reversed range");
  assert(!(await libHits("lt10")).includes("band"), "unitless lt10 excludes mixed-unit range");

  // 3. All 8 UCUM dimensions + raw + display + custom + unsupported UCUM + mismatched systems
  assertEq(await libHits("5.4"), ["mass", "other-sys", "plain", "volume"], "unitless raw match ignores system/unit");
  assertEq(await libHits("5.4||milligrams"), ["mass"], "||display unit match");
  assertEq(await libHits("5.4||mg"), ["mass", "other-sys"], "||code match without system conversion");
  assertEq(await libHits("42||Points"), ["custom"], "||display non-UCUM");
  assertEq(await libHits("42|urn:score|pts"), ["custom"], "|system|code non-UCUM");
  assertEq(await libHits("42|urn:wrong|pts"), [], "mismatched non-UCUM system");
  assertEq(await libHits("5.4|urn:other|mg"), ["other-sys"], "mismatched system does not match UCUM");
  assertEq(await libHits("9|" + U + "|constructor"), ["unknown"], "prototype-polluting UCUM code matches literally");
  assertEq(await libHits("3.5|" + U + "|mmol/L"), ["unsupported-ucum"], "unsupported UCUM matches literally");
  assertEq(await libHits("3.5|" + U + "|mol/L"), [], "unsupported UCUM does not convert");
  assertEq(await libHits("5.4|" + U + "|mg"), ["mass", "min", "same"], "UCUM mass precision [5.35, 5.45) mg");
  assertEq(await libHits("5.40e-3|" + U + "|g"), ["mass", "same"], "UCUM mass scientific precision [5.395, 5.405) mg");
  assertEq(await libHits("5.4|" + U + "|mL"), ["volume"], "UCUM volume");
  assertEq(await libHits("1000|" + U + "|L"), ["vol-m3"], "UCUM m3 -> L");
  assertEq(await libHits("12.00|" + U + "|[in_i]"), ["length-ft"], "UCUM [ft_i] -> [in_i]");
  assertEq(await libHits("30.48|" + U + "|cm"), ["length-ft"], "UCUM [ft_i] -> cm");
  assertEq(await libHits("1.00|" + U + "|g/L"), ["conc-dl"], "UCUM mg/dL -> g/L");
  assertEq(await libHits("0.50|" + U + "|1"), ["ratio-pct"], "UCUM % -> 1");
  assertEq(await libHits("12.0|" + U + "|mo"), ["time-yr"], "UCUM a -> mo");
  assertEq(await libHits("133.3220|" + U + "|Pa"), ["pressure"], "UCUM exact mm[Hg] = 133.322 Pa");
  assertEq(await libHits("68.0|" + U + "|[degF]"), ["cel"], "UCUM exact Cel -> [degF]");
  assertEq(await libHits("-40.0|" + U + "|[degF]"), ["cel-neg"], "UCUM exact negative -40 Cel = -40 [degF]");
  assertEq(await libHits("273.15|" + U + "|K"), ["cel-zero"], "UCUM exact 0 Cel = 273.15 K");
  assertEq(await libHits("ap68|" + U + "|[degF]"), ["cel", "temp-band"], "UCUM affine ap in [degF]");
  assertEq(await libHits("ap0|" + U + "|Cel"), ["cel-zero"], "UCUM affine ap at 0 Cel uses half-step floor");
  assertEq(await libHits("ap-40|" + U + "|Cel"), ["cel-neg"], "UCUM affine ap at negative temp");
  assertEq(await libHits("5.4|" + U + "|MG"), [], "UCUM unit codes remain case-sensitive");

  // 4. Comparators, open bounds, intervals, inequalities, sa/eb, ne, sorting, and :missing
  assertEq(await libHits("ge1|" + U + "|g"), ["above", "at-least", "at-most", "band", "gram", "near", "over"], "ge1 g");
  assertEq(await libHits("gt1|" + U + "|g"), ["above", "at-least", "near", "over"], "gt1 g");
  assertEq(await libHits("le1|" + U + "|g"), ["above", "at-least", "at-most", "band", "below", "gram", "mass", "max", "min", "same", "under"], "le1 g");
  assertEq(await libHits("lt1|" + U + "|g"), ["above", "at-most", "band", "below", "mass", "max", "min", "same", "under"], "lt1 g");
  assertEq(await libHits("sa0.8|" + U + "|g"), ["above", "at-least", "gram", "near", "over"], "sa0.8 g");
  assertEq(await libHits("sa1|" + U + "|g"), ["near", "over"], "sa1 g strictly after 1 (includes >1, excludes >=1 and 1)");
  assertEq(await libHits("eb1|" + U + "|g"), ["below", "mass", "max", "min", "same", "under"], "eb1 g strictly before 1 (includes <1, excludes <=1 and 1)");
  assertEq(await libHits("ne20|" + U + "|Cel"), ["cel-neg", "cel-zero", "temp-band", "warm"], "ordinary ne keeps dimension eligibility");
  assertEq(
    await libHits("gt0|" + U + "|g", "context-quantity,_id"),
    ["min", "mass", "same", "max", "band", "above", "at-least", "gram", "over", "near", "at-most", "below", "under"],
    "ASC sort converts UCUM mass and places open-low bounds last"
  );
  assertEq(
    await libHits("gt0|" + U + "|g", "-context-quantity,_id"),
    ["near", "at-most", "band", "gram", "under", "below", "max", "mass", "same", "min", "above", "at-least", "over"],
    "DESC sort uses upper bound and places open-high bounds last"
  );
  assertEq(await client.matchIds(pub, "Library", "context-quantity:missing=true&_sort=_id"), ["absent", "ext-only"], ":missing=true excludes @present empty/reversed/incompatible");
  assert(!(await client.matchIds(pub, "Library", "context-quantity:missing=false&_sort=_id")).includes("absent"), ":missing=false excludes absent");
  assert((await client.matchIds(pub, "Library", "context-quantity:missing=false&_sort=_id")).includes("empty"), ":missing=false includes value-less @present");
  assert((await client.matchIds(pub, "Library", "context-quantity:missing=false&_sort=_id")).includes("reversed"), ":missing=false includes reversed @present");
  assert((await client.matchIds(pub, "Library", "context-quantity:missing=false&_sort=_id")).includes("incompatible"), ":missing=false includes incompatible @present");

  // 5. _filter operators, shortcuts, ne unit eligibility, and Prefer: filter-profile=r4
  assertEq(await libFilter('eq "5.4|UCUM|mg"'), ["mass", "same"], "_filter eq exact point");
  assertEq(await libFilter('within "5.4|ucum|mg"'), ["mass", "min", "same"], "_filter within ordinary precision");
  assertEq(await libFilter('ne "20|ucum|Cel"'), ["cel-neg", "cel-zero", "temp-band", "warm"], "_filter ne keeps dimension");
  assertEq(await libFilter('gt "22|ucum|Cel"'), ["temp-band", "warm"], "_filter gt on mixed affine temp range");
  assertEq(await libFilter('sa "1|ucum|g"'), ["near", "over"], "_filter sa");
  assertEq(await libFilter('eb "1|ucum|g"'), ["below", "mass", "max", "min", "same", "under"], "_filter eb");
  assertEq(await libFilter('ap "20|ucum|Cel"'), ["cel", "temp-band"], "_filter ap");
  assertEq(await libFilter("pr false"), ["absent", "ext-only"], "_filter pr false");
  assertEq(await libFilter('eq "5.4|ucum|MG"'), [], "_filter UCUM unit code case-sensitive");

  const portableOk = await client.req(pub, "GET", "Library", filterQuery('context-quantity eq "5.4|ucum|mg"'), filterPreference);
  assert(portableOk.status === 200 && portableOk.headers.get("preference-applied") === filterPreference, "filter-profile=r4 accepts quantity eq");
  assertEq(idsOf(portableOk.body), ["mass", "same"], "filter-profile=r4 eq results");
  const withinBlocked = await client.req(pub, "GET", "Library", filterQuery('context-quantity within "5.4|ucum|mg"'), filterPreference);
  assert(withinBlocked.status === 400 && withinBlocked.body.issue[0].diagnostics.includes("within"), "filter-profile=r4 rejects quantity within");

  // 6. Invalid inputs -> HTTP 400 OperationOutcome (ordinary, modifiers, and _filter)
  for (const bad of ["5.4||", "5.4|" + U + "|", "5.4|", "|" + U + "|mg", "5|a", "1|a|b|c", "bogus", "1e1000", "eq", "ap|" + U + "|mg", "+5", ".5", "5.", "po5"]) {
    const res = await client.req(pub, "GET", "Library", libQuery(bad));
    assert(res.status === 400 && res.body.resourceType === "OperationOutcome", "expected 400 for invalid quantity: " + bad);
  }
  for (const mod of ["exact", "contains", "not", "text", "in", "below", "above", "of-type", "identifier"]) {
    const res = await client.req(pub, "GET", "Library", `context-quantity:${mod}=5`);
    assert(res.status === 400 && res.body.resourceType === "OperationOutcome", "expected 400 for unsupported modifier :" + mod);
  }
  for (const badFilter of [
    'context-quantity sw "5"',
    'context-quantity ew "5"',
    'context-quantity co "5|ucum|mg"',
    'context-quantity po "5|ucum|mg"',
    'context-quantity exact "5|ucum|mg"',
    'context-quantity re "5"',
    'context-quantity eq "gt1|ucum|g"',
    'context-quantity within "gt1|ucum|g"',
    'context-quantity eq "5.4||"',
    'context-quantity eq "1e1000"',
  ]) {
    const res = await client.req(pub, "GET", "Library", filterQuery(badFilter));
    assert(res.status === 400 && res.body.resourceType === "OperationOutcome", "expected 400 for bad _filter: " + badFilter);
  }

  // 7. Library GET/POST continuation + accurate total + RLS + only allowlist
  for (const method of ["GET", "POST"] as const) {
    const first = await client.req(pub, method, "Library", libQuery("5.40|" + U + "|mg") + "&_count=1&_total=accurate");
    assert(first.status === 200 && first.body.total === 2, `Library ${method} total=2 for public`);
    assertEq(idsOf(first.body), ["mass"], `Library ${method} page 1`);
    const next = first.body.link.find((l: any) => l.relation === "next").url;
    const second = await (await engine.handle(new Request(next), pub)).json() as any;
    assertEq(idsOf(second), ["same"], `Library ${method} page 2`);
    assertEq(await libHits("5.40|" + U + "|mg", "_id", staff, method), ["hidden", "mass", "same"], `Library ${method} staff sees restricted`);
    assertEq(await libHits("5.40|" + U + "|mg", "_id", { ...staff, only: ["Library/mass"] }, method), ["mass", "same"], `Library ${method} only narrows restricted`);
  }

  // 8. Questionnaire context-quantity: Range + Quantity + open bounds + RLS + continuation + GET/POST
  const qQuery = (v: string, sort = "_id") => "context-quantity=" + encodeURIComponent(v) + "&_sort=" + sort;
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("ge20|" + U + "|a")), ["q-adult"], "Questionnaire ge20 a");
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("le5|" + U + "|a")), ["q-open-low", "q-peds"], "Questionnaire le5 a hits mixed mo/a and open-low");
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("eb18|" + U + "|a")), ["q-open-low", "q-peds"], "Questionnaire eb18 a");
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("sa17|" + U + "|a")), ["q-adult"], "Questionnaire sa17 a");
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("0.250|" + U + "|g")), ["q-dose", "q-dose-ug"], "Questionnaire UCUM mg/ug -> g");
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("250||milligrams")), ["q-dose"], "Questionnaire ||display");
  assertEq(await client.matchIds(pub, "Questionnaire", "context-quantity:missing=true&_sort=_id"), ["q-no-ctx"], "Questionnaire :missing=true");
  assertEq(await client.matchIds(pub, "Questionnaire", filterQuery('context-quantity eq "0.25|ucum|g"')), ["q-dose", "q-dose-ug"], "Questionnaire _filter eq");
  for (const method of ["GET", "POST"] as const) {
    const p1 = await client.req(pub, method, "Questionnaire", qQuery("0.250|" + U + "|g") + "&_count=1&_total=accurate");
    assert(p1.status === 200 && p1.body.total === 2, `Questionnaire ${method} total=2 for public`);
    assertEq(idsOf(p1.body), ["q-dose"], `Questionnaire ${method} page 1`);
    const next = p1.body.link.find((l: any) => l.relation === "next").url;
    const p2 = await (await engine.handle(new Request(next), pub)).json() as any;
    assertEq(idsOf(p2), ["q-dose-ug"], `Questionnaire ${method} page 2`);
    assertEq(await client.matchIds(staff, "Questionnaire", qQuery("0.250|" + U + "|g"), method), ["q-dose", "q-dose-ug", "q-hidden"], `Questionnaire ${method} staff sees restricted`);
    assertEq(await client.matchIds({ ...staff, only: [] }, "Questionnaire", qQuery("0.250|" + U + "|g"), method), ["q-dose", "q-dose-ug"], `Questionnaire ${method} only=[] excludes restricted`);
  }

  // 9. Additional scalar quantity contexts: Encounter.length (Duration), Condition.onset-age (Age|Range), ChargeItem.quantity (ExactNumber)
  assertEq(await client.matchIds(pub, "Encounter", "length=" + encodeURIComponent("3600|" + U + "|s") + "&_sort=_id"), ["enc-hour"], "Encounter.length Duration h -> s");
  // 1 h has implicit precision [0.5 h, 1.5 h) = [30 min, 90 min), so 30 min matches at the inclusive lower bound; 1.0 h = [57 min, 63 min) excludes 30 min.
  assertEq(await client.matchIds(staff, "Encounter", "length=" + encodeURIComponent("1|" + U + "|h") + "&_sort=_id"), ["enc-hidden", "enc-hour", "enc-short"], "Encounter.length 1 h precision includes 30 min lower bound + RLS");
  assertEq(await client.matchIds(staff, "Encounter", "length=" + encodeURIComponent("1.0|" + U + "|h") + "&_sort=_id"), ["enc-hidden", "enc-hour"], "Encounter.length 1.0 h precision excludes 30 min + RLS");
  assertEq(await client.matchIds(pub, "Condition", "onset-age=" + encodeURIComponent("480|" + U + "|mo") + "&_sort=_id"), ["cond-age"], "Condition.onset-age Age a -> mo");
  assertEq(await client.matchIds(pub, "Condition", "onset-age=" + encodeURIComponent("ge4|" + U + "|a") + "&_sort=_id"), ["cond-age", "cond-range"], "Condition.onset-age Range ge");
  assertEq(await client.matchIds(staff, "Condition", "onset-age=" + encodeURIComponent("40|" + U + "|a") + "&_sort=_id"), ["cond-age", "cond-hidden"], "Condition.onset-age RLS");
  assertEq(await client.matchIds(pub, "ChargeItem", filterQuery('quantity eq "5.400000000000000001|ucum|mg"')), ["ci-exact"], "ChargeItem ExactNumber distinguishes 18th decimal digit");
  assertEq(await client.matchIds(pub, "ChargeItem", filterQuery('quantity eq "5.4|ucum|mg"')), ["ci-five"], "ChargeItem ExactNumber does not equal 5.4");
  assertEq(await client.matchIds(pub, "ChargeItem", "quantity=" + encodeURIComponent("5.40|" + U + "|mg") + "&_sort=_id"), ["ci-exact", "ci-five"], "ChargeItem ordinary precision matches both");

  // 10. Upgrade from default generation 15 -> candidate generation WITH concurrent edit during rebuild, plus live transaction edits during rebuildGeneration + rollback!
  // Phase A: simulate prior default generation 15 (no quantity terms) -> 503 -> rebuildGeneration with simulated active-slot edit during onBatch -> verifyIndex
  await db`delete from indexed_term where code in ('context-quantity','length','onset-age','quantity') or (code='@present' and value in ('context-quantity','length','onset-age','quantity'))`;
  await db`update index_build set definition=${defaultGen}`;
  assert((await client.req(pub, "GET", "Library", libQuery("5.40|" + U + "|mg"))).status === 503, "stale gen 15 returns 503 on search");
  assert((await engine.handle(new Request(base + "/metadata"), pub)).status === 503, "stale gen 15 returns 503 on metadata");

  let simulatedOldWrite = false;
  const upgraded = await rebuildGeneration(db, {
    batchSize: 4,
    async onBatch() {
      if (simulatedOldWrite) return;
      simulatedOldWrite = true;
      // Simulate an old-generation worker updating Library/cel (20 Cel -> 25 Cel) while the candidate slot is staging
      const updatedBody = JSON.stringify({
        ...library("cel", q(25, "Cel")),
        meta: { versionId: "2", lastUpdated: "2026-12-16T00:00:00.000Z" },
      });
      await db.begin(async (tx) => {
        await tx`update resource set current_version=2 where key='Library/cel'`;
        await tx`insert into revision(key,version,scope,body) values ('Library/cel',2,'public',${updatedBody})`;
      });
    },
  });
  assert(simulatedOldWrite, "onBatch hook executed during upgrade");
  assert(upgraded.generation === generation && upgraded.heads === fixtures.length, "upgrade rebuilt all heads");
  await verifyIndex(db);
  assertEq(await libHits("25.0|" + U + "|Cel"), ["cel"], "upgrade tail pass caught concurrent edit (20 -> 25 Cel)");
  assertEq(await libHits("20.0|" + U + "|Cel"), [], "old 20 Cel value is gone after upgrade");
  assertEq(await libHits("5.40|" + U + "|mg"), ["mass", "same"], "Library quantity works after upgrade");
  assertEq(await client.matchIds(staff, "Library", libQuery("5.40|" + U + "|mg")), ["hidden", "mass", "same"], "Library staff RLS preserved after upgrade");
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("0.250|" + U + "|g")), ["q-dose", "q-dose-ug"], "Questionnaire quantity works after upgrade");

  // Phase B: live rebuildGeneration with real concurrent transaction() PUT, POST, and DELETE during onBatch and onReconcile!
  let didBatchTx = false;
  let didReconcileTx = false;
  await rebuildGeneration(db, {
    batchSize: 4,
    async onBatch() {
      if (didBatchTx) return;
      didBatchTx = true;
      await transaction(db, writer, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          // PUT edit: change Library/cel back to 20 Cel
          { request: { method: "PUT", url: "Library/cel" }, resource: library("cel", q(20, "Cel")) },
          // PUT create: new Library with 5.4 mg
          { request: { method: "PUT", url: "Library/live-new" }, resource: library("live-new", q(5.4, "mg")) },
        ],
      });
    },
    async onReconcile() {
      if (didReconcileTx) return;
      didReconcileTx = true;
      await transaction(db, writer, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          // PUT edit on Questionnaire during reconcile phase (250 mg -> 500 mg)
          { request: { method: "PUT", url: "Questionnaire/q-dose" }, resource: questionnaire("q-dose", q(500, "mg")) },
          // DELETE Library/same during reconcile phase
          { request: { method: "DELETE", url: "Library/same" } },
        ],
      });
    },
  });
  assert(didBatchTx && didReconcileTx, "both onBatch and onReconcile live transaction hooks executed");
  await verifyIndex(db);
  assertEq(await libHits("20.0|" + U + "|Cel"), ["cel"], "live PUT edit during onBatch survived rebuild");
  assertEq(await libHits("5.40|" + U + "|mg"), ["live-new", "mass"], "live insert + delete during rebuild reflected accurately");
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("0.50|" + U + "|g")), ["q-dose"], "live Questionnaire PUT during onReconcile reflected");
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("0.250|" + U + "|g")), ["q-dose-ug"], "old Questionnaire 250mg removed on live PUT");

  // Phase C: rollbackGeneration + verifyIndex keeps live state intact
  await rollbackGeneration(db);
  await verifyIndex(db);
  assertEq(await libHits("5.40|" + U + "|mg"), ["live-new", "mass"], "rollbackGeneration preserves live state");
  assertEq(await client.matchIds(pub, "Questionnaire", qQuery("0.50|" + U + "|g")), ["q-dose"], "rollbackGeneration preserves Questionnaire edit");

  console.log("QUANTITY_CANDIDATE_OK");
} finally {
  await db.close();
  await admin.unsafe("drop database if exists " + dbName + " with (force)");
  await admin.close();
}
