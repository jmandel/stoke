import { startBridge } from "../../scripts/engine-bridge";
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
      },
    );
  test("one resource can repeat a matching identifier, another scope stays separate", async () => {
    const first = await submit([create("one", "one")]);
    const second = await submit([create("one")]);
    expect(second.entry[0].response.status).toBe("200 OK");
    expect(second.entry[0].response.location).toBe(
      first.entry[0].response.location,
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
  test("concurrent equivalent conditions with different encoding share one identity", async () => {
    const a = create("concurrent");
    const b = create("concurrent");
    b.request.ifNoneExist = "identifier=urn%3Afixture%7Cconcurrent";
    const replies = await Promise.all([submit([a]), submit([b])]);
    const results = replies.map((x) => x.entry[0].response);
    expect(results.map((r) => r.status).sort()).toEqual([
      "200 OK",
      "201 Created",
    ]);
    expect(results[0].location).toBe(results[1].location);
    const [row] = await db`select count(*)::int as n from term
      where code='identifier' and system='urn:fixture' and value='concurrent'`;
    expect(row.n).toBe(1);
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
      submit([{ ...create("five"), resource: create("six").resource }]),
    ).rejects.toMatchObject({ status: 412 });
  });
  test("a batch boundary preserves dependencies, entry order, skipped creates and tombstones", async () => {
    await submit([
      put("retire", "old"),
      put("edit", "before"),
      put("stable", "reused"),
    ]);
    const forward = {
      ...put("first", "first"),
      resource: {
        ...put("first", "first").resource,
        extension: [
          {
            url: "urn:depends",
            valueReference: { reference: "Practitioner/final" },
          },
        ],
      },
    };
    const changes = [
      {
        request: {
          method: "DELETE",
          url: "Practitioner/retire",
          ifMatch: 'W/"1"',
        },
      },
      forward,
      create("reused"),
      ...Array.from({ length: 255 }, (_, i) => put("bulk-" + i, "bulk-" + i)),
      put("edit", "after"),
    ];
    // The first 256 writes have been flushed when the dangling reference
    // is checked. A failed Bundle must leave the entire snapshot untouched.
    await expect(submit(changes)).rejects.toMatchObject({ status: 422 });
    const check = async () => {
      const [state] = await db`select
        (select current_version from resource where key='Practitioner/retire') as retired,
        (select body is null from revision where key='Practitioner/retire' and version=2) as tombstone,
        (select value from term where key='Practitioner/edit' and code='identifier') as edited,
        (select count(*)::int from outbox where key like 'Practitioner/bulk-%') as events,
        (select count(*)::int from revision where key='Practitioner/stable') as reused`;
      return state;
    };
    expect(await check()).toEqual({
      retired: 1,
      tombstone: null,
      edited: "before",
      events: 0,
      reused: 1,
    });
    const result = await submit([...changes, put("final", "last")]);
    expect(result.entry.slice(0, 3).map((e: any) => e.response.status)).toEqual(
      ["204 No Content", "201 Created", "200 OK"],
    );
    expect(result.entry.slice(1).map((e: any) => e.resource.id)).toEqual([
      "first",
      "stable",
      ...Array.from({ length: 255 }, (_, i) => "bulk-" + i),
      "edit",
      "final",
    ]);
    expect(await check()).toEqual({
      retired: 2,
      tombstone: true,
      edited: "after",
      events: 255,
      reused: 1,
    });
  });
  test("first sign-in uses a create-only Practitioner write", async () => {
    const { backend } = startBridge(db);
    try {
      const url = backend.url.origin + "/fhir/Practitioner/gh-preview";
      const create = (name: string) => fetch(url, {
        method: "PUT", headers: { "content-type": "application/fhir+json", "if-none-match": "*" },
        body: JSON.stringify({resourceType: "Practitioner", id: "gh-preview", active:true, name:[{text:name}]}),
      });
      expect((await create("Original")).status).toBe(201);
      expect((await create("Changed")).status).toBe(412);
      const saved = await (await fetch(url)).json();
      expect(saved.name[0].text).toBe("Original");
      expect(saved.meta.versionId).toBe("1");
    } finally { backend.stop(true); }
  });
  test("a workspace create race credits only the committed author", async () => {
    await submit([put("a", "actor-a"), put("b", "actor-b")]);
    const { backend } = startBridge(db);
    try {
      const post = async (actor: string, receipt?: string) => {
        const fullUrl = "urn:uuid:" + crypto.randomUUID();
        const target = {
          fullUrl,
          request: {
            method: "POST",
            url: "Task",
            ifNoneExist: "identifier=urn%3Afixture%7Cworkspace",
          },
          resource: {
            resourceType: "Task",
            intent: "order",
            status: "requested",
            identifier: [identifier("workspace")],
          },
        };
        const proof = {
          request: { method: "POST", url: "Provenance" },
          resource: {
            resourceType: "Provenance",
            target: [{ reference: fullUrl }],
            recorded: new Date().toISOString(),
            activity: {
              coding: [
                {
                  system:
                    "http://terminology.hl7.org/CodeSystem/v3-DataOperation",
                  code: "CREATE",
                },
              ],
            },
            agent: [{ who: { reference: "Practitioner/" + actor } }],
          },
        };
        const entry = receipt
          ? [
              {
                request: { method: "POST", url: "Communication" },
                resource: {
                  resourceType: "Communication",
                  status: "completed",
                },
              },
              target,
              proof,
            ]
          : [target, proof];
        const res = await fetch(new URL("/fhir", backend.url), {
          method: "POST",
          headers: {
            "content-type": "application/fhir+json",
            ...(receipt
              ? {
                  "x-stoke-comment-operation": receipt,
                  "x-stoke-comment-digest": "original",
                }
              : {}),
          },
          body: JSON.stringify({
            resourceType: "Bundle",
            type: "transaction",
            entry,
          }),
        });
        return { status: res.status, body: await res.json(), actor };
      };
      const [first, second] = await Promise.all([post("a"), post("b")]);
      const [winner, loser] = [first, second].sort(
        (a, b) => a.status - b.status,
      );
      expect([winner.status, loser.status]).toEqual([200, 409]);
      expect(winner.body.entry[0].response.status).toBe("201 Created");
      expect(loser.body.resourceType).toBe("OperationOutcome");
      const count = async () =>
        (
          await db`select
        (select count(*) from revision) as versions,
        (select count(*) from receipt) as receipts,
        (select count(*) from outbox) as notifications`
        )[0];
      const after = await count();
      expect((await post(loser.actor)).status).toBe(409);
      expect((await post(loser.actor, "extra-conflict")).status).toBe(409);
      expect(await count()).toEqual(after);
      expect(
        await db`select body::jsonb #>> '{target,0,reference}' as target,
        body::jsonb #>> '{agent,0,who,reference}' as actor from revision where key like 'Provenance/%'`,
      ).toEqual([
        {
          target: winner.body.entry[0].response.location,
          actor: "Practitioner/" + winner.actor,
        },
      ]);
    } finally {
      await backend.stop(true);
    }
  });
});
