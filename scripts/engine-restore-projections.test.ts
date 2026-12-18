import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { verifyIndex } from "../src/engine/archive";
import { searchFixture } from "../src/engine/search/search-fixture";
import { seed } from "../src/engine/store";
import { deferCoreForeignKeys, deferProjections } from "./engine-restore-projections";

const date = "2026-12-01T16:30:00.123456Z";
function fixture(id: string) {
  return [
    { resourceType: "Composition", title: "Minutes", type: { text: "notes" }, status: "final", date,
      author: [{reference: "Practitioner/b"}, {reference: "Practitioner/a"}],
      section: [{text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">minutes</div>' }}] },
    { resourceType: "Communication", status: "completed", sent: date, payload: [{contentString: "agenda"}] },
    { resourceType: "Appointment", status: "booked", start: date, end: "2026-12-01T17:30:00Z",
      extension: [{ url: "https://stoke.exe.xyz/fhir/StructureDefinition/calendar-owner", valueString: "1" }],
      participant: [{actor: {reference: "Practitioner/a"}, status: "accepted"}] },
    { resourceType: "Task", status: "requested", intent: "order", description: "review agenda" },
  ].map(r => ({ resource: { ...r, id, meta: { lastUpdated: date } }, scope: id === "before" ? "restricted" : "public" }));
}

async function listings(db: SQL) {
  const result = [];
  for (const name of ["appointment_listing", "composition_listing", "composition_header", "task_listing",
    "text_listing", "task_count_delta"]) {
    const rows = await db`select (to_jsonb(t)-'slot')::text as value from public.${db(name)} t order by 1`;
    expect(rows.length).toBeGreaterThan(0);
    result.push([...rows]);
  }
  return result;
}

describe.skipIf(!process.env.ENGINE_TEST_DB)("deferred search projections on an offline candidate", () => {
  const reference = searchFixture(), trial = searchFixture();
  test("DDL rolls back and normal writes maintain every rebuilt listing", async () => {
    const db = trial.db;
    const indexes = () => db`select indexdef from pg_indexes where schemaname='public' order by 1`;
    const before = [...await indexes()];
    await expect(db.begin(async tx => {
      await deferProjections(tx);
      throw Error("interrupted");
    })).rejects.toThrow("interrupted");
    expect([...await indexes()]).toEqual(before);

    await expect(db.begin(async tx => {
      const validate = await deferCoreForeignKeys(tx);
      await tx`insert into revision(key,scope,version) values ('Task/orphan','public',1)`;
      await validate();
    })).rejects.toThrow(/foreign key constraint/);
    const validate = await db.begin(deferCoreForeignKeys);
    const finish = await db.begin(deferProjections);
    await expect(reference.db.begin(tx => finish(tx))).rejects.toThrow("same generation");
    await expect(reference.db.begin(tx => validate(tx))).rejects.toThrow("same generation");
    for (const destination of [db, reference.db]) {
      await seed(destination, fixture("before"));
      await destination.begin(async tx => {
        await tx`insert into resource(key,kind,scope,current_version,deleted)
          values ('Composition/gone','Composition','restricted',2,true)`;
        await tx`insert into revision(key,version,body)
          values ('Composition/gone',2,null),
            ('Composition/gone',1,'{"resourceType":"Composition","id":"gone","title":"old"}')`;
      });
    }
    expect(await db`select key from composition_header`).toHaveLength(0);
    await db.begin(async tx => {
      await tx`analyze public.resource,public.revision,public.index_head,public.indexed_term`;
      await validate(tx);
      await finish(tx);
    });
    expect([...await indexes()]).toEqual(before);
    expect(await listings(db)).toEqual(await listings(reference.db));
    await expect(db.begin(deferProjections)).rejects.toThrow("Expected empty resource");
    for (const destination of [db, reference.db]) await seed(destination, fixture("after"));
    expect(await listings(db)).toEqual(await listings(reference.db));
    const rows: { author_refs: string[] }[] = await db`select author_refs from composition_listing order by key`;
    expect(rows.map(row => row.author_refs)).toEqual([
      ["author=Practitioner/b", "author=Practitioner/a"],
      ["author=Practitioner/b", "author=Practitioner/a"],
    ]);
    expect((await verifyIndex(db)).heads).toBe(9);
  });
});
