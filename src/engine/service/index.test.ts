import { validateResource } from "../wire";
import { responseFrom } from "../../forms/model";
import { SQL } from "bun";
import { test, expect } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { tokenToBasic } from "../../agent/model";
import { policyResource, authorityScope } from "../access";
import { decisionFixtures } from "../decisions";
import { initialize, scopedRead, seed } from "../store";
import { transaction } from "../commit";
import { installEvents, registerConsumer } from "../events";
import { publicPractitioner, ScopedService, viewer } from "./index";

const url = process.env.ENGINE_TEST_DB;
test.skipIf(!url)(
  "an issue credential follows current policy across HTTP, decisions and durable delivery",
  async () => {
    const dsn = new URL(url!);
    const admin = new SQL(dsn.href);
    dsn.pathname = "/service_" + crypto.randomUUID().replaceAll("-", "");
    await admin.unsafe("create database " + dsn.pathname.slice(1));
    await admin.close();
    const db = new SQL(dsn.href);
    let service: ScopedService;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => service.handle(req),
    });
    try {
      await initialize(db);
      await installEvents(db);
      const pepper = crypto.randomUUID();
      const secret = randomBytes(32).toString("base64url");
      const token = {
        id: "chair",
        owner: "drew",
        device: "scribe",
        label: "Scribe",
        scope: "issue:feedback",
        created: "2026-01-01T00:00:00Z",
        expires: "2099-01-01T00:00:00Z",
        secretHash: createHmac("sha256", pepper)
          .update(secret)
          .digest("base64url"),
      };
      const fixture = await decisionFixtures();
      const scope = "restricted";
      const group = (active: boolean) => ({
        resourceType: "Group",
        id: "eligible",
        type: "practitioner",
        active,
        actual: true,
        member: [{ entity: { reference: "Practitioner/drew" } }],
      });
      const rule = policyResource({
        scope,
        id: "tracker-policy",
        root: "Basic/tracker-fhir",
        readers: [{ kind: "group", reference: "Group/eligible" }],
        managers: ["Practitioner/sam"],
      });
      const other = {
        resourceType: "Task",
        id: "sibling",
        status: "requested",
        intent: "order",
      };
      await seed(db, [
        ...fixture.seed.map((resource) => ({
          resource,
          scope:
            resource.resourceType === "Task" || resource.id === "tracker-fhir"
              ? scope
              : "public",
        })),
        { scope, resource: other },
        { scope: "public", resource: { ...other, id: "open" } },
        ...[rule, group(true), tokenToBasic(token)].map((resource) => ({
          scope: authorityScope,
          resource,
        })),
      ]);
      const base = server.url.origin + "/fhir";
      let mode = "offline";
      const checked: string[] = [];
      service = new ScopedService(db, base, pepper, undefined, {
        timeoutMs: 1000,
        async validate(body) {
          const resource = JSON.parse(body);
          checked.push(resource.resourceType);
          if (resource.resourceType === "Provenance" && mode === "offline")
            throw Error("private-validator-data");
          return {
            resourceType: "OperationOutcome",
            issue: [
              {
                severity:
                  resource.resourceType === "Provenance" && mode === "reject"
                    ? "error"
                    : "information",
                code: "processing",
                diagnostics: "private-validator-data",
              },
            ],
          };
        },
      });
      const headers = { authorization: "Bearer jft_chair." + secret };
      const get = async (path: string) => fetch(base + "/" + path, { headers });
      for (const response of [
        await fetch(base + "?_type=Task,Basic", { headers }),
        await fetch(base + "/_search", {
          method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
          body: "_type=Task,Basic",
        }),
      ]) {
        expect(response.status).toBe(200);
        const page = await response.json();
        const keys = page.entry.map((e: any) => e.resource.resourceType + "/" + e.resource.id);
        expect(keys).toContain("Task/feedback");
        for (const key of ["Task/sibling", "Basic/chair", "Basic/tracker-policy", "Basic/tracker-fhir"])
          expect(keys).not.toContain(key);
      }
      const compartment = await get("Practitioner/drew/Group");
      expect(compartment.status).toBe(200);
      expect(JSON.stringify(await compartment.json())).not.toContain("eligible");
      const batch = () => fetch(base, {
        method: "POST",
        headers: { ...headers, "content-type": "application/fhir+json" },
        body: JSON.stringify({
          resourceType: "Bundle", type: "batch",
          entry: ["Task/feedback", "Task/sibling", "Basic/chair", "Task?_summary=count"]
            .map(url => ({ request: { method: "GET", url } })),
        }),
      });
      const reply: any = await (await batch()).json();
      expect(reply.entry.map((e: any) => Number.parseInt(e.response.status))).toEqual([200, 404, 404, 200]);
      expect(reply.entry[3].resource.total).toBe(2);
      const cs: any = await (await get("metadata")).json();
      validateResource(cs);
      for (const action of cs.rest[0].resource.find(
        (r: any) => r.type === "Task"
      ).operation) {
        const def = cs.contained.find(
          (op: any) => "#" + op.id === action.definition
        );
        expect(def.code).toBe(action.name);
        expect(def.parameter.length).toBeGreaterThan(0);
        validateResource(def);
      }
      const actions = cs.rest[0].resource
        .find((r: any) => r.type === "Task")
        .operation.map((op: any) => op.name);
      expect(actions).toContain("transition");
      expect(actions).toContain("or");
      expect((await fetch(base + "/Task/feedback")).status).toBe(404);
      expect((await get("Task/sibling")).status).toBe(404);
      expect((await get("Basic/chair")).status).toBe(404);
      const b: any = await (await get("Task?_count=1")).json();
      expect(b.total).toBe(2);
      const next = b.link.find((l: any) => l.relation === "next").url;
      const current = await get("Task/feedback");
      expect(current.status).toBe(200);
      expect(actions).toContain("populate");
      expect(actions).toContain("validate-transition");
      const path = "Task/feedback/$populate?transition=resolve-change";
      expect(
        (await get("Task/sibling/$populate?transition=resolve-change")).status
      ).toBe(404);
      expect((await get("Basic/tracker-fhir")).status).toBe(404);
      const form = await get(path);
      expect(form.status, await form.clone().text()).toBe(200);
      const params: any = await form.json();
      const viaPost = await fetch(base + "/Task/feedback/$populate", {
        method: "POST",
        headers: { ...headers, "content-type": "application/fhir+json" },
        body: JSON.stringify({
          resourceType: "Parameters",
          parameter: [{ name: "transition", valueCode: "resolve-change" }],
        }),
      });
      expect(viaPost.status).toBe(200);
      expect(await viaPost.json()).toEqual(params);
      expect((await get(path + "&transition=withdraw")).status).toBe(400);
      expect((await get(path + "&previousOnly=true")).status).toBe(200);
      const q = params.parameter.find(
        (p: any) => p.name === "questionnaire"
      ).resource;
      const draft = params.parameter.find(
        (p: any) => p.name === "response"
      ).resource;
      expect(draft.status).toBe("in-progress");
      expect(draft.subject.reference).toBe("Task/feedback");
      const answer = responseFrom(q, {
        resolution: "persuasive",
        resolutiondescription: "Include a time zone.",
        changecategory: "Correction",
        changeimpact: "Non-substantive",
        vote: {
          votedate: "2026-11-02",
          votemover: "Sam Park",
          voteseconder: "Drew Vale",
          votefor: 7,
          voteagainst: 1,
          voteabstain: 0,
        },
      });
      expect(answer.questionnaire).toBe(draft.questionnaire);
      const send = (action = "transition", items = answer.item) =>
        fetch(base + "/Task/feedback/$" + action, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/fhir+json",
            "if-match": current.headers.get("etag")!,
            "idempotency-key": "one",
          },
          body: JSON.stringify({
            resourceType: "Parameters",
            parameter: [
              { name: "transition", valueCode: "resolve-change" },
              {
                name: "questionnaireResponse",
                resource: {
                  resourceType: "QuestionnaireResponse",
                  questionnaire: answer.questionnaire,
                  status: "completed",
                  item: items?.length ? items : undefined,
                },
              },
            ],
          }),
        });
      const incomplete = await send("validate-transition", []);
      expect(incomplete.status, await incomplete.clone().text()).toBe(422);
      const problem: any = await incomplete.json();
      expect(
        problem.issue.some((i: any) => i.expression?.[0]?.includes("linkId"))
      ).toBe(true);
      for (const id of ["now", "later"])
        await registerConsumer(db, {
          id,
          actor: "Basic/chair",
          kinds: ["Task"],
        });
      // Reject the last entry after the Task and response have been staged.
      // Neither a durable event nor a receipt may survive either failure.
      for (const [reason, status] of [
        ["offline", 503],
        ["reject", 422],
      ] as const) {
        mode = reason;
        checked.length = 0;
        const denied = await send();
        expect(denied.status).toBe(status);
        expect(await denied.text()).not.toContain("private-validator-data");
        expect(checked).toEqual([
          "Task",
          "QuestionnaireResponse",
          "Provenance",
        ]);
        expect((await get("Task/feedback")).headers.get("etag")).toBe(
          current.headers.get("etag")
        );
        for (const table of ["receipt", "outbox"])
          expect(
            await db.unsafe("select 1 from " + table + " limit 1")
          ).toHaveLength(0);
      }
      checked.length = 0;
      mode = "ok";
      const preview = await send("validate-transition");
      expect(preview.status, await preview.clone().text()).toBe(200);
      expect(((await preview.json()) as any).resourceType).toBe(
        "OperationOutcome"
      );
      for (const table of ["receipt", "outbox", "event_delivery"])
        expect(
          await db.unsafe("select 1 from " + table + " limit 1")
        ).toHaveLength(0);
      expect((await get("Task/feedback")).headers.get("etag")).toBe('W/"1"');
      checked.length = 0;
      const result = await send();
      expect(result.status, await result.clone().text()).toBe(200);
      expect(result.headers.get("etag")).toBe('W/"2"');
      expect((await send()).headers.get("etag")).toBe('W/"2"');
      expect(checked).toEqual(["Task", "QuestionnaireResponse", "Provenance"]);
      const notices: string[] = [];
      const notify = async (n: { key: string }) => {
        notices.push(n.key);
      };
      expect(await service.deliver("now", notify)).toBe("delivered");
      const replace = async (resource: any, version: number) =>
        transaction(
          db,
          { actor: "admin", scope: authorityScope },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              {
                request: {
                  method: "PUT",
                  url: resource.resourceType + "/" + resource.id,
                  ifMatch: 'W/"' + version + '"',
                },
                resource,
              },
            ],
          }
        );
      expect((await send("validate-transition")).status).toBe(412);
      expect((await get(path)).status).toBe(409);
      await replace(group(false), 1);
      expect((await get(path)).status).toBe(404);
      expect((await send("validate-transition")).status).toBe(404);
      expect((await fetch(next, { headers })).status).toBe(410);
      expect((await get("Task/feedback")).status).toBe(404);
      expect((await send()).status).toBe(404);
      expect(await service.deliver("later", notify)).toBe("suppressed");
      expect(notices).toEqual(["Task/feedback"]);
      await replace(group(true), 2);
      expect((await get("Task/feedback")).status).toBe(200);
      await replace(
        tokenToBasic({ ...token, revoked: new Date().toISOString() }),
        1
      );
      expect((await get("Task/feedback")).status).toBe(401);
      expect((await send()).status).toBe(401);
      expect((await batch()).status).toBe(401);
      expect(
        await db`select * from outbox where key='Task/feedback'`
      ).toHaveLength(1);
    } finally {
      await server.stop(true);
      await db.close();
    }
  },
  15000
);

