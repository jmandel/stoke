import { requireGeneration } from "../generations";
import { SQL } from "bun";
import type { TransactionSQL } from "bun";
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { rosterFor } from "../../wiki/membership";
import { append } from "../commit";
import { Engine, initialize, seed } from "../store";
import {
  authorityScope,
  membershipGroup,
  policyResource,
  resolveAccess,
} from "./index";
import type { Principal } from "./index";

const auth =
  (id: string, delegation?: Principal["delegation"]) => (tx: TransactionSQL) =>
    resolveAccess(
      tx,
      id
        ? {
            actor: id,
            practitioner: "Practitioner/" + id,
            epoch: "session-1",
            delegation,
          }
        : null
    );
const person = (id: string) => ({ reference: "Practitioner/" + id });
const root = (id: string) => ({
  resourceType: "Basic",
  id,
  code: { text: "Tracker" },
});
const crew = {
  resourceType: "Group",
  id: "operations",
  type: "practitioner",
  active: true,
  actual: true,
  member: [
    { entity: person("ops") },
    { entity: person("inactive"), inactive: true },
    { entity: person("expired"), period: { end: "2001-06-01" } },
    { entity: person("future"), period: { start: "2999-01-01" } },
    { entity: person("partial"), period: { start: "2001" } },
    {
      entity: person("bad-range"),
      period: { start: "2999-01-01", end: "2000-01-01" },
    },
  ],
};
const managers = ["Practitioner/demo"];
const opsReader = { kind: "group", reference: "Group/operations" } as const;
const task = (id: string) => ({
  resourceType: "Task",
  id,
  status: "requested",
  intent: "order",
});
const comment = (id: string, ...parents: string[]) => ({
  resourceType: "Communication",
  id,
  status: "completed",
  partOf: parents.map((k) => ({ reference: "Task/" + k })),
});
const url = process.env.ENGINE_TEST_DB;
describe.skipIf(!url)("Trusted synthetic membership", () => {
  let db: SQL, engine: Engine;
  async function update(resource: any) {
    await db.begin(async (tx) => {
      const key = resource.resourceType + "/" + resource.id;
      const [r] =
        await tx`update resource set current_version=current_version+1 where key=${key} returning current_version`;
      await requireGeneration(tx, true);
      await append(tx, resource, r.current_version);
    });
  }
  beforeAll(async () => {
    const dsn = new URL(url!);
    const name = "access_" + crypto.randomUUID().replaceAll("-", "");
    const admin = new SQL(url!);
    try {
      await admin.unsafe("create database " + name);
    } finally {
      await admin.close();
    }
    dsn.pathname = "/" + name;
    db = new SQL(dsn.href);
    await initialize(db);
    const day = new Date().toISOString().slice(0, 10);
    const pack = (scope: string, ...resources: any[]) =>
      resources.map((resource) => ({ resource, scope }));
    await seed(db, [
      ...pack(
        "public",
        task("public"),
        rosterFor("untrusted", [
          { person: "fake", role: "cochair", start: day },
        ]),
        policyResource({
          id: "forged",
          scope: "ops",
          root: "Basic/ops",
          managers,
          readers: [{ kind: "signed-in" }],
        })
      ),
      ...pack(
        "admin",
        {
          resourceType: "Group",
          id: "admin",
          type: "practitioner",
          actual: true,
        },
        task("admin")
      ),
      ...pack(
        "ops",
        root("ops"),
        task("one"),
        task("two"),
        { ...task("subtask"), partOf: [{ reference: "Task/one" }] },
        comment("mine", "one"),
        comment("other", "two"),
        comment("shared", "one", "two"),
        comment("changed", "two"),
        {
          resourceType: "QuestionnaireResponse",
          id: "response",
          subject: { reference: "Task/one" },
          status: "completed",
        }
      ),
      ...pack("members", root("members")),
      ...pack("signed", root("signed")),
      ...pack("wrong", root("wrong")),
      ...pack("conflict", root("conflict")),
      ...pack(
        authorityScope,
        crew,
        {
          ...crew,
          id: membershipGroup.slice(6),
          member: [{ entity: person("verified") }],
        },
        rosterFor("chairs", [
          { person: "co", role: "cochair", start: day, end: day },
          { person: "chair", role: "chair", start: day },
          {
            person: "old",
            role: "cochair",
            start: "2001-05-01",
            end: "2001-05-31",
          },
        ]),
        rosterFor("elsewhere", [
          { person: "elsewhere", role: "cochair", start: day },
        ]),
        policyResource({
          id: "ops-access",
          scope: "ops",
          root: "Basic/ops",
          managers,
          readers: [
            opsReader,
            { kind: "person", reference: "Practitioner/named" },
          ],
        }),
        policyResource({
          id: "admin-access",
          scope: "admin",
          root: "Group/admin",
          managers,
          readers: [opsReader, { kind: "cochair" }],
        }),
        policyResource({
          id: "members-access",
          scope: "members",
          root: "Basic/members",
          managers,
          readers: [{ kind: "member" }, { kind: "cochair", unit: "chairs" }],
        }),
        policyResource({
          id: "signed-access",
          scope: "signed",
          root: "Basic/signed",
          managers,
          readers: [{ kind: "signed-in" }],
        }),
        policyResource({
          id: "wrong-access",
          scope: "wrong",
          root: "Basic/members",
          managers,
          readers: [{ kind: "signed-in" }],
        }),
        ...["policy-a", "policy-b"].map((id) =>
          policyResource({
            id,
            scope: "conflict",
            root: "Basic/conflict",
            managers,
            readers: [{ kind: "signed-in" }],
          })
        )
      ),
    ]);
    await update(comment("changed", "one"));
    engine = new Engine(db, "http://localhost/fhir");
  });
  afterAll(async () => {
    await db?.close();
  });

  for (const [id, expected] of [
    ["", "public"],
    ["other", "public"],
    ["demo", "admin one public subtask two"],
    ["ops", "admin one public subtask two"],
    ["co", "admin public"],
    ["elsewhere", "admin public"],
    ["named", "one public subtask two"],
    ["chair", "public"],
    ["old", "public"],
    ["fake", "public"],
    ["inactive", "public"],
    ["expired", "public"],
    ["future", "public"],
    ["partial", "public"],
    ["bad-range", "public"],
  ])
    test("tasks for " + (id || "anonymous"), async () => {
      const result = await engine.search(auth(id), "Task?_sort=_id");
      expect(result.entry.map((e) => e.resource.id).join(" ")).toBe(expected);
    });

  test("specific unit, verified membership and sign-in use separate sources", async () => {
    for (const [id, expected] of [
      ["", "forged"],
      ["other", "forged signed"],
      ["verified", "forged members signed"],
      ["co", "forged members signed"],
      ["elsewhere", "forged signed"],
    ]) {
      const bundle = await engine.search(auth(id), "Basic?_sort=_id");
      expect(bundle.entry.map((e) => e.resource.id).join(" ")).toBe(expected);
    }
    await expect(
      engine.read(auth("demo"), "Basic/ops-access")
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      engine.read(auth("ops"), "Group/operations/_history")
    ).rejects.toMatchObject({ status: 404 });
  });

  test("an exact issue grant intersects current membership and protects history", async () => {
    const delegation = { scope: "ops", issue: "Task/one" };
    const source = auth("demo", delegation);
    const visible = async (kind: string) =>
      (await engine.search(source, kind)).entry.map((e) => e.resource.id);
    expect(await visible("Task")).toEqual(["one", "public"]);
    expect(await visible("Communication")).toEqual(["mine"]);
    expect(await visible("QuestionnaireResponse")).toEqual(["response"]);
    await expect(
      engine.read(source, "Communication/changed/_history/1")
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      engine.read(auth("other", delegation), "Task/one")
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      engine.read(
        auth("demo", { scope: "ops", issue: "Task/admin" }),
        "Task/admin"
      )
    ).rejects.toMatchObject({ status: 404 });
  });

  test("membership revisions invalidate continuations even after a revoke and regrant", async () => {
    const source = auth("ops");
    const first = await engine.search(source, "Task?_count=1");
    const next = first.link[1].url;
    await update({ ...crew, active: false });
    expect((await engine.search(source, "Task")).total).toBe(1);
    await expect(engine.search(source, next)).rejects.toMatchObject({
      status: 410,
    });
    await update(crew);
    expect((await engine.search(source, "Task")).total).toBe(5);
    await expect(engine.search(source, next)).rejects.toMatchObject({
      status: 410,
    });
  });
});
