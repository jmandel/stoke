import { base, searchFixture, searchClient } from "./search-fixture";
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "bun:test";
import { transaction } from "../commit";
import { Engine, seed, type Access } from "../store";
import { generation, preOfTypeGeneration, preRefIdentifierGeneration, preTokenTextGeneration } from "../metadata";
import { rebuildGeneration } from "../generations";
import { verifyIndex } from "../archive";
import { upgradePresence } from "../../../scripts/engine-presence";

const dsn = process.env.ENGINE_TEST_DB;

describe.skipIf(!dsn)("R4-201 Reference :identifier modifier", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "refid-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = {
    actor: "refid-admin",
    epoch: "1",
    scopes: ["public", "private"],
  };
  const delegatedGrant: Access = {
    actor: "refid-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Task/t-secret-1"],
  };

  beforeAll(async () => {
    const task = (id: string, extra: Record<string, any> = {}) => ({
      resourceType: "Task",
      id,
      status: "requested",
      intent: "order",
      ...extra,
    });

    await seed(reader.db, [
      // Visible Practitioner whose own identifier is urn:staff|TARGET-99 (distinct from Reference.identifier!)
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-vis",
          identifier: [{ system: "urn:staff", value: "TARGET-99" }],
          name: [{ family: "Visible" }],
        },
      },
      // Hidden Practitioner whose own identifier is urn:staff|HIDDEN-TARGET
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "p-hidden",
          identifier: [{ system: "urn:staff", value: "HIDDEN-TARGET" }],
          name: [{ family: "Hidden" }],
        },
      },
      // 1. Identifier-only Reference (no .reference, only .identifier)
      {
        scope: "public",
        resource: task("t-id-only", {
          owner: { identifier: { system: "urn:staff", value: "REF-1" } },
        }),
      },
      // 2. Unresolved Reference (.reference points to nonexistent target + .identifier)
      {
        scope: "public",
        resource: task("t-unresolved", {
          owner: {
            reference: "Practitioner/does-not-exist",
            identifier: { system: "urn:staff", value: "REF-UNRESOLVED" },
          },
        }),
      },
      // 3. Both .reference (to p-vis with TARGET-99) AND .identifier (urn:staff|REF-BOTH)
      {
        scope: "public",
        resource: task("t-both", {
          owner: {
            reference: "Practitioner/p-vis",
            identifier: { system: "urn:staff", value: "REF-BOTH" },
          },
        }),
      },
      // 4. Bare-value Reference.identifier (no system) + escaped delimiter value
      {
        scope: "public",
        resource: task("t-bare-ref-id", {
          owner: { identifier: { value: "BARE-42" } },
          requester: { identifier: { system: "urn:esc", value: "a|b,c" } },
        }),
      },
      // 5. System-only Reference.identifier (R4-001 semantics) + repeated partOf references
      {
        scope: "public",
        resource: task("t-sys-only", {
          owner: { identifier: { system: "urn:only-ref" } },
          partOf: [
            { identifier: { system: "urn:batch", value: "P-1" } },
            { identifier: { system: "urn:batch", value: "P-2" } },
            { identifier: { system: "urn:batch-only" } },
          ],
        }),
      },
      // 6. Plain .reference to p-vis with NO Reference.identifier
      {
        scope: "public",
        resource: task("t-plain-ref", {
          owner: { reference: "Practitioner/p-vis" },
        }),
      },
      // 7. Plain .reference to hidden p-hidden with Reference.identifier on the public Task
      {
        scope: "public",
        resource: task("t-hidden-target", {
          owner: {
            reference: "Practitioner/p-hidden",
            identifier: { system: "urn:staff", value: "REF-1" },
          },
        }),
      },
      // 8. Private Tasks with matching Reference.identifier (must never leak to publicGrant)
      {
        scope: "private",
        resource: task("t-secret-1", {
          owner: { identifier: { system: "urn:staff", value: "REF-1" } },
        }),
      },
      {
        scope: "private",
        resource: task("t-secret-2", {
          owner: { identifier: { system: "urn:staff", value: "REF-1" } },
        }),
      },
      // 9. Communication with sender Reference.identifier for reverse _has test
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "c-ref-id",
          status: "completed",
          partOf: [{ reference: "Task/t-both" }],
          sender: { identifier: { system: "urn:staff", value: "SENDER-7" } },
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Communication",
          id: "c-secret-ref-id",
          status: "completed",
          partOf: [{ reference: "Task/t-plain-ref" }],
          sender: { identifier: { system: "urn:staff", value: "SENDER-7" } },
        },
      },
    ]);
  });

  test("distinguishes Reference :identifier from chained .identifier and handles identifier-only, unresolved, repeated, escaped and system-only refs", async () => {
    // 1. :identifier matches Reference.identifier on the Task itself — NOT target Practitioner.identifier!
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:staff|REF-BOTH")).toEqual([
      "t-both",
    ]);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:staff|TARGET-99")).toEqual([]);
    // Chained owner:Practitioner.identifier matches target Practitioner's identifier — NOT Reference.identifier!
    expect(
      await matchIds(publicGrant, "Task", "owner:Practitioner.identifier=urn:staff|TARGET-99&_sort=_id")
    ).toEqual(["t-both", "t-plain-ref"]);
    expect(
      await matchIds(publicGrant, "Task", "owner:Practitioner.identifier=urn:staff|REF-BOTH")
    ).toEqual([]);

    // 2. Identifier-only reference & unresolved reference match :identifier, never match chain!
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:staff|REF-1&_sort=_id")).toEqual([
      "t-hidden-target",
      "t-id-only",
    ]);
    expect(
      await matchIds(publicGrant, "Task", "owner:identifier=urn:staff|REF-UNRESOLVED")
    ).toEqual(["t-unresolved"]);
    expect(
      await matchIds(publicGrant, "Task", "owner:Practitioner.identifier=urn:staff|REF-UNRESOLVED")
    ).toEqual([]);
    // Identifier-only reference still satisfies owner:missing=false via @present!
    expect(await matchIds(publicGrant, "Task", "owner:missing=false&_sort=_id")).toContain("t-id-only");
    expect(await matchIds(publicGrant, "Task", "owner:missing=true")).toEqual([]);
    // Ordinary owner= does NOT match Reference.identifier!
    expect(await matchIds(publicGrant, "Task", "owner=Practitioner/REF-1")).toEqual([]);

    // 3. Token syntax on :identifier: bare value, empty system (|val), system-only (R4-001), OR alternatives, escapes.
    expect(await matchIds(publicGrant, "Task", "owner:identifier=BARE-42")).toEqual(["t-bare-ref-id"]);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=|BARE-42")).toEqual(["t-bare-ref-id"]);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=|REF-1")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:only-ref|")).toEqual(["t-sys-only"]);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:staff|&_sort=_id")).toEqual([
      "t-both",
      "t-hidden-target",
      "t-id-only",
      "t-unresolved",
    ]);
    expect(
      await matchIds(
        publicGrant,
        "Task",
        "owner:identifier=urn:staff|REF-BOTH,|BARE-42&_sort=_id"
      )
    ).toEqual(["t-bare-ref-id", "t-both"]);
    // Escaped pipe and comma inside Reference.identifier.value!
    expect(
      await matchIds(
        publicGrant,
        "Task",
        "requester:identifier=" + encodeURIComponent("urn:esc|a\\|b\\,c")
      )
    ).toEqual(["t-bare-ref-id"]);

    // 4. Repeated Reference elements (part-of) including system-only repetition.
    expect(await matchIds(publicGrant, "Task", "part-of:identifier=urn:batch|P-1")).toEqual([
      "t-sys-only",
    ]);
    expect(await matchIds(publicGrant, "Task", "part-of:identifier=urn:batch|P-2")).toEqual([
      "t-sys-only",
    ]);
    expect(await matchIds(publicGrant, "Task", "part-of:identifier=urn:batch-only|")).toEqual([
      "t-sys-only",
    ]);

    // 5. :identifier inside reverse _has respects visibility of the referring resource!
    expect(
      await matchIds(publicGrant, "Task", "_has:Communication:part-of:sender:identifier=urn:staff|SENDER-7")
    ).toEqual(["t-both"]);
    expect(
      await matchIds(allGrant, "Task", "_has:Communication:part-of:sender:identifier=urn:staff|SENDER-7&_sort=_id")
    ).toEqual(["t-both", "t-plain-ref"]);

    // 6. Reject :identifier on canonical references, non-references, and malformed tokens (400 OperationOutcome).
    for (const [type, bad] of [
      ["QuestionnaireResponse", "questionnaire:identifier=urn:x|1"],
      ["MeasureReport", "measure:identifier=urn:x|1"],
      ["Task", "status:identifier=requested"],
      ["Task", "summary:identifier=foo"],
      ["Questionnaire", "url:identifier=urn:q"],
      ["Task", "owner:identifier=|"],
      ["Task", "owner:identifier=a|b|c"],
    ]) {
      const res = await req(publicGrant, "GET", type, bad);
      expect(res.status, `${type}?${bad}`).toBe(400);
      expect(res.body.resourceType).toBe("OperationOutcome");
    }
  });

  test("RLS isolation, counts, continuation pages, GET/POST parity, and rev-8 -> rev-9 full rebuild migration", async () => {
    // Hidden tasks never leak in matches, counts, or pages.
    expect(
      (await req(publicGrant, "GET", "Task", "owner:identifier=urn:staff|REF-1&_summary=count")).body.total
    ).toBe(2);
    expect(
      await matchIds(allGrant, "Task", "owner:identifier=urn:staff|REF-1&_sort=_id")
    ).toEqual(["t-hidden-target", "t-id-only", "t-secret-1", "t-secret-2"]);
    expect(
      await matchIds(delegatedGrant, "Task", "owner:identifier=urn:staff|REF-1&_sort=_id")
    ).toEqual(["t-hidden-target", "t-id-only", "t-secret-1"]);

    // GET & POST parity + multi-page cursor pagination.
    const q = "owner:identifier=urn:staff|&_sort=_id&_count=2";
    const getP1 = await req(publicGrant, "GET", "Task", q);
    const postP1 = await req(publicGrant, "POST", "Task", q);
    expect(getP1.status).toBe(200);
    expect(postP1.status).toBe(200);
    expect(getP1.body.total).toBe(4);
    expect(postP1.body.total).toBe(4);
    expect(postP1.body.entry.map((e: any) => e.resource.id)).toEqual(
      getP1.body.entry.map((e: any) => e.resource.id)
    );
    const nextUrl = getP1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeDefined();
    const p2Res = await reader.engine.handle(new Request(nextUrl), publicGrant);
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json();
    expect(
      [...getP1.body.entry, ...p2.entry].map((e: any) => e.resource.id)
    ).toEqual(["t-both", "t-hidden-target", "t-id-only", "t-unresolved"]);

    // Simulate a pre-R4-201 rev-8 DB (missing @ref-id:* terms, definition = preRefIdentifierGeneration).
    await reader.db`delete from indexed_term where code like '@ref-id:%' or (code='@system' and value like '@ref-id:%')`;
    await reader.db`update index_build set definition=${preRefIdentifierGeneration}`;
    await expect(reader.engine.search(publicGrant, "Task?owner:identifier=urn:staff|REF-1")).rejects.toMatchObject({
      status: 503,
    });
    // No in-place fingerprint relabel for rev-8 -> rev-9!
    await expect(upgradePresence(reader.db)).rejects.toThrow("Unrecognized extraction generation");

    // Full online rebuildGeneration(reader.db) restores all @ref-id:* postings and passes verifyIndex.
    const summary = await rebuildGeneration(reader.db);
    expect(summary.generation).toBe(generation);
    await verifyIndex(reader.db);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:staff|REF-1&_sort=_id")).toEqual([
      "t-hidden-target",
      "t-id-only",
    ]);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:only-ref|")).toEqual(["t-sys-only"]);
  });
});

