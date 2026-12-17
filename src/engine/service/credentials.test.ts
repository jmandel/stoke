import { expect, test } from "bun:test";
import { draftComposition, pageComposition } from "../../wiki/model";
import { basicToToken, tokenToBasic } from "../../agent/model";
import { policyResource } from "../access";
import { transaction } from "../commit";
import { SQL } from "bun";
import { initialize, seed } from "../store";
import { ScopedService, verifyDraftAgent } from "./index";

// Like the mixed demo, the isolated service manages its own authority
// registry and can SET LOCAL ROLE engine_reader. No existing DB is used.
async function withRegistry(run: (db: SQL) => Promise<void>) {
  const dsn = new URL(process.env.ENGINE_TEST_DB!);
  const admin = new SQL(dsn.href);
  const name = "draft_" + crypto.randomUUID().replaceAll("-", "");
  await admin.unsafe("create database " + name);
  dsn.pathname = "/" + name;
  const db = new SQL(dsn.href, { max: 3 });
  try {
    await initialize(db);
    await run(db);
  } finally {
    await db.close();
    await admin.unsafe("drop database " + name);
    await admin.close();
  }
}

const base = "http://localhost/fhir";
const registry = "http://localhost/auth/agent-tokens";
const actor = "Practitioner/drew";
const get = (token: string, path = "Composition/minutes") =>
  new Request(base + "/" + path, { headers: { authorization: "Bearer " + token } });
const post = (path: string, body = {}) =>
  new Request(registry + path, { method: "POST", body: JSON.stringify(body) });
const page = (id: string, space = "wiki") =>
  pageComposition({ id, space, title: "Minutes", author: "drew", sections: [] });
