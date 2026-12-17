import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { EXT_AGENT, tokenToBasic, viaOf } from "../../agent/model";
import { editPolicy } from "../../community/authority";
import { COMMUNITY, EXT, SYS_ISSUE_KEY, taskToIssue } from "../../model";
import { policyResource } from "../access";
import { provisionDecisions } from "../../../scripts/engine-decision-provision";
import { decisionFixtures } from "../decisions";
import { withRuntimeRoles } from "../roles/fixture";
import { Engine, seed } from "../store";
import { validateResource } from "../wire";
import { ScopedService } from "./index";

const base = "http://localhost/fhir";
const task = "Task/feedback";
const populate = task + "/$populate?transition=edit-issue";
const item = (linkId: string, ...answer: object[]) => ({ linkId, answer });
const clear = (field: string) => item("clear-" + field, { valueBoolean: true });
const summary = item("summary", { valueString: "Clarify time zone handling" });
const changes = [
  summary,
  item("description", { valueString: "Specify a UTC offset in the example." }),
  item("priority", { valueCoding: { code: "urgent" } }),
  item("assignee", { valueReference: { reference: "Practitioner/sam" } }),
  item("labels", { valueString: "example" }, { valueString: "timezone" }),
];

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "edit-issue validates without writing, preserves restricted Task data, and records exactly one revision per edit",
  async () => {
    await withRuntimeRoles(async (owner, read, write) => {
      const { seed: resources } = await decisionFixtures();
      const issue = resources.find(r => r.resourceType === "Task");
      const secondary = { text: "An independent editorial note.", time: "2026-11-01T09:10:00Z" };
      issue.note.push(secondary);
      issue.language = "en";
      issue.meta.tag = [{ system: "https://example.org/source", code: "retained" }];
      issue.meta.security = [{ system: "https://example.org/audience", code: "members" }];
      issue.extension = issue.extension.filter((e: any) => e.url !== EXT.issueSpace &&
        !(e.url === EXT.issueField && e.extension.some((v: any) => v.valueCode === "workgroup")));
      issue.extension.push({ url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc" } },
        { url: EXT.sourceAttachmentUnavailable, valueBoolean: true });
      for (const r of resources) if (r.resourceType === "Practitioner") r.active = true;

      const pepper = crypto.randomUUID(), tracker = "Basic/tracker-fhir";
      const simple = structuredClone(issue);
      simple.id = "simple";
      simple.note = simple.note.slice(0, 1);
      simple.identifier.find((i: any) => i.system === SYS_ISSUE_KEY).value = "FHIR-2";
      const users = ["drew", "sam"];
      const headers = new Map<string, string>();
      const tokens = [...users, "simple"].map(id => {
        const secret = randomBytes(32).toString("base64url");
        headers.set(id, "Bearer jft_" + id + "." + secret);
        return tokenToBasic({
          id, owner: id === "simple" ? "drew" : id, device: "scribe", label: "Edit test",
          scope: id === "simple" ? "issue:simple" : "issue:feedback",
          created: "2025-01-01T00:00:00Z", expires: "2099-01-01T00:00:00Z",
          secretHash: createHmac("sha256", pepper).update(secret).digest("base64url"),
        });
      });
      const policy = policyResource({
        scope: "restricted", id: "policy", root: tracker,
        readers: [{ kind: "group", reference: "Group/readers" }], managers: ["Practitioner/sam"],
      });
      const readers = {
        resourceType: "Group", id: "readers", type: "practitioner", actual: true, active: true,
        member: users.map(id => ({ entity: { reference: "Practitioner/" + id } })),
      };
      await seed(owner, [
        ...resources.map(resource => ({
          resource, scope: resource === issue || resource.id === "tracker-fhir" ? "restricted" : "public",
        })),
        { scope: "restricted", resource: simple },
        { scope: "public", resource: { resourceType: "Practitioner", id: "retired", active: false } },
        { scope: "public", resource: { resourceType: "Organization", id: "pc", active: true, name: "Patient Care" } },
        ...[policy, readers, ...tokens].map(resource => ({ scope: "authority", resource })),
      ]);

      const service = new ScopedService(write, base, pepper);
      const get = (path: string, practitioner?: string) =>
        service.handle(new Request(base + "/" + path), practitioner && "Practitioner/" + practitioner);
      const call = (actor: string, path: string, init: RequestInit = {}) =>
        service.handle(new Request(base + "/" + path, {
          ...init, headers: { authorization: headers.get(actor)!, ...init.headers },
        }));
      expect((await get(populate)).status).toBe(404);
      expect((await call("drew", populate)).status).toBe(403);
      await seed(owner, [{
        scope: "authority", resource: editPolicy({ id: "edit", tracker, editors: ["Practitioner/drew"] }),
      }]);
      expect((await get(populate, "sam")).status).toBe(403);
      expect((await call("sam", task)).status).toBe(200);
      expect((await call("sam", populate)).status).toBe(403);
      expect((await get(populate, "drew")).status).toBe(200);
      const response = await call("drew", populate);
      expect(response.status, await response.clone().text()).toBe(200);
      const form: any = await response.json();
      validateResource(form);
      const [question, answer] = form.parameter.map((p: any) => p.resource);
      expect(question.resourceType).toBe("Questionnaire");
      expect(answer.subject.reference).toBe(task);
      expect(answer.questionnaire).toBe(question.url + "|" + question.version);
      expect(answer.item).toEqual([
        item("summary", { valueString: issue.description }),
        item("description", { valueString: issue.note[0].text }),
        item("priority", { valueCoding: { code: issue.priority } }),
      ]);
      for (const change of changes) expect(question.item.map((i: any) => i.linkId)).toContain(change.linkId);

      expect(question.item.map((i: any) => i.linkId)).not.toContain("clear-description");
      const submit = ({ actor = "drew", target = task, preview = false, key = "edit-1", version = 1, items = changes, override = {} } = {}) =>
        call(actor, target + (preview ? "/$validate-transition" : "/$transition"), {
          method: "POST",
          headers: {
            "content-type": "application/fhir+json",
            ...(version && { "if-match": 'W/"' + version + '"' }),
            ...(key && { "idempotency-key": key }),
          },
          body: JSON.stringify({
            resourceType: "Parameters",
            parameter: [
              { name: "transition", valueCode: "edit-issue" },
              { name: "questionnaireResponse", resource: {
                resourceType: "QuestionnaireResponse", status: "completed",
                questionnaire: answer.questionnaire, subject: answer.subject, item: items, ...override,
              } },
            ],
          }),
        });
      const counts = async () => (await owner`select
        (select count(*)::int from revision) as revisions,
        (select count(*)::int from resource) as resources,
        (select count(*)::int from receipt) as receipts,
        (select count(*)::int from outbox) as events`)[0];
      const editGrant = (directOnly: boolean, version: number) => provisionDecisions(owner, "Practitioner/sam", JSON.stringify({
        resourceType: "Bundle", type: "transaction", entry: [{
          request: { method: "PUT", url: "Basic/edit", ifMatch: 'W/"' + version + '"' },
          resource: editPolicy({ id: "edit", tracker, editors: ["Practitioner/drew"], directOnly }),
        }],
      }), false);
      await editGrant(true, 1);
      expect((await get(populate, "drew")).status).toBe(200);
      expect((await call("drew", populate)).status).toBe(403);
      expect((await submit({ key: "direct-only" })).status).toBe(403);
      await editGrant(false, 2);
      const baseline = await counts();
      const original = await (await call("drew", task)).json();
      expect((await submit({ actor: "sam" })).status).toBe(403);
      expect((await submit({ key: "" })).status).toBe(400);
      expect((await submit({ version: 0 })).status).toBe(428);
      for (const preview of [true, false]) {
        expect((await submit({ preview, override: { subject: { reference: "Task/other" } } })).status).toBe(422);
        expect((await submit({ preview, override: { author: { reference: "Practitioner/sam" } } })).status).toBe(422);
        expect((await submit({ preview, override: { questionnaire: question.url + "|changed" } })).status).toBe(422);
        for (const items of [
          [item("summary", { valueString: issue.description })],
          [item("labels", { valueString: "example" }, { valueString: " example " })],
          [item("assignee", { valueReference: { reference: "Practitioner/retired" } })],
          [summary, summary],
          [clear("description")],
          [changes[3], clear("assignee")],
          [item("priority", { valueCoding: { code: "unknown" } })],
          [item("responsible-unit", { valueReference: { reference: "Organization/pc" } })],
          [item("assignee", { valueReference: { reference: "Practitioner/missing" } })],
        ]) {
          const failure = await submit({ preview, items });
          expect(failure.status, JSON.stringify(items)).toBe(422);
          expect((await failure.json() as any).resourceType).toBe("OperationOutcome");
        }
      }
      const preview = await submit({ preview: true, key: "" });
      expect(preview.status, await preview.clone().text()).toBe(200);
      expect((await preview.json() as any).resourceType).toBe("OperationOutcome");
      expect(await counts()).toEqual(baseline);
      expect(await (await call("drew", task)).json()).toEqual(original);

      const result = await submit();
      expect(result.status, await result.clone().text()).toBe(200);
      expect(result.headers.get("etag")).toBe('W/"2"');
      const edited: any = await result.json();
      validateResource(edited);
      expect(taskToIssue(edited)).toMatchObject({
        summary: "Clarify time zone handling", description: "Specify a UTC offset in the example.",
        assignee: "sam", modifiedBy: "drew", priority: "urgent", labels: ["example", "timezone"],
      });
      function preserved(t: any) {
        const { meta, extension, note, owner, description, priority, lastModified, text, ...other } = t;
        return { ...other, tag: meta.tag, security: meta.security, notes: note.slice(1),
          extension: extension.filter((e: any) => e.url !== EXT_AGENT.via && e.url !== EXT.modifiedBy && e.url !== EXT.label) };
      }
      expect(preserved(edited)).toEqual(preserved(original));
      expect(edited.text.div).toContain("Specify a UTC offset in the example.");
      expect(viaOf(edited)).toEqual({ device: "scribe", label: "Edit test" });
      expect((await get(task)).status).toBe(404);
      expect(await (await get(task, "sam")).json()).toEqual(edited);
      const refreshed: any = await (await get(populate, "drew")).json();
      expect(refreshed.parameter[1].resource.item).toEqual(changes);
      const committed = await counts();
      expect(committed).toMatchObject({ revisions: baseline.revisions + 3, resources: baseline.resources + 2,
        receipts: baseline.receipts + 1 });
      expect(await (await submit()).json()).toEqual(edited);
      expect((await submit({ items: [summary] })).status).toBe(409);
      expect((await submit({ key: "stale" })).status).toBe(412);
      expect((await submit({ key: "", preview: true })).status).toBe(412);
      expect(await counts()).toEqual(committed);

      const engine = new Engine(read, base);
      const access = { actor: "reader", epoch: "1", scopes: ["public", "restricted"] };
      const evidence = async (type: string) => {
        const bundle = await engine.search(access, type);
        expect(bundle.total).toBe(1);
        expect((await engine.search({ ...access, scopes: ["public"] }, type)).total).toBe(0);
        return bundle.entry[0].resource;
      };
      const record = await evidence("QuestionnaireResponse"), proof = await evidence("Provenance");
      expect(record.author.reference).toBe("Practitioner/drew");
      expect(record.subject.reference).toBe(task);
      expect(record.item).toEqual(changes);
      expect(proof.recorded).toBe(record.authored);
      expect(proof.activity.coding[0].code).toBe("edit-issue");
      expect(proof.agent.some((a: any) => a.who?.reference === "Practitioner/drew")).toBe(true);
      expect(record.questionnaire).toBe(answer.questionnaire);
      expect(proof.target.map((t: any) => t.reference)).toEqual([
        task + "/_history/2", "QuestionnaireResponse/" + record.id + "/_history/1",
      ]);

      const cleared = await submit({ version: 2, key: "clear", items: [
        clear("assignee"), clear("labels"),
      ] });
      expect(cleared.status, await cleared.clone().text()).toBe(200);
      const current: any = await cleared.json();
      expect(current.owner).toBeUndefined();
      expect(taskToIssue(current)).toMatchObject({ labels: [], description: "Specify a UTC offset in the example.", priority: "urgent",
        summary: "Clarify time zone handling" });
      expect(current.note).toContainEqual(secondary);
      expect(await (await submit()).json()).toEqual(edited);
      expect(await (await call("drew", task)).json()).toEqual(current);
      const history = await engine.history(access, task + "/_history");
      expect(history.total).toBe(3);
      expect(history.entry[1].resource).toEqual(edited);
      expect(history.entry[2].resource).toEqual(original);

      // With no secondary note to displace, clearing the description is allowed.
      const target = "Task/simple";
      const path = target + "/$populate?transition=edit-issue";
      expect((await call("drew", path)).status).toBe(404);
      const simpleForm: any = await (await call("simple", path)).json();
      const [q, qr] = simpleForm.parameter.map((p: any) => p.resource);
      expect(q.item.map((i: any) => i.linkId)).toContain("clear-description");
      const remove = await submit({ actor: "simple", target, key: "clear-description",
        override: { subject: qr.subject, questionnaire: qr.questionnaire }, items: [clear("description")] });
      expect(remove.status, await remove.clone().text()).toBe(200);
      expect(taskToIssue(await remove.json()).description).toBe("");
    });
  },
  15000
);
