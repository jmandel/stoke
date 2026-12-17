import { SQL } from "bun";
import { test, expect } from "bun:test";
import { Engine, initialize, seed, scopedRead } from "../store";
import { transaction } from "../commit";
import { HitScanner } from "./hits";

const dsn = process.env.ENGINE_TEST_DB;
const grant = { actor: "reader", epoch: "1", scopes: ["public"] };
const base = "http://localhost/fhir";
async function fixture(run: (db: SQL, reader: Engine) => Promise<void>) {
  const name = "keyset_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(dsn!);
  const url = new URL(dsn!);
  url.pathname = "/" + name;
  try {
    await admin.unsafe("create database " + name);
    const db = new SQL(url.href, { max: 4 });
    try {
      await initialize(db);
      await run(db, new Engine(db, base));
    } finally {
      await db.close();
    }
  } finally {
    await admin.unsafe("drop database if exists " + name);
    await admin.close();
  }
}
const ids = (p: any) => p.entry.map((e: any) => e.resource.id);
const next = (p: any) => p.link.find((l: any) => l.relation === "next")?.url;
const person = (id: string) => ({
  resourceType: "Practitioner",
  id,
  active: true,
});

test.skipIf(!dsn || !process.env.ENGINE_ID_SCALE)(
  "10 IDs past both snapshot ceilings with stable revision paging",
  async () => {
    await fixture(async (db, reader) => {
      // One fixture crosses both limits. Independently reproduce the row
      // ceiling with compressible IDs and the byte ceiling below a million.
      const type = "Practitioner",
        n = 1_000_001;
      await expect(
        scopedRead(db, grant, (tx) =>
          new HitScanner().scan(
            tx,
            "select 'Practitioner/' || i as key,1 as version from generate_series(1,$1::int)i",
            [String(n)],
          ),
        ),
      ).rejects.toThrow("snapshot budget");
      for (let i = 0; i < n; i += 50000)
        await db.begin(async (tx) => {
          await tx`with new as (
          insert into resource(key,kind,scope,current_version)
          select ${type + "/"} || md5(i::text)||md5((-i)::text),
          ${type},'public',1 from generate_series(${i + 1}::int,${Math.min(i + 50000, n)}::int)i returning key,kind,scope)
          insert into revision(key,version,scope,body)
          select key,1,scope,json_build_object('resourceType',kind,'id',split_part(key,'/',2))::text from new`;
        });
      await db.unsafe("analyze resource; analyze revision").simple();
      const shape = type + "?_sort=_id&_count=10";
      const reference = new HitScanner();
      await expect(
        scopedRead(db, grant, (tx) =>
          reference.scan(
            tx,
            "select key,current_version as version from resource where kind=$1 and not deleted order by key limit 1000000",
            [type],
          ),
        ),
      ).rejects.toThrow("snapshot budget");
      const start = performance.now();
      const page = await reader.search(grant, shape + "&_total=none");
      const firstMs = performance.now() - start;
      expect(page.total).toBeUndefined();
      expect(page.entry).toHaveLength(10);
      const expected = await db<
        { id: string }[]
      >`select split_part(key,'/',2) as id from resource where kind=${type} order by key limit 20`;
      expect(ids(page)).toEqual(expected.slice(0, 10).map((r) => r.id));
      const accurate = await reader.search(grant, shape + "&_total=accurate");
      expect(accurate.total).toBe(n);
      expect(ids(accurate)).toEqual(ids(page));
      await db.begin(async (tx) => {
        const key = type + "/" + expected[10].id;
        await tx`insert into revision(key,version,scope) values (${key},2,'public')`;
        await tx`update resource set current_version=2,deleted=true where key=${key}`;
      });
      const later = performance.now();
      const second = await reader.search(grant, next(page));
      const secondMs = performance.now() - later;
      expect(ids(second)).toEqual(expected.slice(10).map((r) => r.id));
      expect(second.total).toBeUndefined();
      expect((await reader.search(grant, next(accurate))).total).toBe(n);
      expect((await reader.search(grant, type + "?_summary=count")).total).toBe(
        n - 1,
      );
      console.log({ n, firstMs, secondMs });
    });
  },
  480000,
);

