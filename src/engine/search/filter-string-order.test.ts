import { searchFixture, filterQuery as fq } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { seed, type Access } from "../store";

const dsn = process.env.ENGINE_TEST_DB;

describe.skipIf(!dsn)("R4-302 _filter string ordering (gt, ge, lt, le — trimmed starting Unicode code point)", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "str-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "str-admin", epoch: "1", scopes: ["public", "private"] };

  beforeAll(async () => {
    const task = (id: string, description?: string, owner?: string) => ({
      resourceType: "Task",
      id,
      status: "requested",
      intent: "order",
      ...(description !== undefined ? { description } : {}),
      ...(owner ? { owner: { reference: owner } } : {}),
    });

    await seed(reader.db, [
      // Starting code points after trimming leading whitespace & lowercasing:
      // 'a' (97): "   alpha", "\t Apple", "Apricot"
      // 'b' (98): "beta", "Bison"
      // 'c' (99): "Café" (starts with ASCII 'C' -> 'c' = 99)
      // 'z' (122): "zebra"
      // 'å' (229): "Ångström"
      // 'é' (233): "Éclair", "élan"
      // 'ü' (252): "Über"
      // 'α' (945): "αlpha"
      // 'β' (946): "Βeta" (uppercase Greek Beta -> 'β' = 946)
      // null/blank: missing description and whitespace-only "   "
      { scope: "public", resource: task("t-a-space", "\u00a0\ufeff   alpha") },
      { scope: "public", resource: task("t-a-tab", "\t  Apple") },
      { scope: "public", resource: task("t-a-apricot", "Apricot") },
      { scope: "public", resource: task("t-b-beta", "beta") },
      { scope: "public", resource: task("t-b-bison", "Bison") },
      { scope: "public", resource: task("t-c-cafe", "Café", "Practitioner/p-cafe") },
      { scope: "public", resource: task("t-z-zebra", "zebra") },
      { scope: "public", resource: task("t-u-angstrom", "Ångström") },
      { scope: "public", resource: task("t-u-eclair", "Éclair") },
      { scope: "public", resource: task("t-u-elan", "élan") },
      { scope: "public", resource: task("t-u-uber", "Über") },
      { scope: "public", resource: task("t-g-alpha", "αlpha") },
      { scope: "public", resource: task("t-g-beta", "Βeta") },
      { scope: "public", resource: task("t-blank", "   ") },
      { scope: "public", resource: task("t-missing", undefined) },
      { scope: "private", resource: task("t-secret-d", "Delta") },

      // Practitioners (including multi-valued names, accented starting char, and missing name)
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-cafe",
          name: [{ family: "Café" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-eclair",
          name: [{ family: "Éclair" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-multi",
          name: [{ family: "Alpha" }, { family: "Zulu" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-mid",
          name: [{ family: "Mandel" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-noname",
          active: true,
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "p-secret",
          name: [{ family: "Nelson" }],
        },
      },

      // Organizations with name + alias (repeated string values)
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-1",
          name: "Écho Health",
          alias: ["Alpha Clinic", "Zeta Lab"],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-2",
          name: "Metro Care",
        },
      },
    ]);
  });

  test("compares trimmed starting Unicode code point case-insensitively with exact parity across general and task_listing plans", async () => {
    for (const sort of ["_sort=_id", "_sort=-modified"]) {
      const ids = async (expr: string) =>
        (await matchIds(publicGrant, "Task", fq(expr, sort))).sort();

      // 1. Same initial with different suffixes ("Apple" vs "Apricot", "beta" vs "bison"):
      //    lt/gt are FALSE, ge/le are TRUE!
      expect(await ids('summary lt "Apricot"')).toEqual([]);
      expect(await ids('summary le "Apricot"')).toEqual(["t-a-apricot", "t-a-space", "t-a-tab"]);
      expect(await ids('summary ge "Apple" and summary le "Apricot"')).toEqual([
        "t-a-apricot",
        "t-a-space",
        "t-a-tab",
      ]);
      expect(await ids('summary gt "Apple" and summary lt "Café"')).toEqual([
        "t-b-beta",
        "t-b-bison",
      ]);
      expect(await ids('summary ge "bison" and summary le "beta"')).toEqual([
        "t-b-beta",
        "t-b-bison",
      ]);

      // 2. Leading whitespace trimmed on BOTH stored value ("   alpha", "\t  Apple") AND query ("   beta"):
      expect(await ids('summary lt "   beta"')).toEqual(["t-a-apricot", "t-a-space", "t-a-tab"]);
      expect(await ids('summary ge "  alpha" and summary lt "b"')).toEqual([
        "t-a-apricot",
        "t-a-space",
        "t-a-tab",
      ]);

      // 3. Non-ASCII starting characters preserve Unicode code point (accents NOT stripped!):
      //    'z' (122) < 'å' (229) < 'é' (233) < 'ü' (252) < 'α' (945) < 'β' (946)
      expect(await ids('summary gt "zebra"')).toEqual([
        "t-g-alpha",
        "t-g-beta",
        "t-u-angstrom",
        "t-u-eclair",
        "t-u-elan",
        "t-u-uber",
      ]);
      expect(await ids('summary gt "Ångström" and summary lt "Über"')).toEqual([
        "t-u-eclair",
        "t-u-elan",
      ]);
      // "Éclair" and "élan" share starting code point 'é' (U+00E9) -> ge/le TRUE, gt/lt FALSE
      expect(await ids('summary ge "élan" and summary le "Éclair"')).toEqual([
        "t-u-eclair",
        "t-u-elan",
      ]);
      expect(await ids('summary gt "Über"')).toEqual(["t-g-alpha", "t-g-beta"]);
      expect(await ids('summary gt "α"')).toEqual(["t-g-beta"]);
      expect(await ids('summary ge "β"')).toEqual(["t-g-beta"]);

      // 4. Missing (NULL) and whitespace-only ("   ") stored values are excluded by gt/ge/lt/le
      //    and included by not(...) identically on BOTH plans!
      expect(await ids('summary lt "z"')).not.toContain("t-blank");
      expect(await ids('summary lt "z"')).not.toContain("t-missing");
      expect(await ids('summary ge "a"')).not.toContain("t-blank");
      expect(await ids('summary ge "a"')).not.toContain("t-missing");
      expect(await ids('not (summary gt "a")')).toEqual([
        "t-a-apricot",
        "t-a-space",
        "t-a-tab",
        "t-blank",
        "t-missing",
      ]);
    }
  });

  test("handles repeated strings, chains, _has, invalid queries, RLS, GET/POST, and pagination", async () => {
    // Existential semantics on repeated strings (p-multi has ["Alpha", "Zulu"])
    expect(
      await matchIds(publicGrant, "Practitioner", fq('family lt "M" and family gt "M"'))
    ).toEqual(["p-multi"]);
    expect(
      await matchIds(publicGrant, "Practitioner", fq('family ge "c" and not (family gt "m")'))
    ).toEqual(["p-cafe", "p-mid"]);
    // Non-ASCII starting char on Practitioner: 'é' (233) > 'z' (122)
    expect(await matchIds(publicGrant, "Practitioner", fq('family gt "z"'))).toEqual(["p-eclair"]);
    expect(await matchIds(publicGrant, "Practitioner", fq('not (family ge "a")'))).toEqual(["p-noname"]);

    // Organization repeated name + alias ("Écho Health" -> 'é' > 'z', "Alpha Clinic" -> 'a', "Zeta Lab" -> 'z')
    expect(await matchIds(publicGrant, "Organization", fq('name gt "z"'))).toEqual(["org-1"]);
    // Existential across repetitions: org-1 has 'a' <= 'm' and 'z' >= 'm', while not(name gt "m") isolates org-2.
    expect(await matchIds(publicGrant, "Organization", fq('name ge "m" and name le "m"'))).toEqual([
      "org-1",
      "org-2",
    ]);
    expect(await matchIds(publicGrant, "Organization", fq('name ge "m" and not (name gt "m")'))).toEqual(["org-2"]);

    // Forward chain and reverse _has
    expect(
      await matchIds(publicGrant, "Task", fq('owner:Practitioner.family ge "c" and owner:Practitioner.family le "c"'))
    ).toEqual(["t-c-cafe"]);
    expect(
      await matchIds(publicGrant, "Practitioner", fq('_has:Task:owner[summary ge "c" and summary le "c"]'))
    ).toEqual(["p-cafe"]);

    // Whitespace-only query value and non-string types return 400 OperationOutcome
    for (const [type, expr] of [
      ["Task", 'summary gt "   "'],
      ["Task", 'summary le "\t\n"'],
      ["Task", 'status gt "a"'],
      ["Task", '_source ge "http://a"'],
      ["Task", 'owner lt "Practitioner/z"'],
      ["Communication", '_content gt "a"'],
    ]) {
      const res = await req(publicGrant, "GET", type, fq(expr));
      expect(res.status, `${type} ${expr}`).toBe(400);
      expect(res.body.resourceType).toBe("OperationOutcome");
    }

    // RLS isolation: private t-secret-d ("Delta") & p-secret ("Nelson") never leak to publicGrant
    expect(await matchIds(publicGrant, "Task", fq('summary gt "c" and summary lt "z"'))).toEqual([]);
    expect(await matchIds(allGrant, "Task", fq('summary gt "c" and summary lt "z"'))).toEqual(["t-secret-d"]);
    expect(await matchIds(publicGrant, "Practitioner", fq('family ge "n" and family le "n"'))).toEqual(["p-multi"]);
    expect(await matchIds(allGrant, "Practitioner", fq('family ge "n" and family le "n"'))).toEqual([
      "p-multi",
      "p-secret",
    ]);

    // GET/POST parity & multi-page pagination
    const query = fq('summary ge "a" and summary le "b"', "_sort=_id&_count=2");
    const getP1 = await req(publicGrant, "GET", "Task", query);
    const postP1 = await req(publicGrant, "POST", "Task", query);
    expect(getP1.status).toBe(200);
    expect(postP1.status).toBe(200);
    expect(getP1.body.total).toBe(5);
    expect(postP1.body.total).toBe(5);
    expect(postP1.body.entry.map((e: any) => e.resource.id)).toEqual(
      getP1.body.entry.map((e: any) => e.resource.id)
    );
    const seen: string[] = [];
    let page = getP1.body;
    for (let i = 0; i < 4; i++) {
      seen.push(...(page.entry ?? []).map((e: any) => e.resource.id));
      const next = page.link?.find((l: any) => l.relation === "next")?.url;
      if (!next) break;
      const r = await reader.engine.handle(new Request(next), publicGrant);
      expect(r.status).toBe(200);
      page = await r.json();
    }
    expect(seen).toEqual(["t-a-apricot", "t-a-space", "t-a-tab", "t-b-beta", "t-b-bison"]);
  });
});