describe.skipIf(!dsn)("R4-202 Identifier :of-type modifier", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const v2 = "http://terminology.hl7.org/CodeSystem/v2-0203";
  const publicGrant: Access = { actor: "oftype-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = {
    actor: "oftype-admin",
    epoch: "1",
    scopes: ["public", "private"],
  };
  const delegatedGrant: Access = {
    actor: "oftype-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Practitioner/p-secret-mr"],
  };

  beforeAll(async () => {
    await seed(reader.db, [
      // Positive Practitioner with MR=12345
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-mr-1",
          identifier: [
            { type: { coding: [{ system: v2, code: "MR" }] }, system: "urn:hosp", value: "12345" },
          ],
        },
      },
      // Second positive Practitioner with MR=12345 (for pagination) + escaped delimiter identifier
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-mr-2",
          identifier: [
            { type: { coding: [{ system: v2, code: "MR" }] }, value: "12345" },
            { type: { coding: [{ system: "urn:esc", code: "A|B" }] }, value: "X,Y|Z" },
          ],
        },
      },
      // Third positive Practitioner with MR=12345 (page 2)
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-mr-3",
          identifier: [{ type: { coding: [{ system: v2, code: "MR" }] }, value: "12345" }],
        },
      },
      // Cross-Identifier decoy: Identifier #1 has type MR (value "OTHER"), Identifier #2 has type DL (value "12345").
      // MUST NOT match v2|MR|12345!
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-cross-id-decoy",
          identifier: [
            { type: { coding: [{ system: v2, code: "MR" }] }, value: "OTHER" },
            { type: { coding: [{ system: v2, code: "DL" }] }, value: "12345" },
          ],
        },
      },
      // Cross-Coding decoy on ONE Identifier: coding[0]=(urn:s1, C1), coding[1]=(urn:s2, C2), value="999".
      // Matches urn:s1|C1|999 and urn:s2|C2|999, MUST NOT match urn:s1|C2|999!
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-cross-coding",
          identifier: [
            {
              type: {
                coding: [
                  { system: "urn:s1", code: "C1" },
                  { system: "urn:s2", code: "C2" },
                ],
              },
              value: "999",
            },
          ],
        },
      },
      // Private Practitioners (must never leak to publicGrant)
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "p-secret-mr",
          identifier: [{ type: { coding: [{ system: v2, code: "MR" }] }, value: "12345" }],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "p-secret-mr-2",
          identifier: [{ type: { coding: [{ system: v2, code: "MR" }] }, value: "12345" }],
        },
      },
      // Organization with :of-type identifiers (positive + cross-identifier decoy + private)
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-tax",
          name: "Taxed Org",
          identifier: [{ type: { coding: [{ system: v2, code: "TAX" }] }, value: "99-123" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Organization",
          id: "org-decoy",
          name: "Cross Decoy Org",
          identifier: [
            { type: { coding: [{ system: v2, code: "TAX" }] }, value: "00-000" },
            { type: { coding: [{ system: v2, code: "NPI" }] }, value: "99-123" },
          ],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Organization",
          id: "org-secret",
          name: "Hidden Taxed Org",
          identifier: [{ type: { coding: [{ system: v2, code: "TAX" }] }, value: "99-123" }],
        },
      },
      // Task with identifier + groupIdentifier + owner chain to Practitioner
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-oftype",
          status: "requested",
          intent: "order",
          identifier: [{ type: { coding: [{ system: v2, code: "FILL" }] }, value: "F-1" }],
          groupIdentifier: { type: { coding: [{ system: v2, code: "PLAC" }] }, value: "G-7" },
          owner: { reference: "Practitioner/p-mr-1" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-oftype-decoy",
          status: "requested",
          intent: "order",
          identifier: [
            { type: { coding: [{ system: v2, code: "FILL" }] }, value: "F-OTHER" },
            { type: { coding: [{ system: v2, code: "PLAC" }] }, value: "F-1" },
          ],
          owner: { reference: "Practitioner/p-cross-id-decoy" },
        },
      },
    ]);
  });

  test("enforces same-Identifier and same-Coding correlation across Practitioner, Organization and Task, handles escapes, chains and strict grammar errors", async () => {
    // 1. Positive matches & cross-Identifier decoy rejection on Practitioner.
    expect(
      await matchIds(publicGrant, "Practitioner", `identifier:of-type=${encodeURIComponent(v2 + "|MR|12345")}&_sort=_id`)
    ).toEqual(["p-mr-1", "p-mr-2", "p-mr-3"]);
    expect(
      await matchIds(publicGrant, "Practitioner", `identifier:of-type=${encodeURIComponent(v2 + "|DL|12345")}`)
    ).toEqual(["p-cross-id-decoy"]);
    // Case-sensitive value and code checks.
    expect(
      await matchIds(publicGrant, "Practitioner", `identifier:of-type=${encodeURIComponent(v2 + "|mr|12345")}`)
    ).toEqual([]);

    // 2. Same-Coding correlation inside Identifier.type.coding[].
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:s1|C1|999")).toEqual([
      "p-cross-coding",
    ]);
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:s2|C2|999")).toEqual([
      "p-cross-coding",
    ]);
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:s1|C2|999")).toEqual([]);

    // 3. Escaped delimiters inside :of-type components + comma OR alternatives.
    expect(
      await matchIds(
        publicGrant,
        "Practitioner",
        "identifier:of-type=" + encodeURIComponent("urn:esc|A\\|B|X\\,Y\\|Z")
      )
    ).toEqual(["p-mr-2"]);
    expect(
      await matchIds(
        publicGrant,
        "Practitioner",
        "identifier:of-type=" + encodeURIComponent(`urn:s1|C1|999,${v2}|DL|12345`) + "&_sort=_id"
      )
    ).toEqual(["p-cross-coding", "p-cross-id-decoy"]);

    // 4. Organization.identifier, Task.identifier, Task.group-identifier, and chained owner:Practitioner.identifier:of-type.
    expect(
      await matchIds(publicGrant, "Organization", `identifier:of-type=${encodeURIComponent(v2 + "|TAX|99-123")}`)
    ).toEqual(["org-tax"]);
    expect(
      await matchIds(publicGrant, "Task", `identifier:of-type=${encodeURIComponent(v2 + "|FILL|F-1")}`)
    ).toEqual(["t-oftype"]);
    expect(
      await matchIds(publicGrant, "Task", `group-identifier:of-type=${encodeURIComponent(v2 + "|PLAC|G-7")}`)
    ).toEqual(["t-oftype"]);
    expect(
      await matchIds(
        publicGrant,
        "Task",
        `owner:Practitioner.identifier:of-type=${encodeURIComponent(v2 + "|MR|12345")}`
      )
    ).toEqual(["t-oftype"]);

    // 5. Reject malformed :of-type values and non-Identifier parameters (400 OperationOutcome).
    for (const [type, bad] of [
      ["Practitioner", "identifier:of-type=12345"],
      ["Practitioner", "identifier:of-type=MR|12345"],
      ["Practitioner", "identifier:of-type=|MR|12345"],
      ["Practitioner", "identifier:of-type=urn:s||12345"],
      ["Practitioner", "identifier:of-type=urn:s|MR|"],
      ["Practitioner", "identifier:of-type=||"],
      ["Practitioner", "identifier:of-type=urn:s|MR|12345|extra"],
      ["Practitioner", "active:of-type=urn:s|C|true"],
      ["Task", "status:of-type=urn:s|C|requested"],
      ["Task", "code:of-type=urn:s|C|foo"],
      ["Task", "_id:of-type=urn:s|C|t-oftype"],
      ["Task", "_tag:of-type=urn:s|C|x"],
      ["Task", "owner:of-type=urn:s|C|Practitioner/p-mr-1"],
      ["Task", "summary:of-type=urn:s|C|hello"],
    ]) {
      const res = await req(publicGrant, "GET", type, bad);
      expect(res.status, `${type}?${bad}`).toBe(400);
      expect(res.body.resourceType).toBe("OperationOutcome");
    }
  });

  test("RLS isolation, counts, continuation pages, GET/POST parity, and rev-9 -> rev-10 full rebuild migration", async () => {
    const q = `identifier:of-type=${encodeURIComponent(v2 + "|MR|12345")}`;
    expect((await req(publicGrant, "GET", "Practitioner", q + "&_summary=count")).body.total).toBe(3);
    expect(await matchIds(allGrant, "Practitioner", q + "&_sort=_id")).toEqual([
      "p-mr-1",
      "p-mr-2",
      "p-mr-3",
      "p-secret-mr",
      "p-secret-mr-2",
    ]);
    expect(await matchIds(delegatedGrant, "Practitioner", q + "&_sort=_id")).toEqual([
      "p-mr-1",
      "p-mr-2",
      "p-mr-3",
      "p-secret-mr",
    ]);
    expect(
      await matchIds(allGrant, "Organization", `identifier:of-type=${encodeURIComponent(v2 + "|TAX|99-123")}&_sort=_id`)
    ).toEqual(["org-secret", "org-tax"]);

    // GET & POST parity + continuation pages (_count=2 -> 2 + 1 = 3).
    const paged = q + "&_sort=_id&_count=2";
    const getP1 = await req(publicGrant, "GET", "Practitioner", paged);
    const postP1 = await req(publicGrant, "POST", "Practitioner", paged);
    expect(getP1.status).toBe(200);
    expect(postP1.status).toBe(200);
    expect(getP1.body.total).toBe(3);
    expect(postP1.body.total).toBe(3);
    expect(postP1.body.entry.map((e: any) => e.resource.id)).toEqual(["p-mr-1", "p-mr-2"]);
    const nextUrl = getP1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeDefined();
    const p2Res = await reader.engine.handle(new Request(nextUrl), publicGrant);
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json();
    expect([...getP1.body.entry, ...p2.entry].map((e: any) => e.resource.id)).toEqual([
      "p-mr-1",
      "p-mr-2",
      "p-mr-3",
    ]);

    // Rev-9 -> rev-10 migration: no in-place fingerprint relabel, full rebuild restores @id-type:* terms.
    await reader.db`delete from indexed_term where code like '@id-type:%'`;
    await reader.db`update index_build set definition=${preOfTypeGeneration}`;
    await expect(reader.engine.search(publicGrant, "Practitioner?" + q)).rejects.toMatchObject({ status: 503 });
    await expect(upgradePresence(reader.db)).rejects.toThrow("Unrecognized extraction generation");

    const summary = await rebuildGeneration(reader.db);
    expect(summary.generation).toBe(generation);
    await verifyIndex(reader.db);
    expect(await matchIds(publicGrant, "Practitioner", q + "&_sort=_id")).toEqual([
      "p-mr-1",
      "p-mr-2",
      "p-mr-3",
    ]);
  });
});

