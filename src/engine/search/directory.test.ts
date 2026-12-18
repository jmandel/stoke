import { base, searchFixture } from "./search-fixture";
import { beforeAll, describe, expect, test } from "bun:test";
import { seed, type Access } from "../store";
import { authorityScope, policyResource, resolveAccess } from "../access";

const dsn = process.env.ENGINE_TEST_DB;

describe.skipIf(!dsn)("R4-101 Organization directory search", () => {
  const reader = searchFixture();
  const { req } = reader;
  const matchIds = (grant: Access, query: string, method: "GET" | "POST" = "GET") =>
    reader.matchIds(grant, "Organization", query, method);
  const publicGrant: Access = { actor: "dir-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "dir-admin", epoch: "1", scopes: ["public", "private"] };
  const narrowGrant: Access = {
    actor: "dir-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Organization/secret-mid"],
  };

  beforeAll(async () => {
    // Multilevel tree:
    //   org-root ("HL7 International", active=true)
    //     ├── org-div ("SMART Health IT", alias=["SMART", "Café Division"], active=true)
    //     │     ├── org-team-a ("SMART Clinical", active=true)
    //     │     └── org-team-b ("SMART Archive", active=false)
    //     ├── org-dup ("SMART Health IT", active=true)              -- visible duplicate name
    //     ├── secret-dup ("SMART Health IT", active=true) [private] -- hidden duplicate name
    //     ├── secret-child ("Hidden Child", active=true) [private]  -- hidden child of visible root
    //     └── secret-mid ("Restricted Division", active=true) [private]
    //           └── org-under-secret ("Public Under Secret", active=true) [public] -- child of hidden parent
    //   secret-root ("Secret Root", active=true) [private]
    //     └── org-orphan-vis ("Orphan Visible", active=true) [public] -- child of hidden root
    //   org-sys-only: identifier system-only (R4-001), display-only partOf (@present), no active
    //   org-bare-id: identifier with value only (no system), no name
    await seed(reader.db, [
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-root",
          active: true,
          name: "HL7 International",
          alias: ["HL7"],
          identifier: [{ system: "urn:org-id", value: "HL7-ROOT" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-div",
          active: true,
          name: "SMART Health IT",
          alias: ["SMART", "Café Division"],
          identifier: [
            { system: "urn:org-id", value: "SMART-DIV" },
            { system: "urn:members" },
          ],
          partOf: { reference: "Organization/org-root" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-team-a",
          active: true,
          name: "SMART Clinical",
          identifier: [{ system: "urn:org-id", value: "TEAM-A" }],
          partOf: { reference: "Organization/org-div" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-team-b",
          active: false,
          name: "SMART Archive",
          identifier: [{ system: "urn:org-id", value: "TEAM-B" }],
          partOf: { reference: "Organization/org-div" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-dup",
          active: true,
          name: "SMART Health IT",
          identifier: [{ system: "urn:org-id", value: "DUP-VIS" }],
          partOf: { reference: "Organization/org-root" },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Organization",
          id: "secret-dup",
          active: true,
          name: "SMART Health IT",
          identifier: [{ system: "urn:org-id", value: "DUP-SECRET" }],
          partOf: { reference: "Organization/org-root" },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Organization",
          id: "secret-child",
          active: true,
          name: "Hidden Child",
          partOf: { reference: "Organization/org-root" },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Organization",
          id: "secret-mid",
          active: true,
          name: "Restricted Division",
          partOf: { reference: "Organization/org-root" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-under-secret",
          active: true,
          name: "Public Under Secret",
          partOf: { reference: "Organization/secret-mid" },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Organization",
          id: "secret-root",
          active: true,
          name: "Secret Root",
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-orphan-vis",
          active: true,
          name: "Orphan Visible",
          partOf: { reference: "Organization/secret-root" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-sys-only",
          name: "System Only Org",
          identifier: [{ system: "urn:members" }],
          partOf: { display: "External Parent" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-bare-id",
          identifier: [{ value: "42" }],
        },
      },
    ]);
  });

  test("multilevel partof tree, chains, includes, duplicate names and visibility", async () => {
    // Direct partof forms: typed reference, bare logical ID (single target type), :Organization modifier.
    expect(await matchIds(publicGrant, "partof=Organization/org-div&_sort=_id")).toEqual([
      "org-team-a",
      "org-team-b",
    ]);
    expect(await matchIds(publicGrant, "partof=org-div&_sort=_id")).toEqual([
      "org-team-a",
      "org-team-b",
    ]);
    expect(await matchIds(publicGrant, "partof:Organization=org-div&_sort=_id")).toEqual([
      "org-team-a",
      "org-team-b",
    ]);

    // Hidden children of visible root must not leak in results or counts.
    expect(await matchIds(publicGrant, "partof=Organization/org-root&_sort=_id")).toEqual([
      "org-div",
      "org-dup",
    ]);
    expect((await req(publicGrant, "GET", "Organization", "partof=Organization/org-root&_summary=count")).body.total).toBe(2);
    expect(await matchIds(allGrant, "partof=Organization/org-root&_sort=_id")).toEqual([
      "org-div",
      "org-dup",
      "secret-child",
      "secret-dup",
      "secret-mid",
    ]);

    // Forward chains (1-hop and 2-hop) and typed chain.
    expect(await matchIds(publicGrant, "partof.name=SMART&_sort=_id")).toEqual([
      "org-team-a",
      "org-team-b",
    ]);
    expect(await matchIds(publicGrant, "partof:Organization.name=HL7&_sort=_id")).toEqual([
      "org-div",
      "org-dup",
    ]);
    expect(await matchIds(publicGrant, "partof.partof.name=HL7&_sort=_id")).toEqual([
      "org-team-a",
      "org-team-b",
    ]);

    // Chains through a hidden parent or hidden middle node MUST NOT match for publicGrant!
    expect(await matchIds(publicGrant, "partof.name=Restricted")).toEqual([]);
    expect(await matchIds(publicGrant, "partof.name=Secret")).toEqual([]);
    expect((await req(publicGrant, "GET", "Organization", "partof.name=Restricted&_summary=count")).body.total).toBe(0);
    // Notice org-under-secret -> secret-mid -> org-root: 2-hop chain through hidden middle node does NOT leak!
    expect(await matchIds(publicGrant, "partof.partof.name=HL7&_sort=_id")).not.toContain("org-under-secret");
    // Under allGrant (and narrowGrant which delegates only secret-mid), the chain succeeds!
    expect(await matchIds(allGrant, "partof.partof.name=HL7&_sort=_id")).toContain("org-under-secret");
    expect(await matchIds(narrowGrant, "partof.name=Restricted")).toEqual(["org-under-secret"]);
    expect(await matchIds(narrowGrant, "partof.name=Secret")).toEqual([]);

    // Reverse _has through partof respects visibility on both source and target.
    expect(await matchIds(publicGrant, "_has:Organization:partof:name=SMART%20Clinical")).toEqual(["org-div"]);
    expect(await matchIds(publicGrant, "_has:Organization:partof:name=Hidden%20Child")).toEqual([]);
    expect(await matchIds(allGrant, "_has:Organization:partof:name=Hidden%20Child")).toEqual(["org-root"]);

    // _include and _include:iterate never leak private ancestors.
    const incPub = await req(
      publicGrant,
      "GET",
      "Organization",
      "_id=org-team-a,org-under-secret&_include:iterate=Organization:partof&_sort=_id"
    );
    expect(incPub.status).toBe(200);
    expect(incPub.body.total).toBe(2);
    expect(
      incPub.body.entry.map((e: any) => `${e.search.mode}:${e.resource.id}`).sort()
    ).toEqual([
      "include:org-div",
      "include:org-root",
      "match:org-team-a",
      "match:org-under-secret",
    ]);

    // _revinclude never leaks private children.
    const revPub = await req(
      publicGrant,
      "GET",
      "Organization",
      "_id=org-root&_revinclude=Organization:partof"
    );
    expect(revPub.status).toBe(200);
    expect(
      revPub.body.entry.map((e: any) => `${e.search.mode}:${e.resource.id}`).sort()
    ).toEqual(["include:org-div", "include:org-dup", "match:org-root"]);

    // Duplicate names: hidden duplicate must not leak in results or counts.
    expect(await matchIds(publicGrant, "name:exact=SMART%20Health%20IT&_sort=_id")).toEqual([
      "org-div",
      "org-dup",
    ]);
    expect((await req(publicGrant, "GET", "Organization", "name:exact=SMART%20Health%20IT&_summary=count")).body.total).toBe(2);
    expect(await matchIds(allGrant, "name:exact=SMART%20Health%20IT&_sort=_id")).toEqual([
      "org-div",
      "org-dup",
      "secret-dup",
    ]);
  });

  test("name modifiers, alias, accent folding, :missing, R4-001 identifier and R4-005 bare-boolean active", async () => {
    // Alias and accent-insensitive prefix vs case/accent-sensitive :exact.
    expect(await matchIds(publicGrant, "name=cafe")).toEqual(["org-div"]);
    expect(await matchIds(publicGrant, "name:exact=Cafe%20Division")).toEqual([]);
    expect(await matchIds(publicGrant, "name:exact=Caf%C3%A9%20Division")).toEqual(["org-div"]);
    expect(await matchIds(publicGrant, "name:contains=Clinical")).toEqual(["org-team-a"]);
    expect(await matchIds(publicGrant, "name:missing=true")).toEqual(["org-bare-id"]);

    // Complex presence (@present) for display-only partOf and system-only identifier.
    expect(await matchIds(publicGrant, "partof:missing=true&_sort=_id")).toEqual([
      "org-bare-id",
      "org-root",
    ]);
    expect(await matchIds(publicGrant, "partof:missing=false&_sort=_id")).toContain("org-sys-only");
    expect(await matchIds(publicGrant, "_filter=partof%20pr%20true&_sort=_id")).toContain("org-sys-only");

    // R4-001 identifier: system-only (urn:members|), bare value (42), empty system (|42), system|value, :not.
    expect(await matchIds(publicGrant, "identifier=urn:members|&_sort=_id")).toEqual([
      "org-div",
      "org-sys-only",
    ]);
    expect(await matchIds(publicGrant, "identifier:missing=false&_sort=_id")).toContain("org-sys-only");
    expect(await matchIds(publicGrant, "identifier=42")).toEqual(["org-bare-id"]);
    expect(await matchIds(publicGrant, "identifier=|42")).toEqual(["org-bare-id"]);
    expect(await matchIds(publicGrant, "identifier=urn:org-id|SMART-DIV")).toEqual(["org-div"]);
    expect(await matchIds(publicGrant, "identifier:not=urn:members|&_sort=_id")).not.toContain("org-sys-only");
    expect(await matchIds(publicGrant, "_filter=identifier%20eq%20urn:members|&_sort=_id")).toEqual([
      "org-div",
      "org-sys-only",
    ]);

    // R4-005 active: bare boolean allowed, pipe syntax rejected with 400.
    expect(await matchIds(publicGrant, "active=false")).toEqual(["org-team-b"]);
    expect(await matchIds(publicGrant, "active:missing=true&_sort=_id")).toEqual([
      "org-bare-id",
      "org-sys-only",
    ]);
    expect(await matchIds(publicGrant, "active:not=true&_sort=_id")).toEqual([
      "org-bare-id",
      "org-sys-only",
      "org-team-b",
    ]);
    expect(await matchIds(publicGrant, "_filter=active%20eq%20false")).toEqual(["org-team-b"]);
    for (const bad of [
      "active=|true",
      "active=urn:example|true",
      "active=urn:example|",
      "active:not=urn:example|false",
      "_filter=active%20eq%20urn:example|true",
    ]) {
      const res = await req(publicGrant, "GET", "Organization", bad);
      expect(res.status, bad).toBe(400);
      expect(res.body.resourceType).toBe("OperationOutcome");
    }
  });

  test("continuation pages, GET and form POST parity", async () => {
    const query = "active=true&_sort=_id&_count=2";
    const page1Get = await req(publicGrant, "GET", "Organization", query);
    const page1Post = await req(publicGrant, "POST", "Organization", query);
    expect(page1Get.status).toBe(200);
    expect(page1Post.status).toBe(200);
    expect(page1Get.body.total).toBe(6);
    expect(page1Post.body.total).toBe(6);
    expect(page1Post.body.entry.map((e: any) => e.resource.id)).toEqual(
      page1Get.body.entry.map((e: any) => e.resource.id)
    );

    // Follow continuation cursor across all 3 pages (2 + 2 + 2 = 6 visible active orgs).
    const seen: string[] = [];
    let current = page1Get.body;
    for (let i = 0; i < 4; i++) {
      seen.push(...(current.entry ?? []).map((e: any) => e.resource.id));
      const next = current.link?.find((l: any) => l.relation === "next")?.url;
      if (!next) break;
      const nextRes = await reader.engine.handle(new Request(next), publicGrant);
      expect(nextRes.status).toBe(200);
      current = await nextRes.json();
    }
    expect(seen).toEqual([
      "org-div",
      "org-dup",
      "org-orphan-vis",
      "org-root",
      "org-team-a",
      "org-under-secret",
    ]);

    // POST _search parity on chained query.
    expect(await matchIds(publicGrant, "partof.name=SMART&_sort=_id", "POST")).toEqual([
      "org-team-a",
      "org-team-b",
    ]);
  });
});

describe.skipIf(!dsn)("R4-102 PractitionerRole directory search", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "role-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = {
    actor: "role-admin",
    epoch: "1",
    scopes: ["public", "private", "secret-space"],
  };

  beforeAll(async () => {
    await seed(reader.db, [
      // Organizations
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "smart",
          active: true,
          name: "SMART Health IT",
          alias: ["SMART"],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "hl7",
          active: true,
          name: "HL7 International",
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Organization",
          id: "secret-org",
          active: true,
          name: "SMART Secret Org",
        },
      },
      // Practitioners
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "mandel",
          active: true,
          name: [{ family: "Mandel", given: ["Josh"] }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "vis-via-secret-role",
          active: true,
          name: [{ family: "HiddenRolePerson", given: ["Pat"] }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "vis-in-secret-org",
          active: true,
          name: [{ family: "SecretOrgPerson", given: ["Sam"] }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "authorized-mgr",
          active: true,
          name: [{ family: "Manager", given: ["Ada"] }],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "secret-practitioner",
          active: true,
          name: [{ family: "SecretDoc", given: ["Eve"] }],
        },
      },
      // PractitionerRoles:
      // 1. pr-mandel-active: Mandel @ SMART, active=true, closed multi-year active period 2024..2026
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-mandel-active",
          active: true,
          period: { start: "2024-01-01", end: "2026-12-31" },
          practitioner: { reference: "Practitioner/mandel" },
          organization: { reference: "Organization/smart" },
          code: [
            { coding: [{ system: "urn:roles", code: "architect" }, { system: "urn:role-only" }] },
          ],
        },
      },
      // 2. pr-mandel-expired: Mandel @ SMART, active=false, closed expired period 2020..2023
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-mandel-expired",
          active: false,
          period: { start: "2020-01-01", end: "2023-12-31" },
          practitioner: { reference: "Practitioner/mandel" },
          organization: { reference: "Organization/smart" },
          code: [{ coding: [{ system: "urn:roles", code: "fellow" }] }],
        },
      },
      // 3. pr-open-end: Mandel @ HL7, active=true, open-ended ongoing period (start only)
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-open-end",
          active: true,
          period: { start: "2024-06-01" },
          practitioner: { reference: "Practitioner/mandel" },
          organization: { reference: "Organization/hl7" },
          code: [{ coding: [{ system: "urn:roles", code: "cochair" }] }],
        },
      },
      // 4. pr-open-start: open-started expired period (end only), text-only role (@present)
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-open-start",
          active: false,
          period: { end: "2024-03-31" },
          practitioner: { reference: "Practitioner/authorized-mgr" },
          organization: { reference: "Organization/hl7" },
          code: [{ text: "Emeritus Advisor" }],
        },
      },
      // 5. pr-offset: timezone offset single-day period, system-only role
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-offset",
          active: true,
          period: {
            start: "2025-05-01T00:00:00+02:00",
            end: "2025-05-01T23:59:59+02:00",
          },
          practitioner: { reference: "Practitioner/authorized-mgr" },
          organization: { reference: "Organization/hl7" },
          code: [{ coding: [{ system: "urn:role-only" }] }],
        },
      },
      // 6. pr-vis-to-secret-org: visible role -> hidden Organization/secret-org (no period)
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-vis-to-secret-org",
          active: true,
          practitioner: { reference: "Practitioner/vis-in-secret-org" },
          organization: { reference: "Organization/secret-org" },
          code: [{ coding: [{ system: "urn:roles", code: "advisor" }] }],
        },
      },
      // 7. pr-vis-to-secret-pract: visible role @ SMART -> hidden Practitioner/secret-practitioner
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-vis-to-secret-pract",
          active: true,
          period: { start: "2025-01-01", end: "2025-12-31" },
          practitioner: { reference: "Practitioner/secret-practitioner" },
          organization: { reference: "Organization/smart" },
          code: [{ coding: [{ system: "urn:roles", code: "reviewer" }] }],
        },
      },
      // 8. pr-secret-role: HIDDEN role linking visible vis-via-secret-role -> visible Organization/smart
      {
        scope: "private",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-secret-role",
          active: true,
          period: { start: "2025-01-01", end: "2025-12-31" },
          practitioner: { reference: "Practitioner/vis-via-secret-role" },
          organization: { reference: "Organization/smart" },
          code: [{ coding: [{ system: "urn:roles", code: "secret-lead" }] }],
        },
      },
      // Authorization separation fixtures:
      // A restricted space & Task guarded by a read policy only for Practitioner/authorized-mgr.
      // Also seed an authority-scoped PractitionerRole for Mandel to prove PractitionerRole NEVER confers grants.
      {
        scope: "secret-space",
        resource: {
          resourceType: "Group",
          id: "secret-space",
          type: "person",
          actual: true,
          name: "Restricted Space",
        },
      },
      {
        scope: authorityScope,
        resource: policyResource({
          id: "policy-secret-space",
          scope: "secret-space",
          root: "Group/secret-space",
          managers: ["Practitioner/authorized-mgr"],
          readers: [{ kind: "person", reference: "Practitioner/authorized-mgr" }],
        }),
      },
      {
        scope: authorityScope,
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-authority-decoy",
          active: true,
          period: { start: "2024-01-01" },
          practitioner: { reference: "Practitioner/mandel" },
          organization: { reference: "Organization/smart" },
          code: [{ coding: [{ system: "urn:roles", code: "cochair" }] }],
        },
      },
      {
        scope: "secret-space",
        resource: {
          resourceType: "Task",
          id: "secret-task",
          status: "requested",
          intent: "order",
          description: "Confidential governance task",
        },
      },
    ]);
  });

  test("three tracker directory acceptance queries, forward/reverse visibility, counts, paging and GET/POST parity", async () => {
    // Acceptance query 1: GET PractitionerRole?organization=Organization/smart
    expect(
      await matchIds(publicGrant, "PractitionerRole", "organization=Organization/smart&_sort=_id")
    ).toEqual(["pr-mandel-active", "pr-mandel-expired", "pr-vis-to-secret-pract"]);
    expect(
      await matchIds(publicGrant, "PractitionerRole", "organization=Organization/smart&_sort=_id", "POST")
    ).toEqual(["pr-mandel-active", "pr-mandel-expired", "pr-vis-to-secret-pract"]);
    expect(
      (await req(publicGrant, "GET", "PractitionerRole", "organization=Organization/smart&_summary=count")).body.total
    ).toBe(3);
    // allGrant additionally sees pr-secret-role (authority scope is never exposed to readers).
    expect(
      await matchIds(allGrant, "PractitionerRole", "organization=Organization/smart&_sort=_id")
    ).toEqual([
      "pr-mandel-active",
      "pr-mandel-expired",
      "pr-secret-role",
      "pr-vis-to-secret-pract",
    ]);

    // Acceptance query 2: GET PractitionerRole?practitioner.family=Mandel&active=true
    expect(
      await matchIds(publicGrant, "PractitionerRole", "practitioner.family=Mandel&active=true&_sort=_id")
    ).toEqual(["pr-mandel-active", "pr-open-end"]);
    expect(
      await matchIds(publicGrant, "PractitionerRole", "practitioner.family=Mandel&active=true&_sort=_id", "POST")
    ).toEqual(["pr-mandel-active", "pr-open-end"]);

    // Acceptance query 3: GET Practitioner?_has:PractitionerRole:practitioner:organization.name=SMART
    // Under publicGrant: ONLY mandel!
    // - secret-practitioner is hidden (Practitioner invisible)
    // - vis-via-secret-role is excluded because its linking PractitionerRole is private
    // - vis-in-secret-org is excluded because Organization/secret-org ("SMART Secret Org") is private
    expect(
      await matchIds(
        publicGrant,
        "Practitioner",
        "_has:PractitionerRole:practitioner:organization.name=SMART&_sort=_id"
      )
    ).toEqual(["mandel"]);
    expect(
      await matchIds(
        publicGrant,
        "Practitioner",
        "_has:PractitionerRole:practitioner:organization.name=SMART&_sort=_id",
        "POST"
      )
    ).toEqual(["mandel"]);
    expect(
      (
        await req(
          publicGrant,
          "GET",
          "Practitioner",
          "_has:PractitionerRole:practitioner:organization.name=SMART&_summary=count"
        )
      ).body.total
    ).toBe(1);
    // Under allGrant: all four participating paths become visible!
    expect(
      await matchIds(
        allGrant,
        "Practitioner",
        "_has:PractitionerRole:practitioner:organization.name=SMART&_sort=_id"
      )
    ).toEqual([
      "mandel",
      "secret-practitioner",
      "vis-in-secret-org",
      "vis-via-secret-role",
    ]);

    // Forward visibility checks on hidden Practitioner and hidden Organization.
    expect(await matchIds(publicGrant, "PractitionerRole", "practitioner.family=SecretDoc")).toEqual([]);
    expect(await matchIds(allGrant, "PractitionerRole", "practitioner.family=SecretDoc")).toEqual([
      "pr-vis-to-secret-pract",
    ]);
    expect(await matchIds(publicGrant, "PractitionerRole", "organization.name=SMART%20Secret")).toEqual([]);
    expect(await matchIds(allGrant, "PractitionerRole", "organization.name=SMART%20Secret")).toEqual([
      "pr-vis-to-secret-org",
    ]);

    // _include never leaks hidden Organization or hidden Practitioner.
    const inc = await req(
      publicGrant,
      "GET",
      "PractitionerRole",
      "_id=pr-vis-to-secret-org,pr-vis-to-secret-pract&_include=PractitionerRole:organization&_include=PractitionerRole:practitioner&_sort=_id"
    );
    expect(inc.status).toBe(200);
    expect(
      inc.body.entry.map((e: any) => `${e.search.mode}:${e.resource.resourceType}/${e.resource.id}`).sort()
    ).toEqual([
      "include:Organization/smart",
      "include:Practitioner/vis-in-secret-org",
      "match:PractitionerRole/pr-vis-to-secret-org",
      "match:PractitionerRole/pr-vis-to-secret-pract",
    ]);

    // Continuation pages across visible PractitionerRole matches.
    const p1 = await req(publicGrant, "GET", "PractitionerRole", "organization=Organization/smart&_sort=_id&_count=2");
    expect(p1.status).toBe(200);
    expect(p1.body.total).toBe(3);
    expect(p1.body.entry.map((e: any) => e.resource.id)).toEqual(["pr-mandel-active", "pr-mandel-expired"]);
    const nextUrl = p1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeDefined();
    const p2Res = await reader.engine.handle(new Request(nextUrl), publicGrant);
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json();
    expect(p2.entry.map((e: any) => e.resource.id)).toEqual(["pr-vis-to-secret-pract"]);
  });

  test("Period date indexing (active, expired, open start/end, overlap, offsets, prefixes, _filter, _sort) and role/active tokens", async () => {
    // Active during 2025 (overlap via ge + le): multi-year 2024..2026, open-ended 2024-06-01/, offset 2025-05-01, 2025-01..2025-12.
    // Excludes expired 2020..2023, open-started /2024-03-31, and undated pr-vis-to-secret-org!
    expect(
      await matchIds(publicGrant, "PractitionerRole", "date=ge2025-01-01&date=le2025-12-31&_sort=_id")
    ).toEqual([
      "pr-mandel-active",
      "pr-offset",
      "pr-open-end",
      "pr-vis-to-secret-pract",
    ]);

    // _filter po 2025 agrees with overlap!
    expect(
      await matchIds(publicGrant, "PractitionerRole", "_filter=date%20po%202025&_sort=_id")
    ).toEqual([
      "pr-mandel-active",
      "pr-offset",
      "pr-open-end",
      "pr-vis-to-secret-pract",
    ]);

    // eq2025: fully contained in 2025 (excludes multi-year 2024..2026 and open-ended 2024-06-01/).
    // Note pr-offset starts at 2025-05-01T00:00:00+02:00 = 2025-04-30T22:00:00Z, still inside 2025!
    expect(await matchIds(publicGrant, "PractitionerRole", "date=eq2025&_sort=_id")).toEqual([
      "pr-offset",
      "pr-vis-to-secret-pract",
    ]);
    // Timezone offset check: 2025-05-01T00:00:00+02:00 is 2025-04-30T22:00:00Z -> overlaps 2025-04-30!
    expect(await matchIds(publicGrant, "PractitionerRole", "_filter=date%20po%202025-04-30&_sort=_id")).toContain(
      "pr-offset"
    );
    expect(await matchIds(publicGrant, "PractitionerRole", "date=eq2025-05&_sort=_id")).not.toContain(
      "pr-offset"
    );

    // eb (ends before 2024-04-01): expired 2020..2023 and open-started /2024-03-31!
    expect(await matchIds(publicGrant, "PractitionerRole", "date=eb2024-04-01&_sort=_id")).toEqual([
      "pr-mandel-expired",
      "pr-open-start",
    ]);
    // sa (starts after 2024-05-31): pr-open-end (2024-06-01/), pr-vis-to-secret-pract (2025-01-01), pr-offset (2025-04-30T22Z).
    expect(await matchIds(publicGrant, "PractitionerRole", "date=sa2024-05-31&_sort=_id")).toEqual([
      "pr-offset",
      "pr-open-end",
      "pr-vis-to-secret-pract",
    ]);
    // ge2026-01-01: pr-mandel-active (ends 2026-12-31) and pr-open-end (+infinity).
    expect(await matchIds(publicGrant, "PractitionerRole", "date=ge2026-01-01&_sort=_id")).toEqual([
      "pr-mandel-active",
      "pr-open-end",
    ]);
    // gt2026-12-31: ONLY pr-open-end (+infinity)!
    expect(await matchIds(publicGrant, "PractitionerRole", "date=gt2026-12-31&_sort=_id")).toEqual([
      "pr-open-end",
    ]);
    // lt2020-01-01: ONLY pr-open-start (-infinity)!
    expect(await matchIds(publicGrant, "PractitionerRole", "date=lt2020-01-01&_sort=_id")).toEqual([
      "pr-open-start",
    ]);
    // date:missing=true: ONLY undated pr-vis-to-secret-org.
    expect(await matchIds(publicGrant, "PractitionerRole", "date:missing=true")).toEqual([
      "pr-vis-to-secret-org",
    ]);

    // Sorting: ascending by min(date_low) (open-start -inf first, missing last);
    // descending by max(date_high) (open-end +inf first, missing last).
    expect(await matchIds(publicGrant, "PractitionerRole", "_sort=date,_id")).toEqual([
      "pr-open-start",
      "pr-mandel-expired",
      "pr-mandel-active",
      "pr-open-end",
      "pr-vis-to-secret-pract",
      "pr-offset",
      "pr-vis-to-secret-org",
    ]);
    expect(await matchIds(publicGrant, "PractitionerRole", "_sort=-date,_id")).toEqual([
      "pr-open-end",
      "pr-mandel-active",
      "pr-vis-to-secret-pract",
      "pr-offset",
      "pr-open-start",
      "pr-mandel-expired",
      "pr-vis-to-secret-org",
    ]);

    // role token: system|code, system-only (R4-001), text-only (@present), :not.
    expect(await matchIds(publicGrant, "PractitionerRole", "role=urn:roles|architect")).toEqual([
      "pr-mandel-active",
    ]);
    expect(await matchIds(publicGrant, "PractitionerRole", "role=urn:role-only|&_sort=_id")).toEqual([
      "pr-mandel-active",
      "pr-offset",
    ]);
    expect(await matchIds(publicGrant, "PractitionerRole", "role:missing=false&_sort=_id")).toContain(
      "pr-open-start"
    );
    expect(await matchIds(publicGrant, "PractitionerRole", "role:missing=true")).toEqual([]);

    // active: R4-005 bare-boolean grammar rejects pipe syntax with 400.
    expect(await matchIds(publicGrant, "PractitionerRole", "active=false&_sort=_id")).toEqual([
      "pr-mandel-expired",
      "pr-open-start",
    ]);
    for (const bad of ["active=|true", "active=urn:x|true", "active=urn:x|"]) {
      const res = await req(publicGrant, "GET", "PractitionerRole", bad);
      expect(res.status, bad).toBe(400);
      expect(res.body.resourceType).toBe("OperationOutcome");
    }
  });

  test("directory listings (PractitionerRole / Organization) never confer access scopes or permissions", async () => {
    const [mandelAccess, mgrAccess] = await reader.db.begin(async (tx) => [
      await resolveAccess(tx, {
        actor: "mandel",
        practitioner: "Practitioner/mandel",
        epoch: "1",
      }),
      await resolveAccess(tx, {
        actor: "mgr",
        practitioner: "Practitioner/authorized-mgr",
        epoch: "1",
      }),
    ]);

    // Even with active public AND authority-scoped PractitionerRole rows (including role=cochair),
    // resolveAccess grants ONLY "public" to Practitioner/mandel — never "secret-space" —
    // plus mandel's own private personal scope, which no one else can hold.
    expect(mandelAccess.scopes).toEqual(["public", "user:mandel"]);
    expect(mgrAccess.scopes).toEqual(["public", "secret-space"]);

    // Mandel can query public directory listings, but cannot read or search secret-space resources.
    expect(
      await matchIds(mandelAccess, "PractitionerRole", "organization=Organization/smart&_sort=_id")
    ).toEqual(["pr-mandel-active", "pr-mandel-expired", "pr-vis-to-secret-pract"]);
    const deniedRead = await reader.engine.handle(new Request(`${base}/Task/secret-task`), mandelAccess);
    expect(deniedRead.status).toBe(404);
    expect(await matchIds(mandelAccess, "Task", "_id=secret-task")).toEqual([]);

    // Authorized manager (via explicit authority policyResource) CAN read secret-task.
    const allowedRead = await reader.engine.handle(new Request(`${base}/Task/secret-task`), mgrAccess);
    expect(allowedRead.status).toBe(200);
    expect(await matchIds(mgrAccess, "Task", "_id=secret-task")).toEqual(["secret-task"]);
  });
});
