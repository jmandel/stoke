import { SQL } from "bun";
import { test, describe, beforeAll, afterAll, expect } from "bun:test";
import { Engine, initialize, seed } from "./store";
import { cases, records, evaluate } from "./oracle";
const url = process.env.ENGINE_TEST_DB;
describe.skipIf(!url)("PostgreSQL isolation", () => {
  let db: SQL, engine: Engine;
  const base = "http://localhost/fhir";
  beforeAll(async () => {
    db = new SQL(url!, { max: 2 });
    await initialize(db);
    await seed(db, records);
    engine = new Engine(db, base);
  });
  afterAll(async () => {
    await db.close();
  });
  for (const c of cases)
    test(c.name, async () => {
      const access = {
        actor: c.name,
        epoch: "1",
        scopes: c.scopes,
        only: c.only,
      };
      let path: string | undefined = c.path;
      const matches: string[] = [],
        included = new Set<string>();
      while (path) {
        const b = await engine.search(access, path);
        expect(b.total).toBe(c.expected.length);
        for (const e of b.entry) {
          const id = e.resource.resourceType + "/" + e.resource.id;
          if (e.search.mode === "match") matches.push(id);
          else included.add(id);
        }
        path = b.link.find((l) => l.relation === "next")?.url;
        if (matches.length > c.expected.length) throw Error("Repeated page");
      }
      expect(matches).toEqual(c.expected);
      expect(matches).toEqual(evaluate(c));
      expect([...included]).toEqual(c.includes ?? []);
    });
  test("cursor binding and hidden additions over HTTP", async () => {
    const access = { actor: "viewer", epoch: "1", scopes: ["public"] };
    const req = new Request(
      base + "/Task?_sort=-authored-on&_include=Task:owner&_count=1"
    );
    const first: any = await (await engine.handle(req, access)).json();
    const next = new Request(first.link[1].url);
    for (const changed of [{ actor: "other" }, { epoch: "2" }, { scopes: [] }])
      expect(
        (await engine.handle(next, { ...access, ...changed })).status
      ).toBe(410);
    await seed(
      db,
      Array.from({ length: 100 }, (_, i) => ({
        scope: "admin",
        resource: {
          resourceType: "Task",
          id: "new" + i,
          owner: { reference: "Practitioner/drew" },
          intent: "order",
          status: "requested",
          authoredOn: "2027-01-01",
        },
      }))
    );
    const again: any = await (await engine.handle(req, access)).json();
    expect(again.total).toBe(first.total);
    expect(again.entry).toEqual(first.entry);
    expect((await engine.handle(next, access)).status).toBe(200);
  });
});
