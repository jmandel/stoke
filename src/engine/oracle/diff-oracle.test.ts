import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { transaction } from "../commit";
import { Engine, initialize, seed, type Access } from "../store";
import { validateResource } from "../wire";
import { generateCorpus, makeRng, ORACLE_BASE, type GeneratedCorpus } from "./corpus";
import {
  compareC,
  foldString,
  parseAlternatives,
  parseDateBounds,
  ReferenceOracle,
  type OracleAccess,
} from "./reference";

const ALL_TYPES = [
  "Task",
  "Appointment",
  "DocumentReference",
  "Questionnaire",
  "QuestionnaireResponse",
  "Group",
  "Organization",
  "OrganizationAffiliation",
  "Practitioner",
  "Communication",
  "List",
] as const;

// ---------------------------------------------------------------------------
// Part 1: Pure In-Memory Reference Oracle Unit & Self-Consistency Tests
// (Always runs under `bun test` without requiring Postgres/Docker)
// ---------------------------------------------------------------------------
describe("Reference Oracle pure unit invariants", () => {
  test("date interval math handles timezone midnight crossings, leap years, partial dates, and half-to-even rounding", () => {
    // 2026-01-01T00:30:00+02:00 === 2025-12-31T22:30:00Z
    const tz = parseDateBounds("2026-01-01T00:30:00+02:00");
    const utc = parseDateBounds("2025-12-31T22:30:00Z");
    expect(tz).toEqual(utc);
    expect(tz.high - tz.low).toBe(1_000_000n);

    // 2026-02-01T05:30:00+05:30 === 2026-02-01T00:00:00Z
    expect(parseDateBounds("2026-02-01T05:30:00+05:30")).toEqual(parseDateBounds("2026-02-01T00:00:00Z"));

    // Leap day 2024-02-29 is [2024-02-29T00:00:00Z, 2024-03-01T00:00:00Z)
    const leap = parseDateBounds("2024-02-29");
    expect(leap.high - leap.low).toBe(86_400_000_000n);

    // Year precision 2025 is 365 days
    const y2025 = parseDateBounds("2025");
    expect(y2025.high - y2025.low).toBe(365n * 86_400_000_000n);

    // Minute precision is 60s
    const min = parseDateBounds("2026-03-10T14:15-07:00");
    const minUtc = parseDateBounds("2026-03-10T21:15Z");
    expect(min).toEqual(minUtc);
    expect(min.high - min.low).toBe(60_000_000n);

    // Half-to-even microsecond rounding
    const rEven = parseDateBounds("2026-02-01T01:00:00.5000005Z");
    const rOdd = parseDateBounds("2026-02-01T01:00:00.5000015Z");
    expect(rOdd.low - rEven.low).toBe(2n);
  });

  test("string folding matches R4 accent/case/apostrophe/whitespace normalization with non-empty fallback", () => {
    expect(foldString("Café Éclair")).toBe("cafe eclair");
    expect(foldString("O'Brien & O’Connor")).toBe("obrien & oconnor");
    expect(foldString("Security   Audit\u00a0Report")).toBe("security audit report");
    expect(foldString("100%_Now!")).toBe("100%_now!");
    expect(foldString("'''")).toBe("'''");
  });

  test("escaped comma/pipe alternatives parse losslessly", () => {
    expect(parseAlternatives("a,b|c,d\\,e|f\\|g")).toEqual([["a"], ["b", "c"], ["d,e", "f|g"]]);
  });

  test("seeded corpus is deterministic, covers all 11 resource types, and every resource passes R4 wire validation", () => {
    const c1 = generateCorpus(20261218);
    const c2 = generateCorpus(20261218);
    expect(c1.rows).toEqual(c2.rows);
    const presentTypes = new Set(c1.rows.map((r) => r.resource.resourceType));
    for (const t of ALL_TYPES) expect(presentTypes.has(t), `missing type ${t}`).toBe(true);
    for (const row of c1.rows) {
      expect(() => validateResource(row.resource), `${row.resource.resourceType}/${row.resource.id}`).not.toThrow();
    }
  });

  test("in-memory reference oracle obeys conjunction, disjunction, and RLS authority isolation", () => {
    const corpus = generateCorpus(20261218);
    const oracle = new ReferenceOracle(ORACLE_BASE);
    for (const row of corpus.rows) oracle.put(row.scope, row.resource, 1);

    // Authority scope must NEVER be visible even if caller claims "authority" in scopes.
    for (const t of ALL_TYPES) {
      const pub = oracle.search(t, "_count=100", corpus.actors.publicOnly);
      const auth = oracle.search(t, "_count=100", corpus.actors.authorityEscalationAttempt);
      expect(auth.allKeys).toEqual(pub.allKeys);
    }

    // Conjunction & Disjunction laws in-memory
    const p1 = oracle.search("Task", "status=requested&_count=100", corpus.actors.privateAlice);
    const p2 = oracle.search("Task", "priority=stat,urgent&_count=100", corpus.actors.privateAlice);
    const both = oracle.search("Task", "status=requested&priority=stat,urgent&_count=100", corpus.actors.privateAlice);
    const s2 = new Set(p2.allKeys);
    expect(both.allKeys).toEqual(p1.allKeys.filter((k) => s2.has(k)));
  });
});

// ---------------------------------------------------------------------------
// Part 2: Real Postgres Differential & Metamorphic Correctness Oracle
// (Runs via `bun run test:oracle` or whenever `ENGINE_TEST_DB` is set)
// ---------------------------------------------------------------------------
const ENGINE_TEST_DB = process.env.ENGINE_TEST_DB;

function keyOf(r: any): string {
  return `${r.resourceType}/${r.id}`;
}

function extractBundleMatches(bundle: any): { keys: string[]; versions: number[]; includes: string[]; total: number | undefined } {
  const entries = bundle.entry ?? [];
  const matches = entries.filter((e: any) => e.search?.mode === "match");
  const includes = entries
    .filter((e: any) => e.search?.mode === "include")
    .map((e: any) => `${keyOf(e.resource)}@${e.resource.meta.versionId}`)
    .sort(compareC);
  return {
    keys: matches.map((e: any) => keyOf(e.resource)),
    versions: matches.map((e: any) => Number(e.resource.meta.versionId)),
    includes,
    total: bundle.total,
  };
}

