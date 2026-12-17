import { expect, test } from "bun:test";
import { provisionDecisions } from "../../../scripts/engine-decision-provision";
import { createHmac, randomBytes } from "node:crypto";
import { tokenToBasic } from "../../agent/model";
import { decisionPolicy, reassignmentPolicy, verifiedChair } from "../../community/authority";
import { responseFrom } from "../../forms/model";
import type { DecisionCode } from "../../community/decisions";
import { COMMUNITY, EXT, basicToTracker, trackerToBasic, taskToIssue } from "../../model";
import { policyResource } from "../access";
import { transaction } from "../commit";
import { decisionFixtures } from "../decisions";
import { withRuntimeRoles } from "../roles/fixture";
import { Engine, seed } from "../store";
import { validateResource } from "../wire";
import { ScopedService } from "./index";

const base = "http://localhost/fhir",
  task = "Task/feedback";
const pop = task + "/$populate?transition=reassign-unit";
const pc = "Organization/pc",
  oo = "Organization/oo";
const to = (reference: string) => ({
  linkId: "responsible-unit",
  answer: [{ valueReference: { reference, display: "Untrusted display" } }],
});

for (const action of ["resolve-change", "resolve-no-change"] as const) test.skipIf(!process.env.ENGINE_TEST_DB)(
  action + " uses the current chair and preserves a restricted issue across competing requests, receipt replay and revocation",
  async () => {
    await withRuntimeRoles(async (owner, read, write) => {
      const { seed: resources } = await decisionFixtures();
      const issue = resources.find((r) => r.resourceType === "Task");
      issue.owner = { reference: "Practitioner/sam", display: "Sam Park" };
      issue.language = "en";
      issue.meta.tag = [{ system: "https://example.org/source", code: "retained" }];
      issue.meta.security = [{ system: "https://example.org/audience", code: "members" }];
      issue.note.push({ text: "Retain an independent editorial note." });
      issue.extension = issue.extension.filter(
        (e: any) => e.url !== EXT.issueSpace && e.url !== EXT.issueField
      );
      issue.extension.push({ url: COMMUNITY.responsibleUnit, valueReference: { reference: pc } });
      for (const r of resources) if (r.resourceType === "Practitioner") r.active = true;
      const pepper = crypto.randomUUID();
      const headers: Record<string, string> = {};
      const policy = policyResource({
        scope: "restricted",
        id: "policy",
        root: "Basic/tracker-fhir",
        readers: [{ kind: "group", reference: "Group/readers" }],
        managers: ["Practitioner/sam"],
      });
      const readers = {
        resourceType: "Group",
        id: "readers",
        type: "practitioner",
        actual: true,
        active: true,
        member: ["drew", "sam"].map((id) => ({ entity: { reference: "Practitioner/" + id } })),
      };
      const protectedFacts: { resourceType: string; id: string }[] = [
        policy,
        readers,
        reassignmentPolicy({
          id: "assignment",
          editors: ["Practitioner/sam"],
          tracker: "Basic/tracker-fhir",
          mode: "assigned-unit",
          eligible: [pc, oo],
          triage: false,
        }),
      ];
      for (const [actor, unit] of [
        ["drew", pc],
        ["sam", oo],
      ]) {
        const secret = randomBytes(32).toString("base64url");
        headers[actor] = "Bearer jft_" + actor + "." + secret;
        protectedFacts.push(
          tokenToBasic({
            id: actor,
            owner: actor,
            device: "scribe",
            label: "Chair",
            scope: "issue:feedback",
            created: "2025-01-01T00:00:00Z",
            expires: "2099-01-01T00:00:00Z",
            secretHash: createHmac("sha256", pepper).update(secret).digest("base64url"),
          }),
          verifiedChair({
            id: actor,
            practitioner: "Practitioner/" + actor,
            unit,
            start: "2001-01-01",
            end: "2099-12-31",
          })
        );
      }
      await seed(owner, [
        ...resources.map((resource) => ({
          resource,
          scope:
            resource.resourceType === "Task" || resource.id === "tracker-fhir" ? "restricted" : "public",
        })),
        ...protectedFacts.map((resource) => ({ scope: "authority", resource })),
        ...["pc", "oo"].map((id) => ({
          scope: "public",
          resource: { resourceType: "Organization", id, active: true, name: id.toUpperCase() },
        })),
      ]);
      const service = new ScopedService(write, base, pepper);
      const get = (path: string, actor?: string) =>
        service.handle(new Request(base + "/" + path), actor ? "Practitioner/" + actor : undefined);
      const call = (actor: string, path: string, init: RequestInit = {}) =>
        service.handle(
          new Request(base + "/" + path, {
            ...init,
            headers: { authorization: headers[actor], ...init.headers },
          })
        );
      expect((await get(pop)).status).toBe(404);
      expect((await get(pop, "sam")).status).toBe(200); // Named only when acting directly.
      expect((await get(pop, "drew")).status).toBe(200);
      expect((await call("sam", pop)).status).toBe(403);
      expect((await call("drew", "PractitionerRole/drew")).status).toBe(404);
      const response = await call("drew", pop);
      expect(response.status, await response.clone().text()).toBe(200);
      const form: any = await response.json();
      validateResource(form);
      const [question, answer] = form.parameter.map((p: any) => p.resource);
      expect(question.item[0].answerOption).toEqual([{ valueReference: { reference: oo, display: "OO" } }]);
      async function queues(before: number, after: number) {
        for (const [unit, total] of [
          ["pc", before],
          ["oo", after],
        ]) {
          const path = "Task?responsible-unit=Organization/" + unit + "&_summary=count";
          expect(((await (await get(path, "drew")).json()) as any).total).toBe(total);
          expect(((await (await get(path)).json()) as any).total).toBe(0);
        }
      }
      await queues(1, 0);
      const post = (
        actor: string,
        version: number,
        key: string,
        item: any[] = [to(oo)],
        preview = false,
        subject = task
      ) =>
        call(actor, task + (preview ? "/$validate-transition" : "/$transition"), {
          method: "POST",
          headers: {
            "content-type": "application/fhir+json",
            "if-match": 'W/"' + version + '"',
            ...(key ? { "idempotency-key": key } : {}),
          },
          body: JSON.stringify({
            resourceType: "Parameters",
            parameter: [
              { name: "transition", valueCode: "reassign-unit" },
              {
                name: "questionnaireResponse",
                resource: {
                  ...answer,
                  status: "completed",
                  subject: { reference: subject },
                  author: { reference: "Practitioner/sam" },
                  item,
                },
              },
            ],
          }),
        });
      expect((await post("sam", 1, "bad")).status).toBe(403);
      expect((await post("drew", 1, "")).status).toBe(400);
      expect((await post("drew", 1, "bad", [to(pc)])).status).toBe(403);
      expect((await post("drew", 1, "bad", [to(oo)], false, "Task/other")).status).toBe(422);
      expect(
        (await post("drew", 1, "bad", [to(oo), { linkId: "triage", answer: [{ valueBoolean: true }] }]))
          .status
      ).toBe(422);
      const preview = await post("drew", 1, "", [to(oo)], true);
      expect(preview.status, await preview.clone().text()).toBe(200);
      expect((await call("drew", task)).headers.get("etag")).toBe('W/"1"');
      const keys = ["left", "right"];
      const pair = await Promise.all(keys.map((key) => post("drew", 1, key)));
      expect(pair.map((r) => r.status).sort()).toEqual([200, 412]);
      const winner = pair.findIndex((r) => r.ok);
      const result: any = await pair[winner].json();
      for (const field of [
        "identifier",
        "id",
        "code",
        "status",
        "businessStatus",
        "owner",
        "description",
        "priority",
      ])
        expect(result[field]).toEqual(issue[field]);
      const placement = (r: any, url: string) =>
        r.extension.find((x: any) => x.url === url)?.valueReference?.reference;
      expect(placement(result, EXT.issueTracker)).toBe("Basic/tracker-fhir");
      expect(placement(result, COMMUNITY.responsibleUnit)).toBe(oo);
      expect((await get(task)).status).toBe(404);
      expect((await get(pop, "drew")).status).toBe(403);
      expect((await get(pop, "sam")).status).toBe(200);
      expect((await post("drew", 2, "new", [to(pc)])).status).toBe(403);
      await queues(0, 1);
      const replay = await post("drew", 1, keys[winner]);
      expect(await replay.json()).toEqual(result);
      expect((await post("drew", 1, keys[winner], [to(pc)])).status).toBe(409);
      const engine = new Engine(read, base);
      const access = { actor: "reader", epoch: "1", scopes: ["public", "restricted"] };
      const history = await engine.history(access, task + "/_history");
      expect(history.total).toBe(2);
      expect(placement(history.entry[1].resource, COMMUNITY.responsibleUnit)).toBe(pc);
      const evidence = async (type: string) => {
        const bundle = await engine.search(access, type);
        expect(bundle.total).toBe(1);
        return bundle.entry[0].resource;
      };
      const record = await evidence("QuestionnaireResponse"),
        proof = await evidence("Provenance");
      expect(record.author.reference).toBe("Practitioner/drew");
      expect(record.item[0].answer[0].valueReference).toEqual({ reference: oo });
      expect(proof.recorded).toBe(record.authored);
      expect(proof.target.map((t: any) => t.reference)).toEqual([
        task + "/_history/2",
        "QuestionnaireResponse/" + record.id + "/_history/1",
      ]);
      expect((await post("sam", 2, "return", [to(pc)])).status).toBe(200);
      await queues(1, 0);
      // A transfer policy cannot expose decision forms, previous answers or
      // votes. The tracker must opt in separately for this particular action.
      const resolve = task + "/$populate?transition=" + action;
      const change = action === "resolve-change";
      const requestForm = (actor: string) => call(actor, task + "/$populate", {
        method: "POST",
        headers: { "content-type": "application/fhir+json" },
        body: JSON.stringify({
          resourceType: "Parameters",
          parameter: [{ name: "transition", valueCode: action }],
        }),
      });
      expect((await get(resolve, "drew")).status).toBe(403);
      expect((await call("drew", resolve + "&previousOnly=true")).status).toBe(403);
      expect((await requestForm("drew")).status).toBe(403);
      await seed(owner, [{
        scope: "authority",
        resource: decisionPolicy({ id: "resolve", action, editors: ["Practitioner/sam"], tracker: "Basic/tracker-fhir", eligible: [pc, oo] }),
      }]);
      const other = change ? "resolve-no-change" : "resolve-change";
      expect((await get(task + "/$populate?transition=" + other, "drew")).status).toBe(403);
      expect((await get(resolve, "sam")).status).toBe(200);
      expect((await requestForm("sam")).status).toBe(403);
      expect((await get(resolve, "drew")).status).toBe(200);
      const approved = await requestForm("drew");
      expect(approved.status, await approved.clone().text()).toBe(200);
      const params: any = await approved.json();
      const q = params.parameter.find((p: any) => p.name === "questionnaire").resource;
      const resolution = responseFrom(q, {
        ...(change ? {
          resolution: "persuasive", resolutiondescription: "Include a time zone.",
          changecategory: "Correction", changeimpact: "Non-substantive",
        } : {
          resolution: "not-persuasive", "resolutiondescription-required": "Already specified.",
        }),
        vote: {
          votedate: "2026-11-02", votemover: "Sam Park", voteseconder: "Drew Vale",
          votefor: 7, voteagainst: 1, voteabstain: 0,
        },
      }, { subject: { reference: task } });
      const decide = (actor: string, version: number, preview = false, resource = resolution, operation: string = action) =>
        call(actor, task + (preview ? "/$validate-transition" : "/$transition"), {
          method: "POST",
          headers: {
            "content-type": "application/fhir+json",
            "if-match": 'W/"' + version + '"',
            "idempotency-key": operation + "-" + actor + "-" + version,
          },
          body: JSON.stringify({
            resourceType: "Parameters",
            parameter: [
              { name: "transition", valueCode: operation },
              { name: "questionnaireResponse", resource },
            ],
          }),
        });
      expect((await decide("drew", 3, true, { ...resolution, status: "in-progress" })).status).toBe(422);
      expect((await decide("sam", 3, true)).status).toBe(403);
      expect((await decide("sam", 3)).status).toBe(403);
      const valid = await decide("drew", 3, true);
      expect(valid.status, await valid.clone().text()).toBe(200);
      expect((await post("drew", 3, "transfer-before-vote")).status).toBe(200);
      expect((await decide("drew", 3)).status).toBe(412);
      expect((await decide("drew", 4)).status).toBe(403);
      expect((await get(resolve + "&previousOnly=true", "drew")).status).toBe(403);
      expect((await requestForm("sam")).status).toBe(200);
      const confirmed = await decide("sam", 4);
      expect(confirmed.status, await confirmed.clone().text()).toBe(200);
      const resolved: any = await confirmed.json();
      expect(placement(resolved, COMMUNITY.responsibleUnit)).toBe(oo);
      expect(placement(resolved, EXT.issueSpace)).toBeUndefined();
      expect(resolved.owner).toEqual(issue.owner);
      expect(resolved.status).toBe(change ? "in-progress" : "cancelled");
      expect(resolved.executionPeriod).toEqual(change ? issue.executionPeriod : {
        ...issue.executionPeriod, end: resolved.lastModified,
      });
      expect(resolved.businessStatus.coding[0].code).toBe(change ? "resolved-change-required" : "resolved-no-change");
      expect(resolved.meta.tag).toEqual(issue.meta.tag);
      expect(resolved.meta.security).toEqual(issue.meta.security);
      expect(resolved.language).toEqual(issue.language);
      expect(resolved.note).toEqual(issue.note);
      expect(resolved.identifier).toEqual(issue.identifier);
      expect(resolved.meta.versionId).toBe("5");
      expect(await (await decide("sam", 4)).json()).toEqual(resolved);
      const path = (code: string) => task + "/$populate?transition=" + code;
      const prepare = async (actor: string, code: string, values: any) => {
        const res = await call(actor, path(code));
        expect(res.status, await res.clone().text()).toBe(200);
        const form = (await res.json() as any).parameter.find((p: any) => p.name === "questionnaire").resource;
        if (code === "triage") {
          expect(form.url).toEndWith("/tracker/tracker-fhir/community-triage");
          expect(JSON.stringify(form.item)).not.toContain('"workgroup"');
        }
        return responseFrom(form, values, { subject: { reference: task } });
      };
      let version = 5;
      const advance = async (code: string, state: string, values: any, actor = "sam") => {
        const answer = await prepare(actor, code, values);
        const res = await decide(actor, version, false, answer, code);
        expect(res.status, await res.clone().text()).toBe(200);
        const next = await res.json() as any;
        expect(await (await decide(actor, version, false, answer, code)).json()).toEqual(next);
        expect(next.meta.versionId).toBe(String(++version));
        expect(next.businessStatus.coding[0].code).toBe(state);
        expect(placement(next, COMMUNITY.responsibleUnit)).toBe(oo);
        expect(placement(next, EXT.issueTracker)).toBe("Basic/tracker-fhir");
        expect(next.identifier).toEqual(issue.identifier);
        expect(next.meta.security).toEqual(issue.meta.security);
        expect(next.note).toEqual(issue.note);
        return next;
      };
      const indexed = async (filter: string, expected: number) => {
        const search = "Task?responsible-unit=Organization/oo&_summary=count&" + filter;
        expect((await (await get(search, "drew")).json() as any).total).toBe(expected);
        expect((await (await get(search)).json() as any).total).toBe(0);
      };
      expect((await call("sam", path("reopen"))).status).toBe(403);
      const tracker = "Basic/tracker-fhir", eligible = [oo];
      await seed(owner, [
        ...(["reopen", "request-input", "back-to-submitted"] as const).map(action =>
          decisionPolicy({ id: action, action, tracker, eligible })),
        decisionPolicy({ id: "provide", action: "provide-input", allowAssignee: true, tracker, eligible }),
      ].map(resource => ({ scope: "authority", resource })));
      expect((await call("drew", path("reopen"))).status).toBe(403);
      await indexed("resolution=" + (change ? "persuasive" : "not-persuasive"), 1);
      const reopened = await advance("reopen", "triaged", {
        note: "Reconsider the examples.",
        vote: { votedate: "2026-11-05", votemover: "Sam", voteseconder: "Drew", votefor: 12, voteagainst: 0, voteabstain: 1 },
      });
      expect(reopened.owner).toEqual(issue.owner);
      expect(reopened.status).toBe("accepted");
      expect(reopened.statusReason).toBeUndefined();
      expect(reopened.executionPeriod).toEqual(issue.executionPeriod);
      expect(taskToIssue(reopened).fields).toEqual({});
      await indexed("business-status=triaged&resolution:missing=true&status=accepted", 1);
      await indexed("resolution:missing=false", 0);
      const enable = (action: Exclude<DecisionCode, "provide-input">) =>
        seed(owner, [{ scope: "authority", resource: decisionPolicy({ id: action, action, tracker, eligible }) }]);
      expect((await call("sam", path("propose"))).status).toBe(403);
      await enable("propose");
      expect((await call("drew", path("propose"))).status).toBe(403);
      const suggested = await advance("propose", "triaged", {
        resolution: "persuasive", resolutiondescription: "Consider adding this to R7.",
        appliedforversion: ["R7"], changecategory: "Correction", changeimpact: "Non-substantive",
      });
      expect(suggested.owner).toEqual(reopened.owner);
      expect(suggested.executionPeriod).toEqual(reopened.executionPeriod);
      expect(suggested.businessStatus).toEqual(reopened.businessStatus);
      expect(taskToIssue(suggested).fields.votefor).toBeUndefined();
      expect(taskToIssue(suggested).fields.appliedforversion).toEqual(["R7"]);
      await indexed("status=accepted&business-status=triaged&resolution=persuasive", 1);
      await indexed("business-status=submitted,triaged,waiting-for-input&resolution=persuasive", 1);
      await indexed("business-status=resolved-change-required&resolution=persuasive", 0);
      if (change) {
        const waiting = await advance("request-input", "waiting-for-input", { note: "Which release?" });
        await indexed("business-status=waiting-for-input&status=on-hold", 1);
        expect((await call("drew", path("provide-input"))).status).toBe(403);
        expect((await call("sam", path("propose"))).status).toBe(409);
        expect((await call("sam", path("propose-waiting"))).status).toBe(403);
        await enable("propose-waiting");
        const proposed = await advance("propose-waiting", "waiting-for-input", { resolution: "duplicate" });
        expect(proposed.status).toBe("on-hold");
        expect(taskToIssue(proposed).fields).toEqual({});
        await indexed("status=on-hold&business-status=waiting-for-input&resolution=duplicate", 1);
        await advance("back-to-submitted", "submitted", { note: "Review the scope first." });
        expect((await call("sam", path("propose"))).status).toBe(409);
        expect((await call("sam", path("propose-submitted"))).status).toBe(403);
        await enable("propose-submitted");
        const submitted = await advance("propose-submitted", "submitted", { resolution: "considered-question-answered" });
        expect(submitted.status).toBe("requested");
        await indexed("status=requested&business-status=submitted&resolution=considered-question-answered", 1);
        // Drew chairs PC. This issue is assigned to OO, whose chair is Sam.
        const triageMode = (mode: "assigned-unit" | "any-eligible-chair", prior: number) =>
          provisionDecisions(owner, "Practitioner/sam", JSON.stringify({
            resourceType: "Bundle", type: "transaction", entry: [{
              request: { method: "PUT", url: "Basic/triage",
                ...(prior ? { ifMatch: 'W/"' + prior + '"' } : { ifNoneMatch: "*" }) },
              resource: decisionPolicy({ id: "triage", action: "triage", tracker, eligible: [pc, oo], mode }),
            }],
          }), false);
        await triageMode("any-eligible-chair", 0);
        const setOffice = (active: boolean) =>
          transaction(owner, { scope: "authority", actor: "fixture" }, {
            resourceType: "Bundle", type: "transaction", entry: [{
              request: { method: "PUT", url: "PractitionerRole/drew" },
              resource: { ...protectedFacts.find(r => r.resourceType === "PractitionerRole" && r.id === "drew"), active },
            }],
          });
        const values = { specification: ["FHIR-core"], grouping: "Examples" };
        const offered = await prepare("drew", "triage", values);
        expect((await decide("drew", version, true, offered, "triage")).status).toBe(200);
        await triageMode("assigned-unit", 1);
        expect((await decide("drew", version, false, offered, "triage")).status).toBe(403);
        await triageMode("any-eligible-chair", 2);
        await setOffice(false);
        expect((await decide("drew", version, false, offered, "triage")).status).toBe(403);
        expect((await call("drew", path("triage"))).status).toBe(403);
        await setOffice(true);
        const triaged = await advance("triage", "triaged", values, "drew");
        expect((await call("drew", path("request-input"))).status).toBe(403);
        expect(taskToIssue(triaged).fields).toEqual({ specification: ["FHIR-core"], grouping: ["Examples"] });
        expect(triaged.owner).toEqual(waiting.owner);
        const assign = async (taskBody: any, actor: string) => {
          await transaction(owner, { scope: "restricted", actor: "fixture" }, {
            resourceType: "Bundle", type: "transaction", entry: [{
              request: { method: "PUT", url: task, ifMatch: 'W/"' + version + '"' },
              resource: { ...taskBody, owner: { reference: "Practitioner/" + actor } },
            }],
          });
          version++;
          return await (await get(task, "sam")).json() as any;
        };
        const question = await advance("request-input", "waiting-for-input", { note: "Please confirm R6." });
        const assigned = await assign(question, "drew");
        const draft = await prepare("drew", "provide-input", { note: "Confirmed" });
        expect((await call("drew", path("back-to-submitted"))).status).toBe(403);
        await assign(assigned, "sam");
        expect((await decide("drew", version - 1, false, draft, "provide-input")).status).toBe(412);
        expect((await decide("drew", version, false, draft, "provide-input")).status).toBe(403);
        expect((await call("drew", path("provide-input"))).status).toBe(403);
        const current = await (await get(task, "sam")).json();
        await assign(current, "drew");
        const answered = await advance("provide-input", "triaged", { note: "Confirmed R6." }, "drew");
        expect(answered.owner.reference).toBe("Practitioner/drew");
        expect((await call("drew", path(action))).status).toBe(403);
      }
      const again = await advance(action, change ? "resolved-change-required" : "resolved-no-change", {
        resolution: change ? "persuasive" : "considered-question-answered",
        vote: { votedate: "2026-11-09", votemover: "Drew", voteseconder: "Sam", votefor: 9, voteagainst: 0, voteabstain: 1 },
      });
      expect(taskToIssue(again).fields.votefor).toEqual(["9"]);
      expect((await call("sam", path("propose"))).status).toBe(409);
      await indexed("business-status=submitted,triaged,waiting-for-input&resolution=persuasive", 0);
      if (!change) {
        const fields = taskToIssue(again).fields;
        expect(fields.changecategory).toBeUndefined();
        expect(fields.changeimpact).toBeUndefined();
        expect(fields.appliedforversion).toBeUndefined();
        const earlier = await get(task + "/_history/" + suggested.meta.versionId, "sam");
        expect(taskToIssue(await earlier.json()).fields.appliedforversion).toEqual(["R7"]);
      }
      await indexed("resolution=" + (change ? "persuasive" : "considered-question-answered"), 1);
      const prior = (await engine.history(access, task + "/_history")).entry.find((e: any) => e.resource.meta.versionId === "5");
      expect(taskToIssue(prior.resource).fields.votefor).toEqual(["7"]);
      expect((await call("sam", path("apply"))).status).toBe(403);
      await enable("apply");
      if (!change) {
        expect((await call("sam", path("apply"))).status).toBe(409);
        await advance("reopen", "triaged", { note: "New input." });
        expect((await call("sam", path("defer"))).status).toBe(403);
        await enable("defer");
        const deferred = await advance("defer", "deferred", {
          resolution: "considered-for-future-use", resolutiondescription: "Revisit for R8.",
          vote: { votedate: "2026-11-09", votemover: "Drew", voteseconder: "Sam", votefor: 3, voteagainst: 0, voteabstain: 1 },
        });
        expect(taskToIssue(deferred).fields.votefor).toEqual(["3"]);
        await indexed("business-status=deferred&resolution=considered-for-future-use", 1);
        await advance("reopen", "triaged", { note: "A new publication." });
        expect((await call("sam", path("withdraw"))).status).toBe(403);
        await enable("withdraw");
        expect((await call("drew", path("withdraw"))).status).toBe(403);
        const withdrawn = await advance("withdraw", "resolved-no-change", { note: "Reporter confirmed withdrawal." });
        expect(taskToIssue(withdrawn).fields).toEqual({});
        await indexed("business-status=resolved-no-change&resolution=retracted&status=cancelled", 1);
        await advance("reopen", "triaged", { note: "Related issue found." });
        expect((await call("sam", path("duplicate"))).status).toBe(403);
        await enable("duplicate");
        await enable("duplicate-resolution");
        const tracker = basicToTracker(resources.find(r => r.id === "tracker-fhir"));
        const target = (open: boolean) => {
          const resource = structuredClone(issue);
          resource.id = open ? "public-target" : "private-target";
          resource.identifier[0].value = open ? "GEN-1" : "FHIR-3";
          resource.extension = resource.extension.filter((e: any) => e.url !== COMMUNITY.responsibleUnit);
          if (open) resource.extension.find((e: any) => e.url === EXT.issueTracker).valueReference.reference = "Basic/gen";
          return resource;
        };
        await seed(owner, [
          {scope: "public", resource: trackerToBasic({ ...tracker, id: "gen", key: "GEN", name: "General" })},
          {scope: "public", resource: target(true)}, {scope: "restricted", resource: target(false)},
        ]);
        expect((await get("Task/public-target")).status).toBe(200);
        expect((await get("Task/private-target", "sam")).status).toBe(200);
        expect((await get("Task/private-target")).status).toBe(404);
        const duplicate = (reference: string) => ({ resolution: "duplicate", duplicateof: { valueReference: { reference } } });
        for (const target of ["Task/private-target", "Task/missing", task]) {
          const qr = await prepare("sam", "duplicate", duplicate(target));
          const denied = await decide("sam", version, true, qr, "duplicate");
          expect(denied.status, await denied.clone().text()).toBe(422);
          expect(await denied.text()).not.toContain(target);
        }
        const linked = await advance("duplicate", "duplicate", duplicate("Task/public-target"));
        expect(taskToIssue(linked).links).toEqual([{ type: "duplicates", target: "public-target" }]);
        await indexed("business-status=duplicate&resolution=duplicate&status=cancelled", 1);
        expect((await call("sam", path("duplicate-resolution"))).status).toBe(409);
        // Older imports can have a different cancellation reason on a
        // duplicate. Correct only that code, retaining the original link.
        await transaction(owner, { scope: "restricted", actor: "fixture" }, {
          resourceType: "Bundle", type: "transaction", entry: [{
            request: { method: "PUT", url: task, ifMatch: 'W/"' + version + '"' },
            resource: { ...linked, statusReason: resolved.statusReason },
          }],
        });
        version++;
        const fixed = await advance("duplicate-resolution", "duplicate", {
          resolution: "duplicate", note: "The record cites the same issue.",
        });
        expect(taskToIssue(fixed).links).toEqual(taskToIssue(linked).links);
        expect(fixed.executionPeriod).toEqual(linked.executionPeriod);
        expect(fixed.statusReason).toEqual(linked.statusReason);
        expect((await call("sam", path("duplicate-resolution"))).status).toBe(409);
        const open = await advance("reopen", "triaged", { note: "Separate issues." });
        expect(taskToIssue(open).links).toEqual([]);
        await advance("withdraw", "resolved-no-change", { note: "Requester confirmed closure." });
      } else {
        expect((await call("drew", path("apply"))).status).toBe(403);
        const applied = await advance("apply", "applied", { appliedforversion: ["R6", "R7"], note: "Both examples updated." });
        expect(applied.status).toBe("completed");
        expect(applied.executionPeriod).toEqual({ ...again.executionPeriod, end: applied.lastModified });
        expect(taskToIssue(applied).fields.appliedforversion).toEqual(["R6", "R7"]);
        await indexed("status=completed&business-status=applied&resolution=persuasive", 1);
        expect((await call("sam", path("unapply"))).status).toBe(403);
        await enable("unapply");
        expect((await call("sam", path("publish"))).status).toBe(403);
        const undone = await advance("unapply", "resolved-change-required", { note: "Missing one example." });
        expect(undone.executionPeriod).toEqual(again.executionPeriod);
        expect(undone.status).toBe("in-progress");
        expect(taskToIssue(undone).fields).toEqual(taskToIssue(applied).fields);
        await indexed("status=in-progress&business-status=resolved-change-required&resolution=persuasive", 1);
        const reapplied = await advance("apply", "applied", { appliedforversion: ["R6"] });
        await enable("publish");
        const forged = await prepare("sam", "publish", { appliedforversion: ["forged"] });
        expect((await decide("sam", version, true, forged, "publish")).status).toBe(422);
        const published = await advance("publish", "published", { appliedforversion: ["R6"], note: "Published." });
        expect(published.executionPeriod).toEqual(reapplied.executionPeriod);
        expect(taskToIssue(published).fields.appliedforversion).toEqual(["R6"]);
        for (const step of [applied, undone, reapplied, published]) {
          expect(step.owner).toEqual(again.owner);
          expect(step.statusReason).toEqual(again.statusReason);
          expect(taskToIssue(step).fields.votefor).toEqual(["9"]);
        }
        await indexed("status=completed&business-status=published&resolution=persuasive", 1);
        await indexed("business-status=applied", 0);
        expect((await call("sam", path("apply"))).status).toBe(409);
        expect((await call("sam", path("published-resolution"))).status).toBe(403);
        await enable("published-resolution");
        expect((await call("drew", path("published-resolution"))).status).toBe(403);
        const corrected = await advance("published-resolution", "published", {
          resolution: "persuasive-with-modification", note: "Checked wording against the approved motion.",
        });
        expect(corrected.executionPeriod).toEqual(published.executionPeriod);
        expect(taskToIssue(corrected).fields.votefor).toBeUndefined();
        expect(taskToIssue(corrected).fields.appliedforversion).toEqual(["R6"]);
        await indexed("business-status=published&resolution=persuasive-with-modification", 1);
        const original = await get(task + "/_history/" + published.meta.versionId, "sam");
        expect(taskToIssue(await original.json()).fields.votefor).toEqual(["9"]);
      }
      await queues(0, 1);
      // A definition change can invalidate a previously loaded transfer.
      expect((await get(pop, "sam")).status).toBe(200);
      const workflow = resources.find((r) => r.extension?.some((e: any) => e.url === EXT.workflowState));
      await transaction(owner, { scope: "public", actor: "fixture" }, {
        resourceType: "Bundle", type: "transaction", entry: [{
          request: { method: "PUT", url: "Basic/" + workflow.id, ifMatch: 'W/"1"' },
          resource: {
            ...workflow,
            extension: workflow.extension.filter((e: any) =>
              e.url !== (change ? EXT.workflowState : EXT.workflowResolution)),
          },
        }],
      });
      expect((await get(pop, "sam")).status).toBe(422);
      expect((await post("sam", version, "invalid-workflow", [to(pc)])).status).toBe(422);
      expect((await engine.history(access, task + "/_history")).total).toBe(version);
      await transaction(
        owner,
        { scope: "authority", actor: "fixture" },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: "PUT", url: "Group/readers", ifMatch: 'W/"1"' },
              resource: { ...readers, member: readers.member.slice(1) },
            },
          ],
        }
      );
      expect((await call("drew", task)).status).toBe(404);
      expect((await post("drew", 1, keys[winner])).status).toBe(404);
    }, 4);
  },
  15000
);
