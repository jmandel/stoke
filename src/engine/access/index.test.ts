import { viewer } from "../service";
import { requireGeneration } from "../generations";
import { SQL } from "bun";
import type { TransactionSQL } from "bun";
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { rosterFor } from "../../wiki/membership";
import { append } from "../commit";
import { Engine, initialize, scopedRead, seed } from "../store";
import {
  authorityScope,
  issueAccess,
  isUserScope,
  membershipGroup,
  policyResource,
  resolveAccess,
  userScope,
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
    { entity: { reference: "Group/nested" } },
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
        ...["demo","ops","verified","co","named","other","expired","indirect","elsewhere"].map(id =>
          ({ resourceType: "Practitioner", id, active: true })),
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
        { ...crew, id:"nested", member:[{entity:person("indirect")}] },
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
    ["indirect", "public"],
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

  test("selected accounts and verified principals produce identical grants, proof hashes and snapshots", async () => {
    for (const id of ["demo","ops","verified","co","named","other","expired","indirect","elsewhere"]) {
      const practitioner = "Practitioner/" + id;
      const expected = await scopedRead(db,
        tx => resolveAccess(tx, {actor: practitioner, practitioner, epoch: "1"}),
        async (_, access, stamp) => ({access, stamp}));
      const actual = await scopedRead(db, tx => viewer(tx, practitioner), async (tx, access, stamp) => {
        const [state] = await tx`select current_user as reader, current_setting('engine.access') as installed`;
        expect(state.reader).toBe("engine_reader");
        expect(JSON.parse(state.installed)).toEqual(access);
        return {access, stamp};
      });
      expect(actual).toEqual(expected);
      expect(actual.access.scopes).not.toContain("conflict");
    }
  });

  test("missing membership evidence falls back to the current group, including exclusions", async () => {
    const check = async (tx: TransactionSQL) => {
      const result = [];
      for (const who of ["ops", "inactive", "expired", "indirect"])
        result.push(await auth(who)(tx));
      return result;
    };
    const undo = new Error("rollback evidence test");
    await expect(db.begin(async tx => {
      const before = await check(tx);
      expect(before[0].scopes).toContain("ops");
      for (const grant of before.slice(1)) expect(grant.scopes).not.toContain("ops");
      const removed = await tx`delete from authority_member where key='Group/operations' returning key`;
      expect(removed.length).toBeGreaterThan(0);
      expect(await check(tx)).toEqual(before);
      throw undo;
    })).rejects.toBe(undo);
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

  test("a conflicting policy outside the viewer's audience blocks access until replaced", async () => {
    const policy = policyResource({
      id: "competing", scope: "ops", root: "Basic/missing",
      managers: ["Practitioner/someone-else"], readers: [],
    });
    const read = () => engine.read(auth("named"), "Task/one");
    await read();
    await seed(db, [{ scope: authorityScope, resource: policy }]);
    await expect(read()).rejects.toMatchObject({status:404});
    await expect(db.begin(async tx => {
      await tx`delete from authority_policy where key='Basic/competing'`;
    })).rejects.toMatchObject({errno:"23503"});
    await expect(read()).rejects.toMatchObject({status:404});
    await expect(db.begin(async tx => {
      await tx`update authority_policy set scopes='{}' where key='Basic/competing'`;
    })).rejects.toMatchObject({errno:"23503"});
    // Keep the old policy in indexed history. Only current heads count.
    await update({...policy,code:{coding:[{code:"other"}]}});
    // Each previous version still exists, so a foreign key alone would
    // accept a rollback of the projection to stale evidence.
    await expect(db.begin(async tx => {
      await tx`update authority_policy set version=1 where key='Basic/competing'`;
    })).rejects.toMatchObject({errno:"23503"});
    await expect(db.begin(async tx => {
      await tx`update authority_policy set audiences=array['*'] where key='Basic/competing'`;
    })).rejects.toMatchObject({errno:"23503"});
    await expect(db.begin(async tx => {
      await tx`update authority_policy set root=null where key='Basic/competing'`;
    })).rejects.toMatchObject({errno:"23503"});
    await read();
  });

  test("root deletion and within-day membership expiry are checked on each read", async () => {
    const who = auth("clock");
    const expiry = (delta:number) => new Date(Date.now()+delta).toISOString();
    const timed = (delta:number) => ({...crew,member:[
      {entity:person("clock"),period:{end:expiry(delta)}},
    ]});
    try {
      await update(timed(60_000));
      await engine.read(who,"Task/one");
      await db`update resource set deleted=true where key='Basic/ops'`;
      await expect(engine.read(who,"Task/one")).rejects.toMatchObject({status:404});
      await db`update resource set deleted=false where key='Basic/ops'`;
      await engine.read(who,"Task/one");
      await update(timed(-60_000));
      await expect(engine.read(who,"Task/one")).rejects.toMatchObject({status:404});
    } finally {
      await db`update resource set deleted=false where key='Basic/ops'`;
      await update(crew);
    }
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

  test("removing the direct reference takes effect even when a nested group still mentions the user", async () => {
    const source = auth("indirect");
    await update({...crew, member:[...crew.member, {entity:person("indirect")}]});
    const page = await engine.search(source,"Task?_count=1");
    expect(page.total).toBe(5);
    const picked = (tx: TransactionSQL) => viewer(tx, "Practitioner/indirect");
    const previous = await engine.search(picked,"Task?_count=1");
    expect(previous.total).toBe(5);
    await scopedRead(db, picked, async tx => {
      await update(crew);
      // Membership changed after this read's snapshot was established.
      expect((await tx`select key from resource where kind='Task' and not deleted`).length).toBe(5);
    });
    expect((await engine.search(picked,"Task")).total).toBe(1);
    await expect(engine.search(picked,previous.link[1].url)).rejects.toMatchObject({status:410});
    expect((await engine.search(source,"Task")).total).toBe(1);
    await expect(engine.search(source,page.link[1].url)).rejects.toMatchObject({status:410});
  });

  test("member projections preserve duplicates, full roster rules and version fallback", async () => {
    const source = auth("twice");
    const count = async () => (await engine.search(source,"Task")).total;
    const duplicate = { ...crew, member: [
      { entity:person("twice"),inactive:true },
      { entity:person("twice"),period:{start:"2001-01-01"} },
    ] };
    await update(duplicate);
    expect(await count()).toBe(5);
    const [row] = await db`select evidence from authority_member where key='Group/operations' and person='Practitioner/twice'`;
    expect(JSON.parse(row.evidence).member).toHaveLength(2);
    await db`delete from authority_member where key='Group/operations'`;
    expect(await count()).toBe(5);
    await update({...duplicate,identifier:[{value:"roster"}]});
    expect((await db`select from authority_member where key='Group/operations'`).length).toBe(0);
    expect(await count()).toBe(5);
    await update({...duplicate,member:duplicate.member.slice(0,1)});
    expect(await count()).toBe(1);
    await update(crew);
  });

  test("one generic policy plan separates callers and follows the transaction snapshot", async () => {
    // Exercise the same connection and inner statement across multiple
    // distinct audiences. Only the plan can survive the next request.
    const who = auth("ops");
    try {
      await db.begin("isolation level repeatable read read only", async tx => {
        await tx`set local plan_cache_mode = force_generic_plan`;
        for (let i = 0; i < 4; i++) {
          const ops = await who(tx);
          expect(ops.scopes).toContain("ops");
          expect(ops.scopes).toContain("admin");
          const named = await auth("named")(tx);
          expect(named.scopes).toContain("ops");
          expect(named.scopes).not.toContain("admin");
          const other = await auth("other")(tx);
          expect(other.scopes).not.toContain("ops");
          expect(other.scopes).not.toContain("admin");
        }
        await update({ ...crew, active: false });
        expect((await who(tx)).scopes).toContain("ops");
      });
      const revoked = await db.begin(who);
      expect(revoked.scopes).not.toContain("ops");
      expect(revoked.scopes).not.toContain("admin");
    } finally {
      await update(crew);
    }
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

  test("a personal user scope belongs only to its owner's own session; no read policy can claim it", async () => {
    // A forged policy rooted in user:named that would admit every signed-in reader.
    await seed(db, [
      { scope: "user:named", resource: root("named-root") },
      { scope: "user:named", resource: task("named-private") },
      {
        scope: authorityScope,
        resource: policyResource({
          id: "claims-user-scope", scope: "user:named", root: "Basic/named-root", managers,
          readers: [{ kind: "signed-in" }],
        }),
      },
    ]);
    const scopesOf = (id: string, delegation?: Principal["delegation"]) =>
      db.begin((tx) => auth(id, delegation)(tx)).then((a) => a.scopes);
    expect(await scopesOf("named")).toContain("user:named");
    expect((await scopesOf("named")).filter(isUserScope)).toEqual(["user:named"]);
    for (const id of ["demo", "ops", "other", ""]) expect(await scopesOf(id)).not.toContain("user:named");
    expect(await scopesOf("named", { scope: "user:named" })).not.toContain("user:named");
    expect(await scopesOf("named", { scope: "user:named", issue: "Task/named-private" })).not.toContain("user:named");
    const tasks = async (source: (tx: TransactionSQL) => any) =>
      (await engine.search(source, "Task")).entry.map((e) => e.resource.id);
    expect(await tasks(auth("named"))).toContain("named-private");
    for (const id of ["demo", "ops", "other", ""]) expect(await tasks(auth(id))).not.toContain("named-private");
    await expect(engine.read(auth("demo"), "Task/named-private")).rejects.toMatchObject({ status: 404 });
    await expect(
      engine.read(auth("named", { scope: "user:named", issue: "Task/named-private" }), "Task/named-private"),
    ).rejects.toMatchObject({ status: 404 });
    // All-issues grants never scan a personal scope.
    const issues = await db.begin((tx) => issueAccess(tx, { actor: "Practitioner/named", practitioner: "Practitioner/named", epoch: "s" }));
    expect(issues.only).toBeUndefined();
    expect(issues.issuesOnly).toBe(true);
    expect(userScope("Practitioner/named")).toBe("user:named");
    expect(isUserScope("user:named") && !isUserScope("public") && !isUserScope("ops")).toBe(true);
  });

  test("issueAccess enforces SQL-native owner_task RLS without materializing only[]", async () => {
    await seed(db, [{
      scope: "ops",
      resource: {
        resourceType: "Composition", id: "private-wiki", status: "final",
        type: { text: "Wiki" }, title: "Secret Notes", date: "2026-01-01",
        author: [person("ops")],
      },
    }]);
    const grant = (tx: TransactionSQL) =>
      issueAccess(tx, { actor: "Basic/tok", practitioner: "Practitioner/named", epoch: "s" });
    const resolved = await db.begin(grant);
    expect(resolved.only).toBeUndefined();
    expect(resolved.issuesOnly).toBe(true);
    const ids = async (kind: string) =>
      (await engine.search(grant, `${kind}?_sort=_id`)).entry.map((e) => e.resource.id);
    expect(await ids("Task")).toEqual(["one", "public", "subtask", "two"]);
    expect(await ids("Communication")).toEqual(["mine", "other"]);
    expect(await ids("QuestionnaireResponse")).toEqual(["response"]);
    expect(await ids("Composition")).toEqual([]);
    await expect(engine.read(grant, "Basic/ops")).rejects.toMatchObject({ status: 404 });
    await expect(engine.read(grant, "Composition/private-wiki")).rejects.toMatchObject({ status: 404 });
    await expect(engine.read(grant, "Communication/shared")).rejects.toMatchObject({ status: 404 });
    await expect(engine.read(grant, "Communication/changed/_history/1")).rejects.toMatchObject({ status: 404 });
    await expect(engine.read(grant, "Task/named-private")).rejects.toMatchObject({ status: 404 });
    // Deleting Task/one immediately hides Task/one and its owned Communication & QR
    try {
      await db`update resource set deleted=true where key='Task/one'`;
      expect(await ids("Task")).toEqual(["public", "subtask", "two"]);
      expect(await ids("Communication")).toEqual(["other"]);
      expect(await ids("QuestionnaireResponse")).toEqual([]);
    } finally {
      await db`update resource set deleted=false where key='Task/one'`;
    }
  });
});
