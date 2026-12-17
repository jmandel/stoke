import { describe, expect, test } from "bun:test";
import { COMMUNITY } from "../../model";
import { verifyIndex } from "../archive";
import { capability } from "../capability";
import { generation, preCatalogGeneration, preCommunityGeneration } from "../metadata";
import { base, searchFixture } from "../search/search-fixture";
import { ScopedService } from "../service";
import { scopedCapability } from "../service/definitions";
import { seed } from "../store";
import { rollbackGeneration, upgradeCatalog } from "./index";

describe.skipIf(!process.env.ENGINE_TEST_DB)("R4 catalog upgrade", () => {
  const fixture = searchFixture();
  const reader = { actor: "reader", epoch: "1", scopes: ["public"] };

  test("only publishes verified terms and capabilities together, preserving scopes and the old slot", async () => {
    const { db, engine } = fixture;
    const service = new ScopedService(db, base, "pepper");
    async function metadata(status: 200 | 503) {
      const request = new Request(base + "/metadata");
      const raw = await engine.handle(request, reader);
      const scoped = await service.handle(request);
      expect(raw.status).toBe(status);
      expect(scoped.status).toBe(status);
      if (status === 200) {
        expect(await raw.json()).toEqual(capability());
        expect(await scoped.json()).toEqual(scopedCapability());
      } else {
        for (const response of [raw, scoped]) {
          expect(response.headers.get("retry-after")).toBeTruthy();
          expect(await response.json()).toMatchObject({ resourceType: "OperationOutcome" });
        }
      }
    }
    const state = async () => (await db`select active,previous,stamp,building,definition
      from index_state join index_build on slot=active`)[0];
    const task = (id: string) => ({
      resourceType: "Task", id, status: "requested", intent: "order",
      executionPeriod: { start: "2026-09-13", end: "2026-09-18" },
    });
    await seed(db, [
      { scope: "public", resource: task("visible") },
      { scope: "staff", resource: task("private") },
      { scope: "public", resource: { resourceType: "Patient", id: "patient" } },
    ]);
    await db`update index_build set definition='unknown'`;
    await expect(upgradeCatalog(db)).rejects.toThrow("Unexpected source index generation");
    await db`delete from indexed_term where code='period'`;
    await db`update index_build set definition=${preCatalogGeneration}`;
    const before = await state();
    await metadata(503);
    await expect(upgradeCatalog(db, { onBatch: () => { throw Error("interrupted"); } }))
      .rejects.toThrow("interrupted");
    expect(await state()).toEqual(before);
    const result = await upgradeCatalog(db, {
      batchSize: 1,
      onBatch: async ({ slot, processed }) => {
        if (processed !== 2) return;
        expect(await state()).toMatchObject({ ...before, building: slot });
        await metadata(503);
        expect((await fixture.req(reader, "GET", "Task", "period=2026")).status).toBe(503);
      },
    });
    expect(result).toMatchObject({ generation, heads: 3 });
    const after = await state();
    expect(after.stamp).not.toBe(before.stamp);
    expect(after).toMatchObject({ previous: before.active, building: null, definition: generation });
    expect(await db`select key from indexed_term where slot=${before.active} and code='period'`).toHaveLength(0);
    await metadata(200);
    await verifyIndex(db);
    const staff = { ...reader, scopes: ["public", "staff"] };
    for (const method of ["GET", "POST"] as const) {
      const query = "period=2026&_sort=_id";
      expect(await fixture.matchIds(reader, "Task", query, method)).toEqual(["visible"]);
      expect(await fixture.matchIds(staff, "Task", query, method)).toEqual(["private", "visible"]);
      expect(await fixture.matchIds({ ...staff, only: [] }, "Task", query, method)).toEqual(["visible"]);
      expect(await fixture.matchIds(reader, "Patient", "_id=patient", method)).toEqual(["patient"]);
    }
    await expect(rollbackGeneration(db)).rejects.toThrow("incompatible");
    expect(await upgradeCatalog(db)).toBeNull();
    expect(await state()).toEqual(after);
  }, 30000);
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("Community catalog upgrade", () => {
  const fixture = searchFixture();
  test("generation 14 to 15 indexes explicit references and checks both sides of traversal", async () => {
    const { db } = fixture;
    const staff = { actor: "reader", epoch: "1", scopes: ["public", "staff"] };
    const references = [
      ["Task", "responsible-unit", COMMUNITY.responsibleUnit, "Organization/unit"],
      ["Group", "home-unit", COMMUNITY.homeUnit, "Organization/unit"],
      ["Basic", "related-space", COMMUNITY.relatedSpace, "Group/home"],
    ] as const;
    const source = {
      Task: { id: "issue", status: "requested", intent: "order" },
      Group: { id: "home", actual: true, type: "practitioner" },
      Basic: { id: "link", code: { text: "Related space" }, subject: { reference: "Task/issue" } },
    };
    await seed(db, [
      { scope: "staff", resource: { resourceType: "Organization", id: "unit", name: "Confidential" } },
      ...references.map(([kind, , url, reference]) => ({
        scope: "staff",
        resource: { resourceType: kind, ...source[kind], extension: [{ url, valueReference: { reference } }] },
      })),
    ]);
    await db`delete from indexed_term where code in ('responsible-unit','home-unit','related-space')`;
    await db`update index_build set definition=${preCommunityGeneration}`;
    expect((await fixture.req(staff, "GET", "Task", "responsible-unit=Organization/unit")).status).toBe(503);
    expect(await upgradeCatalog(db, { batchSize: 1 })).toMatchObject({ generation, heads: 4 });
    await verifyIndex(db);
    expect(await upgradeCatalog(db)).toBeNull();
    for (const [kind, code, , reference] of references) {
      const [target, id] = reference.split("/");
      const sourceId = source[kind].id;
      const query = code + "=" + reference;
      const chain = code + ":" + target + "._id=" + id;
      const sourceOnly = { ...staff, only: [kind + "/" + sourceId] };
      const targetOnly = { ...staff, only: [reference] };
      for (const method of ["GET", "POST"] as const) {
        // A literal reference is part of the visible source. Traversal requires target access too.
        expect(await fixture.matchIds(sourceOnly, kind, query, method)).toEqual([sourceId]);
        expect(await fixture.matchIds(targetOnly, kind, query, method)).toEqual([]);
        expect(await fixture.matchIds(sourceOnly, kind, chain, method)).toEqual([]);
        expect(await fixture.matchIds(staff, kind, chain, method)).toEqual([sourceId]);
        const reverse = "_has:" + kind + ":" + code + ":_id=" + sourceId;
        expect(await fixture.matchIds(targetOnly, target, reverse, method)).toEqual([]);
        expect(await fixture.matchIds(staff, target, reverse, method)).toEqual([id]);
        const include = query + "&_include=" + kind + ":" + code;
        for (const [access, expected] of [[sourceOnly, [sourceId]], [staff, [sourceId, id]]] as const) {
          const { status, body } = await fixture.req(access, method, kind, include);
          expect(status).toBe(200);
          expect(body.total).toBe(1);
          expect(body.entry.map((e: any) => e.resource.id)).toEqual(expected);
        }
      }
    }
  }, 30000);
});