describe.skipIf(!dsn)("R4-203 Token :text modifier", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "toktext-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = {
    actor: "toktext-admin",
    epoch: "1",
    scopes: ["public", "private"],
  };
  const delegatedGrant: Access = {
    actor: "toktext-delegated",
    epoch: "1",
    scopes: ["public", "private"],
    only: ["Task/t-secret-cafe"],
  };

  beforeAll(async () => {
    const task = (id: string, extra: Record<string, any> = {}) => ({
      resourceType: "Task",
      id,
      status: "requested",
      intent: "order",
      ...extra,
    });

    await seed(reader.db, [
      // 1. Text-only CodeableConcept with accent (no coding!)
      {
        scope: "public",
        resource: task("t-cafe-only", {
          code: { text: "Café Review" },
        }),
      },
      // 2. Second Café match via Coding.display (for pagination) + repeated codings with different displays
      {
        scope: "public",
        resource: task("t-repeated", {
          code: {
            text: "Committee Action",
            coding: [
              { system: "urn:codes", code: "c-alpha", display: "Alpha Ballot" },
              { system: "urn:codes", code: "c-cafe", display: "Café Discussion" },
            ],
          },
          meta: { tag: [{ system: "urn:tags", code: "tg-1", display: "Résumé Priority" }] },
        }),
      },
      // 3. Third Café match (page 2) + escaped pipe in display text
      {
        scope: "public",
        resource: task("t-cafe-3", {
          code: {
            coding: [
              { system: "urn:codes", code: "c-pipe", display: "A|B Pipe Display" },
              { system: "urn:codes", code: "c-c3", display: "café follow-up" },
            ],
          },
        }),
      },
      // 4. Non-prefix decoy ("Review Café" does NOT start with "Café"!)
      {
        scope: "public",
        resource: task("t-non-prefix", {
          code: { text: "Review Café" },
        }),
      },
      // 5. Code without display/text (matches code=c-plain, must NOT match code:text=c-plain!)
      {
        scope: "public",
        resource: task("t-code-only", {
          code: { coding: [{ system: "urn:codes", code: "c-plain" }] },
        }),
      },
      // 6. Private Café Tasks (must never leak to publicGrant)
      {
        scope: "private",
        resource: task("t-secret-cafe", {
          code: { text: "Café Secret" },
        }),
      },
      {
        scope: "private",
        resource: task("t-secret-cafe-2", {
          code: { coding: [{ system: "urn:codes", code: "c-sec", display: "Café Hidden" }] },
        }),
      },
      // 7. Practitioner with Identifier.type.text and Identifier.type.coding.display
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-id-text",
          identifier: [
            {
              type: {
                text: "Hospital Badge",
                coding: [
                  {
                    system: "http://terminology.hl7.org/CodeSystem/v2-0203",
                    code: "MR",
                    display: "Medical record number",
                  },
                ],
              },
              value: "9001",
            },
          ],
        },
      },
      // 8. PractitionerRole with text-only role CodeableConcept
      {
        scope: "public",
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-text",
          code: [{ text: "Technical Lead" }],
        },
      },
    ]);
  });

  test("searches concept text and coding display with accent/case-folded prefix without changing ordinary code equality", async () => {
    // 1. Text-only CodeableConcept + repeated codings + accent/case folding; excludes non-prefix "Review Café".
    expect(await matchIds(publicGrant, "Task", "code:text=cafe&_sort=_id")).toEqual([
      "t-cafe-3",
      "t-cafe-only",
      "t-repeated",
    ]);
    expect(await matchIds(publicGrant, "Task", "code:text=CAFE&_sort=_id")).toEqual([
      "t-cafe-3",
      "t-cafe-only",
      "t-repeated",
    ]);
    expect(
      await matchIds(publicGrant, "Task", "code:text=" + encodeURIComponent("Café") + "&_sort=_id")
    ).toEqual(["t-cafe-3", "t-cafe-only", "t-repeated"]);
    expect(await matchIds(publicGrant, "Task", "code:text=review")).toEqual(["t-non-prefix"]);
    // Both repeated codings and CodeableConcept.text are searchable.
    expect(await matchIds(publicGrant, "Task", "code:text=alpha")).toEqual(["t-repeated"]);
    expect(await matchIds(publicGrant, "Task", "code:text=committee")).toEqual(["t-repeated"]);

    // 2. Ordinary token code equality is NOT altered by display/text!
    expect(await matchIds(publicGrant, "Task", "code=c-plain")).toEqual(["t-code-only"]);
    expect(await matchIds(publicGrant, "Task", "code:text=c-plain")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "code=" + encodeURIComponent("Café Review"))).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "code=Alpha%20Ballot")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "code=c-alpha")).toEqual(["t-repeated"]);
    // Text-only CodeableConcept still satisfies code:missing=false via @present!
    expect(await matchIds(publicGrant, "Task", "code:missing=false&_sort=_id")).toContain("t-cafe-only");

    // 3. Coding (_tag:text), Identifier.type (identifier:text), and PractitionerRole (role:text).
    expect(await matchIds(publicGrant, "Task", "_tag:text=resume")).toEqual(["t-repeated"]);
    expect(await matchIds(publicGrant, "Practitioner", "identifier:text=hospital")).toEqual([
      "p-id-text",
    ]);
    expect(await matchIds(publicGrant, "Practitioner", "identifier:text=medical")).toEqual([
      "p-id-text",
    ]);
    expect(await matchIds(publicGrant, "PractitionerRole", "role:text=technical")).toEqual([
      "pr-text",
    ]);

    // 4. Comma OR alternatives and escaped pipe in :text.
    expect(await matchIds(publicGrant, "Task", "code:text=alpha,review&_sort=_id")).toEqual([
      "t-non-prefix",
      "t-repeated",
    ]);
    expect(
      await matchIds(publicGrant, "Task", "code:text=" + encodeURIComponent("a\\|b"))
    ).toEqual(["t-cafe-3"]);

    // 5. Reject unescaped pipe syntax, _id:text, boolean :text, and non-token :text (400 OperationOutcome).
    for (const [type, bad] of [
      ["Task", "code:text=urn:codes|cafe"],
      ["Task", "code:text=|cafe"],
      ["Task", "code:text=urn:codes|"],
      ["Task", "_id:text=t-cafe"],
      ["Practitioner", "active:text=true"],
      ["Task", "summary:text=foo"],
      ["Task", "owner:text=Practitioner/p"],
    ]) {
      const res = await req(publicGrant, "GET", type, bad);
      expect(res.status, `${type}?${bad}`).toBe(400);
      expect(res.body.resourceType).toBe("OperationOutcome");
    }
  });

  test("RLS isolation, counts, continuation pages, GET/POST parity, and rev-10 -> rev-11 full rebuild migration", async () => {
    expect((await req(publicGrant, "GET", "Task", "code:text=cafe&_summary=count")).body.total).toBe(3);
    expect(await matchIds(allGrant, "Task", "code:text=cafe&_sort=_id")).toEqual([
      "t-cafe-3",
      "t-cafe-only",
      "t-repeated",
      "t-secret-cafe",
      "t-secret-cafe-2",
    ]);
    expect(await matchIds(delegatedGrant, "Task", "code:text=cafe&_sort=_id")).toEqual([
      "t-cafe-3",
      "t-cafe-only",
      "t-repeated",
      "t-secret-cafe",
    ]);

    // GET & POST parity + continuation pages (_count=2 -> 2 + 1 = 3).
    const paged = "code:text=cafe&_sort=_id&_count=2";
    const getP1 = await req(publicGrant, "GET", "Task", paged);
    const postP1 = await req(publicGrant, "POST", "Task", paged);
    expect(getP1.status).toBe(200);
    expect(postP1.status).toBe(200);
    expect(getP1.body.total).toBe(3);
    expect(postP1.body.total).toBe(3);
    expect(postP1.body.entry.map((e: any) => e.resource.id)).toEqual(["t-cafe-3", "t-cafe-only"]);
    const nextUrl = getP1.body.link.find((l: any) => l.relation === "next")?.url;
    expect(nextUrl).toBeDefined();
    const p2Res = await reader.engine.handle(new Request(nextUrl), publicGrant);
    expect(p2Res.status).toBe(200);
    const p2 = await p2Res.json();
    expect([...getP1.body.entry, ...p2.entry].map((e: any) => e.resource.id)).toEqual([
      "t-cafe-3",
      "t-cafe-only",
      "t-repeated",
    ]);

    // Rev-10 -> rev-11 migration: no in-place relabel, full rebuild restores @text:* terms.
    await reader.db`delete from indexed_term where code like '@text:%'`;
    await reader.db`update index_build set definition=${preTokenTextGeneration}`;
    await expect(reader.engine.search(publicGrant, "Task?code:text=cafe")).rejects.toMatchObject({
      status: 503,
    });
    await expect(upgradePresence(reader.db)).rejects.toThrow("Unrecognized extraction generation");

    const summary = await rebuildGeneration(reader.db);
    expect(summary.generation).toBe(generation);
    await verifyIndex(reader.db);
    expect(await matchIds(publicGrant, "Task", "code:text=cafe&_sort=_id")).toEqual([
      "t-cafe-3",
      "t-cafe-only",
      "t-repeated",
    ]);
  });
});