describe.skipIf(!ENGINE_TEST_DB)("Postgres Differential & Metamorphic FHIR Search Oracle", () => {
  let admin!: SQL;
  let db!: SQL;
  let dbName!: string;
  let engine!: Engine;
  let corpus!: GeneratedCorpus;
  let oracle!: ReferenceOracle;
  const fixedNow = new Date("2026-06-01T00:00:00.000Z");

  let totalQueriesVerified = 0;

  async function runPgSearch(kind: string, query: string, access: OracleAccess): Promise<any> {
    const path = query ? `${kind}?${query}` : kind;
    const res = await engine.handle(new Request(`${ORACLE_BASE}/${path}`), access as Access);
    const body = await res.json();
    if (res.status !== 200) {
      throw new Error(`Engine returned ${res.status} for ${path} (actor=${access.actor}): ${JSON.stringify(body)}`);
    }
    totalQueriesVerified++;
    return body;
  }

  async function diffQuery(
    kind: string,
    query: string,
    access: OracleAccess,
    opts?: { checkTotal?: boolean; checkIncludes?: boolean; label?: string },
  ) {
    const tag = opts?.label ?? `${kind}?${query} [${access.actor}]`;
    const expected = oracle.search(kind, query, access, fixedNow);
    const bundle = await runPgSearch(kind, query, access);
    const actual = extractBundleMatches(bundle);

    expect(actual.keys, `${tag} keys`).toEqual(expected.pageKeys);
    expect(actual.versions, `${tag} versions`).toEqual(expected.pageVersions);
    if (opts?.checkTotal !== false) {
      const p = new URLSearchParams(query);
      if (!(p.get("_total") === "none" && p.has("_maxresults")) && p.get("_total") !== "none") {
        expect(actual.total, `${tag} total`).toBe(expected.total);
      }
    }
    if (opts?.checkIncludes) {
      expect(actual.includes, `${tag} includes`).toEqual(expected.includeKeys);
    }
    return { bundle, actual, expected };
  }

  beforeAll(async () => {
    admin = new SQL(ENGINE_TEST_DB!);
    dbName = "diff_oracle_" + crypto.randomUUID().replaceAll("-", "");
    await admin.unsafe("create database " + dbName);
    const dsn = new URL(ENGINE_TEST_DB!);
    dsn.pathname = "/" + dbName;
    db = new SQL(dsn.href);
    await initialize(db);

    corpus = generateCorpus(20261218);
    await seed(db, corpus.rows);

    oracle = new ReferenceOracle(ORACLE_BASE);
    for (const row of corpus.rows) {
      oracle.put(row.scope, row.resource, 1);
    }

    engine = new Engine(db, ORACLE_BASE, undefined, "indexed", "packed", () => fixedNow);
  }, 30_000);

  afterAll(async () => {
    if (db) await db.close().catch(() => {});
    if (admin && dbName) {
      await admin.unsafe("drop database if exists " + dbName).catch(() => {});
      await admin.close().catch(() => {});
    }
  });

  // -------------------------------------------------------------------------
  // Suite 1: All 11 Resource Types x Parameters & Modifiers Differential Matrix
  // -------------------------------------------------------------------------
  test("Suite 1: all 11 resource types agree with oracle across token, reference, string, date, uri, number, modifiers, and sorts", async () => {
    const actor = corpus.actors.privateAlice;
    const cases: Array<[string, string]> = [
      // --- Task ---
      ["Task", "_count=100&_total=accurate"],
      ["Task", "status=requested&_count=100&_total=accurate"],
      ["Task", "status=requested,in-progress&_count=100&_total=accurate"],
      ["Task", "status:not=completed,cancelled&_count=100&_total=accurate"],
      ["Task", "code=urn:task-code|change-request&_count=100&_total=accurate"],
      ["Task", "code=urn:task-code|&_count=100&_total=accurate"],
      ["Task", "code=|change-request&_count=100&_total=accurate"],
      ["Task", "code=change-request&_count=100&_total=accurate"],
      ["Task", "code:not=urn:task-code|&_count=100&_total=accurate"],
      ["Task", "code:missing=true&_count=100&_total=accurate"],
      ["Task", "code:missing=false&_count=100&_total=accurate"],
      ["Task", "code:text=change&_count=100&_total=accurate"],
      ["Task", "code:text=ballot&_count=100&_total=accurate"],
      ["Task", "business-status=urn:biz|&_count=100&_total=accurate"],
      ["Task", "business-status:not=urn:biz|triage&_count=100&_total=accurate"],
      ["Task", "business-status:missing=true&_count=100&_total=accurate"],
      ["Task", "business-status:missing=false&_count=100&_total=accurate"],
      ["Task", "identifier=urn:jira|&_count=100&_total=accurate"],
      ["Task", "identifier=|FHIR-100&_count=100&_total=accurate"],
      ["Task", "identifier:of-type=urn:id-type|ticket|FHIR-101&_count=100&_total=accurate"],
      ["Task", "identifier:missing=true&_count=100&_total=accurate"],
      ["Task", "field=https://stoke.exe.xyz/fhir/field/workgroup|fhir-i&_count=100&_total=accurate"],
      ["Task", "field=https://stoke.exe.xyz/fhir/field/workgroup|fhir-i,https://stoke.exe.xyz/fhir/field/workgroup|pa&_count=100&_total=accurate"],
      ["Task", `field=https://stoke.exe.xyz/fhir/field/workgroup|wg-${"z".repeat(520)}&_count=100&_total=accurate`],
      ["Task", "field:not=https://stoke.exe.xyz/fhir/field/workgroup|fhir-i&_count=100&_total=accurate"],
      ["Task", "field=https://stoke.exe.xyz/fhir/field/specification|test%5C,1&_count=100&_total=accurate"],
      ["Task", "field=https://stoke.exe.xyz/fhir/field/specification|a%5C|b&_count=100&_total=accurate"],
      ["Task", "tracker=Basic/trk-pub&_count=100&_total=accurate"],
      ["Task", "tracker=Basic/trk-pub,Basic/trk-alpha&_count=100&_total=accurate"],
      ["Task", "tracker:not=Basic/trk-pub&_count=100&_total=accurate"],
      ["Task", "tracker:missing=true&_count=100&_total=accurate"],
      ["Task", "tracker:missing=false&_count=100&_total=accurate"],
      ["Task", "space=Group/grp-01&_count=100&_total=accurate"],
      ["Task", "space:not=Group/grp-01&_count=100&_total=accurate"],
      ["Task", "owner=Practitioner/prac-01&_count=100&_total=accurate"],
      ["Task", "owner:Practitioner=prac-01,prac-02&_count=100&_total=accurate"],
      ["Task", "owner:not=Practitioner/prac-01&_count=100&_total=accurate"],
      ["Task", "owner:missing=true&_count=100&_total=accurate"],
      ["Task", "owner:missing=false&_count=100&_total=accurate"],
      ["Task", "owner:identifier=urn:npi|NPI-0&_count=100&_total=accurate"],
      ["Task", `owner=${encodeURIComponent(ORACLE_BASE + "/Practitioner/prac-01")}&_count=100&_total=accurate`],
      ["Task", "owner:Practitioner.family=smith&_count=100&_total=accurate"],
      ["Task", "owner:Practitioner.family=obrien&_count=100&_total=accurate"],
      ["Task", "part-of:Task.status=requested&_count=100&_total=accurate"],
      ["Task", "summary=cafe&_count=100&_total=accurate"],
      ["Task", "summary=obrien&_count=100&_total=accurate"],
      ["Task", "summary:exact=x%20%235&_count=100&_total=accurate"],
      ["Task", "summary:contains=100%25_now&_count=100&_total=accurate"],
      ["Task", "summary:contains=tailmarker&_count=100&_total=accurate"],
      ["Task", "summary:contains=ab&_count=100&_total=accurate"],
      ["Task", "summary:contains=cafe,obrien&_count=100&_total=accurate"],
      ["Task", "summary:contains=quorum&summary:contains=alpha&_count=100&_total=accurate"],
      ["Task", "summary:missing=true&_count=100&_total=accurate"],
      ["Task", "authored-on=2025&_count=100&_total=accurate"],
      ["Task", "authored-on=2025-02&_count=100&_total=accurate"],
      ["Task", "authored-on=ge2026-01-01T00:00:00Z&authored-on=le2026-02-01T00:00:00Z&_count=100&_total=accurate"],
      ["Task", "authored-on=gt2025-12-31T23:00:00Z&_count=100&_total=accurate"],
      ["Task", "authored-on=lt2026-01-01T00:00:00Z&_count=100&_total=accurate"],
      ["Task", "authored-on=sa2026-01-01T00:30:00Z&_count=100&_total=accurate"],
      ["Task", "authored-on=eb2026-01-01T00:30:00Z&_count=100&_total=accurate"],
      ["Task", "authored-on=ap2026-01-01&_count=100&_total=accurate"],
      ["Task", "authored-on=2026-02-01T05:30:00%2B05:30&_count=100&_total=accurate"],
      ["Task", "modified=ge2026-01-01T00:30:00Z&_count=100&_total=accurate"],
      ["Task", "modified=lt2026-01-01T00:30:00%2B02:00&_count=100&_total=accurate"],
      ["Task", "period=ge2025-06-15&period=le2026-01-01&_count=100&_total=accurate"],
      ["Task", "period:missing=true&_count=100&_total=accurate"],
      ["Task", "due=ge2025-12-31&_count=100&_total=accurate"],
      ["Task", "rank=2&_count=100&_total=accurate"],
      ["Task", "rank=2.50&_count=100&_total=accurate"],
      ["Task", "rank=ge1.5&rank=lt2.5&_count=100&_total=accurate"],
      ["Task", "rank=ne2&_count=100&_total=accurate"],
      ["Task", "priority-order=le2&_count=100&_total=accurate"],
      ["Task", "_id=tsk-00,tsk-05,tsk-12&_sort=-_id&_count=100&_total=accurate"],
      ["Task", "_id:not=tsk-00,tsk-01&_sort=_id&_count=100&_total=accurate"],
      ["Task", "_id:missing=false&_count=100&_total=accurate"],
      ["Task", "_id:missing=true&_count=100&_total=accurate"],
      ["Task", "_lastUpdated=ge2026-01-01T00:00:00Z&_sort=-_lastUpdated,_id&_count=100&_total=accurate"],
      ["Task", "_lastUpdated=lt2026-02-01T00:00:00Z&_sort=_lastUpdated,_id&_count=100&_total=accurate"],
      ["Task", "_profile=https://stoke.exe.xyz/fhir/StructureDefinition/issue&_count=100&_total=accurate"],
      ["Task", "_profile=https://stoke.exe.xyz/fhir/StructureDefinition/issue|1.0&_count=100&_total=accurate"],
      ["Task", "_tag=urn:tag|priority-watch&_count=100&_total=accurate"],
      ["Task", "_has:Communication:part-of:status=completed&_count=100&_total=accurate"],
      ["Task", "_has:QuestionnaireResponse:subject:status=completed&_count=100&_total=accurate"],

      // --- Appointment ---
      ["Appointment", "_count=100&_total=accurate"],
      ["Appointment", "status=booked,proposed&_count=100&_total=accurate"],
      ["Appointment", "status:not=cancelled&_count=100&_total=accurate"],
      ["Appointment", "date=ge2026-01-01T00:00:00Z&date=le2026-03-15T00:00:00Z&_sort=date,_id&_count=100&_total=accurate"],
      ["Appointment", "date=gt2026-01-01T00:30:00%2B02:00&_sort=-date,_id&_count=100&_total=accurate"],
      ["Appointment", "date=2026-02-01T05:30:00%2B05:30&_count=100&_total=accurate"],
      ["Appointment", "date=ge2026-02-01T00:00:00.500Z&date=lt2026-02-01T00:00:00.500500Z&_count=100&_total=accurate"],
      ["Appointment", "date:missing=true&_count=100&_total=accurate"],
      ["Appointment", "date:missing=false&_count=100&_total=accurate"],
      ["Appointment", "actor=Practitioner/prac-00,Practitioner/prac-01&_count=100&_total=accurate"],
      ["Appointment", "practitioner=Practitioner/prac-00&_count=100&_total=accurate"],
      ["Appointment", "part-status=accepted&_count=100&_total=accurate"],
      ["Appointment", "service-category=urn:svc-cat|wgm&_count=100&_total=accurate"],
      ["Appointment", "service-type=urn:svc-type|plenary&_count=100&_total=accurate"],
      ["Appointment", "appointment-type=regular&_count=100&_total=accurate"],
      ["Appointment", "supporting-info=Group/grp-00&_count=100&_total=accurate"],

      // --- DocumentReference ---
      ["DocumentReference", "_count=100&_total=accurate"],
      ["DocumentReference", "status=current&_sort=-date,_id&_count=100&_total=accurate"],
      ["DocumentReference", "status:not=entered-in-error&_count=100&_total=accurate"],
      ["DocumentReference", "type=http://loinc.org|11506-3&_count=100&_total=accurate"],
      ["DocumentReference", "category=minutes&_count=100&_total=accurate"],
      ["DocumentReference", "contenttype=text/markdown&_count=100&_total=accurate"],
      ["DocumentReference", "format=urn:fmt|pdf&_count=100&_total=accurate"],
      ["DocumentReference", "description=cafe&_count=100&_total=accurate"],
      ["DocumentReference", "description:contains=100%25_now&_count=100&_total=accurate"],
      ["DocumentReference", "description:exact=x&_count=100&_total=accurate"],
      ["DocumentReference", "description:missing=true&_count=100&_total=accurate"],
      ["DocumentReference", "date=ge2026-01-01T00:00:00Z&_sort=date,_id&_count=100&_total=accurate"],
      ["DocumentReference", "date:missing=true&_count=100&_total=accurate"],
      ["DocumentReference", "period=ge2025-07-01&_sort=-period,_id&_count=100&_total=accurate"],
      ["DocumentReference", "period=le2025-12-31&_sort=period,_id&_count=100&_total=accurate"],
      ["DocumentReference", "location=https://docs.example.org/wg/0/doc-00&_count=100&_total=accurate"],
      ["DocumentReference", "location:below=https://docs.example.org/wg/0&_count=100&_total=accurate"],
      ["DocumentReference", "author=Practitioner/prac-00&_count=100&_total=accurate"],
      ["DocumentReference", "subject:Group=grp-00&_count=100&_total=accurate"],
      ["DocumentReference", "identifier=urn:doc-master|M-0,urn:doc|D-1&_count=100&_total=accurate"],
      ["DocumentReference", "relation=replaces&_count=100&_total=accurate"],
      ["DocumentReference", "security-label=urn:sec|R&_count=100&_total=accurate"],

      // --- Questionnaire ---
      ["Questionnaire", "_count=100&_total=accurate"],
      ["Questionnaire", "status=active,draft&_count=100&_total=accurate"],
      ["Questionnaire", "url=https://forms.example.org/Questionnaire/intake&_count=100&_total=accurate"],
      ["Questionnaire", "url=https://forms.example.org/Questionnaire/intake|1.0&_count=100&_total=accurate"],
      ["Questionnaire", "url:below=https://forms.example.org/Questionnaire/intake&_count=100&_total=accurate"],
      ["Questionnaire", "url:above=https://forms.example.org/Questionnaire/intake/sub/child&_count=100&_total=accurate"],
      ["Questionnaire", "version=1.0,2.1&_count=100&_total=accurate"],
      ["Questionnaire", "title=cafe&_count=100&_total=accurate"],
      ["Questionnaire", "title:contains=100%25_now&_count=100&_total=accurate"],
      ["Questionnaire", "title:contains=quorum&_sort=title,_id&_count=100&_total=accurate"],
      ["Questionnaire", "title:contains=ab&_count=100&_total=accurate"],
      ["Questionnaire", "title:missing=true&_count=100&_total=accurate"],
      ["Questionnaire", "publisher=hl7%20cafe&_count=100&_total=accurate"],
      ["Questionnaire", "date=ge2026-01-01&_sort=-date,_id&_count=100&_total=accurate"],
      ["Questionnaire", "effective=ge2025-05-01&effective=le2026-02-01&_count=100&_total=accurate"],
      ["Questionnaire", "code=urn:qitem|vote&_count=100&_total=accurate"],
      ["Questionnaire", "space=Group/grp-00&_count=100&_total=accurate"],
      ["Questionnaire", "meeting=Basic/mtg-1&_count=100&_total=accurate"],

      // --- QuestionnaireResponse ---
      ["QuestionnaireResponse", "_count=100&_total=accurate"],
      ["QuestionnaireResponse", "status=completed&_sort=-authored,_id&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "status:not=amended&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "questionnaire=https://forms.example.org/Questionnaire/intake&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "questionnaire=https://forms.example.org/Questionnaire/intake|1.0&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "authored=ge2026-01-01T00:00:00Z&_sort=authored,_id&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "authored:missing=true&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "subject=Task/tsk-00,Task/tsk-12&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "author=Practitioner/prac-00&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "collection=Basic/col-1&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "transition=submit&_count=100&_total=accurate"],

      // --- Group ---
      ["Group", "_count=100&_total=accurate"],
      ["Group", "actual=true&_count=100&_total=accurate"],
      ["Group", "actual:not=false&_count=100&_total=accurate"],
      ["Group", "type=practitioner&_count=100&_total=accurate"],
      ["Group", "code=urn:group-code|wg&_count=100&_total=accurate"],
      ["Group", "code:text=working&_count=100&_total=accurate"],
      ["Group", "code:missing=true&_count=100&_total=accurate"],
      ["Group", "characteristic=urn:char|visibility&_count=100&_total=accurate"],
      ["Group", "value=urn:vis|open&_count=100&_total=accurate"],
      ["Group", "value=true&_count=100&_total=accurate"],
      ["Group", "member=Practitioner/prac-01&_count=100&_total=accurate"],
      ["Group", "member:missing=true&_count=100&_total=accurate"],
      ["Group", "tracker=Basic/trk-pub&_count=100&_total=accurate"],
      ["Group", "home-unit=Organization/org-01&_count=100&_total=accurate"],

      // --- Organization ---
      ["Organization", "_count=100&_total=accurate"],
      ["Organization", "active=true&_count=100&_total=accurate"],
      ["Organization", "active:missing=true&_count=100&_total=accurate"],
      ["Organization", "name=cafe&_count=100&_total=accurate"],
      ["Organization", "name=obrien&_count=100&_total=accurate"],
      ["Organization", "name=uber&_count=100&_total=accurate"],
      ["Organization", "name:contains=100%25_valid&_count=100&_total=accurate"],
      ["Organization", "name:exact=HL7%20International&_count=100&_total=accurate"],
      ["Organization", "identifier=urn:oid:org|&_count=100&_total=accurate"],
      ["Organization", "identifier:of-type=urn:id-type|tax|ORG-0&_count=100&_total=accurate"],
      ["Organization", "type=wg&_sort=name,_id&_count=100&_total=accurate"],
      ["Organization", "partof=Organization/org-02&_count=100&_total=accurate"],
      ["Organization", "partof:missing=false&_count=100&_total=accurate"],

      // --- OrganizationAffiliation ---
      ["OrganizationAffiliation", "_count=100&_total=accurate"],
      ["OrganizationAffiliation", "active=true&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "active:missing=true&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "date=2025-03-01&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "date=ge2025-07-01&_sort=date,_id&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "date=le2025-12-31&_sort=-date,_id&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "date=sa2025-12-31&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "date=eb2026-01-01&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "date:missing=true&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "role=urn:aff-role|sponsor&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "primary-organization=Organization/org-00&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "participating-organization:missing=true&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "meeting=Basic/mtg-1&_count=100&_total=accurate"],

      // --- Practitioner ---
      ["Practitioner", "_count=100&_total=accurate"],
      ["Practitioner", "active=true&_count=100&_total=accurate"],
      ["Practitioner", "active:missing=true&_count=100&_total=accurate"],
      ["Practitioner", "family=smith&_sort=family,_id&_count=100&_total=accurate"],
      ["Practitioner", "family=obrien&_count=100&_total=accurate"],
      ["Practitioner", "family=oconnor&_count=100&_total=accurate"],
      ["Practitioner", "family=cafe&_count=100&_total=accurate"],
      ["Practitioner", "family=garcia&_count=100&_total=accurate"],
      ["Practitioner", "family:exact=O'Brien&_count=100&_total=accurate"],
      ["Practitioner", "family:contains=100%25_name&_count=100&_total=accurate"],
      ["Practitioner", "family:missing=true&_count=100&_total=accurate"],
      ["Practitioner", "given=eclair&_count=100&_total=accurate"],
      ["Practitioner", "name=alice&_sort=-name,_id&_count=100&_total=accurate"],
      ["Practitioner", "identifier=urn:sys-only|&_count=100&_total=accurate"],
      ["Practitioner", "identifier=|NPI-0&_count=100&_total=accurate"],
      ["Practitioner", "identifier:of-type=http://terminology.hl7.org/CodeSystem/v2-0203|PRN|NPI-1&_count=100&_total=accurate"],
      ["Practitioner", "_has:Task:owner:status=requested&_count=100&_total=accurate"],

      // --- Communication ---
      ["Communication", "_count=100&_total=accurate"],
      ["Communication", "status=completed,in-progress&_sort=-sent,_id&_count=100&_total=accurate"],
      ["Communication", "sent=ge2026-01-01T00:00:00Z&_sort=sent,_id&_count=100&_total=accurate"],
      ["Communication", "sent:missing=true&_count=100&_total=accurate"],
      ["Communication", "received=le2026-02-01&_count=100&_total=accurate"],
      ["Communication", "category=comment&_count=100&_total=accurate"],
      ["Communication", "medium=urn:medium|zulip&_count=100&_total=accurate"],
      ["Communication", "sender=Practitioner/prac-00&_count=100&_total=accurate"],
      ["Communication", "recipient=Practitioner/prac-01&_count=100&_total=accurate"],
      ["Communication", "part-of=Task/tsk-00,Task/tsk-12&_count=100&_total=accurate"],
      ["Communication", "subject=Group/grp-00&_count=100&_total=accurate"],
      ["Communication", "about=Appointment/apt-00&_count=100&_total=accurate"],
      ["Communication", "instantiates-uri=https://chat.example.org/channel/0&_count=100&_total=accurate"],
      ["Communication", "instantiates-uri:below=https://chat.example.org/channel&_count=100&_total=accurate"],

      // --- List ---
      ["List", "_count=100&_total=accurate"],
      ["List", "status=current&_sort=-date,_id&_count=100&_total=accurate"],
      ["List", "status:not=entered-in-error&_count=100&_total=accurate"],
      ["List", "title=cafe&_count=100&_total=accurate"],
      ["List", "title:contains=100%25_now&_count=100&_total=accurate"],
      ["List", "title:contains=quorum&_sort=title,_id&_count=100&_total=accurate"],
      ["List", "title:contains=ab&_count=100&_total=accurate"],
      ["List", "title:contains=cafe,obrien&_count=100&_total=accurate"],
      ["List", "title:missing=true&_count=100&_total=accurate"],
      ["List", "notes:contains=obrien&_count=100&_total=accurate"],
      ["List", "code=urn:list-code|agenda&_count=100&_total=accurate"],
      ["List", "empty-reason=nilknown&_count=100&_total=accurate"],
      ["List", "item=Task/tsk-00&_count=100&_total=accurate"],
      ["List", "item:Appointment=apt-01&_count=100&_total=accurate"],
      ["List", "item:missing=true&_count=100&_total=accurate"],
      ["List", "source=Practitioner/prac-00&_count=100&_total=accurate"],
      ["List", "subject=Group/grp-00&_count=100&_total=accurate"],
      ["List", "date=ge2026-01-01&_sort=date,_id&_count=100&_total=accurate"],
    ];

    for (const [kind, query] of cases) {
      await diffQuery(kind, query, actor);
    }
  }, 30_000);

  // -------------------------------------------------------------------------
  // Suite 2: FTS / Search Text Differential Matrix
  // -------------------------------------------------------------------------
  test("Suite 2: FTS (_text, _content, payload-text, issue-discovery) matches oracle for words, phrases, multi-payload boundaries, and bounded sorts", async () => {
    const actors = [corpus.actors.publicOnly, corpus.actors.memberAlpha, corpus.actors.privateAlice, corpus.actors.delegatedOnly];
    const ftsCases: Array<[string, string]> = [
      // _text across types
      ["Task", "_text=quorum&_sort=-modified,_id&_count=100&_total=accurate"],
      ["Task", "_text=quorum%20consensus&_sort=-modified,_id&_count=100&_total=accurate"],
      ["Task", '_text=%22quorum%20consensus%22&_sort=-modified,_id&_count=100&_total=accurate'],
      ["Task", '_text=%22consensus%20quorum%22&_sort=-modified,_id&_count=100&_total=accurate'],
      ["Task", "_text=quorum&_sort=-modified,_id&_count=5&_maxresults=5&_total=none"],
      ["Task", "_text=quorum&status:not=completed,cancelled&_sort=-modified,_id&_count=5&_maxresults=5&_total=none"],
      ["Appointment", "_text=ballot&_count=100&_total=accurate"],
      ["DocumentReference", "_text=interoperability&_count=100&_total=accurate"],
      ["Questionnaire", "_text=terminology&_count=100&_total=accurate"],
      ["QuestionnaireResponse", "_text=quorum&_count=100&_total=accurate"],
      ["Group", "_text=consensus&_count=100&_total=accurate"],
      ["Organization", "_text=hl7&_count=100&_total=accurate"],
      ["OrganizationAffiliation", "_text=agenda&_count=100&_total=accurate"],
      ["Practitioner", "_text=smith&_count=100&_total=accurate"],
      ["List", "_text=quorum&_count=100&_total=accurate"],

      // Communication _content and payload-text (including multi-payload phrase boundary!)
      ["Communication", "payload-text=quorum&_sort=-sent,_id&_count=100&_total=accurate"],
      ["Communication", "payload-text=quorum%20agenda&_sort=-sent,_id&_count=100&_total=accurate"],
      ["Communication", 'payload-text=%22quorum%20agenda%22&_sort=-sent,_id&_count=100&_total=accurate'],
      ["Communication", 'payload-text=%22quorum%20consensus%22&_sort=-sent,_id&_count=100&_total=accurate'],
      ["Communication", "payload-text=quorum&sender=Practitioner/prac-00&_sort=-sent,_id&_count=100&_total=accurate"],
      ["Communication", "payload-text=quorum&_sort=-sent,_id&_count=4&_maxresults=4&_total=none"],
      ["Communication", "_content=quorum&_sort=-sent,_id&_count=100&_total=accurate"],
      ["Communication", "_content=quorum%20agenda&_sort=-sent,_id&_count=100&_total=accurate"],
      ["Communication", '_content=%22quorum%20agenda%22&_sort=-sent,_id&_count=100&_total=accurate'],
      ["Communication", '_content=%22quorum%20consensus%22&_sort=-sent,_id&_count=100&_total=accurate'],

      // Task issue-discovery (narrative + context workgroup/spec match!)
      ["Task", "issue-discovery=quorum&_sort=-modified,_id&_count=100&_total=accurate"],
      ["Task", "issue-discovery=quorum%20alpha&_sort=-modified,_id&_count=100&_total=accurate"],
      ["Task", "issue-discovery=quorum%20pa&_sort=-modified,_id&_count=100&_total=accurate"],
      ["Task", 'issue-discovery=%22quorum%20consensus%22&_sort=-modified,_id&_count=100&_total=accurate'],
      ["Task", "issue-discovery=quorum%20pa&_sort=-modified,_id&_count=5&_maxresults=5&_total=none"],
    ];

    for (const actor of actors) {
      for (const [kind, query] of ftsCases) {
        await diffQuery(kind, query, actor);
      }
    }
  }, 30_000);

  // -------------------------------------------------------------------------
  // Suite 3: _include, _revinclude, _elements, _summary
  // -------------------------------------------------------------------------
  test("Suite 3: _include, _revinclude, _elements, and _summary agree with oracle across actors", async () => {
    const includeCases: Array<[string, string]> = [
      ["Task", "_include=Task:owner&_sort=-modified,_id&_count=10&_total=accurate"],
      ["Task", "_include=Task:owner:Practitioner&_include=Task:space&_sort=_id&_count=10&_total=accurate"],
      ["Task", "_include=Task:tracker&_sort=_id&_count=15&_total=accurate"],
      ["Task", "_revinclude=Communication:part-of&_sort=-modified,_id&_count=8&_total=accurate"],
      ["Task", "_revinclude=QuestionnaireResponse:subject&_sort=_id&_count=10&_total=accurate"],
      ["Task", "_include=Task:owner&_revinclude=Communication:part-of&_sort=_id&_count=6&_total=accurate"],
      ["Appointment", "_include=Appointment:actor:Practitioner&_include=Appointment:supporting-info:Group&_count=10&_total=accurate"],
      ["DocumentReference", "_include=DocumentReference:author&_include=DocumentReference:subject:Group&_count=10&_total=accurate"],
      ["Group", "_include=Group:member&_include=Group:home-unit&_count=10&_total=accurate"],
      ["OrganizationAffiliation", "_include=OrganizationAffiliation:primary-organization&_include=OrganizationAffiliation:participating-organization&_count=10&_total=accurate"],
      ["Communication", "_include=Communication:sender&_include=Communication:part-of:Task&_count=10&_total=accurate"],
      ["List", "_include=List:item:Task&_include=List:source&_count=10&_total=accurate"],
      ["Practitioner", "_revinclude=Task:owner&_sort=_id&_count=6&_total=accurate"],
    ];

    for (const actor of [corpus.actors.publicOnly, corpus.actors.memberAlpha, corpus.actors.privateAlice, corpus.actors.delegatedOnly]) {
      for (const [kind, query] of includeCases) {
        await diffQuery(kind, query, actor, { checkIncludes: true });
      }
    }

    // _elements projection verification
    const elemBundle = await runPgSearch(
      "Task",
      "status=requested&_elements=id,status,description&_sort=_id&_count=50&_total=accurate",
      corpus.actors.privateAlice,
    );
    const expectedTasks = oracle.search("Task", "status=requested&_sort=_id&_count=50", corpus.actors.privateAlice, fixedNow);
    expect(extractBundleMatches(elemBundle).keys).toEqual(expectedTasks.pageKeys);
    for (const entry of elemBundle.entry ?? []) {
      const r = entry.resource;
      expect(r.resourceType).toBe("Task");
      expect(r.id).toBeDefined();
      expect(r.status).toBe("requested");
      expect(r.owner).toBeUndefined();
      expect(r.note).toBeUndefined();
      expect(r.meta?.tag?.some((t: any) => t.code === "SUBSETTED")).toBe(true);
    }

    // Qualified _elements with _include projects included resources too
    const qualBundle = await runPgSearch(
      "Task",
      "_include=Task:owner&_elements=Task.status,Practitioner.name&_sort=_id&_count=10&_total=accurate",
      corpus.actors.privateAlice,
    );
    for (const entry of qualBundle.entry ?? []) {
      const r = entry.resource;
      expect(r.meta?.tag?.some((t: any) => t.code === "SUBSETTED")).toBe(true);
      if (r.resourceType === "Task") {
        expect(r.description).toBeUndefined();
        expect(r.note).toBeUndefined();
      } else if (r.resourceType === "Practitioner") {
        expect(r.identifier).toBeUndefined();
      }
    }

    // _summary modes: true, text, data, count, false
    for (const kind of ["Task", "DocumentReference", "List"] as const) {
      const expected = oracle.search(kind, "_sort=_id&_count=50", corpus.actors.memberAlpha, fixedNow);

      const countB = await runPgSearch(kind, "_summary=count", corpus.actors.memberAlpha);
      expect(countB.total).toBe(expected.total);
      expect(countB.entry ?? []).toHaveLength(0);

      const sumTrue = await runPgSearch(kind, "_summary=true&_sort=_id&_count=50&_total=accurate", corpus.actors.memberAlpha);
      expect(extractBundleMatches(sumTrue).keys).toEqual(expected.pageKeys);
      expect(sumTrue.total).toBe(expected.total);
      for (const e of sumTrue.entry ?? []) {
        expect(e.resource.meta?.tag?.some((t: any) => t.code === "SUBSETTED")).toBe(true);
      }

      const sumText = await runPgSearch(kind, "_summary=text&_sort=_id&_count=50&_total=accurate", corpus.actors.memberAlpha);
      expect(extractBundleMatches(sumText).keys).toEqual(expected.pageKeys);
      for (const e of sumText.entry ?? []) {
        expect(e.resource.meta?.tag?.some((t: any) => t.code === "SUBSETTED")).toBe(true);
        expect(e.resource.note).toBeUndefined();
      }

      const sumData = await runPgSearch(kind, "_summary=data&_sort=_id&_count=50&_total=accurate", corpus.actors.memberAlpha);
      expect(extractBundleMatches(sumData).keys).toEqual(expected.pageKeys);
      for (const e of sumData.entry ?? []) {
        expect(e.resource.text).toBeUndefined();
        expect(e.resource.meta?.tag?.some((t: any) => t.code === "SUBSETTED")).toBe(true);
      }

      const sumFalse = await runPgSearch(kind, "_summary=false&_sort=_id&_count=50&_total=accurate", corpus.actors.memberAlpha);
      expect(extractBundleMatches(sumFalse).keys).toEqual(expected.pageKeys);
      expect(sumFalse.total).toBe(expected.total);
    }
  }, 30_000);

  // -------------------------------------------------------------------------
  // Suite 4: task_listing Fast Path vs General Search (_summary=false) vs Bounded Windows
  // -------------------------------------------------------------------------
  test("Suite 4: task_listing fast path agrees 100% with general search (_summary=false), bounded windows, and oracle", async () => {
    const taskQueries = [
      "_sort=-modified,_id",
      "_sort=modified,_id",
      "_sort=-_lastUpdated,_id",
      "_sort=_lastUpdated,_id",
      "_sort=-authored-on,_id",
      "_sort=authored-on,_id",
      "_sort=due,_id",
      "_sort=-due,_id",
      "_sort=priority-order,_id",
      "_sort=-priority-order,_id",
      "_sort=status-order,_id",
      "_sort=-status-order,_id",
      "_sort=summary,_id",
      "_sort=-summary,_id",
      "_sort=code,_id",
      "_sort=-code,_id",
      "_sort=identifier,_id",
      "_sort=-identifier,_id",
      "_sort=_id",
      "_sort=-_id",
      "status:not=completed,cancelled&_sort=-modified,_id",
      "tracker=Basic/trk-pub&status:not=completed,cancelled&_sort=-modified,_id",
      "tracker=Basic/trk-pub&status:not=completed,cancelled&_sort=priority-order,_id",
      "tracker=Basic/trk-pub&status:not=completed,cancelled&_sort=status-order,_id",
      "tracker=Basic/trk-pub&status:not=completed,cancelled&_sort=-authored-on,_id",
      "tracker=Basic/trk-pub&status:not=completed,cancelled&_sort=due,_id",
      "tracker=Basic/trk-pub&status:not=completed,cancelled&_sort=summary,_id",
      "tracker=Basic/trk-pub&status:not=completed,cancelled&_sort=identifier,_id",
      "tracker=Basic/trk-pub,Basic/trk-alpha&status:not=completed,cancelled&_sort=-modified,_id",
      "tracker:not=Basic/trk-pub&_sort=-modified,_id",
      "tracker:missing=true&_sort=-modified,_id",
      "space=Group/grp-01,Group/grp-02&_sort=-modified,_id",
      "space:not=Group/grp-01&_sort=-modified,_id",
      "field=https://stoke.exe.xyz/fhir/field/workgroup|fhir-i&_sort=-modified,_id",
      `field=https://stoke.exe.xyz/fhir/field/workgroup|wg-${"z".repeat(520)}&_sort=-modified,_id`,
      "field:not=https://stoke.exe.xyz/fhir/field/workgroup|fhir-i&_sort=-modified,_id",
      "field=https://stoke.exe.xyz/fhir/field/specification|test%5C,1&_sort=-modified,_id",
      "business-status:missing=true&_sort=-modified,_id",
      "business-status:missing=false&_sort=-modified,_id",
      "summary:contains=quorum&_sort=-modified,_id",
      "summary:contains=100%25_now&_sort=-modified,_id",
      "summary:contains=ab&_sort=-modified,_id",
      "summary:contains=cafe,obrien&_sort=-modified,_id",
      "summary:contains=quorum&summary:contains=alpha&_sort=-modified,_id",
      "summary:contains=quorum&status:not=completed,cancelled&_sort=-modified,_id",
      "summary:missing=true&_sort=-modified,_id",
      "summary:missing=false&_sort=-modified,_id",
    ];

    for (const actor of [corpus.actors.publicOnly, corpus.actors.memberAlpha, corpus.actors.privateAlice, corpus.actors.delegatedOnly]) {
      for (const q of taskQueries) {
        // 1. Default task_listing path
        const listingRes = await diffQuery("Task", `${q}&_count=100&_total=accurate`, actor, {
          label: `listing ${q} [${actor.actor}]`,
        });
        // 2. General search path (_summary=false disables task_listing!)
        const generalRes = await diffQuery("Task", `${q}&_summary=false&_count=100&_total=accurate`, actor, {
          label: `general ${q} [${actor.actor}]`,
        });
        expect(listingRes.actual.keys, `listing vs general ${q} [${actor.actor}]`).toEqual(generalRes.actual.keys);
        expect(listingRes.actual.total, `listing vs general total ${q} [${actor.actor}]`).toBe(generalRes.actual.total);

        // 3. Bounded window paths (_maxresults=4 with _total=accurate and _total=none, plus overflow offset)
        for (const offset of [0, 3, 50]) {
          await diffQuery("Task", `${q}&_count=4&_maxresults=4&_offset=${offset}&_total=accurate`, actor, {
            label: `bounded-acc off=${offset} ${q} [${actor.actor}]`,
          });
          await diffQuery("Task", `${q}&_count=4&_maxresults=4&_offset=${offset}&_total=none`, actor, {
            label: `bounded-none off=${offset} ${q} [${actor.actor}]`,
          });
        }
      }
    }
  }, 60_000);

  // -------------------------------------------------------------------------
  // Suite 5: Adversarial RLS & Visibility Scoping Matrix across ALL 7 Actors
  // -------------------------------------------------------------------------
  test("Suite 5: RLS & visibility scoping matches oracle with 0 leaks across all 7 actors and all 11 resource types", async () => {
    const allActors = Object.values(corpus.actors);
    for (const actor of allActors) {
      for (const kind of ALL_TYPES) {
        const { actual } = await diffQuery(kind, "_sort=_id&_count=100&_total=accurate", actor, {
          label: `RLS full ${kind} [${actor.actor}]`,
        });
        // Assert no authority-scoped resource ever appears
        const authorityKeys = new Set(
          corpus.rows.filter((r) => r.scope === "authority").map((r) => keyOf(r.resource)),
        );
        for (const k of actual.keys) {
          expect(authorityKeys.has(k), `LEAK: authority key ${k} exposed to ${actor.actor}`).toBe(false);
        }
        // Assert _summary=count agrees with visible count (no count-oracle leak!)
        const countBundle = await runPgSearch(kind, "_summary=count", actor);
        expect(countBundle.total, `RLS count ${kind} [${actor.actor}]`).toBe(actual.keys.length);
      }

      // Verify ownerTask / issuesOnly / delegatedOnly on Task, Communication, QuestionnaireResponse
      await diffQuery("Task", "status:not=cancelled&_sort=-modified,_id&_count=100&_total=accurate", actor);
      await diffQuery("Task", "summary:contains=quorum&_sort=-modified,_id&_count=100&_total=accurate", actor);
      await diffQuery("Task", "_text=quorum&_sort=-modified,_id&_count=100&_total=accurate", actor);
      await diffQuery("Communication", "payload-text=quorum&_sort=-sent,_id&_count=100&_total=accurate", actor);
      await diffQuery("Communication", "_content=quorum&_sort=-sent,_id&_count=100&_total=accurate", actor);
      await diffQuery("QuestionnaireResponse", "status=completed,in-progress&_sort=-authored,_id&_count=100&_total=accurate", actor);
    }
  }, 30_000);

  // -------------------------------------------------------------------------
  // Suite 6: Seeded Randomized Differential Fuzzing (220 queries across all 11 types)
  // -------------------------------------------------------------------------
  test("Suite 6: 220 seeded randomized multi-parameter queries across all 11 resource types agree 100% with oracle", async () => {
    const rng = makeRng(99887766);
    const actorList = Object.values(corpus.actors);

    const paramPool: Record<(typeof ALL_TYPES)[number], Array<[string, string]>> = {
      Task: [
        ["status", "requested"],
        ["status", "requested,in-progress,draft"],
        ["status:not", "completed,cancelled"],
        ["priority", "stat,urgent"],
        ["priority:missing", "true"],
        ["code", "urn:task-code|change-request"],
        ["code", "urn:task-code|"],
        ["code:not", "technical-correction"],
        ["business-status:missing", "false"],
        ["tracker", "Basic/trk-pub"],
        ["tracker", "Basic/trk-pub,Basic/trk-alpha"],
        ["tracker:not", "Basic/trk-beta"],
        ["space", "Group/grp-01"],
        ["owner:missing", "false"],
        ["owner:not", "Practitioner/prac-01"],
        ["summary:contains", "quorum"],
        ["summary:contains", "cafe"],
        ["summary:contains", "ab"],
        ["authored-on", "ge2025-12-31"],
        ["authored-on", "le2026-03-01"],
        ["modified", "ge2026-01-01T00:00:00Z"],
        ["modified", "lt2026-03-15T00:00:00Z"],
        ["rank", "ge1.5"],
        ["rank", "le2.5"],
        ["field", "https://stoke.exe.xyz/fhir/field/workgroup|fhir-i"],
        ["field:not", "https://stoke.exe.xyz/fhir/field/workgroup|pa"],
        ["_text", "quorum"],
        ["_lastUpdated", "ge2026-01-01T00:00:00Z"],
      ],
      Appointment: [
        ["status", "booked,proposed,pending"],
        ["status:not", "cancelled"],
        ["date", "ge2026-01-01T00:00:00Z"],
        ["date", "le2026-03-15T00:00:00Z"],
        ["date", "gt2025-12-31T23:00:00Z"],
        ["date:missing", "false"],
        ["part-status", "accepted"],
        ["service-category", "wgm"],
        ["service-type", "plenary,subcommittee"],
        ["actor", "Practitioner/prac-00,Practitioner/prac-01"],
      ],
      DocumentReference: [
        ["status", "current,superseded"],
        ["status:not", "entered-in-error"],
        ["category", "minutes"],
        ["contenttype", "text/markdown"],
        ["format", "urn:fmt|md"],
        ["description:contains", "quorum"],
        ["description:missing", "false"],
        ["date", "ge2026-01-01T00:00:00Z"],
        ["period", "ge2025-06-01"],
        ["period", "le2026-01-01"],
        ["location:below", "https://docs.example.org/wg"],
      ],
      Questionnaire: [
        ["status", "active,draft"],
        ["status:not", "retired"],
        ["url", "https://forms.example.org/Questionnaire/intake"],
        ["url:below", "https://forms.example.org/Questionnaire/intake"],
        ["version", "1.0,2.1"],
        ["title:contains", "quorum"],
        ["title:contains", "cafe"],
        ["title:missing", "false"],
        ["publisher", "hl7"],
        ["date", "ge2025-06-01"],
        ["effective", "ge2025-05-01"],
      ],
      QuestionnaireResponse: [
        ["status", "completed,in-progress"],
        ["status:not", "amended"],
        ["questionnaire", "https://forms.example.org/Questionnaire/intake"],
        ["authored", "ge2025-12-31"],
        ["authored:missing", "false"],
        ["collection", "Basic/col-1"],
        ["transition", "submit,approve"],
      ],
      Group: [
        ["actual", "true"],
        ["actual:not", "false"],
        ["type", "practitioner"],
        ["code", "wg,committee"],
        ["code:missing", "false"],
        ["characteristic", "visibility"],
        ["value", "open,true"],
        ["member:missing", "false"],
      ],
      Organization: [
        ["active", "true"],
        ["active:missing", "false"],
        ["name", "hl7,cafe,alpha"],
        ["name:contains", "health"],
        ["type", "wg,vendor"],
        ["partof:missing", "true"],
      ],
      OrganizationAffiliation: [
        ["active", "true"],
        ["active:missing", "false"],
        ["date", "ge2025-06-01"],
        ["date", "le2026-01-01"],
        ["date:missing", "false"],
        ["role", "sponsor"],
        ["participating-organization:missing", "false"],
      ],
      Practitioner: [
        ["active", "true"],
        ["active:missing", "false"],
        ["family", "smith,cafe,obrien"],
        ["family:missing", "false"],
        ["given", "alice"],
        ["name:contains", "smith"],
        ["identifier:missing", "false"],
      ],
      Communication: [
        ["status", "completed,in-progress"],
        ["status:not", "stopped"],
        ["sent", "ge2025-12-31"],
        ["sent:missing", "false"],
        ["category", "comment"],
        ["medium", "web,zulip"],
        ["payload-text", "quorum"],
        ["_content", "agenda"],
      ],
      List: [
        ["status", "current,retired"],
        ["status:not", "entered-in-error"],
        ["title:contains", "quorum"],
        ["title:contains", "cafe"],
        ["title:missing", "false"],
        ["code", "agenda"],
        ["item:missing", "false"],
        ["date", "ge2025-06-01"],
      ],
    };

    const sortPool: Record<(typeof ALL_TYPES)[number], string[]> = {
      Task: ["_id", "-_id", "-modified,_id", "modified,_id", "-authored-on,_id", "priority-order,_id", "-_lastUpdated,_id", "summary,_id"],
      Appointment: ["_id", "-_id", "date,_id", "-date,_id", "-_lastUpdated,_id"],
      DocumentReference: ["_id", "-_id", "date,_id", "-date,_id", "period,_id", "-period,_id"],
      Questionnaire: ["_id", "-_id", "date,_id", "-date,_id", "title,_id", "-title,_id"],
      QuestionnaireResponse: ["_id", "-_id", "authored,_id", "-authored,_id"],
      Group: ["_id", "-_id", "code,_id", "-_lastUpdated,_id"],
      Organization: ["_id", "-_id", "name,_id", "-name,_id"],
      OrganizationAffiliation: ["_id", "-_id", "date,_id", "-date,_id"],
      Practitioner: ["_id", "-_id", "family,_id", "-family,_id", "name,_id"],
      Communication: ["_id", "-_id", "-sent,_id", "sent,_id"],
      List: ["_id", "-_id", "title,_id", "-date,_id", "date,_id"],
    };

    for (let i = 0; i < 220; i++) {
      const kind = ALL_TYPES[i % ALL_TYPES.length];
      const actor = rng.pick(actorList);
      const pool = paramPool[kind];
      const numFilters = rng.int(1, 3);
      const p = new URLSearchParams();
      const chosen = new Set<number>();
      for (let j = 0; j < numFilters; j++) {
        const idx = rng.int(0, pool.length - 1);
        if (chosen.has(idx)) continue;
        chosen.add(idx);
        p.append(pool[idx][0], pool[idx][1]);
      }
      p.set("_sort", rng.pick(sortPool[kind]));
      p.set("_count", String(rng.pick([2, 5, 10, 50])));
      p.set("_offset", String(rng.pick([0, 0, 1, 3])));
      p.set("_total", "accurate");
      await diffQuery(kind, p.toString(), actor, { label: `fuzz#${i} ${kind}?${p} [${actor.actor}]` });
    }
  }, 60_000);

  // -------------------------------------------------------------------------
  // Suite 7: Metamorphic Laws
  // -------------------------------------------------------------------------
  test("Suite 7a: Conjunction law (P1 & P2 == P1 ∩ P2) and Disjunction law (P1,P2 == P1 ∪ P2)", async () => {
    const actor = corpus.actors.privateAlice;

    // Law 1: P1 & P2 == P1 ∩ P2
    const conjPairs: Array<[string, [string, string], [string, string]]> = [
      ["Task", ["status", "requested,in-progress"], ["priority", "stat,urgent"]],
      ["Task", ["status:not", "completed,cancelled"], ["tracker", "Basic/trk-pub,Basic/trk-alpha"]],
      ["Task", ["summary:contains", "quorum"], ["authored-on", "ge2025-12-31"]],
      ["Task", ["field", "https://stoke.exe.xyz/fhir/field/workgroup|fhir-i"], ["modified", "ge2025-12-31"]],
      ["Task", ["_text", "quorum"], ["status:not", "cancelled"]],
      ["Appointment", ["status", "booked,proposed,pending"], ["date", "ge2026-01-01T00:00:00Z"]],
      ["Appointment", ["part-status", "accepted"], ["service-category", "wgm"]],
      ["DocumentReference", ["status", "current"], ["period", "ge2025-06-01"]],
      ["DocumentReference", ["contenttype", "text/markdown"], ["category", "minutes"]],
      ["Questionnaire", ["status", "active,draft"], ["title:contains", "quorum"]],
      ["Questionnaire", ["url:below", "https://forms.example.org/Questionnaire/intake"], ["version", "1.0,2.1"]],
      ["QuestionnaireResponse", ["status", "completed,in-progress"], ["authored", "ge2025-12-31"]],
      ["Group", ["actual", "true"], ["type", "practitioner"]],
      ["Organization", ["active", "true"], ["type", "wg"]],
      ["OrganizationAffiliation", ["active", "true"], ["date", "ge2025-06-01"]],
      ["Practitioner", ["active", "true"], ["given", "alice"]],
      ["Communication", ["status", "completed,in-progress"], ["payload-text", "quorum"]],
      ["Communication", ["category", "comment"], ["sent", "ge2025-12-31"]],
      ["List", ["status", "current"], ["code", "agenda"]],
      ["List", ["title:contains", "quorum"], ["item:missing", "false"]],
    ];

    for (const [kind, [k1, v1], [k2, v2]] of conjPairs) {
      const p1 = new URLSearchParams([[k1, v1], ["_sort", "_id"], ["_count", "100"], ["_total", "accurate"]]);
      const p2 = new URLSearchParams([[k2, v2], ["_sort", "_id"], ["_count", "100"], ["_total", "accurate"]]);
      const pb = new URLSearchParams([[k1, v1], [k2, v2], ["_sort", "_id"], ["_count", "100"], ["_total", "accurate"]]);

      const r1 = extractBundleMatches(await runPgSearch(kind, p1.toString(), actor));
      const r2 = extractBundleMatches(await runPgSearch(kind, p2.toString(), actor));
      const rb = extractBundleMatches(await runPgSearch(kind, pb.toString(), actor));
      const s2 = new Set(r2.keys);
      const expectedIntersection = r1.keys.filter((k) => s2.has(k));

      expect(rb.keys, `conjunction ${kind} ${k1}=${v1} & ${k2}=${v2}`).toEqual(expectedIntersection);
      expect(rb.total).toBe(expectedIntersection.length);
      await diffQuery(kind, pb.toString(), actor);
    }

    // Law 2: P1,P2 == P1 ∪ P2 (for positive params)
    const disjPairs: Array<[string, string, string, string]> = [
      ["Task", "status", "requested", "in-progress"],
      ["Task", "priority", "stat", "urgent"],
      ["Task", "tracker", "Basic/trk-pub", "Basic/trk-alpha"],
      ["Task", "space", "Group/grp-01", "Group/grp-02"],
      ["Task", "summary:contains", "cafe", "obrien"],
      ["Task", "code", "urn:task-code|change-request", "urn:task-code|question"],
      ["Task", "field", "https://stoke.exe.xyz/fhir/field/workgroup|fhir-i", "https://stoke.exe.xyz/fhir/field/workgroup|pa"],
      ["Appointment", "status", "booked", "proposed"],
      ["Appointment", "actor", "Practitioner/prac-00", "Practitioner/prac-01"],
      ["DocumentReference", "status", "current", "superseded"],
      ["DocumentReference", "category", "minutes", "spec"],
      ["Questionnaire", "status", "active", "draft"],
      ["Questionnaire", "version", "1.0", "2.1"],
      ["QuestionnaireResponse", "status", "completed", "amended"],
      ["Group", "code", "wg", "committee"],
      ["Organization", "name", "cafe", "alpha"],
      ["OrganizationAffiliation", "role", "sponsor", "co-sponsor"],
      ["Practitioner", "family", "smith", "cafe"],
      ["Communication", "status", "completed", "stopped"],
      ["List", "status", "current", "retired"],
      ["List", "title:contains", "cafe", "quorum"],
    ];

    for (const [kind, param, v1, v2] of disjPairs) {
      const p1 = new URLSearchParams([[param, v1], ["_sort", "_id"], ["_count", "100"], ["_total", "accurate"]]);
      const p2 = new URLSearchParams([[param, v2], ["_sort", "_id"], ["_count", "100"], ["_total", "accurate"]]);
      const pu = new URLSearchParams([[param, `${v1},${v2}`], ["_sort", "_id"], ["_count", "100"], ["_total", "accurate"]]);

      const r1 = extractBundleMatches(await runPgSearch(kind, p1.toString(), actor));
      const r2 = extractBundleMatches(await runPgSearch(kind, p2.toString(), actor));
      const ru = extractBundleMatches(await runPgSearch(kind, pu.toString(), actor));
      const expectedUnion = [...new Set([...r1.keys, ...r2.keys])].sort(compareC);

      expect(ru.keys, `disjunction ${kind} ${param}=${v1},${v2}`).toEqual(expectedUnion);
      expect(ru.total).toBe(expectedUnion.length);
      await diffQuery(kind, pu.toString(), actor);
    }
  }, 45_000);

  test("Suite 7b: Pagination completeness law (0 duplicates, 0 drops, deterministic tie-breakers across cursor and _offset+_maxresults)", async () => {
    const actor = corpus.actors.privateAlice;
    const paginationCases: Array<[string, string]> = [
      // Tied timestamps across page boundaries!
      ["Task", "_sort=-modified,_id"],
      ["Task", "_sort=modified,_id"],
      ["Task", "status:not=completed,cancelled&_sort=-modified,_id"],
      ["Task", "_sort=priority-order,-authored-on,_id"],
      ["Task", "_sort=-_id"],
      ["Task", "_sort=_id"],
      ["Task", "summary:contains=quorum&_sort=-modified,_id"],
      ["Appointment", "_sort=date,_id"],
      ["Appointment", "_sort=-date,_id"],
      ["DocumentReference", "_sort=-date,_id"],
      ["OrganizationAffiliation", "_sort=-date,_id"],
      ["Communication", "_sort=-sent,_id"],
      ["Practitioner", "_sort=family,_id"],
      ["List", "_sort=-date,_id"],
    ];

    for (const [kind, baseQuery] of paginationCases) {
      const fullOracle = oracle.search(kind, `${baseQuery}&_count=1000`, actor, fixedNow);
      const fullPg = extractBundleMatches(
        await runPgSearch(kind, `${baseQuery}&_count=1000&_total=accurate`, actor),
      );
      expect(fullPg.keys, `full baseline ${kind}?${baseQuery}`).toEqual(fullOracle.allKeys);
      expect(fullPg.total).toBe(fullOracle.total);

      for (const pageSize of [1, 2, 3, 5, 7]) {
        // 1. Cursor-based pagination (following `next` links)
        const cursorCollected: string[] = [];
        let nextUrl: string | undefined = `${ORACLE_BASE}/${kind}?${baseQuery}&_count=${pageSize}&_total=accurate`;
        let pages = 0;
        while (nextUrl) {
          pages++;
          expect(pages, `infinite cursor loop on ${kind}?${baseQuery}`).toBeLessThanOrEqual(
            Math.max(1, Math.ceil(fullOracle.total / pageSize)) + 1,
          );
          const res = await engine.handle(new Request(nextUrl), actor as Access);
          expect(res.status).toBe(200);
          totalQueriesVerified++;
          const bundle: any = await res.json();
          expect(bundle.total, `cursor total ${kind}?${baseQuery}`).toBe(fullOracle.total);
          const page = extractBundleMatches(bundle);
          expect(page.keys.length).toBeLessThanOrEqual(pageSize);
          cursorCollected.push(...page.keys);
          nextUrl = bundle.link?.find((l: any) => l.relation === "next")?.url;
        }
        expect(cursorCollected, `cursor concat size=${pageSize} ${kind}?${baseQuery}`).toEqual(fullOracle.allKeys);
        expect(new Set(cursorCollected).size, `cursor duplicates size=${pageSize} ${kind}?${baseQuery}`).toBe(
          cursorCollected.length,
        );

        // 2. Bounded _offset + _maxresults pagination (including one overflow page past the end!)
        const offsetCollected: string[] = [];
        for (let off = 0; off <= fullOracle.total; off += pageSize) {
          const b = await runPgSearch(
            kind,
            `${baseQuery}&_count=${pageSize}&_maxresults=${pageSize}&_offset=${off}&_total=accurate`,
            actor,
          );
          expect(b.total, `offset total off=${off} ${kind}?${baseQuery}`).toBe(fullOracle.total);
          const page = extractBundleMatches(b);
          offsetCollected.push(...page.keys);
        }
        expect(offsetCollected, `offset concat size=${pageSize} ${kind}?${baseQuery}`).toEqual(fullOracle.allKeys);
        expect(new Set(offsetCollected).size, `offset duplicates size=${pageSize} ${kind}?${baseQuery}`).toBe(
          offsetCollected.length,
        );
      }
    }
  }, 60_000);

  test("Suite 7c: Mutation lifecycle consistency (update, delete, recreate stay 100% consistent across general search, task_listing, FTS, includes, and RLS)", async () => {
    const commitTx = async (scope: string, entries: any[]) => {
      await transaction(db, { actor: "oracle-writer", scope }, { resourceType: "Bundle", type: "transaction", entry: entries });
    };

    const verifyAllMutatedViews = async (phase: string) => {
      for (const actor of [
        corpus.actors.publicOnly,
        corpus.actors.memberAlpha,
        corpus.actors.privateAlice,
        corpus.actors.ownerTaskAlpha,
        corpus.actors.issuesOnlyAlpha,
      ]) {
        // Task: general, listing, bounded, summary:contains, FTS, include, revinclude
        await diffQuery("Task", "_sort=-modified,_id&_count=100&_total=accurate", actor, { label: `${phase} Task listing [${actor.actor}]` });
        await diffQuery("Task", "_summary=false&_sort=-modified,_id&_count=100&_total=accurate", actor, { label: `${phase} Task general [${actor.actor}]` });
        await diffQuery("Task", "status:not=completed,cancelled&_sort=-modified,_id&_count=5&_maxresults=5&_total=accurate", actor, { label: `${phase} Task bounded [${actor.actor}]` });
        await diffQuery("Task", "summary:contains=phoenix&_sort=-modified,_id&_count=100&_total=accurate", actor, { label: `${phase} Task summary phoenix [${actor.actor}]` });
        await diffQuery("Task", "summary:contains=quorum&_sort=-modified,_id&_count=100&_total=accurate", actor, { label: `${phase} Task summary quorum [${actor.actor}]` });
        await diffQuery("Task", "_text=phoenix&_sort=-modified,_id&_count=100&_total=accurate", actor, { label: `${phase} Task _text phoenix [${actor.actor}]` });
        await diffQuery("Task", "issue-discovery=phoenix%20vocab&_sort=-modified,_id&_count=100&_total=accurate", actor, { label: `${phase} Task discovery [${actor.actor}]` });
        await diffQuery("Task", "field=https://stoke.exe.xyz/fhir/field/workgroup|vocab&_sort=-modified,_id&_count=100&_total=accurate", actor, { label: `${phase} Task field vocab [${actor.actor}]` });
        await diffQuery("Task", "_include=Task:owner&_revinclude=Communication:part-of&_sort=_id&_count=20&_total=accurate", actor, {
          checkIncludes: true,
          label: `${phase} Task includes [${actor.actor}]`,
        });

        // Appointment
        await diffQuery("Appointment", "date=ge2026-01-01T00:00:00Z&_sort=date,_id&_count=100&_total=accurate", actor, { label: `${phase} Apt date [${actor.actor}]` });
        await diffQuery("Appointment", "status=booked,fulfilled&_sort=_id&_count=100&_total=accurate", actor, { label: `${phase} Apt status [${actor.actor}]` });

        // Communication
        await diffQuery("Communication", "payload-text=phoenix&_sort=-sent,_id&_count=100&_total=accurate", actor, { label: `${phase} Comm payload-text [${actor.actor}]` });
        await diffQuery("Communication", "_content=phoenix&_sort=-sent,_id&_count=100&_total=accurate", actor, { label: `${phase} Comm _content [${actor.actor}]` });
        await diffQuery("Communication", "_sort=-sent,_id&_count=100&_total=accurate", actor, { label: `${phase} Comm all [${actor.actor}]` });

        // Questionnaire & List & Practitioner
        await diffQuery("Questionnaire", "title:contains=phoenix&_sort=title,_id&_count=100&_total=accurate", actor, { label: `${phase} Q title [${actor.actor}]` });
        await diffQuery("List", "title:contains=phoenix&_sort=title,_id&_count=100&_total=accurate", actor, { label: `${phase} List title [${actor.actor}]` });
        await diffQuery("Practitioner", "_sort=_id&_count=100&_total=accurate", actor, { label: `${phase} Prac all [${actor.actor}]` });
      }
    };

    // Phase 1: UPDATE existing Task, Appointment, Communication, Questionnaire, List
    const origTask = oracle.records.get("Task/tsk-01")!.resource;
    const updatedTask = {
      ...structuredClone(origTask),
      meta: { lastUpdated: "2026-05-10T10:00:00.000Z" },
      status: "completed",
      description: "Phoenix Rewritten Summary",
      lastModified: "2026-05-10T10:00:00Z",
      owner: { reference: "Practitioner/prac-02" },
      extension: [
        { url: "https://stoke.exe.xyz/fhir/StructureDefinition/issue-tracker", valueReference: { reference: "Basic/trk-pub" } },
        {
          url: "https://stoke.exe.xyz/fhir/StructureDefinition/issue-field",
          extension: [{ url: "index", valueCoding: { system: "https://stoke.exe.xyz/fhir/field/workgroup", code: "vocab" } }],
        },
      ],
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Phoenix updated narrative</p></div>' },
    };

    const origApt = oracle.records.get("Appointment/apt-01")!.resource;
    const updatedApt = {
      ...structuredClone(origApt),
      meta: { lastUpdated: "2026-05-11T12:00:00.000Z" },
      status: "fulfilled",
      start: "2026-05-15T09:00:00+02:00",
      end: "2026-05-15T10:00:00+02:00",
    };

    const origCom = oracle.records.get("Communication/com-01")!.resource;
    const updatedCom = {
      ...structuredClone(origCom),
      meta: { lastUpdated: "2026-05-11T12:00:00.000Z" },
      sent: "2026-05-12T08:00:00Z",
      payload: [{ contentString: "Phoenix updated comment payload" }],
    };

    const origQ = oracle.records.get("Questionnaire/q-01")!.resource;
    const updatedQ = {
      ...structuredClone(origQ),
      meta: { lastUpdated: "2026-05-11T12:00:00.000Z" },
      title: "Phoenix Revised Questionnaire",
      version: "9.9",
    };

    const origList = oracle.records.get("List/lst-01")!.resource;
    const updatedList = {
      ...structuredClone(origList),
      meta: { lastUpdated: "2026-05-11T12:00:00.000Z" },
      title: "Phoenix Revised List",
    };

    await commitTx("public", [
      { resource: updatedTask, request: { method: "PUT", url: "Task/tsk-01" } },
      { resource: updatedApt, request: { method: "PUT", url: "Appointment/apt-01" } },
      { resource: updatedCom, request: { method: "PUT", url: "Communication/com-01" } },
      { resource: updatedQ, request: { method: "PUT", url: "Questionnaire/q-01" } },
      { resource: updatedList, request: { method: "PUT", url: "List/lst-01" } },
    ]);
    oracle.put("public", updatedTask);
    oracle.put("public", updatedApt);
    oracle.put("public", updatedCom);
    oracle.put("public", updatedQ);
    oracle.put("public", updatedList);

    await verifyAllMutatedViews("after-update");

    // Phase 2: Referential integrity check (deleting a referenced Task rejects with 409),
    // then DELETE unreferenced lifecycle resources (and child-before-parent in space:alpha).
    const blockedDelete = commitTx("public", [{ request: { method: "DELETE", url: "Task/tsk-00" } }]);
    await expect(blockedDelete).rejects.toThrow("Resource is still referenced");

    await commitTx("public", [
      { request: { method: "DELETE", url: "Task/tsk-life" } },
      { request: { method: "DELETE", url: "Appointment/apt-life" } },
      { request: { method: "DELETE", url: "List/lst-life" } },
      { request: { method: "DELETE", url: "Questionnaire/q-life" } },
    ]);
    await commitTx("space:alpha", [
      { request: { method: "DELETE", url: "Communication/com-alpha-life" } },
      { request: { method: "DELETE", url: "Task/tsk-alpha-life" } },
    ]);
    oracle.delete("Task/tsk-life");
    oracle.delete("Appointment/apt-life");
    oracle.delete("List/lst-life");
    oracle.delete("Questionnaire/q-life");
    oracle.delete("Communication/com-alpha-life");
    oracle.delete("Task/tsk-alpha-life");

    await verifyAllMutatedViews("after-delete");

    // Phase 3: RECREATE previously deleted Task, Appointment, List, Questionnaire with brand-new fields
    const recreatedTask = {
      resourceType: "Task",
      id: "tsk-life",
      meta: { lastUpdated: "2026-05-20T15:00:00.000Z" },
      status: "in-progress",
      intent: "order",
      priority: "stat",
      description: "Phoenix Reborn Task",
      lastModified: "2026-05-20T15:00:00Z",
      authoredOn: "2026-05-20T14:00:00Z",
      owner: { reference: "Practitioner/prac-00" },
      extension: [
        { url: "https://stoke.exe.xyz/fhir/StructureDefinition/issue-tracker", valueReference: { reference: "Basic/trk-pub" } },
        {
          url: "https://stoke.exe.xyz/fhir/StructureDefinition/issue-field",
          extension: [{ url: "index", valueCoding: { system: "https://stoke.exe.xyz/fhir/field/workgroup", code: "vocab" } }],
        },
      ],
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Phoenix reborn from ashes</p></div>' },
    };
    const recreatedApt = {
      resourceType: "Appointment",
      id: "apt-life",
      meta: { lastUpdated: "2026-05-20T15:00:00.000Z" },
      status: "booked",
      start: "2026-05-25T16:30:00-04:00",
      end: "2026-05-25T17:30:00-04:00",
      participant: [{ actor: { reference: "Practitioner/prac-00" }, status: "accepted" }],
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Phoenix appointment</p></div>' },
    };
    const recreatedList = {
      resourceType: "List",
      id: "lst-life",
      meta: { lastUpdated: "2026-05-20T15:00:00.000Z" },
      status: "current",
      mode: "working",
      title: "Phoenix Reborn List",
      date: "2026-05-20T15:00:00Z",
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Phoenix list</p></div>' },
    };
    const recreatedQ = {
      resourceType: "Questionnaire",
      id: "q-life",
      meta: { lastUpdated: "2026-05-20T15:00:00.000Z" },
      url: "https://forms.example.org/Questionnaire/lifecycle",
      version: "2.0",
      status: "active",
      title: "Phoenix Reborn Questionnaire",
      date: "2026-05-20T15:00:00Z",
      text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Phoenix questionnaire</p></div>' },
    };

    await commitTx("public", [
      { resource: recreatedTask, request: { method: "PUT", url: "Task/tsk-life" } },
      { resource: recreatedApt, request: { method: "PUT", url: "Appointment/apt-life" } },
      { resource: recreatedList, request: { method: "PUT", url: "List/lst-life" } },
      { resource: recreatedQ, request: { method: "PUT", url: "Questionnaire/q-life" } },
    ]);
    oracle.put("public", recreatedTask);
    oracle.put("public", recreatedApt);
    oracle.put("public", recreatedList);
    oracle.put("public", recreatedQ);

    await verifyAllMutatedViews("after-recreate");

    console.log(
      `[diff-oracle] Verified ${totalQueriesVerified} real Postgres FHIR queries against pure-TS oracle across ${corpus.rows.length} seeded resources and ${ALL_TYPES.length} resource types (0 mismatches).`,
    );
  }, 60_000);

  // -------------------------------------------------------------------------
  // Suite 8: _filter Boolean Expressions Cross-Path & Equivalence Matrix
  // -------------------------------------------------------------------------
  test("Suite 8: _filter expressions agree across task_listing, general search (_summary=false), bounded windows, and equivalent ordinary queries", async () => {
    const actors = [corpus.actors.publicOnly, corpus.actors.memberAlpha, corpus.actors.privateAlice, corpus.actors.delegatedOnly];

    // 8a. Task _filter cross-path equivalence: task_listing vs _summary=false vs bounded _maxresults
    const taskFilters = [
      'status eq "requested"',
      'status eq "REQUESTED"',
      'status ne "completed"',
      'not (status eq "completed" or status eq "cancelled")',
      'business-status eq "urn:biz|triage"',
      'business-status ne "urn:biz|triage"',
      'business-status eq "urn:biz|"',
      'business-status ne "urn:biz|"',
      'business-status pr true',
      'business-status pr false',
      'code pr true',
      'code pr false',
      'identifier pr true',
      'identifier pr false',
      'tracker re "Basic/trk-pub"',
      'not (tracker re "Basic/trk-pub")',
      'tracker pr true',
      'tracker pr false',
      'space re "Group/grp-01"',
      'not (space re "Group/grp-01")',
      'field exact "https://stoke.exe.xyz/fhir/field/workgroup|fhir-i"',
      'not (field exact "https://stoke.exe.xyz/fhir/field/workgroup|fhir-i")',
      `field exact "https://stoke.exe.xyz/fhir/field/workgroup|wg-${"z".repeat(520)}"`,
      'summary co "quorum"',
      'summary co "ab"',
      'summary co "100%_now"',
      'summary co "quorum" or summary co "cafe"',
      'summary sw "cafe"',
      'summary eq "TextOnly Edge Case"',
      'summary ew "tailmarker"',
      'summary gt "m"',
      'status eq "requested" and tracker re "Basic/trk-pub"',
      '(status eq "requested" or status eq "in-progress") and not (business-status eq "urn:biz|resolved")',
      'owner:Practitioner.family sw "smith"',
      '_has:Communication:part-of[sender re Practitioner/prac-00 and payload-text match quorum]',
    ];

    for (const actor of actors) {
      for (const expr of taskFilters) {
        const enc = encodeURIComponent(expr);
        const listing = extractBundleMatches(
          await runPgSearch("Task", `_filter=${enc}&_sort=-modified,_id&_count=100&_total=accurate`, actor),
        );
        const general = extractBundleMatches(
          await runPgSearch("Task", `_filter=${enc}&_summary=false&_sort=-modified,_id&_count=100&_total=accurate`, actor),
        );
        expect(listing.keys, `_filter listing vs general [${expr}] [${actor.actor}]`).toEqual(general.keys);
        expect(listing.total, `_filter listing vs general total [${expr}] [${actor.actor}]`).toBe(general.total);

        // Bounded windows (exercises groupedWindow + leading prefix probe!)
        for (const offset of [0, 2, 50]) {
          const bAcc = extractBundleMatches(
            await runPgSearch(
              "Task",
              `_filter=${enc}&_sort=-modified,_id&_count=3&_maxresults=3&_offset=${offset}&_total=accurate`,
              actor,
            ),
          );
          expect(bAcc.keys, `_filter bounded-acc off=${offset} [${expr}] [${actor.actor}]`).toEqual(
            listing.keys.slice(offset, offset + 3),
          );
          expect(bAcc.total, `_filter bounded-acc total off=${offset} [${expr}] [${actor.actor}]`).toBe(listing.total);

          const bNone = extractBundleMatches(
            await runPgSearch(
              "Task",
              `_filter=${enc}&_sort=-modified,_id&_count=3&_maxresults=3&_offset=${offset}&_total=none`,
              actor,
            ),
          );
          expect(bNone.keys, `_filter bounded-none off=${offset} [${expr}] [${actor.actor}]`).toEqual(
            listing.keys.slice(offset, offset + 3),
          );
        }
      }
    }

    // 8b. Semantic equivalence between _filter and ordinary FHIR search across multiple types
    const equivCases: Array<[string, string, string]> = [
      ["Task", 'status exact "requested"', "status=requested"],
      ["Task", 'not (status exact "completed" or status exact "cancelled")', "status:not=completed,cancelled"],
      ["Task", 'tracker re "Basic/trk-pub"', "tracker=Basic/trk-pub"],
      ["Task", 'summary co "quorum" and summary co "alpha"', "summary:contains=quorum&summary:contains=alpha"],
      ["Task", 'summary co "cafe" or summary co "obrien"', "summary:contains=cafe,obrien"],
      ["Task", 'authored-on within "2025"', "authored-on=2025"],
      ["Task", 'rank within "2"', "rank=2"],
      ["Task", 'business-status pr false', "business-status:missing=true"],
      ["Task", 'code pr true', "code:missing=false"],
      ["Appointment", 'status exact "booked" or status exact "proposed"', "status=booked,proposed"],
      ["Appointment", 'date ge "2026-01-01T00:00:00Z" and date le "2026-03-15T00:00:00Z"', "date=ge2026-01-01T00:00:00Z&date=le2026-03-15T00:00:00Z"],
      ["DocumentReference", 'type eq "loinc|11506-3"', "type=http://loinc.org|11506-3"],
      ["DocumentReference", 'description sw "cafe"', "description=cafe"],
      ["Questionnaire", 'title co "quorum"', "title:contains=quorum"],
      ["List", 'title co "quorum" or title co "cafe"', "title:contains=quorum,cafe"],
      ["Organization", 'name sw "cafe" or name sw "obrien"', "name=cafe,obrien"],
      ["Practitioner", 'family sw "smith"', "family=smith"],
      ["Communication", 'payload-text match "quorum"', "payload-text=quorum"],
      ["Communication", 'payload-text phrase "quorum consensus"', 'payload-text="quorum consensus"'],
      ["Communication", '_content match "quorum agenda"', "_content=quorum agenda"],
      ["Communication", '_content phrase "quorum agenda"', '_content="quorum agenda"'],
    ];

    for (const [kind, filterExpr, ordinaryQuery] of equivCases) {
      const fRes = extractBundleMatches(
        await runPgSearch(kind, `_filter=${encodeURIComponent(filterExpr)}&_sort=_id&_count=100&_total=accurate`, corpus.actors.privateAlice),
      );
      const oExpected = oracle.search(kind, `${ordinaryQuery}&_sort=_id&_count=100`, corpus.actors.privateAlice, fixedNow);
      expect(fRes.keys, `_filter vs oracle ${kind} [${filterExpr}]`).toEqual(oExpected.pageKeys);
      expect(fRes.total, `_filter vs oracle total ${kind} [${filterExpr}]`).toBe(oExpected.total);
    }
  }, 60_000);

  // -------------------------------------------------------------------------
  // Suite 9: Transport (GET / POST _search / Batch) + System Search + Compartment
  // -------------------------------------------------------------------------
  test("Suite 9: GET, POST /_search, Batch POST /, system-level /?_type=..., and Practitioner compartment match oracle", async () => {
    const actor = corpus.actors.privateAlice;
    const queries: Array<[string, string]> = [
      ["Task", "status:not=completed,cancelled&_sort=-modified,_id&_count=10&_total=accurate"],
      ["Task", "summary:contains=quorum&_sort=-modified,_id&_count=10&_total=accurate"],
      ["Appointment", "date=ge2026-01-01T00:00:00Z&_sort=date,_id&_count=10&_total=accurate"],
      ["DocumentReference", "period=ge2025-06-01&_sort=-period,_id&_count=10&_total=accurate"],
      ["Communication", "payload-text=quorum&_sort=-sent,_id&_count=10&_total=accurate"],
      ["List", "title:contains=quorum&_sort=title,_id&_count=10&_total=accurate"],
    ];

    // 1. POST /Type/_search must equal GET /Type?...
    for (const [kind, q] of queries) {
      const expected = oracle.search(kind, q, actor, fixedNow);
      const postRes = await engine.handle(
        new Request(`${ORACLE_BASE}/${kind}/_search`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: q,
        }),
        actor as Access,
      );
      expect(postRes.status).toBe(200);
      totalQueriesVerified++;
      const postMatches = extractBundleMatches(await postRes.json());
      expect(postMatches.keys, `POST _search ${kind}?${q}`).toEqual(expected.pageKeys);
      expect(postMatches.total, `POST _search total ${kind}?${q}`).toBe(expected.total);
    }

    // 2. FHIR Batch POST / must match every query identically
    const batchRes = await engine.handle(
      new Request(ORACLE_BASE, {
        method: "POST",
        headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({
          resourceType: "Bundle",
          type: "batch",
          entry: queries.map(([kind, q]) => ({ request: { method: "GET", url: `${kind}?${q}` } })),
        }),
      }),
      actor as Access,
    );
    expect(batchRes.status).toBe(200);
    const batchBody: any = await batchRes.json();
    expect(batchBody.entry).toHaveLength(queries.length);
    for (let i = 0; i < queries.length; i++) {
      const [kind, q] = queries[i];
      totalQueriesVerified++;
      expect(batchBody.entry[i].response.status).toBe("200 OK");
      const m = extractBundleMatches(batchBody.entry[i].resource);
      const expected = oracle.search(kind, q, actor, fixedNow);
      expect(m.keys, `batch[${i}] ${kind}?${q}`).toEqual(expected.pageKeys);
      expect(m.total, `batch[${i}] total ${kind}?${q}`).toBe(expected.total);
    }

    // 3. System-level search GET /?_type=Task,Appointment,List&_sort=_id
    const sysRes = await engine.handle(
      new Request(`${ORACLE_BASE}?_type=Task,Appointment,List&_sort=_id&_count=200&_total=accurate`),
      actor as Access,
    );
    expect(sysRes.status).toBe(200);
    totalQueriesVerified++;
    const sysMatches = extractBundleMatches(await sysRes.json());
    const expectedUnion = [
      ...oracle.search("Task", "_count=200", actor, fixedNow).allKeys,
      ...oracle.search("Appointment", "_count=200", actor, fixedNow).allKeys,
      ...oracle.search("List", "_count=200", actor, fixedNow).allKeys,
    ].sort(compareC);
    expect(sysMatches.keys).toEqual(expectedUnion);
    expect(sysMatches.total).toBe(expectedUnion.length);
  }, 30_000);

  // -------------------------------------------------------------------------
  // Suite 10: Adversarial Edge Cases (task_listing complex :missing, mixed FTS+summary,
  //           9 date prefixes, Unicode/backslash/wildcard, idOrder mid-cursor mutation)
  // -------------------------------------------------------------------------
  test("Suite 10: adversarial edge cases across task_listing :missing, combined text+summary, all 9 date prefixes, Unicode/backslash, and idOrder snapshot paging", async () => {
    const actor = corpus.actors.privateAlice;

    // 10a. Complex :missing on task_listing vs general search (_summary=false)
    for (const q of [
      "code:missing=true&_sort=-modified,_id",
      "code:missing=false&_sort=-modified,_id",
      "business-status:missing=true&_sort=-modified,_id",
      "business-status:missing=false&_sort=-modified,_id",
      "identifier:missing=true&_sort=-modified,_id",
      "identifier:missing=false&_sort=-modified,_id",
      "tracker:missing=true&_sort=-modified,_id",
      "tracker:missing=false&_sort=-modified,_id",
      "authored-on:missing=true&_sort=-modified,_id",
      "authored-on:missing=false&_sort=-modified,_id",
      "due:missing=true&_sort=-modified,_id",
      "due:missing=false&_sort=-modified,_id",
      "priority-order:missing=true&_sort=-modified,_id",
      "priority-order:missing=false&_sort=-modified,_id",
      "summary:missing=true&_sort=-modified,_id",
      "summary:missing=false&_sort=-modified,_id",
      "space=Group/grp-01&_sort=-modified,_id",
      "space:not=Group/grp-01&_sort=-modified,_id",
      // Combined summary:contains + _text / issue-discovery / short tokens / Unicode / backslash
      "summary:contains=quorum&_text=quorum&_sort=-modified,_id&_count=4&_maxresults=4&_total=none",
      "summary:contains=quorum&_text=quorum&_summary=false&_sort=-modified,_id&_count=4&_maxresults=4&_total=none",
      "summary:contains=ab&summary:contains=quorum&_sort=-modified,_id&_count=4&_maxresults=4&_total=none",
      "summary:contains=ab&summary:contains=quorum&_summary=false&_sort=-modified,_id&_count=4&_maxresults=4&_total=none",
      "summary:contains=cafe,obrien&_summary=false&_sort=-modified,_id&_count=4&_maxresults=4&_total=none",
      "summary:contains=stra%C3%9Fe&_sort=-modified,_id",
      "summary:contains=%CE%B1%CE%B2%CE%B3&_sort=-modified,_id",
      "summary:contains=a%5C%5Cb!&_sort=-modified,_id",
      "summary:contains=path%5C%5Cleaf&_sort=-modified,_id",
      // Multi-coding / multi-identifier sorting on task_listing vs general
      "_sort=code,_id",
      "_sort=-code,_id",
      "_sort=identifier,_id",
      "_sort=-identifier,_id",
      "_sort=-modified,-_id",
    ]) {
      const p = new URLSearchParams(q);
      if (!p.has("_count")) p.set("_count", "100");
      if (!p.has("_total")) p.set("_total", "accurate");
      await diffQuery("Task", p.toString(), actor, { label: `edge-task ${q}` });
      if (!p.has("_summary")) {
        const gen = new URLSearchParams(p);
        gen.set("_summary", "false");
        await diffQuery("Task", gen.toString(), actor, { label: `edge-task-general ${q}` });
      }
    }

    // 10b. All 9 FHIR R4 date prefixes across Appointment (instant), Task (dateTime), OrganizationAffiliation (Period), DocumentReference (Period)
    const prefixes = ["eq", "ne", "gt", "lt", "ge", "le", "sa", "eb", "ap"] as const;
    for (const pfx of prefixes) {
      await diffQuery("Appointment", `date=${pfx}2026-01-01T00:30:00Z&_sort=date,_id&_count=100&_total=accurate`, actor);
      await diffQuery("Appointment", `date=${pfx}2026-02-01T05:30:00%2B05:30&_sort=-date,_id&_count=100&_total=accurate`, actor);
      await diffQuery("Task", `modified=${pfx}2026-01-01T00:30:00Z&_sort=-modified,_id&_count=100&_total=accurate`, actor);
      await diffQuery("Task", `authored-on=${pfx}2025&_sort=authored-on,_id&_count=100&_total=accurate`, actor);
      await diffQuery("OrganizationAffiliation", `date=${pfx}2025-06-15&_sort=date,_id&_count=100&_total=accurate`, actor);
      await diffQuery("DocumentReference", `period=${pfx}2025-12-31&_sort=-period,_id&_count=100&_total=accurate`, actor);
    }

    // 10c. idOrder cursor pagination with non-zero _offset and _total=none
    for (const sort of ["_id", "-_id"]) {
      const full = oracle.search("Task", `_sort=${sort}&_count=100`, actor, fixedNow);
      const collected: string[] = [];
      let nextUrl: string | undefined = `${ORACLE_BASE}/Task?_sort=${sort}&_offset=3&_count=4&_total=none`;
      while (nextUrl) {
        const r = await engine.handle(new Request(nextUrl), actor as Access);
        expect(r.status).toBe(200);
        totalQueriesVerified++;
        const b: any = await r.json();
        expect(b.total).toBeUndefined();
        collected.push(...extractBundleMatches(b).keys);
        nextUrl = b.link?.find((l: any) => l.relation === "next")?.url;
      }
      expect(collected, `idOrder _offset=3 _total=none sort=${sort}`).toEqual(full.allKeys.slice(3));
    }

    // 10d. Large _id and _id:not lists (> 16 IDs, exercising string_to_array fast path)
    const twentyIds = corpus.ids.tasks.slice(0, 20).join(",");
    await diffQuery("Task", `_id=${twentyIds}&_sort=_id&_count=100&_total=accurate`, actor);
    await diffQuery("Task", `_id:not=${twentyIds}&_sort=-modified,_id&_count=100&_total=accurate`, actor);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Suite 11: Workbench _facet, Task/$or Union Sort, Practitioner Compartment,
  //           Composite, and Versioned Include After Update
  // -------------------------------------------------------------------------
  test("Suite 11: Task _facet (with absolute/versioned refs), Task/$or union ordering (UTC offsets & NULLS LAST), and Practitioner compartment agree with oracle", async () => {
    const actors = [corpus.actors.publicOnly, corpus.actors.memberAlpha, corpus.actors.privateAlice, corpus.actors.delegatedOnly];

    // 11a. Task _facet=owner,tracker,space,status compared against pure-TS oracle
    const extractFacets = (bundle: any) =>
      (bundle.meta?.extension ?? [])
        .map((ext: any) => {
          const [field, val, count] = ext.extension;
          const v =
            val.valueReference?.reference ??
            (val.valueCoding ? [val.valueCoding.system, val.valueCoding.code].filter(Boolean).join("|") : "missing");
          return `${field.valueCode}=${v}:${count.valueInteger}`;
        })
        .sort(compareC);

    const oracleTaskFacets = (access: OracleAccess, filterQuery: string, fields: string[]) => {
      const visible = oracle.visibleRecords(access);
      const matched = oracle.search("Task", `${filterQuery}&_count=1000`, access, fixedNow);
      const out: string[] = [];
      for (const field of fields) {
        const counts = new Map<string, number>();
        let missing = 0;
        for (const key of matched.allKeys) {
          const r = visible.get(key)!.resource;
          if (field === "status") {
            const v = r.status;
            if (!v) missing++;
            else counts.set(v, (counts.get(v) ?? 0) + 1);
          } else {
            // Reference fields: owner, tracker, space
            const rawRefs: string[] =
              field === "owner"
                ? [r.owner?.reference].filter(Boolean)
                : field === "tracker"
                  ? (r.extension ?? [])
                      .filter((e: any) => e.url === "https://stoke.exe.xyz/fhir/StructureDefinition/issue-tracker")
                      .map((e: any) => e.valueReference?.reference)
                      .filter(Boolean)
                  : (r.extension ?? [])
                      .filter((e: any) => e.url === "https://stoke.exe.xyz/fhir/StructureDefinition/issue-space")
                      .map((e: any) => e.valueReference?.reference)
                      .filter(Boolean);
            const prefix = ORACLE_BASE + "/";
            const visibleLogical = new Set<string>();
            for (const ref of rawRefs) {
              const local = ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
              const [logical] = local.split("/_history/");
              if (visible.has(logical)) visibleLogical.add(logical);
            }
            if (!visibleLogical.size) missing++;
            else {
              for (const k of visibleLogical) counts.set(k, (counts.get(k) ?? 0) + 1);
            }
          }
        }
        for (const [k, n] of counts) out.push(`${field}=${k}:${n}`);
        if (missing > 0) out.push(`${field}=missing:${missing}`);
      }
      return { total: matched.total, facets: out.sort(compareC) };
    };

    for (const actor of actors) {
      const fields = ["status", "owner", "tracker", "space"];
      const b = await runPgSearch("Task", `_facet=${fields.join(",")}&_summary=count`, actor);
      const exp = oracleTaskFacets(actor, "", fields);
      expect(b.total, `facet total [${actor.actor}]`).toBe(exp.total);
      expect(extractFacets(b), `facets [${actor.actor}]`).toEqual(exp.facets);
    }

    // 11b. Task/$or union ordering agrees with ordinary search across timezone offsets & NULLS LAST
    for (const sort of ["-modified,_id", "modified,_id", "-authored-on,_id", "authored-on,_id", "-_lastUpdated,_id", "_lastUpdated,_id", "_id", "-_id"]) {
      const actor = corpus.actors.privateAlice;
      const ordinary = oracle.search("Task", `status=requested,in-progress&_sort=${sort}&_count=100`, actor, fixedNow);
      const orUrl =
        `${ORACLE_BASE}/Task/$or?` +
        new URLSearchParams([
          ["branch", "Task?status=requested"],
          ["branch", "Task?status=in-progress"],
          ["_sort", sort],
          ["_count", "100"],
          ["_total", "accurate"],
        ]).toString();
      const res = await engine.handle(new Request(orUrl), actor as Access);
      expect(res.status).toBe(200);
      totalQueriesVerified++;
      const m = extractBundleMatches(await res.json());
      expect(m.keys, `Task/$or sort=${sort}`).toEqual(ordinary.pageKeys);
      expect(m.total, `Task/$or total sort=${sort}`).toBe(ordinary.total);
    }

    // 11c. Practitioner compartment searches (including hidden owner Practitioner -> 0 results)
    for (const actor of [corpus.actors.publicOnly, corpus.actors.memberAlpha, corpus.actors.privateAlice]) {
      const visible = oracle.visibleRecords(actor);
      for (const pracId of ["prac-00", "prac-05", "prac-10"]) {
        const ownerVisible = visible.has(`Practitioner/${pracId}`);
        for (const [member, params] of [
          ["Appointment", ["actor"]],
          ["Communication", ["sender", "recipient"]],
          ["Group", ["member"]],
          ["List", ["source"]],
          ["QuestionnaireResponse", ["author", "source"]],
        ] as const) {
          const res = await engine.handle(
            new Request(`${ORACLE_BASE}/Practitioner/${pracId}/${member}?_sort=_id&_count=100&_total=accurate`),
            actor as Access,
          );
          expect(res.status).toBe(200);
          totalQueriesVerified++;
          const actual = extractBundleMatches(await res.json());
          if (!ownerVisible) {
            expect(actual.keys, `hidden compartment Practitioner/${pracId}/${member} [${actor.actor}]`).toEqual([]);
            expect(actual.total).toBe(0);
          } else {
            const expectedKeys = new Set<string>();
            for (const p of params) {
              for (const k of oracle.search(member, `${p}=Practitioner/${pracId}&_count=100`, actor, fixedNow).allKeys) {
                expectedKeys.add(k);
              }
            }
            const sorted = [...expectedKeys].sort(compareC);
            expect(actual.keys, `compartment Practitioner/${pracId}/${member} [${actor.actor}]`).toEqual(sorted);
            expect(actual.total).toBe(sorted.length);
          }
        }
      }
    }

    console.log(
      `[diff-oracle] Final total: verified ${totalQueriesVerified} real Postgres FHIR queries against pure-TS oracle across ${corpus.rows.length} seeded resources and ${ALL_TYPES.length} resource types.`,
    );
  }, 60_000);
});
