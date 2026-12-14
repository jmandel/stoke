import { SQL } from "bun";
import { test, expect } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { tokenToBasic } from "../../agent/model";
import { policyResource, authorityScope } from "../access";
import { decisionFixtures } from "../decisions";
import { initialize, seed } from "../store";
import { transaction } from "../commit";
import { installEvents, registerConsumer } from "../events";
import { ScopedService } from "./index";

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
      const cs: any = await (await get("metadata")).json();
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
      const step = fixture.submissions.change;
      const answer = step.bundle.entry[1].resource;
      const send = () =>
        fetch(base + "/Task/feedback/$transition", {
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
      await replace(group(false), 1);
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
