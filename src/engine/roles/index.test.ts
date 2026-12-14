import { SQL } from "bun";
import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { tokenToBasic } from "../../agent/model";
import { Engine, initialize, seed } from "../store";
import { decisionFixtures } from "../decisions";
import { policyResource } from "../access";
import { ScopedService } from "../service";
import { installEvents, registerConsumer } from "../events";
import { installRuntimeRoles } from "./index";

const url = process.env.ENGINE_TEST_DB;
test.skipIf(!url)(
  "workflow and reader logins operate without ownership or authority writes",
  async () => {
    const admin = new SQL(url!);
    const stem = "roles_" + randomBytes(8).toString("hex");
    const migration = stem + "_migration",
      reader = stem + "_read",
      workflow = stem + "_workflow";
    const connections: SQL[] = [];
    const logins = [migration, reader, workflow];
    try {
      for (const role of logins) {
        const password = randomBytes(24).toString("hex");
        await admin.unsafe("create role " + role + " login noinherit password '" + password + "'");
        if (role !== migration)
          await admin.unsafe("grant engine_reader to " + role + " with inherit false, set true");
        const dsn = new URL(url!);
        dsn.pathname = "/" + stem;
        dsn.username = role;
        dsn.password = password;
        connections.push(new SQL(dsn.href, { max: 1 }));
      }
      await admin.unsafe("create database " + stem + " owner " + migration);
      const [owner, read, write] = connections;
      await initialize(owner);
      await installEvents(owner);
      await installRuntimeRoles(owner, { reader, workflow });
      const secret = randomBytes(32).toString("base64url"),
        pepper = crypto.randomUUID();
      const token = tokenToBasic({
        id: "chair",
        owner: "drew",
        device: "scribe",
        label: "Chair",
        scope: "issue:feedback",
        created: "2026-01-01T00:00:00Z",
        expires: "2099-01-01T00:00:00Z",
        secretHash: createHmac("sha256", pepper).update(secret).digest("base64url"),
      });
      const rule = policyResource({
        scope: "restricted",
        id: "policy",
        root: "Basic/tracker-fhir",
        readers: [{ kind: "person", reference: "Practitioner/drew" }],
        managers: ["Practitioner/sam"],
      });
      const fixture = await decisionFixtures();
      await seed(owner, [
        ...fixture.seed.map((resource) => ({
          resource,
          scope: resource.resourceType === "Task" || resource.id === "tracker-fhir" ? "restricted" : "public",
        })),
        { scope: "authority", resource: rule },
        { scope: "authority", resource: token },
      ]);
      await registerConsumer(owner, { id: "notice", actor: "Basic/chair", kinds: ["Task"] });
      const base = "http://localhost/fhir";
      const engine = new Engine(read, base);
      const access = { actor: "test", epoch: "1", scopes: ["public", "restricted", "authority"] };
      expect((await engine.search(access, "Task")).total).toBeGreaterThan(0);
      await expect(engine.read(access, "Basic/chair")).rejects.toMatchObject({ status: 404 });
      expect((await engine.search({ ...access, scopes: ["public"] }, "Task")).total).toBe(0);
      await expect(read`select * from revision`).rejects.toThrow();
      const service = new ScopedService(write, base, pepper);
      const call = (path: string, opts: RequestInit = {}) =>
        service.handle(
          new Request(base + "/" + path, {
            ...opts,
            headers: { authorization: "Bearer jft_chair." + secret, ...opts.headers },
          })
        );
      expect((await call("Basic/chair")).status).toBe(404);
      const current = await call("Task/feedback");
      expect(current.status).toBe(200);
      const step = fixture.submissions.change;
      const answer = step.bundle.entry[1].resource;
      const send = () =>
        call("Task/feedback/$transition", {
          method: "POST",
          headers: {
            "if-match": current.headers.get("etag")!,
            "content-type": "application/fhir+json",
            "idempotency-key": "one",
          },
          body: JSON.stringify({
            resourceType: "Parameters",
            parameter: [
              { name: "transition", valueCode: step.expected.transition },
              {
                name: "questionnaireResponse",
                resource: {
                  resourceType: "QuestionnaireResponse",
                  questionnaire: answer.questionnaire,
                  status: "completed",
                  item: answer.item,
                },
              },
            ],
          }),
        });
      const result = await send();
      expect(result.status, await result.clone().text()).toBe(200);
      expect((await send()).headers.get("etag")).toBe('W/"2"');
      expect((await engine.history(access, "Task/feedback/_history")).total).toBe(2);
      expect(
        await service.deliver("notice", async (n) => {
          expect(n.key).toBe("Task/feedback");
        })
      ).toBe("delivered");
      expect((await write`select current_user as name`)[0].name).toBe(workflow);
      for (const denied of [
        "update resource set current_version=2 where key='Basic/chair'",
        "update resource set current_version=2 where key='Group/community'",
        "update revision set body=null where key='Task/feedback'",
        "insert into resource(key,kind,scope,current_version) values ('Basic/test','Basic','authority',1)",
        "insert into revision(key,scope,version,body) values ('Basic/chair','authority',2,'{}')",
        "update decision_guard set singleton=true",
        "update index_state set singleton=true",
        "delete from event_consumer",
        "delete from outbox",
        "create table unexpected (key text)",
      ])
        await expect(write.unsafe(denied)).rejects.toMatchObject({ errno: "42501" });
      expect(
        (await owner`select current_version from resource where key='Basic/chair'`)[0].current_version
      ).toBe(1);
    } finally {
      await Promise.all(connections.map((c) => c.close()));
      await admin.unsafe("drop database if exists " + stem + " with (force)");
      for (const role of logins) await admin.unsafe("drop role if exists " + role);
      await admin.close();
    }
  },
  15000
);
