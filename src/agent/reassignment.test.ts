import { expect, test } from "bun:test";
import { COMMUNITY, EXT, SYS_ISSUE_KEY } from "../model";
import { llmsFull, llmsShort } from "./llms";
import { issuePrompt } from "./prompts";
import { handoffPrompt, issueTargetFor } from "./targets";

const origin = "https://workspace.invalid";
const context = { origin, scope: "issue:feedback", token: "scoped-secret", presence: true, subscribe: "sse" as const };
const tracker = { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker" } };
const unit = { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc" } };
const task = {
  resourceType: "Task",
  id: "feedback",
  meta: { versionId: "4" },
  identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-2" }],
  extension: [tracker, unit],
  code: { coding: [{ code: "decision" }] },
};
const input = { task, key: "FHIR-2", summary: "Private summary", spaceId: "legacy", spaceKey: "OLD" };
const url = origin + "/fhir/Task/feedback";

test("Community issues use unified PATCH + $transition handoff without legacy space scopes", () => {
  const target = issueTargetFor(input);
  expect(target.scopes.map((s) => s.value)).toEqual(["issue:feedback"]);
  expect(target.section).toBe("reassignment");
  expect(target.curl(origin)).toContain("GET '" + url + "'");
  const prompt = target.prompt(context);
  expect(prompt).toContain("Authorization: Bearer scoped-secret");
  expect(prompt).toContain("Organization/pc");
  expect(prompt).toContain("PATCH " + url);
  expect(prompt).toContain(COMMUNITY.responsibleUnit);
  expect(prompt).toContain("POST " + url + "/$transition");
  expect(prompt).toContain("If-Match");
  expect(prompt).not.toContain("transition=edit-issue");
  expect(prompt).not.toContain("transition=reassign-unit");
  expect(prompt).not.toContain("space:legacy");
});

test("A blank responsible group reports No responsible group without implying workflow state", () => {
  const target = issueTargetFor({ ...input, task: { ...task, extension: [tracker] } });
  const prompt = target.prompt(context);
  expect(prompt).toContain("No responsible group");
  expect(prompt).not.toMatch(/awaiting triage/i);
  const readOnly = target.prompt({ origin });
  expect(readOnly).toContain("GET " + url);
  expect(readOnly).not.toContain("scoped-secret");
});

test("Broader native scopes keep the same unified issue handoff", () => {
  const target = issueTargetFor(input);
  for (const scope of ["all-issues", "account"]) {
    const delegated = handoffPrompt(target, { ...context, scope, scopedWorkspace: true });
    expect(delegated).toContain("Authorization: Bearer scoped-secret");
    expect(delegated).toContain("PATCH " + url);
    expect(delegated).toContain("POST " + url + "/$transition");
  }
});

test("Ordinary space-owned issues retain their space scope and comment curl", () => {
  const space = { url: EXT.issueSpace, valueReference: { reference: "Group/legacy" } };
  const target = issueTargetFor({ ...input, task: { ...task, extension: [tracker, space] } });
  expect(target.section).toBe("issues");
  expect(target.scopes.map((s) => s.value)).toEqual(["issue:feedback", "space:legacy"]);
  expect(target.prompt(context)).toContain("This issue is a decision");
  expect(target.prompt(context)).toContain("PATCH " + url);
  expect(target.curl(origin)).toContain("/Communication");
});

test("Guides present standard FHIR PATCH and $transition uniformly across sections", async () => {
  const ctx = { publicUrl: origin, native: true, mixed: true, read: async () => undefined, writable: [], githubEnabled: false };
  const link = origin + "/llms-full.txt?section=reassignment";
  for (const text of [await llmsShort(ctx), await llmsFull(ctx, "issues"), await llmsFull(ctx, "workflows")]) {
    expect(text).toContain(link);
  }
  const routing = await llmsFull(ctx, "reassignment");
  expect(routing).toContain("PATCH");
  expect(routing).toContain(COMMUNITY.responsibleUnit);
  expect(routing).toContain("$populate");
  expect(routing).toContain("$transition");
  expect(routing).toContain("Idempotency-Key");
  expect(routing).not.toContain("transition=reassign-unit");
  expect(routing).not.toContain("transition=edit-issue");
  expect(await llmsFull({ ...ctx, mixed: false }, "reassignment")).not.toContain("POST");
});
