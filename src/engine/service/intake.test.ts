import { expect, test } from "bun:test";
import { intakePolicy } from "../../community/intake";
import { responseFrom } from "../../forms/model";
import { basicToTracker, taskToIssue } from "../../model";
import { policyResource } from "../access";
import { transaction } from "../commit";
import { decisionFixtures } from "../decisions";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { validateResource } from "../wire";
import { ScopedService } from "./index";

const base = "http://localhost/fhir",
  tracker = "Basic/tracker-fhir";
const drew = "Practitioner/drew",
  sam = "Practitioner/sam";
const pop = "Task/$populate?tracker=FHIR&transition=create";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "independent filing is atomic under competing writers, replay and grant loss",
  async () => {
    await withRuntimeRoles(async (owner, _read, write) => {
      const { seed: resources } = await decisionFixtures();
      for (const r of resources)
        if (r.resourceType === "Practitioner") r.active = true;
      const visibility = policyResource({
        scope: "restricted",
        id: "visibility",
        root: tracker,
        managers: [sam],
        readers: [
          { kind: "person", reference: drew },
          { kind: "person", reference: sam },
        ],
      });
      await seed(owner, [
        ...resources
          .filter((r) => r.resourceType !== "Group")
          .map((resource) => ({
            resource,
            scope:
              resource.resourceType === "Task" || resource.id === "tracker-fhir"
                ? "restricted"
                : "public",
          })),
        ...[visibility, intakePolicy(tracker, [drew])].map((resource) => ({
          resource,
          scope: "authority",
        })),
      ]);
      const service = new ScopedService(write, base, crypto.randomUUID());
      const earlier = new ScopedService(write, base, crypto.randomUUID(), undefined, undefined, false);
      const legacy = await (await earlier.handle(new Request(base + "/metadata"))).json();
      validateResource(legacy);
      expect(legacy.contained.some((op:any) => op.code === "create")).toBe(false);
      expect(legacy.contained.find((op:any) => op.code === "populate").type).toBe(false);
      expect((await earlier.handle(new Request(base + "/" + pop), drew)).status).toBe(404);
      const get = (path: string, who?: string) =>
        service.handle(new Request(base + "/" + path), who);
      const cs: any = await (await get("metadata")).json();
      validateResource(cs);
      const create = cs.contained.find((x: any) => x.code === "create");
      expect([create.type, create.instance, create.affectsState]).toEqual([
        true,
        false,
        true,
      ]);
      expect((await get(pop)).status).toBe(401);
      expect((await get(pop, sam)).status).toBe(403);
      expect((await get(pop + "&space=any", drew)).status).toBe(400);
      const form = await get(pop, drew);
      expect(form.status).toBe(200);
      const q = ((await form.json()) as any).parameter.find(
        (p: any) => p.name === "questionnaire"
      ).resource;
      const post = (key: string, summary = "Clarify precision", who = drew) => {
        const qr = responseFrom(q, {
          summary,
          description: "Do we need a zone?",
          type: "change-request",
          specification: ["FHIR-core"],
        });
        qr.authored = "2026-12-01T00:00:00Z";
        return service.handle(
          new Request(base + "/Task/$create", {
            method: "POST",
            headers: {
              "content-type": "application/fhir+json",
              "idempotency-key": key,
            },
            body: JSON.stringify({
              resourceType: "Parameters",
              parameter: [
                { name: "tracker", valueString: "FHIR" },
                { name: "transition", valueCode: "create" },
                { name: "questionnaireResponse", resource: qr },
              ],
            }),
          }),
          who
        );
      };
      const counter = async () =>
        basicToTracker(await (await get(tracker, drew)).json()).counter;
      expect((await post("")).status).toBe(400);
      expect((await post("rejected", "", drew)).status).toBe(422);
      expect((await post("denied", "Example", sam)).status).toBe(403);
      expect(await counter()).toBe(1);
      const results = await Promise.all([
        post("retry"),
        post("other", "Separate"),
        post("retry"),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      const [a, b, c]: any[] = await Promise.all(results.map((r) => r.json()));
      expect(a).toEqual(c);
      const keys: string[] = [];
      for (const response of [a, b]) {
        validateResource(response);
        const [task, qr, proof] = response.entry.map((e: any) => e.resource);
        const issue = taskToIssue(task);
        keys.push(issue.key);
        expect(issue.placement).toEqual({});
        expect(issue.status).toBe("submitted");
        expect(task.requester.reference).toBe(drew);
        expect(task.owner).toBeUndefined();
        expect(qr.subject.reference).toBe("Task/" + task.id);
        expect(proof.agent[0].who.reference).toBe(drew);
        expect((await get("Task/" + task.id)).status).toBe(404);
        expect((await get("Task/" + task.id, sam)).status).toBe(200);
      }
      expect(keys.sort()).toEqual(["FHIR-2", "FHIR-3"]);
      expect((await post("retry", "Changed")).status).toBe(409);
      expect(await counter()).toBe(3);
      const revoke = async (id: string) =>
        transaction(
          owner,
          { scope: "authority", actor: "fixture" },
          {
            resourceType: "Bundle",
            type: "transaction",
            entry: [
              {
                request: {
                  method: "DELETE",
                  url: "Basic/" + id,
                  ifMatch: 'W/"1"',
                },
              },
            ],
          }
        );
      await revoke("intake");
      expect((await post("retry")).status).toBe(403);
      expect((await post("third")).status).toBe(403);
      expect(await counter()).toBe(3);
      await revoke("visibility");
      expect((await post("retry")).status).toBe(404);
      expect((await get(pop, drew)).status).toBe(404);
    }, 4);
  },
  15000
);
