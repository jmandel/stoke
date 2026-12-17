import { expect, test } from "bun:test";
import { viaOf } from "../../agent/model";
import type { Agent } from "../../agent/server";
import { intakePolicy } from "../../community/intake";
import { responseFrom } from "../../forms/model";
import { policyResource } from "../access";
import { decisionFixtures } from "../decisions";
import { SearchError } from "../query";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { issueComment } from "./comments";
import { ScopedService, viewer } from "./index";
import { SQL } from "bun";
import { intake } from "./intake";
import type { IssueWriter } from "./issueWriter";

const actor = "Practitioner/drew", other = "Practitioner/sam";
const tracker = "Basic/tracker-fhir", base = "http://localhost/fhir";

async function fixture(owner: SQL) {
  const { seed: resources } = await decisionFixtures();
  await seed(owner, [
    ...resources.filter(r => r.resourceType !== "Group").map(resource => {
      if (resource.resourceType === "Practitioner") resource.active = true;
      const restricted = resource.resourceType === "Task" || resource.id === "tracker-fhir";
      return { resource, scope: restricted ? "restricted" : "public" };
    }),
    { resource: policyResource({
      scope: "restricted", id: "visibility", root: tracker, managers: [other],
      readers: [{ kind: "person", reference: actor }, { kind: "person", reference: other }],
    }), scope: "authority" },
    { resource: intakePolicy(tracker, [actor]), scope: "authority" },
    { resource: { resourceType: "Device", id: "writer", status: "active" }, scope: "authority" },
  ]);
}

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "delegated filing and comments pin the grant, retain the human author and attribute the Device",
  async () => withRuntimeRoles(async (owner, _read, write) => {
    await fixture(owner);
    const agent: Agent = {
      owner: "drew", device: "writer", label: "Recorder", token: "test", scope: { kind: "all-issues" },
    };
    let revoked = false;
    const ctx: IssueWriter = {
      base, actor, method: "token", access: tx => viewer(tx, actor),
      authenticateAgent: async (_tx, lock) => {
        if (lock && revoked) throw new SearchError("Revoked", 401);
        return agent;
      },
    };
    const populate = () => intake(write, ctx, new Request(base + "/Task/$populate?tracker=FHIR"), false);
    const form = (await (await populate()).json()).parameter.find((p: any) => p.name === "questionnaire").resource;
    const qr = responseFrom(form, {
      summary: "Precision", description: "Which time zone?", type: "change-request", specification: ["FHIR-core"],
    });
    const headers = { "content-type": "application/fhir+json", "idempotency-key": "file" };
    const create = () => intake(write, ctx, new Request(base + "/Task/$create", {
      method: "POST", headers, body: JSON.stringify({
        resourceType: "Parameters", parameter: [
          { name: "tracker", valueString: "FHIR" },
          { name: "transition", valueCode: "create" },
          { name: "questionnaireResponse", resource: qr },
        ],
      }),
    }), true);
    const filed = await (await create()).json();
    const [task, answer, proof] = filed.entry.map((e: any) => e.resource);
    const stamp = { device: "writer", label: "Recorder" };
    expect(task.requester.reference).toBe(actor);
    expect(viaOf(task)).toEqual(stamp);
    expect(viaOf(answer)).toEqual(stamp);
    expect(proof.agent[0].who.reference).toBe(actor);
    expect(proof.agent[1].who.reference).toBe("Device/writer");
    expect(proof.agent[1].onBehalfOf.reference).toBe(actor);
    expect(await (await create()).json()).toEqual(filed);
    revoked = true;
    await expect(create()).rejects.toMatchObject({status: 401});
    revoked = false;

    agent.scope = { kind: "account" };
    const comment = {
      resourceType: "Communication", status: "completed", partOf: [{ reference: "Task/" + task.id }],
      recipient: [{ reference: other }], payload: [{ contentString: "Agreed" }],
    };
    const post = () => issueComment(write, ctx, new Request(base + "/Communication", {
      method: "POST", headers: {...headers, "idempotency-key": "discuss"}, body: JSON.stringify(comment),
    }), "Communication");
    const saved = await (await post()).json();
    expect(viaOf(saved)).toEqual(stamp);
    expect(saved.sender.reference).toBe(actor);
    expect(await (await post()).json()).toEqual(saved);
    const [row] = await owner`select body from revision where key like 'Provenance/%'
      and body::jsonb#>>'{target,0,reference}'=${"Communication/" + saved.id + "/_history/1"}`;
    expect(JSON.parse(row.body).agent).toEqual(proof.agent);
    const path = "Communication/" + saved.id;
    const edit = () => new Request(base + "/" + path, {
      method: "PUT", headers: { "content-type": "application/fhir+json", "if-match": 'W/"1"' },
      body: JSON.stringify({ ...saved, payload: [{ contentString: "Correction" }] }),
    });
    // Human edits keep the original creator in history, without attributing a new edit to the agent.
    const human = { ...ctx, method: "picked" as const, authenticateAgent: undefined };
    const updated = await (await issueComment(write, human, edit(), path)).json();
    expect(viaOf(updated)).toBeUndefined();
    expect(updated.sender.reference).toBe(actor);
    revoked = true;
    await expect(post()).rejects.toMatchObject({status: 401});
    revoked = false;
    agent.scope = { kind: "issue", id: task.id };
    await expect(post()).rejects.toMatchObject({status: 403});
    await expect(create()).rejects.toMatchObject({status: 403});
    agent.scope = { kind: "account" };
    agent.owner = "sam";
    await expect(populate()).rejects.toMatchObject({status: 401});
    ctx.actor = other;
    ctx.access = tx => viewer(tx, other);
    await expect(populate()).rejects.toMatchObject({status: 403});
  }), 30000
);

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "HTTP issue writes require broad access in addition to the current owner's permissions",
  async () => withRuntimeRoles(async (owner, _read, write) => {
    await fixture(owner);
    const pepper = crypto.randomUUID();
    // Use the isolated registry connection to mint and revoke grants. The
    // workflow login handles requests and cannot write authority records.
    const url = new URL(process.env.ENGINE_TEST_DB!);
    url.pathname = "/" + (await owner`select current_database() as name`)[0].name;
    const db = new SQL(url.href);
    try {
      const registry = new ScopedService(db, base, pepper);
      const service = new ScopedService(write, base, pepper);
      const manage = (id: string, endpoint: string, body = {}) => registry.manage(
        new Request("http://localhost/auth/agent-tokens" + endpoint, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        }), id
      );
      async function issue(scope: string, user = "drew") {
        const res = await manage(user, "", { label: "Recorder", scope });
        expect(res.status).toBe(201);
        const { id, device, token } = await res.json();
        const access = (path: string, body?: object, match?: string) => service.handle(
          new Request(base + "/" + path, {
            method: match ? "PUT" : body ? "POST" : "GET",
            headers: {
              authorization: "Bearer " + token, "content-type": "application/fhir+json",
              ...(body && { "idempotency-key": path }),
              ...(match && { "if-match": match }),
            },
            body: body && JSON.stringify(body),
          }),
          // A picked identity cannot override the authenticated owner.
          actor
        );
        return { device, access, revoke: () => manage(user, "/" + id + "/revoke") };
      }

      const all = await issue("all-issues"), account = await issue("account");
      const narrow = await issue("issue:feedback"), sam = await issue("account", "sam");
      const populate = "Task/$populate?tracker=FHIR";
      expect((await narrow.access(populate)).status).toBe(403);
      expect((await sam.access(populate)).status).toBe(403);
      const form = await all.access(populate);
      expect(form.status).toBe(200);
      const q = (await form.json()).parameter.find((p: any) => p.name === "questionnaire").resource;
      const create = { resourceType: "Parameters", parameter: [
        { name: "tracker", valueString: "FHIR" }, { name: "transition", valueCode: "create" },
        { name: "questionnaireResponse", resource: responseFrom(q, {
          summary: "Precision", description: "Which time zone?", type: "change-request", specification: ["FHIR-core"],
        }) },
      ] };
      const filed = await all.access("Task/$create", create);
      expect(filed.status).toBe(200);
      const task = (await filed.json()).entry[0].resource;
      expect(viaOf(task)?.device).toBe(all.device);
      expect((await sam.access("Task/$create", create)).status).toBe(403);
      const body = {
        resourceType: "Communication", status: "completed", partOf: [{reference: "Task/" + task.id}],
        payload: [{contentString: "Proposed change"}],
      };
      expect((await narrow.access("Communication", body)).status).toBe(403);
      const commented = await account.access("Communication", body);
      expect(commented.status).toBe(201);
      const saved = await commented.json();
      expect(saved.sender.reference).toBe(actor);
      expect(viaOf(saved)?.device).toBe(account.device);
      const path = "Communication/" + saved.id;
      const edit = {...saved, payload: [{contentString: "Revised"}]};
      expect((await sam.access(path, {...edit, sender: {reference: other}}, 'W/"1"')).status).toBe(403);
      const revised = await all.access(path, edit, 'W/"1"');
      expect(revised.status).toBe(200);
      expect(viaOf(await revised.json())?.device).toBe(all.device);

      expect((await account.revoke()).status).toBe(200);
      expect((await account.access("Communication", body)).status).toBe(401);
      expect((await all.revoke()).status).toBe(200);
      expect((await all.access("Task/$create", create)).status).toBe(401);
    } finally {
      await db.close();
    }
  }), 30000
);