test.skipIf(!url)(
  "picked identities use the same snapshot as grants and data, historical attribution still requires a public account",
  async () => {
    const dsn = new URL(url!);
    const admin = new SQL(dsn.href);
    const name = "identity_" + crypto.randomUUID().replaceAll("-", "");
    dsn.pathname = "/" + name;
    const db = new SQL(dsn.href);
    const key = "Practitioner/picker";
    const person = { resourceType: "Practitioner", id: "picker" };
    const check = (id = key) => scopedRead(db, tx => viewer(tx, id), async (_, grant) => grant);
    const write = (active?: boolean) => transaction(db, { actor: "fixture", scope: "public" }, {
      resourceType: "Bundle", type: "transaction",
      entry: [active === undefined
        ? { request: { method: "DELETE", url: key } }
        : { request: { method: "PUT", url: key }, resource: { ...person, active } }],
    });
    await admin.unsafe("create database " + name);
    try {
      await initialize(db);
      await seed(db, [
        { scope: "public", resource: person },
        { scope: "restricted", resource: { ...person, id: "hidden" } },
      ]);
      expect(await publicPractitioner(db, "Practitioner/hidden", true)).toBeUndefined();
      expect(await publicPractitioner(db, "Practitioner/missing", true)).toBeUndefined();
      for (const id of ["Practitioner/hidden","Practitioner/missing","Basic/picker","Practitioner/picker/_history/1"])
        await expect(check(id)).rejects.toMatchObject({status:401});
      const initial = await check();
      expect(initial.actor).toBe(key);
      // A concurrent deactivation commits between two reads in one snapshot.
      await db.begin("isolation level repeatable read read only", async (tx) => {
        const before = await viewer(tx, key);
        await write(false);
        expect(await viewer(tx, key)).toEqual(before);
      });
      await expect(check()).rejects.toMatchObject({ status: 401 });
      expect(await publicPractitioner(db, key)).toBeUndefined();
      expect(Number(await publicPractitioner(db, key, true))).toBe(2);
      await write(true);
      expect((await check()).epoch).not.toBe(initial.epoch);
      await write();
      expect(await publicPractitioner(db, key, true)).toBeUndefined();
      await expect(check()).rejects.toMatchObject({ status: 401 });
    } finally {
      await db.close();
      await admin.unsafe("drop database " + name);
      await admin.close();
    }
  }, 15000
);
