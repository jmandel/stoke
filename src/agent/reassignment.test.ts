import { expect, test } from "bun:test";
import { FHIR_FEEDBACK_ACTIONS as decisions } from "../workflow/hl7";
import { validateResource } from "../engine/wire";
import { COMMUNITY, EXT, SYS_ISSUE_KEY } from "../model";
import { llmsFull, llmsShort } from "./llms";
import { issuePrompt } from "./prompts";
import { handoffPrompt, issueTargetFor } from "./targets";

const origin = "https://workspace.invalid";
const context = { origin, scope: "issue:feedback", token: "scoped-secret", presence: true, subscribe: "sse" as const };
const tracker = { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker" } };
const unit = { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc" } };
const task = {
  resourceType: "Task", id: "feedback", meta: { versionId: "4" },
  identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-2" }],
  extension: [tracker, unit], code: { coding: [{ code: "decision" }] },
};
const input = { task, key: "FHIR-2", summary: "Private summary", spaceId: "legacy", spaceKey: "OLD" };
const url = origin + "/fhir/Task/feedback";

test("Community issues delegate only the protected action for this Task", () => {
  // Even stale client hints for a form request, decision or space must be ignored.
  const target = issueTargetFor({ ...input, requestedForm: "https://example.org/form" });
  expect(target.scopes.map(s => s.value)).toEqual(["issue:feedback"]);
  expect(target.section).toBe("reassignment");
  expect(target.subscribe).toBeUndefined();
  expect(target.curl(origin)).toContain("GET '" + url + "'");
  const prompt = target.prompt(context);
  expect(prompt).toBe(issuePrompt(context, input));
  expect(prompt).toContain("Authorization: Bearer scoped-secret");
  expect(prompt).toContain("Organization/pc");
  expect(prompt).toContain("GET " + url + "/$populate?transition=edit-issue");
  expect(prompt).toContain("include only changed items");
  expect(prompt).toContain("clear-assignee");
  expect(prompt).toContain("GET " + url + "/$populate?transition=resolve-change");
  expect(prompt).toContain("Never treat a proposal as a vote");
  expect(prompt).toContain("business-status=submitted,triaged,waiting-for-input");
  expect(prompt).toContain("GET " + url + "/$populate?transition=resolve-no-change");
  expect(prompt).toContain("Stop if the target is private");
  expect(prompt).toContain("Never submit a replacement vote through a correction");
  for (const code of decisions)
    expect(prompt).toContain("GET " + url + "/$populate?transition=" + code);
  expect(prompt).toContain("another eligible group for a specific action");
  expect(prompt).toContain("confirm the first assignment together with triage");
  expect(prompt).toContain("Never infer decision authority from a successful transfer");
  expect(prompt).toContain("current individual assignee when explicitly enabled");
  expect(prompt).toContain("replacement resolution requires another request");
  expect(prompt).toContain("Never infer a vote");
  expect(prompt).not.toMatch(/PATCH|PUT |Communication|Subscription|process-message|Member or lead|OLD|legacy|form request|as a comment/);
  const steps = [
    "GET " + url + " ", "GET " + url + "/$populate?transition=reassign-unit",
    "POST " + url + "/$validate-transition", "If-Match", "OperationOutcome",
    "Wait for explicit confirmation", "POST " + url + "/$transition", "Idempotency-Key",
    "same key", "412",
  ].map(s => prompt.indexOf(s));
  expect(steps[0]).toBeGreaterThan(0);
  expect(steps).toEqual([...steps].sort((a,b) => a-b));
  const body = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(prompt)![1]);
  expect(body.parameter[0]).toEqual({ name: "transition", valueCode: "reassign-unit" });
  const qr = body.parameter[1].resource;
  expect(body.parameter[1].name).toBe("questionnaireResponse");
  expect(qr.subject.reference).toBe("Task/feedback");
  expect(qr.status).toBe("completed");
  expect(qr.item.map((x: any) => x.linkId)).toEqual(["responsible-unit"]);
  qr.questionnaire = "https://example.org/Questionnaire/reassign-unit|1";
  qr.item[0].answer[0].valueReference.reference = "Organization/oo";
  validateResource(body);
  qr.item = JSON.parse(/replace the entire item array with (\[.*\])\./.exec(prompt)![1]);
  validateResource(body);
  expect(qr.item).toEqual([{ linkId: "triage", answer: [{ valueBoolean: true }] }]);
});

test("a blank group carries no workflow implication and credentials for other scopes stay out", () => {
  const target = issueTargetFor({ ...input, task: { ...task, extension: [tracker] } });
  expect(target.prompt(context)).toContain("showed No responsible group");
  expect(target.prompt(context)).toContain("Only if the form offers triage");
  expect(target.prompt(context)).toContain("clearing the group without changing workflow state");
  expect(target.prompt(context)).not.toMatch(/awaiting triage/i);
  for (const access of [{origin}, ...["account", "issue:other", "space:legacy"].map(scope => ({...context, scope}))]) {
    const prompt = target.prompt(access);
    expect(prompt).toContain("GET " + url);
    expect(prompt).toContain("No responsible group");
    expect(prompt).not.toMatch(/awaiting triage/i);
    expect(prompt).not.toMatch(/scoped-secret|Authorization:|POST|\$populate|Private summary|PATCH/);
  }
});

test("broader native scopes keep the same issue and action forms", () => {
  const target = issueTargetFor(input);
  for (const scope of ["all-issues", "account"]) {
    const delegated = handoffPrompt(target, {...context, scope, scopedWorkspace:true});
    expect(delegated).toContain("Authorization: Bearer scoped-secret");
    expect(delegated).toContain("GET " + url + "/$populate?transition=triage");
    expect(delegated).not.toContain("Use the issue:feedback token");
    expect(delegated).not.toContain("Read only. GET");
  }
});

test("ordinary issues retain their workflow, comment and space handoff", () => {
  const space = { url: EXT.issueSpace, valueReference: { reference: "Group/legacy" } };
  const target = issueTargetFor({ ...input, task: { ...task, extension: [tracker, space] } });
  expect(target.section).toBe("issues");
  expect(target.scopes.map(s => s.value)).toEqual(["issue:feedback", "space:legacy"]);
  expect(target.prompt(context)).toContain("This issue is a decision");
  expect(target.prompt(context)).toContain("PATCH " + url);
  expect(target.curl(origin)).toContain("/Communication");
});

test("both guides distinguish ordinary issues and limit routing to the scoped service", async () => {
  const ctx = { publicUrl: origin, native: true, mixed: true, read: async () => undefined, writable: [], githubEnabled: false };
  const link = origin + "/llms-full.txt?section=reassignment";
  for (const text of [await llmsShort(ctx), await llmsFull(ctx, "issues"), await llmsFull(ctx, "workflows")])
    expect(text).toContain(link);
  const routing = await llmsFull(ctx, "reassignment");
  expect(routing).toContain("$populate?transition=reassign-unit");
  expect(routing).toContain("$populate?transition=resolve-change");
  expect(routing).toContain("$populate?transition=resolve-no-change");
  expect(routing).toContain("$validate-transition");
  expect(routing).toContain("Idempotency-Key");
  expect(routing).not.toMatch(/PATCH|Member or lead|scoped-secret/);
  expect(await llmsFull({ ...ctx, mixed: false }, "reassignment")).not.toContain("POST");
});
