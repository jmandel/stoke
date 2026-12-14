import { expect, test } from "bun:test";
import { taskToIssue } from "../../model";
import { decisionFixtures } from "./index";

test("portable fixture export is deterministic and has one triaged starting version", async () => {
  const first = await decisionFixtures();
  expect(JSON.stringify(first)).toBe(JSON.stringify(await decisionFixtures()));
  const ids = first.seed.map((r) => r.resourceType + "/" + r.id);
  expect(new Set(ids).size).toBe(ids.length);
  const start = first.seed[ids.indexOf(first.task)];
  expect(start.meta.versionId).toBe("1");
  expect(taskToIssue(start).status).toBe("triaged");
});

test("two valid submissions compete for the same version, then decisions advance one version at a time", async () => {
  const { submissions: s, task } = await decisionFixtures();
  const entries = [s.change, s.competing, s.reopen, s.revote].map((t) => t.bundle.entry);
  expect(entries.map(([e]) => e.request.ifMatch)).toEqual(['W/"1"', 'W/"1"', 'W/"2"', 'W/"3"']);
  expect(new Set(entries.flatMap(([, a, b]) => [a.fullUrl, b.fullUrl])).size).toBe(8);
  for (const [a, b, c] of entries) {
    expect(a.request).toMatchObject({ method: "PUT", url: task });
    expect(b.request).toEqual({ method: "POST", url: "QuestionnaireResponse" });
    expect(c.request).toEqual({ method: "POST", url: "Provenance" });
    expect(c.resource.target.map((t: any) => t.reference)).toEqual([task, b.fullUrl]);
    expect(c.resource.entity[0].what.reference).toBe(b.fullUrl);
  }
});

test("workflow answers, Task, transition evidence and attributed actors match independent expectations", async () => {
  const { seed, submissions, task } = await decisionFixtures();
  for (const { actor, device, bundle, expected: e } of Object.values(submissions)) {
    const [current, qr, prov] = bundle.entry.map((i: any) => i.resource);
    const issue = taskToIssue(current);
    expect(current.status).toBe(e.taskStatus);
    expect(issue.status).toBe(e.to);
    expect(issue.resolution ?? null).toBe(e.resolution);
    expect(qr.subject.reference).toBe(task);
    expect(qr.status).toBe("completed");
    expect(qr.questionnaire).toBe(
      "https://stoke.exe.xyz/fhir/Questionnaire/wf-fhir-feedback-" + e.transition + "|1"
    );
    expect(
      seed.some((r) => r.resourceType === "Questionnaire" && r.url + "|" + r.version === qr.questionnaire)
    ).toBe(true);
    const record = qr.extension.find((x: any) => x.url.endsWith("/transition-record")).extension;
    const state = (k: string) => record.find((x: any) => x.url === k).valueCode;
    expect([state("code"), state("from"), state("to")]).toEqual([e.transition, e.from, e.to]);
    const vote = qr.item.find((i: any) => i.linkId === "vote").item;
    const fields = ["votefor", "voteagainst", "voteabstain"];
    expect(fields.map((k) => vote.find((i: any) => i.linkId === k).answer[0].valueInteger)).toEqual(e.tally);
    if (e.transition === "reopen") {
      expect(Object.keys(issue.fields).sort()).toEqual(["specification", "workgroup"]);
    } else {
      expect(fields.map((k) => Number(issue.fields[k][0]))).toEqual(e.tally);
    }
    expect(actor).toBe(e.actor);
    expect("Practitioner/" + issue.modifiedBy).toBe(e.actor);
    expect(qr.author.reference).toBe(e.actor);
    expect(qr.authored).toBe(current.lastModified);
    expect(prov.recorded).toBe(qr.authored);
    expect(prov.activity.coding[0].code).toBe(e.transition);
    expect(prov.agent[0].who.reference).toBe(e.actor);
    expect(device ?? null).toBe(e.device);
    expect(prov.agent.length).toBe(e.device ? 2 : 1);
    if (e.device) {
      expect(prov.agent[1].who.reference).toBe(e.device);
      expect(prov.agent[1].onBehalfOf.reference).toBe(e.actor);
    }
  }
});
