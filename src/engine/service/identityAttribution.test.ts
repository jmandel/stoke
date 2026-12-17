import { expect, test } from "bun:test";
import { provisionWorkContacts } from "../../../scripts/engine-account-provision";
import { provenanceAgents } from "../../agent/server";
import { reviewScope, stewardRoster } from "../../community/account";
import { actionSystem, reviewForm } from "../../community/identityReview";
import { fieldChangeRecords } from "../../workflow/source-field";
import { policyResource } from "../access";
import { transaction } from "../commit";
import { registerConsumer } from "../events";
import { withRuntimeRoles } from "../roles/fixture";
import { seed } from "../store";
import { validateResource } from "../wire";
import { identityBindings } from "./contact";
import { ScopedService } from "./index";

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "stewards can reverse one private imported-event attribution without moving authorship or authority",
  async () =>
    withRuntimeRoles(async (db, _read, workflow) => {
      const base = "http://localhost/fhir/",
        bindings = '{"first":91,"second":92,"alex":93,"reader":94}';
      const opts = [base.slice(0, -1), "test", undefined, undefined, true, identityBindings(bindings)] as const;
      const service = new ScopedService(db, ...opts);
      const ordinary = new ScopedService(workflow, ...opts);
      const original = "Practitioner/alex",
        proposed = "Practitioner/lee";
      const issue = {
        resourceType: "Task",
        id: "jira-fhir-1",
        status: "completed",
        intent: "order",
        requester: { reference: original },
      };
      const event = (id: string, method: "import" | "github") => {
        const [e] = fieldChangeRecords(
          "Task/" + issue.id,
          { id, items: [{ field: "Scheduling", toString: "Monday" }] },
          "2024-01-01T10:00:00Z"
        );
        const [author] = provenanceAgents("alex", method);
        return { ...e, agent: [{ ...author, who: { ...author.who, display: "Alex" } }] };
      };
      const history = event("123", "import"),
        signed = event("124", "github"),
        other = event("125", "import");
      const stewards = ["first", "second", "alex"];
      const owner = "Practitioner/first",
        reviewer = "Practitioner/second";
      await seed(db, [
        ...[...stewards, "lee", "reader"].map((id) => ({
          scope: "public",
          resource: { resourceType: "Practitioner", id, active: true },
        })),
        ...[issue, history, signed, other].map((resource) => ({ scope: "public", resource })),
        { scope: "private", resource: { resourceType: "Group", id: "private", type: "person", actual: true } },
        {
          scope: "authority",
          resource: policyResource({
            id: "protected",
            root: "Group/private",
            scope: "private",
            managers: [original],
            readers: [{ kind: "person", reference: original }],
          }),
        },
      ]);
      await provisionWorkContacts(db, { stewards, identityReview: true, employments: [] }, bindings);
      await registerConsumer(db, { id: "ordinary", actor: reviewer, kinds: ["Task", "Basic", "Provenance"] });
      const outside = () => db`select key,version,scope,body from revision where scope<>${reviewScope} order by key,version`;
      const before = await outside();
      const get = (path: string) => new Request(base + path);
      const unchanged = async () => {
        expect((await ordinary.handle(get("Group/private"), original)).status).toBe(200);
        expect((await ordinary.handle(get("Group/private"), proposed)).status).toBe(404);
        const recorded = await ordinary.handle(get("Provenance/" + history.id), proposed);
        expect((await recorded.json()).agent[0].who.reference).toBe(original);
      };
      await unchanged();
      const post = (path: string, key: string, parameter: object[], etag?: string) =>
        new Request(base + path, {
          method: "POST",
          headers: { "content-type": "application/fhir+json", "idempotency-key": key, ...(etag && { "if-match": etag }) },
          body: JSON.stringify({ resourceType: "Parameters", parameter }),
        });
      const check = (req: Request) => service.handle(req, reviewer, "github", 92);
      const submit = (req: Request) => service.handle(req, owner, "github", 91);
      const metadata = await (await check(get("metadata"))).json();
      const operations = metadata.rest[0].resource.find((r: any) => r.type === "Task").operation.map((op: any) => op.name);
      expect(operations).toContain("attribution-plan");
      expect(operations).toContain("confirm-attribution");
      expect(await (await service.handle(get("metadata"), reviewer)).text()).not.toContain("attribution-plan");
      const ref = (linkId: string, key: string) => ({
        linkId,
        answer: [{ valueReference: { reference: key + "/_history/1" } }],
      });
      const file = async (key: string, split: boolean, proof = history) => {
        const response = await submit(
          post("Task/$request-identity-review", key, [
            {
              name: "questionnaireResponse",
              resource: {
                resourceType: "QuestionnaireResponse",
                status: "completed",
                questionnaire: reviewForm.url + "|" + reviewForm.version,
                item: [
                  {
                    linkId: "action",
                    answer: [{ valueCoding: { system: actionSystem, code: split ? "split-people" : "merge-people" } }],
                  },
                  ref(split ? "source" : "retire", original),
                  ref(split ? "destination" : "retain", proposed),
                  ref("evidence", proof.resourceType + "/" + proof.id),
                  { linkId: "reason", answer: [{ valueString: "Historical actor disputed" }] },
                ],
              },
            },
          ])
        );
        expect(response.status).toBe(200);
        return "Task/" + (await response.json()).id;
      };
      const merge = await file("merge", false),
        split = await file("split", true);
      const path = (task: string) => task + "/$attribution-plan";
      expect((await check(get(path(await file("signed", false, signed))))).status).toBe(409);
      expect((await check(get(path(await file("task", false, issue))))).status).toBe(409);
      const plan = async (task: string) => {
        const response = await check(get(path(task)));
        const data = await response.json();
        expect(response.status, JSON.stringify(data)).toBe(200);
        validateResource(data);
        const parameter = (name: string) => data.parameter.find((f: any) => f.name === name);
        return {
          task,
          etag: response.headers.get("etag")!,
          digest: parameter("digest").valueString,
          expires: parameter("expires").valueInstant,
          decision: parameter("decision").valueCode,
          original: parameter("original").valueReference.reference,
          effective: parameter("effective").valueReference.reference,
          proposed: parameter("proposed").valueReference.reference,
        };
      };
      const m = await plan(merge),
        s = await plan(split);
      const src = original + "/_history/1",
        dst = proposed + "/_history/1";
      expect(m).toMatchObject({ original: src, effective: src, proposed: dst, decision: "apply" });
      const confirm = (p: typeof m, key: string) =>
        post(
          p.task + "/$confirm-attribution",
          key,
          [
            { name: "decision", valueCode: p.decision },
            { name: "digest", valueString: p.digest },
            { name: "expires", valueInstant: p.expires },
            { name: "reason", valueString: "Private review of the source event" },
          ],
          p.etag
        );
      const apply = () => confirm(m, "approve");
      expect((await service.handle(apply(), reviewer)).status).toBe(403);
      expect((await service.handle(apply(), reviewer, "github", 91)).status).toBe(403);
      expect((await service.handle(apply(), "Practitioner/reader", "github", 94)).status).toBe(403);
      expect((await service.handle(apply(), original, "github", 93)).status).toBe(403);
      const token = apply();
      token.headers.set("authorization", "Bearer invalid");
      expect((await check(token)).status).toBe(403);
      expect((await submit(apply())).status).toBe(412);
      expect((await check(confirm({ ...m, etag: "" }, "missing"))).status).toBe(428);
      expect((await check(confirm({ ...m, digest: s.digest }, "swapped"))).status).toBe(412);
      expect((await check(confirm({ ...m, decision: "reverse" }, "wrong"))).status).toBe(412);
      expect((await check(confirm({ ...m, expires: "2025-01-01T00:00:00Z" }, "expired"))).status).toBe(412);
      const [saved, replay] = await Promise.all([check(apply()), check(apply())]);
      const updated = await saved.json();
      expect(saved.status, JSON.stringify(updated)).toBe(200);
      expect(updated.status).toBe("requested");
      expect(updated.output[0].valueReference.reference).toBe(dst);
      expect(await replay.json()).toEqual(updated);
      expect((await check(confirm(m, "stale"))).status).toBe(412);
      expect((await check(confirm({ ...m, decision: "reverse" }, "approve"))).status).toBe(409);
      expect((await check(confirm(s, "competing"))).status).toBe(409);
      await unchanged();
      const undo = await plan(merge);
      expect(undo).toMatchObject({ original: src, effective: dst, proposed: src, decision: "reverse" });
      const hold = () =>
        check(post(merge + "/$request-evidence", "hold", [{ name: "reason", valueString: "Wait" }], undo.etag));
      expect((await hold()).status).toBe(409);
      expect((await check(confirm(undo, "undo"))).status).toBe(200);
      expect(await plan(merge)).toMatchObject({ original: src, effective: src, proposed: dst, decision: "apply" });
      expect((await check(confirm(s, "competing"))).status).toBe(412);
      const splitPlan = await plan(split);
      expect((await check(confirm(splitPlan, "split-confirm"))).status).toBe(200);
      expect(await plan(split)).toMatchObject({ original: src, effective: dst, proposed: src, decision: "reverse" });
      const changes =
        await db`select key,version from revision where scope=${reviewScope} and key like 'Basic/attr-%' order by version`;
      expect(changes).toHaveLength(3);
      const proofs = await db`select body from revision where scope=${reviewScope} and key like 'Provenance/%'`;
      for (const row of changes) {
        const proof = proofs
          .map((p: any) => JSON.parse(p.body))
          .find((p: any) => p.target.some((t: any) => t.reference === row.key + "/_history/" + row.version));
        expect(proof.agent[0].who.reference).toBe(reviewer);
      }
      // Two new cases may refer to the same source event. Only one can hold
      // the active interpretation, even when no previous Basic exists.
      const raceA = await plan(await file("compete-1", false, other));
      const raceB = await plan(await file("compete-2", true, other));
      const race = await Promise.all([check(confirm(raceA, "race-a")), check(confirm(raceB, "race-b"))]);
      expect(race.filter((r) => r.status === 200)).toHaveLength(1);
      expect(race.filter((r) => r.status === 409 || r.status === 412)).toHaveLength(1);
      await unchanged();
      expect(await outside()).toEqual(before);
      expect(await db`select * from event_delivery`).toHaveLength(0);
      for (const query of ["Basic", "Task", "Provenance", "_history"]) {
        const publicRead = await ordinary.handle(get(query), reviewer, "github", 92);
        expect(publicRead.status).toBe(200);
        const text = await publicRead.text();
        for (const marker of [changes[0].key, "Private review", merge, split, m.digest]) expect(text).not.toContain(marker);
      }
      // A later profile edit cannot silently refresh the reviewed versions.
      // Undoing a previous decision still restores the recorded actor.
      await transaction(
        db,
        { actor: "operator", scope: "public" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              resource: { resourceType: "Practitioner", id: "lee", active: true, name: [{ text: "Lee" }] },
              request: { method: "PUT", url: proposed, ifMatch: 'W/"1"' },
            },
          ],
        }
      );
      const staleUndo = await plan(split);
      expect((await check(confirm(staleUndo, "undo-after-edit"))).status).toBe(200);
      expect((await check(get(path(split)))).status).toBe(412);
      await transaction(
        db,
        { actor: "operator", scope: "authority" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [{ request: { method: "DELETE", url: stewardRoster } }],
        }
      );
      expect((await check(confirm(splitPlan, "split-confirm"))).status).toBe(403);
      expect((await check(get(path(split)))).status).toBe(403);
    }, 4),
  20000
);
