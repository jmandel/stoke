import { test, expect } from "bun:test";
import { SQL } from "bun";
import { Engine, initialize, seed, type Access } from "./store";
import { transaction } from "./commit";
import { rebuildGeneration, rollbackGeneration } from "./generations";
import { verifyIndex } from "./archive";
import { parseResource } from "./wire";
import { EXT } from "../model";
import { preDecimalGeneration, preOutlineGeneration } from "./metadata";
import { upgradeOutlines } from "../../scripts/engine-tree";
import { tree } from "../wiki/engineTree";
import { CS_WIKI } from "../wiki/model";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "outlines follow grants, edits, moves, index upgrades and rollback in the same snapshot",
  async () => {
    const url = new URL(process.env.ENGINE_TEST_DB!);
    const name = "tree_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url.href);
    await admin.unsafe("create database " + name);
    url.pathname = "/" + name;
    const db = new SQL(url.href);
    try {
      await initialize(db);
      const page = (id: string, space: string, title = id, status = "final") => ({
        resourceType: "Composition", id,
        type: { coding: [{ system: CS_WIKI, code: "wiki-page" }] },
        subject: { reference: "Group/" + space },
        title, status, date:"2026-12-14", author:[{reference:"Practitioner/author"}],
      });
      const group = (id: string) => ({resourceType:"Group",id,type:"person",actual:true});
      await seed(db, [
        {scope:"private",resource:parseResource(`{"resourceType":"Task","id":"ranked","status":"requested","intent":"order","extension":[{"url":"${EXT.rank}","valueDecimal":2.00}]}`)},
        {scope:"public",resource:{resourceType:"Practitioner",id:"author"}},
        {scope:"public",resource:group("a")},
        {scope:"private",resource:group("b")},
        {scope:"public",resource:page("visible","a")},
        {scope:"private",resource:page("limited","a")},
        {scope:"private",resource:page("moving","b")},
        {scope:"private",resource:page("draft","b","draft","preliminary")},
      ]);
      const grant = {actor:"test",epoch:"1",scopes:["public","private"]};
      const read = async (space:string, access?:Access) =>
        JSON.parse(await tree(db,space,access)).map((r:any)=>r.title).sort();
      const write = (resource?:any) => transaction(db,{scope:"private",actor:"writer"},{
        resourceType:"Bundle",type:"transaction",entry:[{
          request:{method:resource ? "PUT" : "DELETE",url:"Composition/moving"},
          ...(resource ? {resource} : {}),
        }],
      });
      expect(await read("a")).toEqual(["visible"]);
      expect(await read("a",grant)).toEqual(["limited","visible"]);
      await expect(read("b")).rejects.toMatchObject({status:404});
      await expect(read("b",{...grant,only:["Composition/moving"]})).rejects.toMatchObject({status:404});
      expect(await read("b",{...grant,only:["Group/b"]})).toEqual([]);
      expect(await read("b",grant)).toEqual(["moving"]);

      // Simulate the prior generation and verify the incremental migration
      // against a fresh extraction of every term.
      await db`drop trigger composition_listing_change on index_head`;
      await db`drop function refresh_composition_listing()`;
      await db`drop view composition_terms`;
      await db`drop table composition_listing`;
      await db`delete from indexed_term where code='@outline'`;
      await db`update index_build set definition=${preOutlineGeneration}`;
      await expect(read("a")).rejects.toMatchObject({status:503});
      expect(await upgradeOutlines(db)).toBe(3);
      expect(await upgradeOutlines(db)).toBe(0);
      await verifyIndex(db);
      expect(await read("b",grant)).toEqual(["moving"]);
      await db`update indexed_term set value='2' where code='rank'`;
      await db`update index_build set definition=${preDecimalGeneration}`;
      await expect(read("a")).rejects.toMatchObject({status:503});
      expect(await upgradeOutlines(db)).toBe(0);
      expect((await db`select value from indexed_term where code='rank'`)[0].value).toBe("2.00");
      await verifyIndex(db);
      const engine = new Engine(db, "http://localhost/fhir");
      const preview = async (title: string, access: Access = grant, offset = 0) => {
        const path = "Composition?title:contains=" + encodeURIComponent(title) +
          "&status=amended,final&_sort=-date,_id&_count=1&_offset=" + offset;
        const ids = async (suffix: string) => (await engine.search(access, path + suffix))
          .entry.map((e: any) => e.resource.id);
        const matches = await ids("&_total=none&_maxresults=1");
        expect(matches).toEqual(await ids(""));
        return matches;
      };
      expect(await preview("i")).toEqual(["limited"]);
      expect(await preview("i", grant, 1)).toEqual(["moving"]);
      expect(await preview("i", {...grant, only:["Composition/moving"]})).toEqual(["moving"]);
      expect(await preview("i", {...grant, scopes:["public"]})).toEqual(["visible"]);
      const count = async (literal: string, scopes = grant.scopes) =>
        (await engine.search({...grant, scopes}, "Task?_filter=" + encodeURIComponent("rank eq " + literal))).total;
      expect(await count("2.00")).toBe(1);
      expect(await count("2.00", ["public"])).toBe(0);
      expect(await count("2.0")).toBe(0);
      expect(await count("200e-2")).toBe(1);
      await rebuildGeneration(db);
      expect(await count("2.00")).toBe(1);
      await write(page("moving","a","Moved"));
      expect(await read("b",grant)).toEqual([]);
      expect(await read("a",grant)).toEqual(["Moved","limited","visible"]);
      expect(await read("a")).toEqual(["visible"]);
      expect(await preview("moved")).toEqual(["moving"]);
      expect(await preview("moving")).toEqual([]);
      await rollbackGeneration(db);
      expect(await preview("moved")).toEqual(["moving"]);
      expect(await read("a",grant)).toEqual(["Moved","limited","visible"]);
      await write(page("moving","a","Hidden","preliminary"));
      expect(await read("a",grant)).toEqual(["limited","visible"]);
      await write(page("moving","b","Edited","amended"));
      expect(await read("b",grant)).toEqual(["Edited"]);
      expect(await preview("hidden")).toEqual([]);
      expect(await preview("edited")).toEqual(["moving"]);
      await write();
      expect(await preview("edited")).toEqual([]);
      expect(await read("b",grant)).toEqual([]);
      await verifyIndex(db);
    } finally {
      await db.close();
      await admin.unsafe("drop database " + name);
      await admin.close();
    }
  }
);
