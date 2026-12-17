import { SQL } from "bun";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EXT } from "../../model";
import { verifyIndex } from "../archive";
import { transaction } from "../commit";
import { rebuildGeneration, rollbackGeneration } from "../generations";
import { generation, prePresenceGeneration, preSystemTokenGeneration } from "../metadata";
import { plan } from "../query";
import { Engine, initialize, scopedRead, seed, type Access } from "../store";
import { upgradePresence } from "../../../scripts/engine-presence";

const url = process.env.ENGINE_TEST_DB;
const publicGrant: Access = { actor: "reader", epoch: "1", scopes: ["public"] };
const allGrant: Access = { actor: "reader", epoch: "1", scopes: ["public", "ops"] };
const writer = { actor: "writer", scope: "public" };

const bundle = (...entry: any[]) => ({ resourceType: "Bundle", type: "transaction", entry });

describe.skipIf(!url)("Complex value presence (@present) without fabricated values", () => {
  let db: SQL;
  let admin: SQL;
  let dbName: string;
  let engine: Engine;

  beforeEach(async () => {
    dbName = "presence_" + crypto.randomUUID().replaceAll("-", "");
    admin = new SQL(url!);
    await admin.unsafe("create database " + dbName);
    const target = new URL(url!);
    target.pathname = "/" + dbName;
    db = new SQL(target.href);
    await initialize(db);
    engine = new Engine(db, "http://localhost/fhir");
  });

  afterEach(async () => {
    await db.close();
    await admin.unsafe("drop database " + dbName);
    await admin.close();
  });

  const ids = async (grant: Access, path: string) =>
    (await engine.search(grant, path + (path.includes("?") ? "&" : "?") + "_sort=_id")).entry.map(
      (e) => e.resource.id
    );

  test("handles complex presence exceptions, prevents bogus value matches, preserves :not, _filter pr, chains and listing parity", async () => {
    const task = (id: string, extra: Record<string, any> = {}) => ({
      resourceType: "Task",
      id,
      status: "requested",
      intent: "order",
      ...extra,
    });

    await seed(db, [
      { scope: "public", resource: { resourceType: "Practitioner", id: "p-ref", name: [{ family: "Ref" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "p-use", name: [{ use: "official" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "p-empty" } },
      { scope: "public", resource: { resourceType: "Basic", id: "b-coded", code: { coding: [{ system: "urn:c", code: "alpha" }] }, subject: { reference: "Practitioner/p-ref" } } },
      { scope: "public", resource: { resourceType: "Basic", id: "b-text", code: { text: "Unstructured" }, subject: { display: "Alice" } } },
      { scope: "public", resource: { resourceType: "Basic", id: "b-ident", code: { coding: [{ display: "Only display" }] }, subject: { identifier: { system: "urn:staff", value: "S-1" } } } },
      { scope: "public", resource: { resourceType: "Basic", id: "b-type", code: { coding: [{ system: "urn:only-sys" }] }, subject: { type: "Practitioner", display: "Typed display" } } },
      { scope: "public", resource: { resourceType: "Basic", id: "b-absent", code: { coding: [{ code: "ok" }] } } },
      // Tasks covering listing fields (tracker, business-status, code, identifier) + non-listing complex fields (owner, resolution)
      {
        scope: "public",
        resource: task("t-full", {
          code: { text: "Full", coding: [{ system: "urn:c", code: "c1" }] },
          businessStatus: { text: "Open", coding: [{ system: "urn:bs", code: "open" }] },
          identifier: [{ system: "urn:id", value: "ID-1" }],
          owner: { reference: "Practitioner/p-ref" },
          statusReason: { coding: [{ code: "done" }] },
          extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/b-coded" } }],
        }),
      },
      {
        scope: "public",
        resource: task("t-complex", {
          code: { text: "Text only" },
          businessStatus: { text: "Waiting on review" },
          identifier: [{ system: "urn:only-system" }],
          owner: { display: "Alice" },
          statusReason: { text: "Blocked" },
          extension: [{ url: EXT.issueTracker, valueReference: { display: "Board" } }],
        }),
      },
      {
        scope: "public",
        resource: task("t-mixed", {
          code: { text: "Has both", coding: [{ display: "No code" }, { code: "c2" }] },
          identifier: [{ system: "urn:only-system" }, { system: "urn:id", value: "ID-2" }],
          partOf: [{ display: "No ref" }, { reference: "Task/t-complex" }],
        }),
      },
      {
        scope: "public",
        resource: task("t-empty"),
      },
      {
        scope: "ops",
        resource: task("t-secret", {
          code: { text: "Secret text" },
          owner: { display: "Secret owner" },
          partOf: [{ reference: "Task/t-full" }],
        }),
      },
      {
        scope: "authority",
        resource: task("t-auth", {
          code: { text: "Authority text" },
          owner: { display: "Authority owner" },
        }),
      },
      // Communications for _has + reference_edge / communication_link parity
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "c-ref",
          status: "completed",
          partOf: [{ reference: "Task/t-full" }],
          sender: { reference: "Practitioner/p-ref" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "c-disp",
          status: "completed",
          partOf: [{ reference: "Task/t-complex" }],
          sender: { display: "Display sender" },
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Communication",
          id: "c-none",
          status: "completed",
          partOf: [{ reference: "Task/t-empty" }],
        },
      },
      {
        scope: "ops",
        resource: {
          resourceType: "Communication",
          id: "c-secret",
          status: "completed",
          partOf: [{ reference: "Task/t-empty" }],
          sender: { display: "Hidden sender" },
        },
      },
    ]);

    // 1. Complex values present without searchable values are NOT missing, and ARE present.
    expect(await ids(publicGrant, "Basic?code:missing=true")).toEqual([]);
    expect(await ids(publicGrant, "Basic?code:missing=false")).toEqual(["b-absent", "b-coded", "b-ident", "b-text", "b-type"]);
    expect(await ids(publicGrant, "Basic?subject:missing=true")).toEqual(["b-absent"]);
    expect(await ids(publicGrant, "Basic?subject:missing=false")).toEqual(["b-coded", "b-ident", "b-text", "b-type"]);
    expect(await ids(publicGrant, "Practitioner?name:missing=true")).toEqual(["p-empty"]);
    expect(await ids(publicGrant, "Practitioner?name:missing=false")).toEqual(["p-ref", "p-use"]);

    // Mixed repetition emits no @present row.
    const mixedPresent = await db`select value from indexed_term where key='Task/t-mixed' and code='@present'`;
    expect(mixedPresent).toEqual([]);

    // 2. No bogus value matches: parameter names, display strings, text, etc. must NEVER match value queries.
    // System-only Coding/Identifier values match system| queries without inventing a code.
    expect(await ids(publicGrant, "Basic?code=urn:only-sys|")).toEqual(["b-type"]);
    expect(await ids(publicGrant, "Task?identifier=urn:only-system|")).toEqual(["t-complex", "t-mixed"]);
    for (const q of [
      "Basic?code=code",
      "Basic?code=Unstructured",
      "Basic?code=Only%20display",
      "Basic?code=urn:only-sys|code",
      "Basic?subject=subject",
      "Basic?subject=Alice",
      "Basic?subject=S-1",
      "Basic?subject=Practitioner",
      "Basic?_filter=code eq code",
      "Basic?_filter=code eq Unstructured",
      "Basic?_filter=subject re Practitioner/subject",
      "Task?code=code",
      "Task?code=Text%20only",
      "Task?owner=owner",
      "Task?owner=Alice",
      "Task?identifier=urn:only-system|ID-2",
      "Task?identifier=urn:only-system|identifier",
      "Task?business-status=Waiting%20on%20review",
      "Task?_filter=business-status ne open",
      "Task?_filter=business-status eq business-status",
      "Practitioner?name=name",
      "Practitioner?name=official",
    ]) {
      expect(await ids(publicGrant, q), q).toEqual([]);
    }

    // 3. :not and _filter not(eq/re) preserve exact R4 semantics (complex-only has no matching value -> included by :not).
    expect(await ids(publicGrant, "Basic?code:not=alpha")).toEqual(["b-absent", "b-ident", "b-text", "b-type"]);
    expect(await ids(publicGrant, "Basic?code:not=code")).toEqual(["b-absent", "b-coded", "b-ident", "b-text", "b-type"]);
    expect(await ids(publicGrant, "Basic?subject:not=Practitioner/p-ref")).toEqual(["b-absent", "b-ident", "b-text", "b-type"]);
    expect(await ids(publicGrant, "Task?code:not=c1")).toEqual(["t-complex", "t-empty", "t-mixed"]);
    expect(await ids(publicGrant, "Task?code:not=code")).toEqual(["t-complex", "t-empty", "t-full", "t-mixed"]);
    expect(await ids(publicGrant, "Task?tracker:not=Basic/b-coded")).toEqual(["t-complex", "t-empty", "t-mixed"]);
    expect(await ids(publicGrant, "Task?_filter=not (business-status eq open)")).toEqual(["t-complex", "t-empty", "t-mixed"]);
    expect(await ids(publicGrant, "Task?_filter=not (tracker re Basic/b-coded)")).toEqual(["t-complex", "t-empty", "t-mixed"]);

    // 4. Full listing parity across all Task complex fields (ordinary _summary=false vs compact task_listing vs _summary=count vs _filter pr).
    const taskPresenceCases: [string, string[]][] = [
      ["code:missing=true", ["t-empty"]],
      ["code:missing=false", ["t-complex", "t-full", "t-mixed"]],
      ["business-status:missing=true", ["t-empty", "t-mixed"]],
      ["business-status:missing=false", ["t-complex", "t-full"]],
      ["tracker:missing=true", ["t-empty", "t-mixed"]],
      ["tracker:missing=false", ["t-complex", "t-full"]],
      ["identifier:missing=true", ["t-empty"]],
      ["identifier:missing=false", ["t-complex", "t-full", "t-mixed"]],
      ["owner:missing=true", ["t-empty", "t-mixed"]],
      ["owner:missing=false", ["t-complex", "t-full"]],
      ["resolution:missing=true", ["t-empty", "t-mixed"]],
      ["resolution:missing=false", ["t-complex", "t-full"]],
      ["_filter=code pr false", ["t-empty"]],
      ["_filter=code pr true", ["t-complex", "t-full", "t-mixed"]],
      ["_filter=not (code pr true)", ["t-empty"]],
      ["_filter=business-status pr false", ["t-empty", "t-mixed"]],
      ["_filter=business-status pr true", ["t-complex", "t-full"]],
      ["_filter=tracker pr false", ["t-empty", "t-mixed"]],
      ["_filter=tracker pr true", ["t-complex", "t-full"]],
      ["_filter=identifier pr false", ["t-empty"]],
      ["_filter=identifier pr true", ["t-complex", "t-full", "t-mixed"]],
      ["_filter=owner pr false", ["t-empty", "t-mixed"]],
      ["_filter=owner pr true", ["t-complex", "t-full"]],
      ["_filter=tracker pr false or business-status pr true", ["t-complex", "t-empty", "t-full", "t-mixed"]],
    ];
    for (const [filterExpr, expected] of taskPresenceCases) {
      const base = "Task?" + filterExpr + "&_sort=-modified,_id";
      const general = await engine.search(publicGrant, base + "&_summary=false");
      const compact = await engine.search(publicGrant, base + "&_count=50&_maxresults=50&_total=accurate");
      const count = await engine.search(publicGrant, base + "&_summary=count");
      expect(general.entry.map((e) => e.resource.id).sort(), filterExpr).toEqual(expected);
      expect(compact.entry, filterExpr).toEqual(general.entry);
      expect(compact.total, filterExpr).toBe(expected.length);
      expect(count.total, filterExpr).toBe(expected.length);
    }

    // 5. Visibility / RLS enforcement (public vs ops vs delegated only vs authority hidden).
    const delegated: Access = { ...allGrant, only: ["Task/t-secret"] };
    const withAuthority: Access = { ...allGrant, scopes: ["public", "ops", "authority"] };
    expect(await ids(publicGrant, "Task?code:missing=false")).toEqual(["t-complex", "t-full", "t-mixed"]);
    expect(await ids(allGrant, "Task?code:missing=false")).toEqual(["t-complex", "t-full", "t-mixed", "t-secret"]);
    expect(await ids(delegated, "Task?code:missing=false")).toEqual(["t-complex", "t-full", "t-mixed", "t-secret"]);
    expect(await ids({ ...allGrant, only: [] }, "Task?code:missing=false")).toEqual(["t-complex", "t-full", "t-mixed"]);
    expect(await ids(withAuthority, "Task?code:missing=false")).toEqual(["t-complex", "t-full", "t-mixed", "t-secret"]);
    expect(await ids(withAuthority, "Task?owner:missing=false")).toEqual(["t-complex", "t-full", "t-secret"]);

    // 6. Forward chains, reverse _has chains, and Task nested membership (both with and without reference_edge & communication_link).
    expect(await ids(publicGrant, "Task?part-of.code:missing=true")).toEqual([]);
    expect(await ids(publicGrant, "Task?part-of.code:missing=false")).toEqual(["t-mixed"]);
    expect(await ids(publicGrant, "Task?_filter=part-of.code pr true")).toEqual(["t-mixed"]);
    expect(await ids(publicGrant, "Task?_has:Task:part-of:code:missing=false")).toEqual(["t-complex"]);
    expect(await ids(allGrant, "Task?_has:Task:part-of:code:missing=false")).toEqual(["t-complex", "t-full"]);
    expect(await ids(publicGrant, "Task?_has:Task:part-of:code:missing=true")).toEqual([]);

    const checkCommChains = async () => {
      expect(await ids(publicGrant, "Task?_has:Communication:part-of:sender:missing=true")).toEqual(["t-empty"]);
      expect(await ids(publicGrant, "Task?_has:Communication:part-of:sender:missing=false")).toEqual(["t-complex", "t-full"]);
      expect(await ids(publicGrant, "Task?_filter=_has:Communication:part-of[sender pr true]")).toEqual(["t-complex", "t-full"]);
      expect(await ids(publicGrant, "Task?_filter=_has:Communication:part-of[sender pr false]")).toEqual(["t-empty"]);
      expect(await ids(allGrant, "Task?_has:Communication:part-of:sender:missing=false")).toEqual(["t-complex", "t-empty", "t-full"]);
      expect(await ids(publicGrant, "Task?_has:Communication:part-of:sender:not=Practitioner/p-ref")).toEqual(["t-complex", "t-empty"]);
    };
    await checkCommChains();

    // Install optional reference_edge and communication_link and verify identical results.
    for (const file of ["reference-edge.sql", "communication-links.sql"]) {
      const sql = await Bun.file(import.meta.dir + "/" + file).text();
      await db.begin(async (tx) => {
        await tx.unsafe(sql).simple();
      });
    }
    await checkCommChains();
    await scopedRead(db, allGrant, async (tx, _g, _s, _v, indexes) => {
      expect(indexes.referenceEdges).toBe(true);
      expect(indexes.communicationLinks).toBe(true);
      for (const query of [
        "_has:Communication:part-of:sender:missing=true",
        "_has:Communication:part-of:sender:missing=false",
        "_filter=_has:Communication:part-of[sender pr true]",
        "_filter=_has:Communication:part-of[sender pr false]",
      ]) {
        const params = new URLSearchParams(query + "&_sort=_id");
        const on = plan("Task", params, undefined, true, indexes);
        const off = plan("Task", params, undefined, true, { ...indexes, referenceEdges: false, communicationLinks: false });
        expect(await tx.unsafe(on.sql, on.values)).toEqual(await tx.unsafe(off.sql, off.values));
      }
    });

    await verifyIndex(db);
  });

  test("updates, incremental large-body edits and deletes maintain @present accurately", async () => {
    const bigDiv = '<div xmlns="http://www.w3.org/1999/xhtml">preserved ' + "content ".repeat(700) + "</div>";
    const save = (resource: any) =>
      transaction(db, writer, bundle({ request: { method: "PUT", url: "Task/u1" }, resource }));

    // 1. Create with display-only owner and text-only code (>4096 bytes to exercise incremental replaceTerms).
    await save({
      resourceType: "Task",
      id: "u1",
      status: "requested",
      intent: "order",
      owner: { display: "Alice" },
      code: { text: "Draft" },
      text: { status: "generated", div: bigDiv },
    });
    const textStamp = (
      await db`select xmin::text as stamp from indexed_term where key='Task/u1' and code='_text'`
    )[0]?.stamp;
    expect(await ids(publicGrant, "Task?owner:missing=true")).toEqual([]);
    expect(await ids(publicGrant, "Task?owner:missing=false")).toEqual(["u1"]);
    expect(await ids(publicGrant, "Task?involves:missing=false")).toEqual(["u1"]);
    expect(await ids(publicGrant, "Task?code:missing=false")).toEqual(["u1"]);
    expect(await db`select value from indexed_term where key='Task/u1' and code='@present' order by value`).toEqual([
      { value: "code" },
      { value: "involves" },
      { value: "owner" },
    ]);

    // 2. Remove text-only code while keeping display-only owner -> drops @present(code) and preserves untouched _text xmin via incremental replaceTerms.
    await save({
      resourceType: "Task",
      id: "u1",
      status: "requested",
      intent: "order",
      owner: { display: "Alice" },
      text: { status: "generated", div: bigDiv },
    });
    expect(await db`select value from indexed_term where key='Task/u1' and code='@present' order by value`).toEqual([
      { value: "involves" },
      { value: "owner" },
    ]);
    expect(await ids(publicGrant, "Task?code:missing=true")).toEqual(["u1"]);
    expect(await ids(publicGrant, "Task?code:missing=false")).toEqual([]);
    expect(await ids(publicGrant, "Task?owner:missing=false")).toEqual(["u1"]);
    expect(
      (await db`select xmin::text as stamp from indexed_term where key='Task/u1' and code='_text'`)[0]?.stamp
    ).toBe(textStamp);

    // 3. Edit owner to a real reference and restore text-only code -> drops @present for owner/involves and restores @present(code).
    await seed(db, [{ scope: "public", resource: { resourceType: "Practitioner", id: "p1" } }]);
    await save({
      resourceType: "Task",
      id: "u1",
      status: "requested",
      intent: "order",
      owner: { reference: "Practitioner/p1", display: "Alice" },
      code: { text: "Draft" },
      text: { status: "generated", div: bigDiv },
    });
    expect(await db`select value from indexed_term where key='Task/u1' and code='@present' order by value`).toEqual([
      { value: "code" },
    ]);
    expect(await ids(publicGrant, "Task?owner=Practitioner/p1")).toEqual(["u1"]);
    expect(await ids(publicGrant, "Task?owner:missing=false")).toEqual(["u1"]);
    expect(await ids(publicGrant, "Task?involves:missing=false")).toEqual(["u1"]);
    expect(await ids(publicGrant, "Task?code:missing=false")).toEqual(["u1"]);

    // 4. Revert owner back to display-only and remove code completely.
    await save({
      resourceType: "Task",
      id: "u1",
      status: "requested",
      intent: "order",
      owner: { display: "Bob" },
      text: { status: "generated", div: bigDiv },
    });
    expect(await db`select value from indexed_term where key='Task/u1' and code='@present' order by value`).toEqual([
      { value: "involves" },
      { value: "owner" },
    ]);
    expect(await ids(publicGrant, "Task?owner=Practitioner/p1")).toEqual([]);
    expect(await ids(publicGrant, "Task?owner:missing=false")).toEqual(["u1"]);
    expect(await ids(publicGrant, "Task?code:missing=true")).toEqual(["u1"]);
    expect(await ids(publicGrant, "Task?code:missing=false")).toEqual([]);

    // 5. DELETE removes all terms including @present.
    await transaction(db, writer, bundle({ request: { method: "DELETE", url: "Task/u1" } }));
    expect(await db`select * from indexed_term where key='Task/u1'`).toEqual([]);
    expect(await ids(publicGrant, "Task?owner:missing=false")).toEqual([]);
    expect(await ids(publicGrant, "Task?owner:missing=true")).toEqual([]);
    await verifyIndex(db);
  });

  test("older generation 5 DBs refuse reads/writes until upgradePresence or rebuildGeneration completes", async () => {
    await seed(db, [
      { scope: "public", resource: { resourceType: "Basic", id: "b-text", code: { text: "Only text" }, subject: { display: "Alice" } } },
      { scope: "public", resource: { resourceType: "Basic", id: "b-ident", code: { coding: [{ code: "c1" }] }, subject: { identifier: { value: "I-1" } } } },
      { scope: "public", resource: { resourceType: "Task", id: "t-bs", status: "requested", intent: "order", businessStatus: { text: "Waiting" } } },
      { scope: "ops", resource: { resourceType: "Task", id: "t-sec", status: "requested", intent: "order", code: { text: "Hidden" } } },
    ]);
    // Create a retained previous slot so we verify both active and previous slots upgrade cleanly.
    await rebuildGeneration(db);
    await transaction(db, writer, bundle({
      request: { method: "PUT", url: "Basic/b-text" },
      resource: { resourceType: "Basic", id: "b-text", code: { text: "Updated text" }, subject: { display: "Alice 2" } },
    }));

    // Simulate an older generation 5 database (no @present or @system rows, definition = prePresenceGeneration).
    await db`delete from indexed_term where code in ('@present','@system') or code like '@ref-id:%' or code like '@text:%' or code like '@id-type:%'`;
    await db`update index_build set definition=${prePresenceGeneration}`;
    const [beforeStamp] = await db`select stamp from index_state`;

    // Reads, writes and verifyIndex must fail with 503 generation mismatch rather than returning silently wrong results.
    await expect(engine.search(publicGrant, "Basic?code:missing=true")).rejects.toMatchObject({ status: 503 });
    await expect(
      transaction(db, writer, bundle({ request: { method: "PUT", url: "Basic/b-new" }, resource: { resourceType: "Basic", id: "b-new", code: { text: "x" } } }))
    ).rejects.toMatchObject({ status: 503 });
    await expect(verifyIndex(db)).rejects.toThrow("generation mismatch");

    // Preserve the original SQL error and leave every slot safe for a retry.
    await db`alter table indexed_term add constraint simulate_failure check (code <> '@present')`;
    await expect(upgradePresence(db)).rejects.toMatchObject({ errno: "23514" });
    expect(await db`select stamp from index_state`).toEqual([beforeStamp]);
    expect(await db`select slot from index_build where definition <> ${prePresenceGeneration}`).toEqual([]);
    expect(await db`select key from indexed_term where code='@present'`).toEqual([]);
    await db`alter table indexed_term drop constraint simulate_failure`;

    // Path A: In-place backfill via upgradePresence(db) upgrades both active and previous slots cleanly.
    const added = await upgradePresence(db);
    expect(added).toBe(10); // 5 exceptions x 2 retained slots
    expect(await upgradePresence(db)).toBe(0); // idempotent
    const [afterStamp] = await db`select stamp from index_state`;
    expect(afterStamp.stamp).not.toBe(beforeStamp.stamp);
    const defs = await db`select distinct definition from index_build`;
    expect(defs).toEqual([{ definition: generation }]);
    await verifyIndex(db);

    expect(await ids(publicGrant, "Basic?code:missing=true")).toEqual([]);
    expect(await ids(publicGrant, "Basic?subject:missing=true")).toEqual([]);
    expect(await ids(publicGrant, "Task?business-status:missing=true")).toEqual([]);
    expect(await ids(publicGrant, "Task?business-status:missing=false")).toEqual(["t-bs"]);
    expect(await ids(allGrant, "Task?code:missing=false")).toEqual(["t-sec"]);

    // Rollback to previous slot still works and passes verifyIndex because both slots were upgraded.
    await rollbackGeneration(db);
    await verifyIndex(db);
    expect(await ids(publicGrant, "Basic?code:missing=true")).toEqual([]);

    // Path B: Full online rebuildGeneration(db) from a generation 5 DB also upgrades cleanly.
    await db`delete from indexed_term where code in ('@present','@system') or code like '@ref-id:%' or code like '@text:%' or code like '@id-type:%'`;
    await db`update index_build set definition=${prePresenceGeneration}`;
    await expect(engine.search(publicGrant, "Basic?code:missing=true")).rejects.toMatchObject({ status: 503 });
    await rebuildGeneration(db);
    await verifyIndex(db);
    expect(await ids(publicGrant, "Basic?code:missing=true")).toEqual([]);
    expect(await ids(publicGrant, "Basic?subject:missing=true")).toEqual([]);
    expect(await ids(publicGrant, "Task?business-status:missing=false")).toEqual(["t-bs"]);
  });

  test("R4-001 system-only tokens work across ordinary, negated, _filter, chains, listing, counts, sorting, facets, edits and gen-6 upgrade", async () => {
    const task = (id: string, extra: Record<string, any> = {}) => ({
      resourceType: "Task",
      id,
      status: "requested",
      intent: "order",
      ...extra,
    });
    await seed(db, [
      // Minimal A–D Practitioner fixture from R4-001
      { scope: "public", resource: { resourceType: "Practitioner", id: "A", identifier: [{ system: "urn:members" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "B", identifier: [{ system: "urn:members" }, { system: "urn:other", value: "42" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "C", identifier: [{ system: "urn:members", value: "42" }] } },
      { scope: "ops", resource: { resourceType: "Practitioner", id: "D", identifier: [{ system: "urn:members" }] } },
      // Parallel Task fixture covering code, identifier and businessStatus (including task_listing + task_counts + facets + sort)
      {
        scope: "public",
        resource: task("A", {
          code: { coding: [{ system: "urn:members" }] },
          identifier: [{ system: "urn:members" }],
          businessStatus: { coding: [{ system: "urn:members" }] },
        }),
      },
      {
        scope: "public",
        resource: task("B", {
          code: { coding: [{ system: "urn:members" }, { system: "urn:other", code: "42" }] },
          identifier: [{ system: "urn:members" }, { system: "urn:other", value: "42" }],
          businessStatus: { coding: [{ system: "urn:members" }, { system: "urn:other", code: "42" }] },
        }),
      },
      {
        scope: "public",
        resource: task("C", {
          code: { coding: [{ system: "urn:members", code: "42" }] },
          identifier: [{ system: "urn:members", value: "42" }],
          businessStatus: { coding: [{ system: "urn:members", code: "42" }] },
        }),
      },
      {
        scope: "ops",
        resource: task("D", {
          code: { coding: [{ system: "urn:members" }] },
          identifier: [{ system: "urn:members" }],
          businessStatus: { coding: [{ system: "urn:members" }] },
        }),
      },
      {
        scope: "public",
        resource: task("E", {
          code: { coding: [{ system: "urn:other", code: "10" }] },
          identifier: [{ system: "urn:other", value: "10" }],
          businessStatus: { coding: [{ system: "urn:other", code: "10" }] },
        }),
      },
      // Child Tasks pointing at A, B, C, D, E to test forward & reverse taskMembership paths
      { scope: "public", resource: task("child-A", { partOf: [{ reference: "Task/A" }], code: { coding: [{ system: "urn:child-only" }] } }) },
      { scope: "public", resource: task("child-B", { partOf: [{ reference: "Task/B" }] }) },
      { scope: "public", resource: task("child-C", { partOf: [{ reference: "Task/C" }] }) },
      { scope: "ops", resource: task("child-D", { partOf: [{ reference: "Task/D" }], code: { coding: [{ system: "urn:child-only" }] } }) },
      { scope: "public", resource: task("child-E", { partOf: [{ reference: "Task/E" }] }) },
    ]);

    // Multi-valued B emits no @present row, while retaining @system for urn:members.
    expect(await db`select code, value, system from indexed_term where key='Practitioner/B' and code in ('@present','@system')`).toEqual([
      { code: "@system", value: "identifier", system: "urn:members" },
    ]);

    // Minimal A–D Practitioner queries (public reader sees A–C only, never D).
    expect(await ids(publicGrant, "Practitioner?identifier=urn:members|")).toEqual(["A", "B", "C"]);
    expect(await ids(publicGrant, "Practitioner?identifier=urn:members|42")).toEqual(["C"]);
    expect(await ids(publicGrant, "Practitioner?identifier=42")).toEqual(["B", "C"]);
    expect(await ids(publicGrant, "Practitioner?identifier:missing=false")).toEqual(["A", "B", "C"]);
    expect(await ids(publicGrant, "Practitioner?identifier:not=urn:members|")).toEqual([]);
    expect(await ids(allGrant, "Practitioner?identifier=urn:members|")).toEqual(["A", "B", "C", "D"]);

    // Distinguish _filter ne (existential: some unequal item) from not(eq) (universal).
    expect(await ids(publicGrant, "Practitioner?_filter=identifier eq urn:members|")).toEqual(["A", "B", "C"]);
    expect(await ids(publicGrant, "Practitioner?_filter=identifier exact urn:members|")).toEqual(["A", "B", "C"]);
    expect(await ids(publicGrant, "Practitioner?_filter=identifier exact URN:MEMBERS|")).toEqual([]);
    expect(await ids(publicGrant, "Practitioner?_filter=not (identifier eq urn:members|)")).toEqual([]);
    expect(await ids(publicGrant, "Practitioner?_filter=identifier ne urn:members|")).toEqual(["B"]);
    expect(await ids(publicGrant, "Practitioner?_filter=identifier ne urn:members|42")).toEqual(["A", "B"]);
    expect(await ids(publicGrant, "Practitioner?_filter=identifier ne 42")).toEqual(["A", "B"]);

    // Task parity across general (_summary=false), compact task_listing, grouped task_counts, and facets.
    const facet = "&_facet=code,business-status,identifier";
    for (const field of ["code", "identifier", "business-status"]) {
      const hasChildACode = field === "code";
      const checks: [string, string[]][] = [
        [`${field}=urn:members|`, ["A", "B", "C"]],
        [`${field}=urn:members|42`, ["C"]],
        [`${field}=42`, ["B", "C"]],
        [`${field}:missing=false`, hasChildACode ? ["A", "B", "C", "E", "child-A"] : ["A", "B", "C", "E"]],
        [`${field}:not=urn:members|`, ["E", "child-A", "child-B", "child-C", "child-E"]],
        [`_filter=${field} eq urn:members|`, ["A", "B", "C"]],
        [`_filter=not (${field} eq urn:members|)`, ["E", "child-A", "child-B", "child-C", "child-E"]],
        [`_filter=${field} ne urn:members|`, hasChildACode ? ["B", "E", "child-A"] : ["B", "E"]],
        [`_filter=${field} ne urn:members|42`, hasChildACode ? ["A", "B", "E", "child-A"] : ["A", "B", "E"]],
        [`_filter=${field} ne 42`, hasChildACode ? ["A", "B", "E", "child-A"] : ["A", "B", "E"]],
      ];
      for (const [q, expected] of checks) {
        const base = `Task?${q}&_sort=_id`;
        const general = await engine.search(publicGrant, base + "&_summary=false" + facet);
        const compact = await engine.search(publicGrant, base + "&_count=50&_maxresults=50&_total=accurate");
        const count = await engine.search(publicGrant, base + "&_summary=count" + facet);
        expect(general.entry.map((e) => e.resource.id), q).toEqual(expected);
        expect(compact.entry, q).toEqual(general.entry);
        expect(compact.total, q).toBe(expected.length);
        expect(count.total, q).toBe(expected.length);
        expect(count.meta?.extension, q).toEqual(general.meta?.extension);
      }
    }

    // Verify grouped task_counts plan is still used for business-status _filter queries.
    expect(
      plan("Task", new URLSearchParams("_filter=business-status eq urn:members|&_summary=count"), undefined, true).counts
    ).toBeDefined();
    expect(
      plan("Task", new URLSearchParams("_filter=business-status ne urn:members|&_summary=count"), undefined, true).counts
    ).toBeDefined();

    // Sort minimums/maximums on code & identifier ignore system-only tokens (NULLS LAST, not '').
    const ascCode = await engine.search(publicGrant, "Task?code=urn:members|&_sort=code,_id");
    expect(ascCode.entry.map((e) => e.resource.id)).toEqual(["B", "C", "A"]);
    const ascCodeGeneral = await engine.search(publicGrant, "Task?code=urn:members|&_sort=code,_id&_summary=false");
    expect(ascCodeGeneral.entry.map((e) => e.resource.id)).toEqual(["B", "C", "A"]);
    const ascId = await engine.search(publicGrant, "Task?identifier=urn:members|&_sort=identifier,_id");
    expect(ascId.entry.map((e) => e.resource.id)).toEqual(["B", "C", "A"]);
    // Facet buckets must never emit empty/null code values; A counts toward the missing bucket for business-status/code.
    const facetRes = await engine.search(publicGrant, "Task?business-status=urn:members|&_summary=count&_facet=business-status,code");
    const bsBuckets = facetRes.meta!.extension!
      .filter((x: any) => x.extension.some((e: any) => e.url === "field" && e.valueCode === "business-status"))
      .map((x: any) => {
        const v = x.extension.find((e: any) => e.url === "value" || e.url === "missing");
        const n = x.extension.find((e: any) => e.url === "count").valueInteger;
        return [v.url === "missing" ? "missing" : `${v.valueCoding.system}|${v.valueCoding.code}`, n];
      });
    expect(bsBuckets).toEqual([
      ["urn:members|42", 1],
      ["urn:other|42", 1],
      ["missing", 1],
    ]);

    // Forward & reverse chains into Task exercise the optimized taskMembership path.
    expect(await ids(publicGrant, "Task?part-of.code=urn:members|")).toEqual(["child-A", "child-B", "child-C"]);
    expect(await ids(publicGrant, "Task?part-of.code:not=urn:members|")).toEqual(["child-E"]);
    expect(await ids(publicGrant, "Task?_filter=part-of.code eq urn:members|")).toEqual(["child-A", "child-B", "child-C"]);
    expect(await ids(publicGrant, "Task?_filter=part-of.code ne urn:members|")).toEqual(["child-B", "child-E"]);
    expect(await ids(publicGrant, "Task?_has:Task:part-of:code=urn:child-only|")).toEqual(["A"]);
    expect(await ids(allGrant, "Task?_has:Task:part-of:code=urn:child-only|")).toEqual(["A", "D"]);
    expect(await ids(allGrant, "Task?part-of.code=urn:members|")).toEqual(["child-A", "child-B", "child-C", "child-D"]);

    // Live updates maintain @system and task_listing.business_status.
    await transaction(
      db,
      writer,
      bundle({
        request: { method: "PUT", url: "Task/A" },
        resource: task("A", {
          code: { coding: [{ system: "urn:updated" }] },
          businessStatus: { coding: [{ system: "urn:updated" }] },
        }),
      })
    );
    expect(await ids(publicGrant, "Task?code=urn:members|")).toEqual(["B", "C"]);
    expect(await ids(publicGrant, "Task?code=urn:updated|")).toEqual(["A"]);
    expect(await ids(publicGrant, "Task?_filter=business-status eq urn:updated|")).toEqual(["A"]);
    expect((await engine.search(publicGrant, "Task?_filter=business-status eq urn:updated|&_summary=count")).total).toBe(1);

    // Generation 6 -> generation 7 upgrade including retained previous build and stale task_listing.business_status.
    await rebuildGeneration(db);
    await db`delete from indexed_term where code='@system'`;
    await db`update task_listing set business_status='{}'::task_coding[] where key='Task/A'`;
    await db`update index_build set definition=${preSystemTokenGeneration}`;
    await expect(engine.search(publicGrant, "Practitioner?identifier=urn:members|")).rejects.toMatchObject({ status: 503 });

    const addedGen7 = await upgradePresence(db);
    expect(addedGen7).toBeGreaterThan(0);
    expect(await upgradePresence(db)).toBe(0);
    await verifyIndex(db);
    expect(await ids(publicGrant, "Practitioner?identifier=urn:members|")).toEqual(["A", "B", "C"]);
    expect(await ids(publicGrant, "Task?_filter=business-status eq urn:updated|")).toEqual(["A"]);
    expect((await engine.search(publicGrant, "Task?_filter=business-status eq urn:updated|&_summary=count")).total).toBe(1);

    // Retained previous build upgraded cleanly too.
    await rollbackGeneration(db);
    await verifyIndex(db);
    expect(await ids(publicGrant, "Practitioner?identifier=urn:members|")).toEqual(["A", "B", "C"]);
  });

  test("legacy backfill reserves modifier ordinals after ordinary system-only codes", async () => {
    await seed(db, [{
      scope: "public",
      resource: {
        resourceType: "PractitionerRole",
        id: "mixed",
        practitioner: { identifier: { system: "urn:p" } },
        code: [{ coding: [{ system: "urn:role" }] }],
      },
    }]);
    const list = () => db`select ordinal,code,system,value from term order by ordinal`;
    const original = await list();
    await db`delete from indexed_term where code='@system'`;
    await db`update index_build set definition=${preSystemTokenGeneration}`;
    await upgradePresence(db);
    await verifyIndex(db);
    expect(await list()).toEqual(original);
    expect(await ids(publicGrant, "PractitionerRole?role=urn:role|")).toEqual(["mixed"]);
    expect(await ids(publicGrant, "PractitionerRole?practitioner:identifier=urn:p|")).toEqual(["mixed"]);
  });
});