describe.skipIf(!dsn)("R4-201/202/203 lifecycle, edge-isolation, and query-denial hardening", () => {
  const reader = searchFixture();
  const { req, matchIds } = reader;
  const publicGrant: Access = { actor: "hard-reader", epoch: "1", scopes: ["public"] };
  const allGrant: Access = { actor: "hard-admin", epoch: "1", scopes: ["public", "private"] };
  const writer = { actor: "hard-writer", scope: "public" };
  const privateWriter = { actor: "hard-writer", scope: "private" };

  async function termsFor(key: string) {
    return (await reader.db`
      select code, system, value
      from indexed_term
      where slot = (select active from index_state) and key = ${key}
      order by code, system nulls first, value
    `) as { code: string; system: string | null; value: string }[];
  }

  async function put(resource: any, ctx = writer) {
    await transaction(reader.db, ctx, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: `${resource.resourceType}/${resource.id}` },
          resource,
        },
      ],
    });
  }

  async function del(url: string, ctx = writer) {
    await transaction(reader.db, ctx, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "DELETE", url } }],
    });
  }

  beforeAll(async () => {
    await seed(reader.db, [
      // Real Practitioner whose identifier matches logical-only references below!
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "p-real",
          name: [{ family: "Realman" }],
          identifier: [
            {
              system: "urn:emp",
              value: "REAL-42",
              type: { coding: [{ system: "urn:id-type", code: "EMP", display: "Employee Badge" }] },
            },
          ],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Practitioner",
          id: "p-secret",
          name: [{ family: "Secretman" }],
          identifier: [
            {
              system: "urn:emp",
              value: "SECRET-99",
              type: { coding: [{ system: "urn:id-type", code: "EMP", display: "Secret Badge" }] },
            },
          ],
        },
      },
      // Task with logical-only owner.identifier matching p-real's identifier (NO owner.reference!)
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-logical-only",
          status: "requested",
          intent: "order",
          owner: { identifier: { system: "urn:emp", value: "REAL-42" } },
        },
      },
      // Control Task with literal reference to p-real
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-literal",
          status: "requested",
          intent: "order",
          owner: { reference: "Practitioner/p-real" },
        },
      },
      // Communication with literal partOf=Task/t-literal and logical-only sender.identifier (NO sender.reference!)
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "c-logical-sender",
          status: "completed",
          partOf: [{ reference: "Task/t-literal" }],
          sender: { identifier: { system: "urn:emp", value: "REAL-42" } },
        },
      },
      // Communication with logical-only partOf.identifier (NO partOf.reference!)
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "c-logical-partof",
          status: "completed",
          partOf: [{ identifier: { system: "urn:task", value: "T-LIT" } }],
          sender: { reference: "Practitioner/p-real" },
        },
      },
      // Negative/edge fixtures: text-only CodeableConcept, type-only Identifier, untyped Identifier, private task
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-text-only",
          status: "requested",
          intent: "order",
          code: { text: "Review Needed" },
          identifier: [{ type: { text: "Medical Record", coding: [{ system: "urn:t", code: "MR" }] } }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "t-untyped-id",
          status: "requested",
          intent: "order",
          identifier: [{ system: "urn:s", value: "VAL-1" }],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Task",
          id: "t-secret-all",
          status: "requested",
          intent: "order",
          owner: { identifier: { system: "urn:secret-only", value: "S-1" } },
          code: { text: "Classified Review", coding: [{ system: "urn:c", code: "SEC", display: "Classified Display" }] },
          identifier: [{ type: { coding: [{ system: "urn:t", code: "SEC" }] }, value: "S-ID-1" }],
        },
      },
      // Mutable fixtures for PUT-replace / DELETE / stale-posting tests
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "mut-ref",
          status: "requested",
          intent: "order",
          owner: { identifier: { system: "urn:old", value: "OLD-1" } },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "mut-oftype",
          identifier: [{ type: { coding: [{ system: "urn:t", code: "MRN" }] }, value: "M-1" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "mut-text",
          status: "requested",
          intent: "order",
          code: {
            text: "Old Concept",
            coding: [{ system: "urn:c", code: "C1", display: "Old Display" }],
          },
          identifier: [
            {
              value: "ID1",
              type: {
                text: "Old IdText",
                coding: [{ system: "urn:it", code: "T1", display: "Old IdDisp" }],
              },
            },
          ],
        },
      },
      {
        scope: "private",
        resource: {
          resourceType: "Task",
          id: "mut-secret",
          status: "requested",
          intent: "order",
          owner: { identifier: { system: "urn:priv-mut", value: "PM-1" } },
          code: { text: "Private Mut Text" },
        },
      },
    ]);
  });

  test("PUT-replace and DELETE leave zero stale postings in indexed_term and HTTP queries for R4-201, R4-202, R4-203", async () => {
    // --- R4-201: owner.identifier lifecycle ---
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:old|OLD-1")).toEqual(["mut-ref"]);
    expect((await termsFor("Task/mut-ref")).filter((r) => r.code === "@ref-id:owner")).toEqual([
      { code: "@ref-id:owner", system: "urn:old", value: "OLD-1" },
    ]);

    // 1a. Replace identifier system & value
    await put({
      resourceType: "Task",
      id: "mut-ref",
      status: "requested",
      intent: "order",
      owner: { identifier: { system: "urn:new", value: "NEW-2" } },
    });
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:old|OLD-1")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:old|")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:new|NEW-2")).toEqual(["mut-ref"]);
    expect(
      (await termsFor("Task/mut-ref")).filter(
        (r) => r.code === "@ref-id:owner" || (r.code === "@system" && r.value === "@ref-id:owner")
      )
    ).toEqual([{ code: "@ref-id:owner", system: "urn:new", value: "NEW-2" }]);

    // 1b. Replace with system-only Reference.identifier
    await put({
      resourceType: "Task",
      id: "mut-ref",
      status: "requested",
      intent: "order",
      owner: { identifier: { system: "urn:sys-only-2" } },
    });
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:new|NEW-2")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:sys-only-2|")).toEqual(["mut-ref"]);
    expect(
      (await termsFor("Task/mut-ref")).filter(
        (r) => r.code === "@ref-id:owner" || (r.code === "@system" && r.value === "@ref-id:owner")
      )
    ).toEqual([{ code: "@system", system: "urn:sys-only-2", value: "@ref-id:owner" }]);

    // 1c. Replace with plain literal reference
    await put({
      resourceType: "Task",
      id: "mut-ref",
      status: "requested",
      intent: "order",
      owner: { reference: "Practitioner/p-real" },
    });
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:sys-only-2|")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "owner=Practitioner/p-real&_sort=_id")).toEqual([
      "mut-ref",
      "t-literal",
    ]);
    expect(
      (await termsFor("Task/mut-ref")).filter(
        (r) => r.code === "@ref-id:owner" || (r.code === "@system" && r.value === "@ref-id:owner")
      )
    ).toEqual([]);

    // 1d. Remove owner altogether -> owner:missing=true now matches and no owner/@present/@ref-id postings remain
    await put({
      resourceType: "Task",
      id: "mut-ref",
      status: "requested",
      intent: "order",
    });
    expect(await matchIds(publicGrant, "Task", "_id=mut-ref&owner:missing=true")).toEqual(["mut-ref"]);
    expect(await matchIds(publicGrant, "Task", "_id=mut-ref&owner:missing=false")).toEqual([]);
    expect(
      (await termsFor("Task/mut-ref")).filter(
        (r) =>
          r.code === "owner" ||
          r.code === "@ref-id:owner" ||
          (r.code === "@present" && r.value === "owner") ||
          (r.code === "@system" && r.value === "@ref-id:owner")
      )
    ).toEqual([]);

    // 1e. Restore logical-only owner then DELETE -> zero indexed_term rows remain
    await put({
      resourceType: "Task",
      id: "mut-ref",
      status: "requested",
      intent: "order",
      owner: { identifier: { system: "urn:del-ref", value: "DEL-1" } },
    });
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:del-ref|DEL-1")).toEqual(["mut-ref"]);
    await del("Task/mut-ref");
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:del-ref|DEL-1")).toEqual([]);
    expect(await termsFor("Task/mut-ref")).toEqual([]);

    // --- R4-202: Identifier :of-type lifecycle ---
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|MRN|M-1")).toEqual(["mut-oftype"]);
    expect((await termsFor("Practitioner/mut-oftype")).filter((r) => r.code === "@id-type:identifier")).toEqual([
      { code: "@id-type:identifier", system: '["urn:t","MRN"]', value: "M-1" },
    ]);

    // 2a. Change type.coding
    await put({
      resourceType: "Practitioner",
      id: "mut-oftype",
      identifier: [{ type: { coding: [{ system: "urn:t", code: "NPI" }] }, value: "M-1" }],
    });
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|MRN|M-1")).toEqual([]);
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|NPI|M-1")).toEqual(["mut-oftype"]);
    expect((await termsFor("Practitioner/mut-oftype")).filter((r) => r.code === "@id-type:identifier")).toEqual([
      { code: "@id-type:identifier", system: '["urn:t","NPI"]', value: "M-1" },
    ]);

    // 2b. Change value
    await put({
      resourceType: "Practitioner",
      id: "mut-oftype",
      identifier: [{ type: { coding: [{ system: "urn:t", code: "NPI" }] }, value: "M-2" }],
    });
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|NPI|M-1")).toEqual([]);
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|NPI|M-2")).toEqual(["mut-oftype"]);

    // 2c. Split into two cross-identifier decoys -> combined pair MUST NOT match!
    await put({
      resourceType: "Practitioner",
      id: "mut-oftype",
      identifier: [
        { type: { coding: [{ system: "urn:t", code: "NPI" }] }, value: "OTHER" },
        { type: { coding: [{ system: "urn:t", code: "BADGE" }] }, value: "M-2" },
      ],
    });
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|NPI|M-2")).toEqual([]);
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|NPI|OTHER")).toEqual(["mut-oftype"]);
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|BADGE|M-2")).toEqual(["mut-oftype"]);
    expect((await termsFor("Practitioner/mut-oftype")).filter((r) => r.code === "@id-type:identifier")).toEqual([
      { code: "@id-type:identifier", system: '["urn:t","BADGE"]', value: "M-2" },
      { code: "@id-type:identifier", system: '["urn:t","NPI"]', value: "OTHER" },
    ]);

    // 2d. DELETE -> zero indexed_term rows remain
    await del("Practitioner/mut-oftype");
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|NPI|OTHER")).toEqual([]);
    expect(await matchIds(publicGrant, "Practitioner", "identifier:of-type=urn:t|BADGE|M-2")).toEqual([]);
    expect(await termsFor("Practitioner/mut-oftype")).toEqual([]);

    // --- R4-203: Token :text lifecycle ---
    expect(await matchIds(publicGrant, "Task", "code:text=old%20concept")).toEqual(["mut-text"]);
    expect(await matchIds(publicGrant, "Task", "code:text=old%20display")).toEqual(["mut-text"]);
    expect(await matchIds(publicGrant, "Task", "identifier:text=old%20idtext")).toEqual(["mut-text"]);
    expect(await matchIds(publicGrant, "Task", "identifier:text=old%20iddisp")).toEqual(["mut-text"]);

    // 3a. Update display/text
    await put({
      resourceType: "Task",
      id: "mut-text",
      status: "requested",
      intent: "order",
      code: {
        text: "New Concept",
        coding: [{ system: "urn:c", code: "C1", display: "New Display" }],
      },
      identifier: [
        {
          value: "ID1",
          type: {
            text: "New IdText",
            coding: [{ system: "urn:it", code: "T1", display: "New IdDisp" }],
          },
        },
      ],
    });
    expect(await matchIds(publicGrant, "Task", "code:text=old")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "identifier:text=old")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "code:text=new%20concept")).toEqual(["mut-text"]);
    expect(await matchIds(publicGrant, "Task", "code:text=new%20display")).toEqual(["mut-text"]);
    expect(await matchIds(publicGrant, "Task", "identifier:text=new%20idtext")).toEqual(["mut-text"]);
    expect(await matchIds(publicGrant, "Task", "identifier:text=new%20iddisp")).toEqual(["mut-text"]);
    expect((await termsFor("Task/mut-text")).filter((r) => r.code.startsWith("@text:"))).toEqual([
      { code: "@text:code", system: null, value: "New Concept" },
      { code: "@text:code", system: null, value: "New Display" },
      { code: "@text:identifier", system: null, value: "New IdDisp" },
      { code: "@text:identifier", system: null, value: "New IdText" },
    ]);

    // 3b. Remove display/text while keeping code & identifier.value
    await put({
      resourceType: "Task",
      id: "mut-text",
      status: "requested",
      intent: "order",
      code: { coding: [{ system: "urn:c", code: "C1" }] },
      identifier: [{ value: "ID1" }],
    });
    expect(await matchIds(publicGrant, "Task", "code:text=new")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "identifier:text=new")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "code=urn:c|C1")).toEqual(["mut-text"]);
    expect(await matchIds(publicGrant, "Task", "identifier=ID1")).toEqual(["mut-text"]);
    expect((await termsFor("Task/mut-text")).filter((r) => r.code.startsWith("@text:"))).toEqual([]);

    // 3c. DELETE -> zero indexed_term rows remain
    await del("Task/mut-text");
    expect(await matchIds(publicGrant, "Task", "code=urn:c|C1")).toEqual([]);
    expect(await termsFor("Task/mut-text")).toEqual([]);

    // Private resource update/delete never leaks and leaves zero stale rows
    await del("Task/mut-secret", privateWriter);
    expect(await matchIds(allGrant, "Task", "owner:identifier=urn:priv-mut|PM-1")).toEqual([]);
    expect(await matchIds(allGrant, "Task", "code:text=private%20mut")).toEqual([]);
    expect(await termsFor("Task/mut-secret")).toEqual([]);
  });

  test("logical-only references NEVER create forward/reverse chain or _include/_revinclude edges (before & after edge projections)", async () => {
    async function verifyNoLogicalEdges({ req, matchIds }: ReturnType<typeof searchClient>) {
      // Positive control: :identifier DOES match logical-only references.
      expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:emp|REAL-42")).toEqual([
        "t-logical-only",
      ]);
      expect(await matchIds(publicGrant, "Communication", "sender:identifier=urn:emp|REAL-42")).toEqual([
        "c-logical-sender",
      ]);
      expect(
        await matchIds(publicGrant, "Task", "_has:Communication:part-of:sender:identifier=urn:emp|REAL-42")
      ).toEqual(["t-literal"]);

      // Forward chains MUST NOT traverse logical-only owner/sender (only t-literal matches!).
      expect(await matchIds(publicGrant, "Task", "owner:Practitioner.identifier=urn:emp|REAL-42")).toEqual([
        "t-literal",
      ]);
      expect(await matchIds(publicGrant, "Task", "owner:Practitioner.family=Realman")).toEqual([
        "t-literal",
      ]);
      expect(
        await matchIds(publicGrant, "Communication", "sender:Practitioner.identifier=urn:emp|REAL-42")
      ).toEqual(["c-logical-partof"]);

      // Reverse chains MUST NOT traverse logical-only owner/partOf.
      expect(await matchIds(publicGrant, "Practitioner", "_has:Task:owner:_id=t-logical-only")).toEqual([]);
      expect(
        await matchIds(publicGrant, "Practitioner", "_has:Task:owner:owner:identifier=urn:emp|REAL-42")
      ).toEqual([]);
      expect(await matchIds(publicGrant, "Task", "_has:Communication:part-of:_id=c-logical-partof")).toEqual([]);

      // Forward _include MUST NOT resolve logical-only owner/sender to Practitioner/p-real.
      const incOwner = await req(publicGrant, "GET", "Task", "_id=t-logical-only&_include=Task:owner");
      expect(incOwner.status).toBe(200);
      expect(incOwner.body.entry.map((e: any) => `${e.search.mode}:${e.resource.resourceType}/${e.resource.id}`)).toEqual([
        "match:Task/t-logical-only",
      ]);

      const incWild = await req(publicGrant, "GET", "Task", "_id=t-logical-only&_include=*");
      expect(incWild.status).toBe(200);
      expect(incWild.body.entry.map((e: any) => `${e.search.mode}:${e.resource.resourceType}/${e.resource.id}`)).toEqual([
        "match:Task/t-logical-only",
      ]);

      const incSender = await req(
        publicGrant,
        "GET",
        "Communication",
        "_id=c-logical-sender&_include=Communication:sender"
      );
      expect(incSender.status).toBe(200);
      expect(
        incSender.body.entry.map((e: any) => `${e.search.mode}:${e.resource.resourceType}/${e.resource.id}`)
      ).toEqual(["match:Communication/c-logical-sender"]);

      // Reverse _revinclude MUST include only literal edge (t-literal / c-logical-partof), never logical-only.
      const revOwner = await req(publicGrant, "GET", "Practitioner", "_id=p-real&_revinclude=Task:owner");
      expect(revOwner.status).toBe(200);
      expect(
        revOwner.body.entry.map((e: any) => `${e.search.mode}:${e.resource.resourceType}/${e.resource.id}`)
      ).toEqual(["match:Practitioner/p-real", "include:Task/t-literal"]);

      const revSender = await req(
        publicGrant,
        "GET",
        "Practitioner",
        "_id=p-real&_revinclude=Communication:sender"
      );
      expect(revSender.status).toBe(200);
      expect(
        revSender.body.entry.map((e: any) => `${e.search.mode}:${e.resource.resourceType}/${e.resource.id}`)
      ).toEqual(["match:Practitioner/p-real", "include:Communication/c-logical-partof"]);
    }

    await verifyNoLogicalEdges(reader);

    // Install optional reference_edge and communication_link projections and verify identical behavior!
    await reader.db.unsafe(readFileSync(new URL("./reference-edge.sql", import.meta.url), "utf8"));
    await reader.db.unsafe(readFileSync(new URL("./communication-links.sql", import.meta.url), "utf8"));
    const projectedEngine = new Engine(reader.db, base);
    await verifyNoLogicalEdges(searchClient(() => projectedEngine));
  });

  test("query-time denial on GET and POST, negative matches, :missing/:not/_filter independence, batch parity, and RLS", async () => {
    // 1. Query-time denial -> HTTP 400 OperationOutcome on BOTH GET and form POST.
    const invalid: [string, string][] = [
      // :identifier denials
      ["Task", "status:identifier=requested"],
      ["Practitioner", "family:identifier=Realman"],
      ["DocumentReference", "location:identifier=http://example.org"],
      ["QuestionnaireResponse", "questionnaire:identifier=urn:x|1"],
      ["MeasureReport", "measure:identifier=urn:x|1"],
      ["Task", "owner:identifier=|"],
      ["Task", "owner:identifier=a|b|c"],
      ["Task", "owner:Practitioner:identifier=REAL-42"],
      ["Task", "owner:identifier:not=REAL-42"],
      ["Task", "owner:identifier.family=Realman"],
      // :of-type denials
      ["Task", "status:of-type=urn:t|MR|1"],
      ["Task", "code:of-type=urn:t|MR|1"],
      ["Task", "_tag:of-type=urn:t|MR|1"],
      ["Task", "_id:of-type=urn:t|MR|1"],
      ["Practitioner", "active:of-type=urn:t|MR|1"],
      ["Task", "owner:of-type=urn:t|MR|1"],
      ["Practitioner", "identifier:of-type=onlyone"],
      ["Practitioner", "identifier:of-type=a|b"],
      ["Practitioner", "identifier:of-type=a|b|c|d"],
      ["Practitioner", "identifier:of-type=|b|c"],
      ["Practitioner", "identifier:of-type=a||c"],
      ["Practitioner", "identifier:of-type=a|b|"],
      ["Practitioner", "identifier:of-type=||"],
      ["Practitioner", "identifier:of-type:not=urn:t|MR|1"],
      // :text denials
      ["Task", "_id:text=t-"],
      ["Practitioner", "active:text=true"],
      ["Organization", "active:text=true"],
      ["Practitioner", "family:text=Real"],
      ["Task", "status:text=requested"],
      ["Task", "priority:text=routine"],
      ["Task", "part-of:Task.status:text=requested"],
      ["Questionnaire", "version:text=Beta"],
      ["QuestionnaireResponse", "transition:text=review"],
      ["Task", "owner:text=Real"],
      ["DocumentReference", "location:text=http"],
      ["Task", "code:text=urn:c|review"],
      ["Task", "code:text=|review"],
      ["Task", "code:text=review|"],
      ["Task", "code:text:not=review"],
    ];
    for (const [type, query] of invalid) {
      for (const method of ["GET", "POST"] as const) {
        const res = await req(publicGrant, method, type, query);
        expect(res.status, `${method} ${type}?${query}`).toBe(400);
        expect(res.body.resourceType).toBe("OperationOutcome");
      }
    }

    // 2. Negative matches & RLS: private fixtures must not leak in results or counts.
    expect(await matchIds(publicGrant, "Task", "owner:identifier=urn:secret-only|S-1")).toEqual([]);
    expect((await req(publicGrant, "GET", "Task", "owner:identifier=urn:secret-only|S-1&_summary=count")).body.total).toBe(0);
    expect(await matchIds(publicGrant, "Task", "identifier:of-type=urn:t|SEC|S-ID-1")).toEqual([]);
    expect((await req(publicGrant, "GET", "Task", "identifier:of-type=urn:t|SEC|S-ID-1&_summary=count")).body.total).toBe(0);
    expect(await matchIds(publicGrant, "Task", "code:text=classified")).toEqual([]);
    expect((await req(publicGrant, "GET", "Task", "code:text=classified&_summary=count")).body.total).toBe(0);
    // Admin sees them
    expect(await matchIds(allGrant, "Task", "owner:identifier=urn:secret-only|S-1")).toEqual(["t-secret-all"]);
    expect(await matchIds(allGrant, "Task", "identifier:of-type=urn:t|SEC|S-ID-1")).toEqual(["t-secret-all"]);
    expect(await matchIds(allGrant, "Task", "code:text=classified")).toEqual(["t-secret-all"]);

    // 3. :missing on logical-only ref, text-only CodeableConcept, type-only Identifier, and untyped Identifier
    //    verified on BOTH general term path (_sort=_id) and task_listing path (_sort=-modified).
    for (const sort of ["_sort=_id", "_sort=-modified"]) {
      expect(await matchIds(publicGrant, "Task", `_id=t-logical-only&owner:missing=false&${sort}`)).toEqual(["t-logical-only"]);
      expect(await matchIds(publicGrant, "Task", `_id=t-logical-only&owner:missing=true&${sort}`)).toEqual([]);
      expect(await matchIds(publicGrant, "Task", `_id=t-text-only&code:missing=false&${sort}`)).toEqual(["t-text-only"]);
      expect(await matchIds(publicGrant, "Task", `_id=t-text-only&code:missing=true&${sort}`)).toEqual([]);
      expect(await matchIds(publicGrant, "Task", `_id=t-text-only&identifier:missing=false&${sort}`)).toEqual(["t-text-only"]);
      expect(await matchIds(publicGrant, "Task", `_id=t-text-only&identifier:missing=true&${sort}`)).toEqual([]);
      expect(await matchIds(publicGrant, "Task", `_id=t-untyped-id&identifier:missing=false&${sort}`)).toEqual(["t-untyped-id"]);
    }
    expect(await matchIds(publicGrant, "Task", "identifier:of-type=urn:t|MR|VAL-1")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "identifier:text=medical")).toEqual(["t-text-only"]);

    // 4. Ordinary token :not & _filter independence from :text
    expect(await matchIds(publicGrant, "Task", "_id=t-text-only&code:text=review")).toEqual(["t-text-only"]);
    expect(await matchIds(publicGrant, "Task", "_id=t-text-only&code=review")).toEqual([]);
    expect(await matchIds(publicGrant, "Task", "_id=t-text-only&code:not=review")).toEqual(["t-text-only"]);
    expect(
      await matchIds(publicGrant, "Task", "_id=t-text-only&_filter=" + encodeURIComponent("code eq review"))
    ).toEqual([]);
    expect(
      await matchIds(publicGrant, "Task", "_id=t-text-only&_filter=" + encodeURIComponent("not (code eq review)"))
    ).toEqual(["t-text-only"]);
    expect(
      await matchIds(publicGrant, "Task", "_id=t-text-only&_filter=" + encodeURIComponent("code pr true"))
    ).toEqual(["t-text-only"]);
    expect(
      await matchIds(publicGrant, "Task", "_id=t-text-only&_filter=" + encodeURIComponent("code pr false"))
    ).toEqual([]);

    // 5. Batch Bundle parity across all 3 modifiers with RLS enforced.
    const batchRes = await reader.engine.handle(
      new Request(base, {
        method: "POST",
        headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({
          resourceType: "Bundle",
          type: "batch",
          entry: [
            { request: { method: "GET", url: "Task?owner:identifier=urn:emp|REAL-42" } },
            { request: { method: "GET", url: "Practitioner?identifier:of-type=urn:id-type|EMP|REAL-42" } },
            { request: { method: "GET", url: "Task?code:text=review" } },
            { request: { method: "GET", url: "Task?code:text=classified" } },
          ],
        }),
      }),
      publicGrant
    );
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as any;
    expect(batchBody.entry.map((e: any) => e.response.status)).toEqual([
      "200 OK",
      "200 OK",
      "200 OK",
      "200 OK",
    ]);
    expect(batchBody.entry.map((e: any) => (e.resource.entry ?? []).map((m: any) => m.resource.id))).toEqual([
      ["t-logical-only"],
      ["p-real"],
      ["t-text-only"],
      [],
    ]);
  });
});
