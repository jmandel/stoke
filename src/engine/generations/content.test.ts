import { describe, test, expect } from "bun:test";
import { searchFixture, idsOf } from "../search/search-fixture";
import { transaction } from "../commit";
import { seed, type Access } from "../store";
import { verifyIndex } from "../archive";
import { preContentGeneration } from "../metadata";
import { upgradeContent } from "./content";
import { COMMUNITY, NS } from "../../model";

describe.skipIf(!process.env.ENGINE_TEST_DB)("Communication content", () => {
  const fixture = searchFixture();
  const reader = { actor: "reader", epoch: "1", scopes: ["public"] };
  const staff = { ...reader, scopes: ["public", "staff"] };
  const comment = (id: string, text: string) => ({
    resourceType: "Communication", id, status: "completed",
    partOf: [{ reference: "Task/t" }],
    note: [{ text }],
    extension: [{ url: NS + "/StructureDefinition/calendar-private", valueString: "sealedtoken" }],
    text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml" id="markupattr">Rendered words</div>' },
    payload: [{ contentString: "ballot" }, { contentString: "quorum" },
      { contentAttachment: { title: "Agenda", contentType: "text/plain", data: "YXR0YWNo" } }],
    _status: { extension: [{ url: "urn:fixture", valueString: "companion" }] },
  });
  const read = async (q: Record<string, string>, access: Access = reader, kind = "Communication") =>
    idsOf(await fixture.engine.search(access, kind + "?" + new URLSearchParams({ ...q, _sort: "_id" })));
  const find = (text: string) => read({ _content: text });

  test("generation 12 upgrade, field boundaries, visible children and live updates", async () => {
    const { db } = fixture;
    await seed(db, [
      { scope: "public", resource: { resourceType: "Task", id: "t", status: "requested", intent: "order",
        executionPeriod: { start: "2026-09-13", end: "2026-09-18" } } },
      { scope: "public", resource: { resourceType: "Group", id: "home", actual: true, type: "practitioner",
        extension: [{ url: COMMUNITY.homeUnit, valueReference: { reference: "Organization/oo" } }] } },
      { scope: "public", resource: { resourceType: "ValueSet", id: "one", status: "active", url: "urn:test:set" } },
      { scope: "staff", resource: { resourceType: "CodeSystem", id: "two", status: "active",
        content: "complete", url: "urn:test:system" } },
      { scope: "public", resource: comment("visible", "publicnote") },
      { scope: "staff", resource: comment("restricted", "privatenote") },
    ]);
    await db`delete from indexed_term where code in ('@whole','period','home-unit')`;
    await db`delete from indexed_term where code='@canonical'`;
    await db`update index_build set definition=${preContentGeneration}`;
    await db`drop function public.content_keys(text,boolean)`;
    await expect(find("completed")).rejects.toThrow("generation mismatch");
    await expect(db.begin(async tx => {
      expect(await upgradeContent(tx)).toBe(2);
      throw Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await db`select key from indexed_term where code='@whole'`).toHaveLength(0);
    expect(await db.begin(upgradeContent)).toBe(2);
    expect(await db.begin(upgradeContent)).toBe(0);
    expect(await read({ period: "2026" }, reader, "Task")).toEqual(["t"]);
    expect(await read({ "home-unit": "Organization/oo" }, reader, "Group")).toEqual(["home"]);
    expect(await db`select key from term where code='@canonical'`).toHaveLength(2);
    await verifyIndex(db);
    expect(await find("completed publicnote agenda quorum ballot companion rendered")).toEqual(["visible"]);
    expect(await find('"ballot quorum"')).toEqual([]);
    expect(await find('"rendered words"')).toEqual(["visible"]);
    for (const word of ["sealedtoken", "markupattr", "YXR0YWNo", "privatenote", "contentAttachment"])
      expect(await find(word)).toEqual([]);
    expect(await read({ "payload-text": "agenda" })).toEqual([]);
    expect(await read({ _filter: '_content co "licnot"' })).toEqual(["visible"]);
    expect(await read({ _filter: '_content co "ballot quorum"' })).toEqual([]);
    const q = { _filter: '_has:Communication:part-of[_content match "privatenote ballot"]' };
    expect(await read(q, reader, "Task")).toEqual([]);
    expect(await read(q, { ...staff, only: [] }, "Task")).toEqual([]);
    expect(await read(q, { ...staff, only: ["Communication/restricted"] }, "Task")).toEqual(["t"]);
    const write = (method: string, resource?: any) => transaction(db, { actor: "writer", scope: "public" }, {
      resourceType: "Bundle", type: "transaction",
      entry: [{ request: { method, url: "Communication/visible" }, resource }],
    });
    await write("PUT", comment("visible", "newnote"));
    expect(await find("publicnote")).toEqual([]);
    expect(await find("newnote")).toEqual(["visible"]);
    await write("DELETE");
    expect(await find("newnote")).toEqual([]);
    await verifyIndex(db);
  });
});

describe.skipIf(!process.env.ENGINE_TEST_DB)("Date order for broad searches", () => {
  const fixture = searchFixture();
  test("the same page straddles tied and missing dates with both date lookup strategies", async () => {
    await seed(fixture.db, Array.from({ length: 4100 }, (_, i) => ({
      scope: i === 4099 ? "staff" : "public",
      resource: {
        resourceType: "Communication", id: "item-" + String(i).padStart(4, "0"), status: "completed",
        ...(i < 4097 ? { sent: "2026-01-01T00:00:00Z" } : {}),
        payload: [{contentString: i < 3 ? "quorum" : "quorum ballot"}],
      },
    })));
    for (const [word, offset] of [["quorum", "4096"], ["ballot", "4093"]]) {
      const params = new URLSearchParams({
        _content: word, _sort: "-sent,_id", _total: "none", _count: "4", _maxresults: "4", _offset: offset,
      });
      for (const [only, expected] of [
        [[], ["item-4096", "item-4097", "item-4098"]],
        [["Communication/item-4099"], ["item-4096", "item-4097", "item-4098", "item-4099"]],
      ]) {
        const page = await fixture.engine.search({ actor: "staff", epoch: "1", scopes: ["public", "staff"], only },
          "Communication?" + params);
        expect(idsOf(page)).toEqual(expected);
      }
    }
  }, 30000);
});
