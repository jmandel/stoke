import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { initialize } from "./store";
import { transaction } from "./commit";

const endpoint = process.env.ENGINE_TEST_DB;
const identifier = (value: string) => ({ system: "urn:fixture", value });
function create(value: string, ...also: string[]) {
  return {
    request: {
      method: "POST",
      url: "Practitioner",
      ifNoneExist: "identifier=urn:fixture|" + value,
    },
    resource: {
      resourceType: "Practitioner",
      identifier: [value, ...also].map(identifier),
    },
  };
}
function put(id: string, value: string) {
  return {
    request: { method: "PUT", url: "Practitioner/" + id },
    resource: {
      resourceType: "Practitioner",
      id,
      identifier: [identifier(value)],
    },
  };
}

describe.skipIf(!endpoint)("conditional identities in a transaction", () => {
  let db: SQL;
  beforeAll(async () => {
    const url = new URL(endpoint!);
    const name = "conditional_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url.href);
    try {
      await admin.unsafe("create database " + name);
    } finally {
      await admin.close();
    }
    url.pathname = "/" + name;
    db = new SQL(url.href);
    await initialize(db);
  });
  afterAll(async () => {
    await db?.close();
  });
  const submit = (entry: any[], scope = "public") =>
    transaction(
      db,
      { actor: "fixture", scope },
      {
        resourceType: "Bundle",
        type: "transaction",
        entry,
      }
    );
  test("one resource can repeat a matching identifier, another scope stays separate", async () => {
    const first = await submit([create("one", "one")]);
    const second = await submit([create("one")]);
    expect(second.entry[0].response.status).toBe("200 OK");
    expect(second.entry[0].response.location).toBe(
      first.entry[0].response.location
    );
    const independent = await submit([create("one")], "another");
    expect(independent.entry[0].response.status).toBe("201 Created");
  });
  test("conflicting entries roll back the entire graph and its notifications in either order", async () => {
    const count = async () =>
      (
        await db`select
      (select count(*) from resource) as resources,
      (select count(*) from revision) as revisions,
      (select count(*) from term) as terms,
      (select count(*) from outbox) as notifications`
      )[0];
    const before = await count();
    const a = create("two"),
      b = put("b", "two");
    for (const entries of [
      [a, a],
      [a, b],
      [b, a],
      [create("three", "two"), a],
      [create("one"), put("c", "one")],
    ]) {
      await expect(submit(entries)).rejects.toMatchObject({ status: 412 });
      expect(await count()).toEqual(before);
    }
  });
  test("multiple existing logical matches are ambiguous", async () => {
    await submit([put("d", "four"), put("e", "four")]);
    await expect(submit([create("four")])).rejects.toMatchObject({
      status: 412,
    });
  });
  test("unsupported, ambiguous and mismatched identity conditions cannot silently create", async () => {
    const unindexed = {
      ...create("five"),
      resource: { resourceType: "Patient", identifier: [identifier("five")] },
      request: { ...create("five").request, url: "Patient" },
    };
    await expect(submit([unindexed])).rejects.toMatchObject({ status: 400 });
    await expect(submit([create("five,six")])).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      submit([{ ...create("five"), resource: create("six").resource }])
    ).rejects.toMatchObject({ status: 412 });
  });
});
