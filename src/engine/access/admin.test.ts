import { restrictedResult } from "../../spaceAdmin";
import { rosterFor } from "../../wiki/membership";
import { instanceAddress } from "../wire/address";
import { SQL } from "bun";
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { initialize, scopedRead, seed } from "../store";
import { checkStoredReferences, transaction } from "../commit";
import { ScopedService } from "../service";
import { checkSpaceHistory } from "./space-history";
import { spaceAdministration } from "./admin";
import { spaceToGroup } from "../../model";

const url = process.env.ENGINE_TEST_DB;
describe.skipIf(!url)("Space administration", () => {
  let db: SQL, reader: ScopedService;
  const root = "http://localhost";
  const groups = (id: string, who: string, scope = "authority") => ({
    scope,
    resource: {
      resourceType: "Group",
      id,
      actual: true,
      type: "practitioner",
      active: true,
      member: [{ entity: { reference: "Practitioner/" + who } }],
    },
  });
  beforeAll(async () => {
    const dsn = new URL(url!);
    const name = "admin_" + crypto.randomUUID().replaceAll("-", "");
    const conn = new SQL(url!);
    try {
      await conn.unsafe("create database " + name);
    } finally {
      await conn.close();
    }
    dsn.pathname = "/" + name;
    db = new SQL(dsn.href);
    await initialize(db);
    await seed(db, [
      ...["u-you", "sam", "operator", "manager", "member", "reader", "stranger"].map((id) => ({
        scope: "public",
        resource: { resourceType: "Practitioner", id },
      })),
      {
        scope: "authority",
        resource: rosterFor("cf-fhir", [{ person: "reader", role: "cochair", start: "2020-01-01" }]),
      },
      groups("verified-hl7-members", "member"),
      groups("stoke-space-admins", "operator"),
      groups("committee", "member"),
      groups("unverified", "stranger", "public"),
      {
        scope: "public",
        resource: spaceToGroup({
          id: "cf-fhir",
          name: "FHIR",
          key: "FHIR",
          members: ["sam"],
          trackers: [],
          description: "",
          color: "#aaa",
        }),
      },
    ]);
    reader = new ScopedService(db, root + "/fhir", "fixture");
  });
  afterAll(async () => db.close());
  function call(
    who: string,
    method = "GET",
    input?: any,
    version?: number,
    mixed = true,
    group = false
  ) {
    return spaceAdministration(
      db,
      mixed,
      root + "/fhir/"
    )(
      new Request(root + "/api/admin/spaces" + (group ? "?group" : ""), {
        method,
        headers: {
          "content-type": "application/json",
          ...(version ? { "if-match": 'W/"' + version + '"' } : {}),
        },
        body: input && JSON.stringify(input),
      }),
      who
    );
  }
  const status = async (who: string, path: string) =>
    (await reader.handle(new Request(root + "/fhir/" + path), who ? "Practitioner/" + who : undefined))
      .status;
  const policy = {
    managers: ["manager"],
    people: ["reader"],
    groups: ["committee"],
    chairs: [],
    members: false,
    signedIn: false,
  };
  const create = { name: "Planning", key: "PLAN", visibility: "restricted", policy };
  test("trusted administrators only, no privilege from a demo account ID, public spaces stay readable", async () => {
    expect((await call("u-you")).status).toBe(403);
    expect((await call("u-you", "GET", undefined, undefined, false)).status).toBe(403);
    expect((await call("stranger", "POST", create)).status).toBe(403);
    expect((await call("operator", "POST", create, undefined, false)).status).toBe(409);
    expect((await call("operator", "PUT", { id: "cf-fhir", policy }, 1)).status).toBe(403);
    expect((await call("operator", "POST", { name: "Open", key: "FHIR", visibility: "public" })).status).toBe(
      409
    );
    expect(await status("", "Group/cf-fhir")).toBe(200);
    const response = await call(
      "operator",
      "POST",
      { name: "Open", key: "OPEN", visibility: "public" },
      undefined,
      false
    );
    expect(response.status).toBe(201);
    expect(await status("", "Group/" + (await response.json()).id)).toBe(200);
  });
  test("bad grants roll back the root and never trust a public group", async () => {
    expect((await (await call("operator")).json()).groups.map((g: any) => g.id)).toEqual(["committee"]);
    for (const id of ["unverified", "stoke-space-admins", "verified-hl7-members", "roster-cf-fhir"]) {
      expect(
        (await call("operator", "POST", { ...create, policy: { ...policy, groups: [id] } })).status
      ).toBe(422);
    }
    expect((await call("operator", "POST", { ...create, scope: "public" })).status).toBe(422);
    expect((await call("operator", "POST", { ...create, policy: { ...policy, managers: [] } })).status).toBe(
      422
    );
    expect(
      (await call("operator", "POST", { ...create, policy: { ...policy, people: ["not-real"] } })).status
    ).toBe(422);
    expect((await db`select key from term where code='identifier' and value='PLAN'`).length).toBe(0);
  });
  test("reader grants and management are distinct, versioned, revocable, and isolated", async () => {
    const res = await call("operator", "POST", create);
    expect(res.status).toBe(201);
    const { id } = await res.json();
    for (const who of ["manager", "reader", "member"]) expect(await status(who, "Group/" + id)).toBe(200);
    for (const who of ["", "operator", "stranger"]) expect(await status(who, "Group/" + id)).toBe(404);
    expect(await status("manager", "Basic/policy-" + id)).toBe(404);
    expect((await call("reader")).status).toBe(403);
    expect((await call("member", "PUT", { id, policy }, 1)).status).toBe(403);
    const admin = await (await call("manager")).json();
    expect(admin.canCreate).toBe(false);
    expect(admin.spaces).toEqual([
      { id, version: 1, key: create.key, name: create.name, policy: { ...policy, version: 1 } },
    ]);
    expect((await call("manager", "POST", { ...create, key: "OTHER" })).status).toBe(403);
    expect((await call("manager", "PUT", { id, policy })).status).toBe(428);
    const edit = { id, policy: { ...policy, people: [], groups: [], managers: ["sam"] } };
    expect((await call("manager", "PUT", edit, 1)).status).toBe(200);
    expect((await call("manager", "PUT", edit, 2)).status).toBe(403);
    expect((await call("sam", "PUT", edit, 1)).status).toBe(412);
    for (const who of ["reader", "manager", "member"]) expect(await status(who, "Group/" + id)).toBe(404);
    expect(await status("sam", "Group/" + id)).toBe(200);
    expect((await call("sam", "PUT", { id, policy: { ...edit.policy, signedIn: true } }, 2)).status).toBe(
      200
    );
    expect(await status("stranger", "Group/" + id)).toBe(200);
    expect(await status("", "Group/" + id)).toBe(404);
    expect((await db`select key from revision where key=${"Basic/policy-" + id}`).length).toBe(3);
  });
  test("trusted work group co-chair terms and verified HL7 memberships grant separate reads", async () => {
    const p = { ...policy, people: [], groups: [], chairs: ["cf-fhir"], members: false };
    const response = await call("operator", "POST", { ...create, key: "CH", policy: p });
    expect(response.status).toBe(201);
    const { id } = await response.json();
    expect(await status("reader", "Group/" + id)).toBe(200);
    expect(await status("member", "Group/" + id)).toBe(404);
    expect(
      (await call("manager", "PUT", { id, policy: { ...p, chairs: [], members: true } }, 1)).status
    ).toBe(200);
    expect(await status("reader", "Group/" + id)).toBe(404);
    expect(await status("member", "Group/" + id)).toBe(200);
  });
  test("concurrent creations reserve each key once", async () => {
    const results = await Promise.all([0, 1].map(() => call("operator", "POST", { ...create, key: "RACE" })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });
  const publicReader = { actor: "anonymous", epoch: "public", scopes: ["public"] };
  const publicWriter = { actor: "Practitioner/sam", scope: "public", base: root + "/fhir" };
  const issue = (id: string, reference: string) => ({
    resourceType: "Task", id, status: "requested", intent: "order",
    extension: [{ url: "https://example.org/context", valueReference: { reference } }],
  });
  test("moving a space cannot strand a public issue with a version-specific link", async () => {
    const { id } = await (await call("operator", "POST", {
      name: "Pinned space", key: "PIN", visibility: "public",
    })).json();
    const root = "Group/" + id;
    const ref = root + "/_history/1";
    await seed(db, [{ scope: "public", resource: issue("pinned", ref) }]);
    const check = () => scopedRead(db, publicReader, tx => checkStoredReferences(tx, ["Task/pinned"], "public"));
    await check();
    const result = await call("operator", "PUT", { id, visibility: "restricted", policy }, 1);
    expect(result.status).toBe(409);
    expect(await status("", ref)).toBe(200);
    await check();
    // Removing the link from the current issue must not orphan its public history.
    await transaction(db, publicWriter, {
      resourceType: "Bundle", type: "transaction",
      entry: [{ request: { method: "PUT", url: "Task/pinned" },
        resource: { resourceType: "Task", id: "pinned", status: "requested", intent: "order" } }],
    });
    expect((await call("operator", "PUT", { id, visibility: "restricted", policy }, 1)).status).toBe(409);
    expect(await status("", ref)).toBe(200);
  });
  test("numeric history addresses must identify an exact engine version", async () => {
    const { id } = await (await call("operator", "POST", {
      name: "Exact history", key: "EXACT", visibility: "public",
    })).json();
    expect(instanceAddress.test("Group/" + id + "/_history/999999999")).toBe(true);
    for (const version of ["0", "01", "1000000000", "2147483648"]) {
      expect(instanceAddress.test("Group/" + id + "/_history/" + version)).toBe(false);
      await expect(transaction(db, publicWriter, {
        resourceType: "Bundle", type: "transaction",
        entry: [{ request: { method: "PUT", url: "Task/invalid-version" },
          resource: issue("invalid-version", "Group/" + id + "/_history/" + version) }],
      })).rejects.toMatchObject({ status: 422 });
    }
    expect((await call("operator", "PUT", { id, visibility: "restricted", policy }, 1)).status).toBe(200);
  });
  test("absolute local references protect history and obey scope, with exact base matching", async () => {
    for (const [key, base, suffix, local] of [
      ["LOCAL", root + "/fhir", "", true],
      ["PINNED", root + "/fhir", "/_history/1", true],
      ["OTHER", "http://elsewhere.invalid/fhir", "", false],
      ["SIBLING", root + "/fhir-test", "/_history/1", false],
    ] as const) {
      const { id } = await (await call("operator", "POST", {
        name: "Absolute " + key, key, visibility: "public",
      })).json();
      const ref = base + "/Group/" + id + suffix;
      const write = (reference?: string) => transaction(db, publicWriter, {
        resourceType: "Bundle", type: "transaction",
        entry: [{ request: { method: "PUT", url: "Task/" + key },
          resource: reference ? issue(key, reference) :
            { resourceType: "Task", id: key, status: "requested", intent: "order" } }],
      });
      await write(ref);
      await write();
      const change = await call("operator", "PUT", { id, visibility: "restricted", policy }, 1);
      expect(change.status).toBe(local ? 409 : 200);
      if (!local) {
        await expect(write(publicWriter.base + "/Group/" + id + suffix)).rejects.toMatchObject({ status: 422 });
        await write(ref);
      }
    }
  });
  test("a first public link racing a restriction cannot commit on both sides", async () => {
    for (const pinned of [false, true]) {
      const key = pinned ? "RACEV" : "RACEU";
      const { id } = await (await call("operator", "POST", {
        name: "Concurrent " + key, key, visibility: "public",
      })).json();
      const root = "Group/" + id;
      const ref = root + (pinned ? "/_history/1" : "");
      const task = "Task/" + key;
      const write = () => transaction(db, publicWriter, {
        resourceType: "Bundle", type: "transaction",
        entry: [{ request: { method: "PUT", url: task }, resource: issue(key, ref) }],
      }).then(() => 201, e => e.status);
      const [link, close] = await Promise.all([
        write(), call("operator", "PUT", { id, visibility: "restricted", policy }, 1),
      ]);
      expect([[201, 409], [422, 200]]).toContainEqual([link, close.status]);
      expect(await status("", ref)).toBe(link === 201 ? 200 : 404);
      const [stored] = await db`select key from resource where key=${task}`;
      expect(!!stored).toBe(link === 201);
      if (stored)
        await scopedRead(db, publicReader, tx => checkStoredReferences(tx, [task], "public"));
    }
  });
  test("custom groups and visibility changes keep previous versions protected", async () => {
    const roster = { name: "Draft readers", members: ["reader"] };
    function save(who: string, data: any, version?: number) {
      return call(who, version ? "PUT" : "POST", data, version, true, true);
    }
    expect((await save("manager", roster)).status).toBe(403);
    const created = await save("operator", roster);
    expect(created.status).toBe(201);
    const group = (await created.json()).id;
    expect(await status("reader", "Group/" + group)).toBe(404);
    const settings = await (await call("operator")).json();
    expect(settings.groups.find((g: any) => g.id === group)).toMatchObject({ ...roster, version: 1 });
    const { id } = await (
      await call("operator", "POST", { name: "Board", key: "BOARD", visibility: "public" })
    ).json();
    const root = "Group/" + id;
    const close = { id, visibility: "restricted", policy: { ...policy, people: [], groups: [group] } };
    const open = { id, visibility: "public" };
    expect((await call("operator", "PUT", close, 1)).status).toBe(200);
    expect(await status("", root)).toBe(404);
    expect(await status("", root + "/_history/1")).toBe(404);
    expect(await status("reader", root + "/_history/1")).toBe(200);
    expect((await call("manager", "PUT", open, 1)).status).toBe(403);
    expect((await save("operator", { ...roster, id: "committee" }, 1)).status).toBe(403);
    expect((await save("operator", { ...roster, id: group, members: ["sam"] }, 1)).status).toBe(200);
    expect((await save("operator", { ...roster, id: group }, 1)).status).toBe(412);
    expect(await status("reader", root)).toBe(404);
    expect(await status("sam", root)).toBe(200);
    async function marker() {
      const response = await reader.handle(
        new Request("http://localhost/fhir/Group?_id=" + id),
        "Practitioner/sam"
      );
      const entry = ((await response.json()) as any).entry[0];
      expect(entry.resource.id).toBe(id);
      return entry.search.extension?.find((e: any) => e.url === restrictedResult)?.valueBoolean;
    }
    expect(await marker()).toBe(true);
    expect((await call("operator", "PUT", open, 1)).status).toBe(200);
    expect(await marker()).toBeUndefined();
    expect(await status("", root + "/_history/2")).toBe(200);
    expect((await call("operator", "PUT", close, 1)).status).toBe(412);
    expect((await call("operator", "PUT", close, 3)).status).toBe(200);
    expect((await call("operator", "PUT", open, 1)).status).toBe(412);
    expect(await status("", root)).toBe(404);
    expect(await status("sam", root)).toBe(200);
  });
  test("upgrade preflight finds a legacy version alias retained only in issue history", async () => {
    await checkSpaceHistory(db, publicWriter.base);
    const old = issue("legacy-pin", publicWriter.base + "/Group/old/_history/01");
    await seed(db, [{ scope: "public", resource: old }]);
    await transaction(db, publicWriter, {
      resourceType: "Bundle", type: "transaction",
      entry: [{ request: { method: "PUT", url: "Task/legacy-pin" },
        resource: { resourceType: "Task", id: old.id, status: "requested", intent: "order" } }],
    });
    await checkSpaceHistory(db, publicWriter.base + "-other");
    await expect(checkSpaceHistory(db, publicWriter.base)).rejects.toThrow("Noncanonical");
  });
});