test.skipIf(!dsn)(
  "type scans replay the original visible keys and versions after concurrent writes",
  async () => {
    await fixture(async (db, reader) => {
      await seed(
        db,
        ["a", "b", "c", "cc", "d", "e", "f", "gone"].map((id) => ({
          scope: id === "cc" ? "ops" : "public",
          resource: person(id),
        })),
      );
      const write = (entry: any[]) =>
        transaction(
          db,
          { actor: "editor", scope: "public" },
          { resourceType: "Bundle", type: "transaction", entry },
        );
      const drop = (id: string) => ({
        request: { method: "DELETE", url: "Practitioner/" + id },
      });
      await write([drop("gone")]);
      const descending = await reader.search(
        grant,
        "Practitioner?_sort=-_id&_offset=1&_count=2&_total=accurate",
      );
      expect(ids(descending)).toEqual(["e", "d"]);
      expect(descending.total).toBe(6);
      const delegated = {
        ...grant,
        scopes: ["public", "ops"],
        only: ["Practitioner/cc"],
      };
      const privatePage = await reader.search(
        delegated,
        "Practitioner?_count=3",
      );
      const page = await db.begin(async (tx) => {
        // This uncommitted row has a transaction ID below page one's upper bound.
        await tx`insert into resource(key,kind,scope,current_version) values ('Practitioner/bb','Practitioner','public',1)`;
        await tx`insert into revision(key,version,scope,body) values ('Practitioner/bb',1,'public',${JSON.stringify(person("bb"))})`;
        return reader.search(
          grant,
          "Practitioner?_sort=_id&_count=2&_elements=id,active&_total=none",
        );
      });
      expect(ids(page)).toEqual(["a", "b"]);
      expect(page.total).toBeUndefined();
      await write([
        {
          request: { method: "PUT", url: "Practitioner/c", ifMatch: 'W/"1"' },
          resource: { ...person("c"), active: false },
        },
        drop("d"),
        {
          request: { method: "PUT", url: "Practitioner/bc" },
          resource: person("bc"),
        },
      ]);
      const second = await reader.search(grant, next(page));
      expect(ids(second)).toEqual(["c", "d"]);
      expect(second.entry.map((e) => e.resource.active)).toEqual([true, true]);
      expect((await reader.search(grant, next(page))).entry).toEqual(
        second.entry,
      );
      const third = await reader.search(grant, next(second));
      expect(ids(third)).toEqual(["e", "f"]);
      expect(next(third)).toBeUndefined();
      const reverse = await reader.search(grant, next(descending));
      expect(ids(reverse)).toEqual(["c", "b"]);
      expect(reverse.total).toBe(6);
      expect(ids(await reader.search(grant, next(reverse)))).toEqual(["a"]);
      expect(ids(await reader.search(delegated, next(privatePage)))).toEqual([
        "cc",
        "d",
        "e",
      ]);
      for (const changed of [grant, { ...delegated, epoch: "2" }]) {
        const result = await reader.handle(
          new Request(next(privatePage)),
          changed,
        );
        expect(result.status).toBe(410);
      }
      const fresh = await reader.search(grant, "Practitioner?_count=20");
      expect(ids(fresh)).toEqual(["a", "b", "bb", "bc", "c", "e", "f"]);
      expect(
        (await reader.search(grant, "Practitioner?_offset=100")).total,
      ).toBe(7);
      // Filtered membership and non-ID sort ties still require a pinned result set.
      const other = await reader.search(
        grant,
        "Practitioner?active=true&_sort=active,_id&_count=2",
      );
      expect(ids(other)).toEqual(["a", "b"]);
      await write([drop("e")]);
      expect(ids(await reader.search(grant, next(other)))).toEqual(["bc", "e"]);
    });
  },
);

test.skipIf(!dsn)(
  "logical ID presence respects the root and every hop's visibility",
  async () => {
    await fixture(async (db, reader) => {
      await seed(db, [
        { scope: "public", resource: person("visible") },
        { scope: "ops", resource: person("secret") },
        ...["visible", "secret", "absent"].map((id) => ({
          scope: "public",
          resource: {
            resourceType: "Task",
            id,
            status: "requested",
            intent: "order",
            owner: { reference: "Practitioner/" + id },
          },
        })),
      ]);
      for (const filter of [
        "_id:missing=false",
        "_filter=_id pr true",
        "_filter=not (_id pr false)",
      ]) {
        expect(
          ids(await reader.search(grant, "Practitioner?" + filter)),
        ).toEqual(["visible"]);
        expect(
          ids(
            await reader.search(
              grant,
              "Practitioner?" + filter + "&_summary=false",
            ),
          ),
        ).toEqual(["visible"]);
      }
      for (const filter of ["_id:missing=true", "_filter=_id pr false"]) {
        expect(
          (
            await reader.search(
              grant,
              "Practitioner?" + filter + "&_summary=count",
            )
          ).total,
        ).toBe(0);
      }
      for (const filter of [
        "owner:Practitioner._id:missing=false",
        "_filter=owner:Practitioner._id pr true",
      ]) {
        expect(ids(await reader.search(grant, "Task?" + filter))).toEqual([
          "visible",
        ]);
      }
      await expect(
        reader.search(grant, "Practitioner?_id:missing=maybe"),
      ).rejects.toThrow();
    });
  },
);

test.skipIf(!dsn)(
  "ID windows stay inside a type across prefixes, directions and offsets",
  async () => {
    await fixture(async (db, reader) => {
      const ordered = ["-a", ".x", "0", "A", "a", "z"];
      await seed(db, [
        ...ordered.map((id) => ({ scope: "public", resource: person(id) })),
        { scope: "ops", resource: person("1") },
        ...["Person", "PractitionerRole"].map((resourceType) => ({
          scope: "public",
          resource: { resourceType, id: "foreign" },
        })),
      ]);
      for (const desc of [false, true]) {
        const expected = desc ? [...ordered].reverse() : ordered;
        const shape =
          "Practitioner?_sort=" + (desc ? "-" : "") + "_id&_count=2&_offset=1";
        for (const tail of [
          "",
          "&_maxresults=2&_total=none",
          "&_maxresults=2&_total=accurate",
          "&active=true&_maxresults=2&_total=accurate",
        ]) {
          const page = await reader.search(grant, shape + tail);
          expect(ids(page)).toEqual(expected.slice(1, 3));
          expect(page.total).toBe(tail.includes("none") ? undefined : 6);
          if (tail) expect(next(page)).toBeUndefined();
          else
            expect(ids(await reader.search(grant, next(page)))).toEqual(
              expected.slice(3, 5),
            );
        }
      }
    });
  },
);
