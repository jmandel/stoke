import { describe, expect, test } from "bun:test";
import { checkStoredReferences, transaction } from "./commit";
import { searchFixture } from "./search/search-fixture";
import { scopedRead, seed } from "./store";
import { EXT } from "../model";

describe.skipIf(!process.env.ENGINE_TEST_DB)("comment fixture integrity", () => {
  const fixture = searchFixture();
  const reader = { actor: "anonymous", epoch: "public", scopes: ["public"] };
  const person = "Practitioner/reader";
  const task = (id: string, group: string) => ({
    resourceType: "Task",
    id,
    status: "draft",
    intent: "order",
    extension: [{ url: EXT.issueSpace, valueReference: { reference: group } }],
  });
  const group = (id: string) => ({ resourceType: "Group", type: "practitioner", actual: true, id });
  const actor = { reference: person };
  const writer = { actor: person, scope: "public" };

  test("a hidden or missing space blocks the deck and the entire write without naming the target", async () => {
    const { db } = fixture;
    const good = task("one", "Group/open");
    const bad = task("two", "Group/hidden");
    const pinned = task("three", "Group/open/_history/2");
    await seed(db, [
      { scope: "private", resource: group("hidden") },
      ...[group("open"), good, bad, pinned, { resourceType: "Practitioner", id: "reader" }].map(
        (resource) => ({ scope: "public", resource })
      ),
    ]);
    const check = (...keys: string[]) =>
      scopedRead(db, reader, (tx) => checkStoredReferences(tx, keys, "public"));
    const failure = { status: 422, message: "Missing or unavailable reference" };
    await check("Task/one", person);
    await expect(check("Task/one", "Task/two", person)).rejects.toMatchObject(failure);
    await expect(check("Task/three")).rejects.toMatchObject(failure);
    await expect(check("Practitioner/missing")).rejects.toMatchObject({ status: 422 });
    const post = (parent: typeof good) => {
      const key = "Task/" + parent.id;
      return transaction(db, writer, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "POST", url: "Communication" },
            resource: {
              resourceType: "Communication",
              status: "completed",
              sender: actor,
              partOf: [{ reference: key }],
              payload: [{ contentString: "review" }],
            },
          },
          {
            request: { method: "PUT", url: key, ifMatch: 'W/"1"' },
            resource: {
              ...parent,
              extension: [...parent.extension, { url: EXT.involved, valueReference: actor }],
            },
          },
        ],
      });
    };
    await expect(post(bad)).rejects.toMatchObject(failure);
    expect(await db`select key from resource where kind='Communication'`).toHaveLength(0);
    expect((await db`select current_version from resource where key='Task/two'`)[0].current_version).toBe(
      1
    );
    await post(good);
    expect(await db`select key from resource where kind='Communication'`).toHaveLength(1);
    // A pinned target becomes valid at v2 and remains valid after the head advances.
    for (const name of ["second", "third"]) {
      await transaction(db, writer, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [{ request: { method: "PUT", url: "Group/open" }, resource: { ...group("open"), name } }],
      });
      await check("Task/three");
    }
  });
});
