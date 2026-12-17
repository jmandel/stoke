import { expect, test } from "bun:test";
import { intakePolicy } from "../../community/intake";
import { responseFrom } from "../../forms/model";
import { basicToTracker, trackerToBasic } from "../../model";
import { policyResource } from "../access";
import { executeCommand, transaction } from "../commit";
import { decisionFixtures } from "../decisions";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { parseResource, serializeResource } from "../wire";
import { ScopedService } from "./index";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "a lost filing reply and a change of audience cannot redirect the same request into a replacement tracker",
  async () => {
    await withRuntimeRoles(async (owner, _reader, workflow) => {
      const { seed: resources } = await decisionFixtures();
      const actor = "Practitioner/drew";
      const first = "Basic/tracker-fhir", second = "Basic/replacement";
      const original = resources.find(r => r.resourceType === "Basic" && r.id === "tracker-fhir");
      const visibility = (scope: string, root: string) => policyResource({
        id: "access-" + scope, scope, root, managers: ["Practitioner/sam"],
        readers: [{ kind: "person", reference: actor }],
      });
      for (const resource of resources) if (resource.resourceType === "Practitioner") resource.active = true;
      await seed(owner, [
        ...resources.filter(r => r !== original && !["Group", "Task"].includes(r.resourceType))
          .map(resource => ({ resource, scope: "public" })),
        { resource: original, scope: "first" },
        { resource: visibility("first", first), scope: "authority" },
        { resource: intakePolicy(first, [actor], "file-first"), scope: "authority" },
      ]);
      const base = "http://localhost/fhir";
      const service = new ScopedService(workflow, base, crypto.randomUUID());
      const get = (path: string) => service.handle(new Request(base + "/" + path), actor);
      const populate = async () => {
        const form = await get("Task/$populate?tracker=FHIR&transition=create");
        expect(form.status).toBe(200);
        return (await form.json()).parameter.find((p: any) => p.name === "questionnaire").resource;
      };
      const q = await populate();
      const body = JSON.stringify({
        resourceType: "Parameters",
        parameter: [
          { name: "tracker", valueString: "FHIR" },
          { name: "transition", valueCode: "create" },
          { name: "questionnaireResponse", resource: responseFrom(q, {
            summary: "Feedback for the original team", description: "Original team only.",
            type: "change-request", specification: ["FHIR-core"],
          }) },
        ],
      });
      const submit = (key = "lost", payload = body) => service.handle(new Request(base + "/Task/$create", {
        method: "POST", headers: { "content-type": "application/fhir+json", "idempotency-key": key }, body: payload,
      }), actor);
      // The browser never saw the reply. The first Task and receipt are durable.
      const originalReply = await submit();
      expect(originalReply.status).toBe(200);
      const task = (await originalReply.json()).entry[0].resource;

      // Simulate a pre-upgrade receipt for an unbound form. A conditional
      // match records the receipt against the original Task without a new write.
      const legacy = body.replace("/tracker/tracker-fhir/", "/");
      expect(legacy).not.toBe(body);
      const { system, value } = task.identifier[0];
      const ifNoneExist = new URLSearchParams({ identifier: system + "|" + value }).toString();
      const saved = await executeCommand(owner, { scope: "first", actor, key: "legacy" },
        "community-create", serializeResource(parseResource(legacy)), async () => async () => ({
          resourceType: "Bundle", type: "transaction",
          entry: [{ resource: task, request: { method: "POST", url: "Task", ifNoneExist } }],
        }));
      expect(saved.entry[0].resource.id).toBe(task.id);
      expect(await (await submit("legacy", legacy)).json()).toEqual(saved);
      await transaction(owner, { scope: "authority", actor: "fixture" }, {
        resourceType: "Bundle", type: "transaction",
        entry: [{ request: { method: "DELETE", url: "Basic/access-first" } }],
      });
      // The replacement has the same short key and workflow but a different
      // audience and number series. Exactly one tracker is visible at a time.
      await seed(owner, [
        { resource: trackerToBasic({ ...basicToTracker(original), id: "replacement", counter: 20 }), scope: "second" },
        { resource: visibility("second", second), scope: "authority" },
        { resource: intakePolicy(second, [actor], "file-second"), scope: "authority" },
      ]);
      expect((await get(first)).status).toBe(404);
      expect((await get(second)).status).toBe(200);
      const retried = await submit();
      expect(retried.status).toBe(409);
      expect((await retried.json()).resourceType).toBe("OperationOutcome");
      // Neither a delayed submission nor a legacy retry can create here.
      expect((await submit("delayed")).status).toBe(409);
      expect((await submit("legacy", legacy)).status).toBe(409);
      const replacementForm = await populate();
      expect(replacementForm.url).not.toBe(q.url);
      expect(replacementForm.version).toBe(q.version);
      const created = await owner<{ scope: string }[]>`select scope from resource where kind='Task' order by scope`;
      expect(created.map(r => r.scope)).toEqual(["first"]);
      expect(basicToTracker(await (await get(second)).json()).counter).toBe(20);

      // Reusing the key within the original scope would hit the receipt. The
      // replacement grant must not authorize a replay for a different Basic.
      await transaction(owner, { scope: "first", actor: "fixture" }, {
        resourceType: "Bundle", type: "transaction",
        entry: [{
          request: { method: "PUT", url: first, ifMatch: 'W/"2"' },
          resource: trackerToBasic({ ...basicToTracker(original), key: "FORMER", counter: 2 }),
        }],
      });
      const third = "Basic/same-scope";
      await transaction(owner, { scope: "authority", actor: "fixture" }, {
        resourceType: "Bundle", type: "transaction",
        entry: ["access-second", "file-first"].map(id => ({ request: { method: "DELETE", url: "Basic/" + id } })),
      });
      await seed(owner, [
        { resource: trackerToBasic({ ...basicToTracker(original), id: "same-scope", counter: 30 }), scope: "first" },
        { resource: { ...visibility("first", third), id: "restored" }, scope: "authority" },
        { resource: intakePolicy(third, [actor], "file-third"), scope: "authority" },
      ]);
      expect((await populate()).url).not.toBe(q.url);
      expect((await submit()).status).toBe(404);
      expect((await submit("legacy", legacy)).status).toBe(404);
      expect(basicToTracker(await (await get(third)).json()).counter).toBe(30);
    });
  }, 15000
);