const draft = (id: string) => draftComposition(page(id), { title: "Draft", sections: [] });

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "draft credentials use only the named public wiki page, independently of private owner and issue grants",
  async () => withRegistry(async db => {
    const prefix = "x".repeat(58);
    const publicRecords = [
      { resourceType: "Group", type: "person", actual: true, id: "wiki" },
      { resourceType: "Practitioner", id: "drew", active: true },
      { resourceType: "Practitioner", id: "inactive", active: false },
      { resourceType: "Task", id: "one", status: "requested", intent: "order" },
      page("minutes"), draft("minutes"), page("other"),
      { ...page("reserved"), status: "preliminary" }, draft("reserved"),
      { ...page("unknown"), type: { text: "Other" } },
      { ...page("invalid"), status: "entered-in-error" },
      page("private-draft"), page(prefix + "a"), page(prefix + "b"), draft(prefix + "a"),
    ];
    const policy = policyResource({
      id: "visibility", scope: "private", root: "Group/hidden",
      managers: [actor], readers: [{ kind: "person", reference: actor }],
    });
    await seed(db, [
      ...publicRecords.map(resource => ({ scope: "public", resource })),
      { scope: "private", resource: { resourceType: "Group", id: "hidden", type: "person", actual: true } },
      { scope: "private", resource: page("hidden", "hidden") },
      { scope: "private", resource: draft("private-draft") },
      { scope: "authority", resource: policy },
    ]);
    const service = new ScopedService(db, base, crypto.randomUUID());
    const issue = (scope: string, owner = "drew") => service.manage(post("", { label: "Scribe", scope }), owner);
    expect((await service.handle(new Request(base + "/Composition/hidden"), actor)).status).toBe(200);
    for (const id of ["missing", "hidden", "unknown", "invalid", "private-draft", "minutes-draft", prefix + "b"])
      expect((await issue("draft:" + id)).status, id).toBe(400);
    expect((await issue("draft:minutes", "inactive")).status).toBe(400);
    for (const scope of ["issues:one,two", "space:wiki"]) expect((await issue(scope)).status).toBe(400);
    for (const id of ["reserved", prefix + "a"]) {
      const created = await issue("draft:" + id);
      expect(created.status).toBe(201);
      const principal = await service.draftAgent(get((await created.json()).token));
      expect(principal?.agent.scope.id).toBe(id);
    }

    const task = await (await issue("issue:one")).json();
    expect(await service.draftAgent(get(task.token))).toBeUndefined();
    expect((await service.handle(get(task.token, "Task/one"))).status).toBe(200);
    await expect(service.draftAgent(get(task.token + "x"))).rejects.toMatchObject({ status: 401 });
    const issued = await issue("draft:minutes");
    expect(issued.status).toBe(201);
    const { id, token, device } = await issued.json();
    const principal = (await service.draftAgent(get(token)))!;
    expect(principal.snapshot.page.id).toBe("minutes");
    expect(principal).toMatchObject({
      practitioner: "drew", method: "token",
      agent: { owner: "drew", device, label: "Scribe", scope: { kind: "draft", id: "minutes" }, token: id },
    });
    for (const req of [new Request(base), get("bad"), get(token + "x")])
      await expect(service.draftAgent(req)).rejects.toMatchObject({ status: 401 });
    for (const path of ["Composition/minutes", "Composition/hidden", "Task/one", "Task", "Basic/" + id])
      expect((await service.handle(get(token, path), actor)).status, path).toBe(403);
    expect((await service.manage(new Request(registry, { headers: get(token).headers }), "drew")).status).toBe(403);
    const check = (target: string, agent = principal.agent) => db.begin(tx => verifyDraftAgent(tx, agent, target));
    await check("minutes");
    await expect(check("other")).rejects.toMatchObject({ status: 401 });
    await expect(check("minutes", { ...principal.agent })).rejects.toMatchObject({ status: 401 });
    const revoked = await service.manage(post("/" + id + "/revoke"), "drew");
    expect(revoked.status).toBe(200);
    await expect(service.draftAgent(get(token))).rejects.toMatchObject({ status: 401 });
    await expect(check("minutes")).rejects.toMatchObject({ status: 401 });
  }), 20000
);

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "a draft write locks authority and rejects credential replacement, expiry, disabled devices and inactive owners",
  async () => withRegistry(async db => {
    await seed(db, [
      { resourceType: "Group", type: "person", actual: true, id: "wiki" },
      { resourceType: "Practitioner", id: "drew", active: true },
      page("minutes"),
    ].map(resource => ({ scope: "public", resource })));
    const service = new ScopedService(db, base, crypto.randomUUID());
    const issue = async () => {
      const created = await service.manage(post("", { scope: "draft:minutes" }), "drew");
      expect(created.status).toBe(201);
      const { id, token, device } = await created.json();
      const principal = (await service.draftAgent(get(token)))!;
      const check = () => db.begin(tx => verifyDraftAgent(tx, principal.agent, "minutes"));
      return { id, token, device, check, principal };
    };
    const update = async (key: string, change: (body: any) => any) => {
      const [row] = await db`select v.body,r.scope from resource r join revision v on v.key=r.key
        and v.version=r.current_version where r.key=${key}`;
      const input = JSON.parse(row.body);
      await transaction(db, { actor: "operator", scope: row.scope }, {
        resourceType: "Bundle", type: "transaction", entry: [
          { resource: change(input), request: { method: "PUT", url: key, ifMatch: 'W/"' + input.meta.versionId + '"' } },
        ],
      });
    };
    const first = await issue();
    await db.begin(async tx => {
      await verifyDraftAgent(tx, first.principal.agent, "minutes");
      for (const key of ["Basic/" + first.id, "Device/" + first.device, actor, "Composition/minutes"])
        await expect(db.begin(t => t`select key from resource where key=${key} for update nowait`))
          .rejects.toMatchObject({ errno: "55P03" });
    });
    await update("Basic/" + first.id, b => tokenToBasic({ ...basicToToken(b), label: "Changed" }));
    await expect(first.check()).rejects.toMatchObject({ status: 401 });
    expect((await service.draftAgent(get(first.token)))?.agent.label).toBe("Changed");
    const expired = await issue();
    await update("Basic/" + expired.id, b => tokenToBasic({ ...basicToToken(b), expires: "2020-01-01T00:00:00Z" }));
    await expect(expired.check()).rejects.toMatchObject({ status: 401 });
    await expect(service.draftAgent(get(expired.token))).rejects.toMatchObject({ status: 401 });
    const unrelated = await issue();
    await update("Device/" + unrelated.device, d => ({ ...d, identifier: undefined }));
    await expect(unrelated.check()).rejects.toMatchObject({ status: 401 });
    await expect(service.draftAgent(get(unrelated.token))).rejects.toMatchObject({ status: 401 });
    const disabled = await issue();
    await update("Device/" + disabled.device, d => ({ ...d, status: "inactive" }));
    await expect(disabled.check()).rejects.toMatchObject({ status: 401 });
    await expect(service.draftAgent(get(disabled.token))).rejects.toMatchObject({ status: 401 });
    const changed = await issue();
    await update("Composition/minutes", p => ({ ...p, status: "entered-in-error" }));
    await expect(changed.check()).rejects.toMatchObject({ status: 401 });
    await expect(service.draftAgent(get(changed.token))).rejects.toMatchObject({ status: 401 });
    expect((await service.manage(post("/" + changed.id + "/revoke"), "drew")).status).toBe(200);
    await update("Composition/minutes", p => ({ ...p, status: "amended" }));
    const prefix = "a".repeat(58);
    await seed(db, [page(prefix + "1"), page(prefix + "2")].map(resource => ({ scope: "public", resource })));
    const pending = await (await service.manage(post("", { scope: "draft:" + prefix + "1" }), "drew")).json();
    const checked = (await service.draftAgent(get(pending.token)))!;
    await seed(db, [{ scope: "public", resource: draft(prefix + "2") }]);
    await expect(db.begin(tx => verifyDraftAgent(tx, checked.agent, prefix + "1"))).rejects.toMatchObject({ status: 401 });
    await expect(service.draftAgent(get(pending.token))).rejects.toMatchObject({ status: 401 });
    const owner = await issue();
    await update(actor, p => ({ ...p, active: false }));
    await expect(owner.check()).rejects.toMatchObject({ status: 401 });
    await expect(service.draftAgent(get(owner.token))).rejects.toMatchObject({ status: 401 });
  }), 20000
);

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "broader grants distinguish visible issues from workspace reads and live draft editing",
  () => withRegistry(async db => {
    const group = { resourceType: "Group", id: "hidden", type: "person", actual: true };
    const task = { resourceType: "Task", status: "requested", intent: "order" };
    await seed(db, [
      {scope:"public", resource:{resourceType:"Practitioner",id:"drew",active:true}},
      {scope:"public", resource:{...group,id:"wiki"}},
      {scope:"public", resource:page("minutes")},
      {scope:"public", resource:draft("minutes")},
      {scope:"private",resource:group},
      {scope:"private",resource:page("in-team","hidden")},
      {scope:"private",resource:{...task,id:"one"}},
      {scope:"private",resource:{...task,id:"two"}},
      {scope:"private",resource:{resourceType:"Communication",status:"completed",id:"discussion",partOf:[{reference:"Task/two"}]}},
      {scope:"private",resource:{resourceType:"Communication",status:"completed",id:"wiki-comment",partOf:[{reference:"Composition/in-team"}]}},
      {scope:"other",resource:{...task,id:"elsewhere"}},
      {scope:"authority",resource:policyResource({id:"visibility",scope:"private",root:"Group/hidden",
        managers:[actor],readers:[{kind:"person",reference:actor}]})}
    ]);
    const service = new ScopedService(db,base,crypto.randomUUID());
    for (const scope of ["issue:one","all-issues","account"]) {
      const issued = await service.manage(post("",{label:"Assistant",scope}),"drew");
      expect(issued.status).toBe(201);
      const {token,id} = await issued.json();
      const read = (path:string) => service.handle(get(token,path));
      expect((await read("Task/one")).status).toBe(200);
      expect((await read("Task/two")).status).toBe(scope==="issue:one" ? 404 : 200);
      expect((await read("Communication/discussion")).status).toBe(scope==="issue:one" ? 404 : 200);
      expect((await read("Task/elsewhere")).status).toBe(404);
      for (const resource of ["Composition/in-team","Communication/wiki-comment","Group/hidden"])
        expect((await read(resource)).status, resource).toBe(scope==="account" ? 200 : 404);
      expect((await read("Basic/$tracker-rules")).status).toBe(403);
      expect((await (await read("Task?_summary=count")).json()).total).toBe(scope==="issue:one" ? 1 : 2);
      const draft = await service.draftAgent(get(token), "minutes");
      expect(!!draft).toBe(scope==="account");
      if (draft) {
        await db.begin(tx=>verifyDraftAgent(tx,draft.agent,"minutes"));
        await expect(db.begin(tx=>verifyDraftAgent(tx,draft.agent,"other"))).rejects.toMatchObject({status:401});
        await expect(service.draftAgent(get(token),"in-team")).rejects.toMatchObject({status:401});
      }
      expect((await service.manage(post("/"+id+"/revoke"),"drew")).status).toBe(200);
      expect((await read("Task/one")).status).toBe(401);
      if (draft) await expect(db.begin(tx=>verifyDraftAgent(tx,draft.agent,"minutes"))).rejects.toMatchObject({status:401});
    }
  }), 20000
);
