import { expect, test } from "bun:test";
import { compileQuery, issueSearchPath, parseQuery } from "../query";
import { SYS_ISSUE_KEY, type Tracker } from "../model";
import { filingTarget, usesCommunityRouting } from "./intake";
import { llmsFull, llmsShort } from "./llms";
import { handoffAccess, handoffPrompt, searchTarget } from "./targets";

const wider = [{ value:"all-issues", name:"All issues" }, { value:"account", name:"All my delegable permissions" }];
const origin = "https://workspace.invalid";
const privateInput = { origin, token: "not-to-be-copied", scope: "account", ownerName: "Sensitive Name" };
const ctx = { publicUrl: origin, native: true, mixed: true, trackerIntake: true, read: async () => undefined, writable: [], githubEnabled: false };

test("a tracker filing handoff guides a person through the current form without asking for authority", () => {
  const target = filingTarget("CDA", "technical-correction");
  const prompt = target.prompt(privateInput);
  expect(target.guidanceOnly).toBe(true);
  expect(handoffAccess(target, true)).toEqual({ scopes: wider, broad: false });
  const delegated = handoffPrompt(target, {...privateInput, scope:"all-issues", scopedWorkspace:true});
  expect(delegated).toContain("Authorization: Bearer not-to-be-copied");
  expect(delegated).toContain("After confirmation, send POST " + origin + "/fhir/Task/$create");
  expect(delegated).not.toContain("Leave account selection");
  expect(prompt).toContain("/issues/new?tracker=CDA&type=technical-correction");
  expect(prompt).toContain("/Task/$populate?tracker=CDA&transition=create&issueType=technical-correction");
  expect(prompt).toContain("url|version");
  expect(prompt).toContain("transaction-response Bundle");
  expect(prompt).toContain("Idempotency-Key");
  expect(prompt).toContain("Retry creation");
  expect(prompt).toContain("tracker = CDA AND triage = true AND done = false");
  expect(prompt).not.toMatch(/not-to-be-copied|Sensitive Name|Authorization:|requestId|space=|tracker=FHIR/);
});

test("a native triage search hands off the same server predicate without counts, grants or bulk writes", () => {
  expect(usesCommunityRouting(parseQuery('summary ~ "triage" AND done = false').root!)).toBe(false);
  expect(usesCommunityRouting(parseQuery("tracker = FHIR AND (triage = true OR NOT responsible = PC)").root!)).toBe(true);
  const query = "tracker = FHIR AND triage = true AND done = false ORDER BY updated DESC";
  const compiled = compileQuery(query, {
    nativeFilter: true, trackers: [{ key: "FHIR", id: "board", name: "Feedback" } as Tracker],
    me: "", userByName: () => undefined, issueIdByKey: () => undefined, spaceIdByKey: () => undefined,
  });
  const target = searchTarget({ query, compiled, total: 841, community: { tracker: "FHIR" } });
  const prompt = target.prompt(privateInput);
  expect(target.guidanceOnly).toBe(true);
  expect(handoffAccess(target, true)).toEqual({ scopes: wider, broad: false });
  expect(prompt).toContain("GET " + origin + "/fhir/" + issueSearchPath(compiled));
  const delegated = handoffPrompt(target, {...privateInput, scopedWorkspace:true});
  expect(delegated).toContain("Authorization: Bearer not-to-be-copied");
  expect(delegated).toContain("GET " + origin + "/fhir/" + issueSearchPath(compiled));
  expect(delegated).not.toContain("without credentials");
  expect(prompt).toContain("Task.owner");
  expect(prompt).toContain("responsible IS EMPTY");
  expect(prompt).toContain("No responsible group");
  expect(prompt).toContain('Remove "done = false" to include closed issues');
  expect(prompt).not.toMatch(/awaiting triage/i);
  expect(prompt).toContain("additional restricted results");
  expect(prompt).not.toMatch(/not-to-be-copied|Sensitive Name|841|Authorization:|POST |PATCH |Communication/);
  expect(target.curl(origin)).not.toContain("STOKE_TOKEN");
});

test("native choices follow the contextual scope and legacy choices stay unchanged", () => {
  const target = searchTarget({ query: "", compiled: { query: "Task?_sort=-modified", sort: "-modified", usesFilter: false }, spaceId: "home" });
  expect(handoffAccess(target, false)).toEqual({ scopes: target.scopes, broad: true });
  expect(handoffAccess(target, true)).toEqual({ scopes: wider, broad: false });
  const delegated = handoffPrompt(target, { ...privateInput, scopedWorkspace: true });
  expect(delegated).toContain("GET " + origin + "/fhir/Task?_sort=-modified");
  expect(delegated).not.toContain("PATCH ");
  const scopes = ["issue:one", "space:home", "issues:one,two", "account"].map(value => ({name:value,value}));
  const issue = { ...target, scopes, section: "reassignment" as const };
  expect(handoffAccess(issue, true)).toEqual({ scopes: [scopes[0], ...wider], broad: false });
  expect(handoffAccess(issue, false)).toEqual({ scopes: [], broad: false });
});

test("guides distinguish search, delegation and filing capabilities and keep legacy create examples isolated", async () => {
  const short = await llmsShort(ctx);
  expect(short).toContain("triage = true AND done = false");
  expect(short).toContain("No responsible group");
  expect(short).toContain("all-issues");
  expect(short).toContain("All my delegable permissions");
  expect(short).not.toContain("/api/calendar/manage");
  const comments = await llmsFull(ctx, "comments");
  expect(comments).toContain("all-issues or account");
  expect(comments).toContain("A single-issue grant permits workflow actions only.");
  expect(short).toContain("one existing issue or one public wiki draft");
  const query = await llmsFull(ctx, "query");
  expect(query).toContain("identifier=" + SYS_ISSUE_KEY + "|");
  expect(query).toContain("space:missing=true&group-identifier:missing=true&responsible-unit:missing=true");
  expect(query).toContain("status:not=completed,cancelled");
  const create = await llmsFull(ctx, "create-issue");
  expect(create).toContain("x-stoke-tracker-intake: 1");
  expect(create).toContain("/Task/$populate?tracker=FHIR&transition=create");
  expect(create).toContain("A single-issue token cannot populate");
  for (const section of ["issues","workflows","create-issue","agent-tokens"])
    expect(await llmsFull(ctx, section)).not.toMatch(/requestId|space=FHIRI|reviewScope|needs a space or account scope/);
  const disabled = await llmsFull({...ctx,trackerIntake:false}, "create-issue");
  expect(disabled).toContain("Tracker-only filing is unavailable");
  expect(disabled).not.toContain("POST");
  const legacy = { ...ctx, native: false, mixed: false };
  expect(await llmsFull(legacy, "create-issue")).toContain("space=FHIRI");
  expect(await llmsFull(legacy, "workflows")).toContain("requestId");
  expect(await llmsFull(legacy, "query")).not.toContain("triage = true");
});

test("scoped pages describe guarded saves in both guides", async () => {
  const page = await llmsFull(ctx, "pages");
  for (const part of ["this draft only", "GET and POST", "$edit-draft", "revision", "lost reply", "Never publish or discard", "your cursor"])
    expect(page).toContain(part);
  expect(page).not.toMatch(/\$publish|PATCH of just the sections|join as a co-editor/);
  expect(await llmsFull(ctx, "agent-tokens")).toContain("one public wiki draft");
});
