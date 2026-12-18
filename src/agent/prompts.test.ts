// bun test src/agent
import { describe, expect, test } from "bun:test";
import { canonicalOf, walkItems, type Questionnaire } from "../forms/model";
import { collectionExtension } from "../forms/collection";
import { issueReport, testReport } from "../forms/__fixtures__/samples";
import { compileQuery } from "../query";
import { compositionToPage, markdownToSections, pageComposition } from "../wiki/model";
import { TOKEN_PLACEHOLDER, parseScope, formatScope, scopeSummary, setVia, viaOf, tokenState, basicToToken, tokenToBasic } from "./model";
import { consolePrompt, curlFor, formPrompt, issuePrompt, pagePrompt, responsePrompt, responseSkeleton, searchPrompt, spacePrompt, aboutPrompt, type PromptContext } from "./prompts";
import { spaceTarget } from "./targets";
import { COMMUNITY, joinTracker, type Tracker } from "../model";
import { CONNECTATHON } from "../workflow/templates";
const TR: Tracker = joinTracker({ id: "tr-sia", key: "SIA", name: "SIA", counter: 4, workflow: CONNECTATHON.workflow.id, fieldSet: CONNECTATHON.fieldSet.id }, CONNECTATHON.workflow, CONNECTATHON.fieldSet);

const O = "https://jf.test";
const form = (): Questionnaire => ({ ...issueReport(), id: "sia-issue" });
const withToken = (scope: string): PromptContext => ({ origin: O, token: TOKEN_PLACEHOLDER, scope, ownerName: "Demo User", label: "Claude in VS Code", expires: "2027-12-11T00:00:00Z" });
const SECTIONS = ["# About Stoke", "# This page", "# Goal", "# Access", "# Requests", "# Rules", "# Get told about changes", "# Verify"];
/** Every ```http block's JSON body. */
const bodies = (p: string) => [...p.matchAll(/```http\n[\s\S]*?\n\n(\{[\s\S]*?\n\})\n```/g)].map((m) => JSON.parse(m[1]));
/** Leaf string values of a JSON value. */
const leaves = (v: any): any[] => (v && typeof v === "object" ? Object.values(v).flatMap(leaves) : [v]);

describe("form prompt", () => {
  const q = form();
  const p = formPrompt(withToken(`form:${q.url}`), { form: q });

  test("has the onboarding sections in order", () => {
    const at = SECTIONS.map((s) => p.indexOf(s));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  test("validate, show the user, submit only after they confirm", () => {
    const v = p.indexOf("$validate"), show = p.indexOf("Show me every answer"), submit = p.indexOf("POST https://jf.test/fhir/QuestionnaireResponse\n");
    expect(v).toBeGreaterThan(0);
    expect(show).toBeGreaterThan(v);
    expect(submit).toBeGreaterThan(show);
    expect(p).toContain("Do not submit before I say so");
  });

  test("the skeleton is this exact form version with every linkId and no invented values", () => {
    const [sk] = bodies(p);
    expect(sk.resourceType).toBe("QuestionnaireResponse");
    expect(sk.questionnaire).toBe(canonicalOf(q));
    const ids = new Set<string>();
    const walk = (items: any[]) => items?.forEach((i) => { ids.add(i.linkId); walk(i.item); i.answer?.forEach((a: any) => walk(a.item)); });
    walk(sk.item);
    const want: string[] = [];
    walkItems(q.item, (i) => { if (i.type !== "display") want.push(i.linkId); });
    expect(want.length).toBeGreaterThan(5);
    for (const id of want) expect(ids.has(id)).toBe(true);
    // Every answer value is a <slot> or a system taken from the form's own options.
    const answerValues = leaves(sk.item.flatMap((i: any) => i.answer ?? [])).filter((x) => typeof x === "string" && !x.startsWith("http"));
    for (const x of answerValues) expect(x).toMatch(/^<.*>$/);
  });

  test("required questions and conditions in plain words", () => {
    expect(p).toContain("REQUIRED");
    expect(p).toMatch(/“Deadline” \(deadline\): date; asked only when/);
    expect(p).toContain("Required questions: “One-line summary” (summary)");
  });

  test("auth names the scope, attribution and lifetime; requests carry the token only on writes", () => {
    expect(p).toContain(`Authorization: Bearer ${TOKEN_PLACEHOLDER}`);
    expect(p).toContain('"Demo User via agent (Claude in VS Code)"');
    expect(p).toContain("2027-12-11");
    const validateBlock = /POST [^\n]*\$validate\n([\s\S]*?)```/.exec(p)![1];
    expect(validateBlock).not.toContain("Authorization");
    expect(p).toContain(`${O}/llms.txt`);
    expect(p).toContain(`${O}/llms-full.txt?section=forms`);
  });

  test("a form request keeps its extension and the request closes", () => {
    const r = formPrompt(withToken(`form:${q.url}`), { form: q, request: { ref: "Task/req1", key: "SIA-9" } });
    expect(bodies(r)[0].extension[0].valueReference.reference).toBe("Task/req1");
    expect(r).toContain("moves that request to Done");
  });

  test("without a token the prompt says so", () => {
    const r = formPrompt({ origin: O }, { form: q });
    expect(r).toContain("You have no token");
  });

  test("skeleton of the test report form", () => {
    const s = testReport();
    const sk = responseSkeleton(s);
    expect(sk.questionnaire).toBe(canonicalOf(s));
    expect(sk.status).toBe("completed");
  });
});

describe("issue prompt", () => {
  const task = { resourceType: "Task", id: "t42", meta: { versionId: "7" }, priority: "asap", groupIdentifier: { value: "SIA" }, businessStatus: { coding: [{ code: "todo" }] } };
  const p = issuePrompt(withToken("issue:t42"), { task, key: "SIA-4", summary: "Fix the thing", tracker: TR, spaceKey: "SIA" });
  test("field updates are JSON Patch with a test of the value read", () => {
    expect(p).toContain(`PATCH ${O}/fhir/Task/t42`);
    expect(p).toContain("Content-Type: application/json-patch+json");
    const patches = [...p.matchAll(/```http\nPATCH[^\n]*\n[\s\S]*?\n\n(\[[\s\S]*?\n\])\n```/g)].map((m) => JSON.parse(m[1]));
    expect(patches.length).toBeGreaterThanOrEqual(4);
    expect(patches.some((ops) => ops.some((o: any) => o.op === "test" && o.path === "/priority" && o.value === "asap"))).toBe(true);
    expect(patches.some((ops) => ops.some((o: any) => o.path === "/businessStatus/coding/0/code"))).toBe(false);
    expect(p).toContain("409 from a PATCH means a `test` failed");
  });
  test("comment skeleton points at the Task", () => {
    const [c] = bodies(p);
    expect(c.resourceType).toBe("Communication");
    expect(c.partOf[0].reference).toBe("Task/t42");
  });
  test("status changes are the workflow's transitions from the issue's state, made with $populate and $transition", () => {
    expect(p).toContain("start (Start → In progress; Signed in), decide (Decide → Done; Member or lead), finish (Done → Done; Signed in)");
    expect(p).toContain(`GET ${O}/fhir/Task/t42/$populate?transition=start`);
    expect(p).toContain(`POST ${O}/fhir/Task/t42/$transition`);
    expect(p).toContain('If-Match: W/"7"');
  });
  test("site and FHIR pointers", () => { expect(p).toContain(`${O}/browse/SIA-4`); expect(p).toContain(`${O}/fhir/Task/t42`); });
});

describe("other prompts", () => {
  test("space", () => {
    const p = spacePrompt(withToken("space:g1"), { group: { id: "g1" }, key: "SIA", name: "SMART Imaging Access" });
    expect(p).toContain("Task?space=Group/g1");
    expect(p).toContain(`${O}/s/SIA`);
  });
  test("the agent handoff for an official home follows the group, independently of tracker access", () => {
    const group = { id: "g", extension: [{ url: COMMUNITY.homeUnit, valueReference: {reference: "Organization/unit-a"} }] };
    const target = spaceTarget({group, name:"Council", key:"CO"});
    const prompt = target.prompt(withToken("space:g"));
    expect(prompt).toContain("Task?responsible-unit=Organization/unit-a");
    expect(target.curl!(O)).toContain("Task?responsible-unit=Organization/unit-a");
    expect(prompt).not.toContain("Task?space=Group/g");
    expect(prompt).not.toContain("PATCH " + O + "/fhir/Task/");
    expect(prompt).toContain("tracker controls issue access");
  });
  test("search: one query, and OR branches", () => {
    const ctx = { me: "", userByName: (s: string) => s, sprintByName: (s: string) => s, issueIdByKey: (k: string) => k, trackers: [TR, { ...TR, id: "tr-b", key: "B" }], spaceIdByKey: (k: string) => k };
    const one = searchPrompt({ origin: O }, { query: "type = Bug", compiled: compileQuery("type = Bug", ctx) });
    expect(one).toContain(`GET ${O}/fhir/Task?`);
    const q = "(tracker = SIA AND type = Bug) OR (tracker = B AND type = Story)";
    const two = searchPrompt({ origin: O }, { query: q, compiled: compileQuery(q, ctx) });
    expect(two).toContain(`GET ${O}/fhir/Task/$or?branch=`);
    expect(two).toContain("&branch=");
  });
  test("console and about", () => {
    expect(consolePrompt({ origin: O }, { path: "Task?_count=5" })).toContain(`GET ${O}/fhir/Task?_count=5`);
    expect(aboutPrompt({ origin: O })).toContain(`${O}/llms-full.txt`);
  });
  test("collection response prompts leave amendments to a participant in Stoke", () => {
    const p = responsePrompt(withToken("account"), { response: { resourceType: "QuestionnaireResponse", id: "r1", status: "completed", questionnaire: "https://x/q|2", extension: [collectionExtension("fc-test")] } });
    expect(p).toContain("GET https://jf.test/fhir/Basic/fc-test");
    expect(p).not.toContain("PUT https://jf.test/fhir/QuestionnaireResponse");
  });
  test("response prompt amends with If-Match", () => {
    const p = responsePrompt(withToken("form:https://x/q"), { response: { resourceType: "QuestionnaireResponse", id: "r1", status: "completed", questionnaire: "https://x/q|2", meta: { versionId: "3" } } as any });
    expect(p).toContain('If-Match: W/"3"');
    expect(p).toContain('"status": "amended"');
  });
  test("curl puts the token in a header from the environment", () => {
    const c = curlFor("POST", `${O}/fhir/Communication`, { body: { a: 1 }, auth: true });
    expect(c).toContain('Authorization: Bearer $STOKE_TOKEN');
    expect(c).not.toContain("jft_");
  });
});

describe("token model", () => {
  test("scopes parse and format", () => {
    for (const s of ["account", "issues:t-1,t-2", "issue:t-1", "space:g1", "form:https://x.test/fhir/Questionnaire/a"]) expect(formatScope(parseScope(s)!)).toBe(s);
    for (const s of ["form:nope", "issue:", "issues:t", "issues:t,t", "issues:t,", "issues:t,Task/b", "issues:"+Array.from({length:51},(_,i)=>"t"+i).join(","), "space:a/b", "everything", "form:https://x|1"]) expect(parseScope(s)).toBeUndefined();
    expect(scopeSummary("issue:t1")).toContain("Task/t1");
  });
  test("token record round-trips through Basic and states", () => {
    const t = { id: "at-1", device: "agent-1", label: "L", scope: "account", owner: "u", created: "2026-01-01T00:00:00Z", expires: "2027-01-01T00:00:00Z", secretHash: "h" };
    const back = basicToToken(tokenToBasic(t));
    expect(back).toMatchObject(t);
    expect(tokenState(t, Date.parse("2026-06-01"))).toBe("active");
    expect(tokenState(t, Date.parse("2027-06-01"))).toBe("expired");
    expect(tokenState({ ...t, revoked: "2026-02-01" })).toBe("revoked");
  });
  test("via stamp set and cleared", () => {
    const r: any = { resourceType: "Task", extension: [{ url: "x", valueString: "keep" }] };
    setVia(r, { device: "agent-1", label: "Claude" });
    expect(viaOf(r)).toEqual({ device: "agent-1", label: "Claude" });
    setVia(r);
    expect(viaOf(r)).toBeUndefined();
    expect(r.extension).toEqual([{ url: "x", valueString: "keep" }]);
  });
});

describe("announce presence", () => {
  const task = { resourceType: "Task", id: "t42", meta: { versionId: "7" }, groupIdentifier: { value: "SIA" } };
  test("only when asked for, and only with a token", () => {
    expect(issuePrompt(withToken("issue:t42"), { task, key: "SIA-4", summary: "x" })).not.toContain("$process-message");
    expect(issuePrompt({ origin: O, presence: true }, { task, key: "SIA-4", summary: "x" })).not.toContain("$process-message");
    const p = issuePrompt({ ...withToken("issue:t42"), presence: true }, { task, key: "SIA-4", summary: "x" });
    expect(p).toContain(`presence message about Task/t42`);
    expect(p).toContain(`${O}/fhir/$process-message`);
    expect(p).toContain(`${O}/llms-full.txt?section=presence`);
  });
});

describe("subscribe to changes", () => {
  const task = { resourceType: "Task", id: "t42", meta: { versionId: "7" }, groupIdentifier: { value: "SIA" } };
  const subOf = (p: string) => bodies(p).find((b) => b.resourceType === "Subscription");
  test("absent unless asked for", () => {
    expect(issuePrompt(withToken("issue:t42"), { task, key: "SIA-4", summary: "x" })).not.toContain("/Subscription");
  });
  test("issue: object-activity on the Task, read as a stream with the token", () => {
    const p = issuePrompt({ ...withToken("issue:t42"), subscribe: "sse" }, { task, key: "SIA-4", summary: "x" });
    const s = subOf(p);
    expect(s.criteria).toBe("https://stoke.exe.xyz/fhir/SubscriptionTopic/object-activity");
    expect(s._criteria.extension[0].valueString).toBe("focus=Task/t42");
    expect(s.channel._type.extension[0].valueCoding.code).toBe("sse");
    expect(p).toContain(`curl -sN '${O}/fhir/$stream?subscription=<id from the POST>' -H 'Authorization: Bearer ${TOKEN_PLACEHOLDER}'`);
  });
  test("form: form-response-submitted for its url, as a rest-hook", () => {
    const q = form();
    const p = formPrompt({ ...withToken(`form:${q.url}`), subscribe: "rest-hook" }, { form: q });
    const s = subOf(p);
    expect(s.criteria.endsWith("/form-response-submitted")).toBe(true);
    expect(s._criteria.extension[0].valueString).toBe(`QuestionnaireResponse?form=${q.url}`);
    expect(s.channel.endpoint).toBe("<your https:// endpoint>");
    expect(p).toContain("/$status");
  });
  test("space: space-activity for its key; without a token only sse, for 15 minutes", () => {
    const p = spacePrompt({ origin: O, subscribe: "sse" }, { group: { id: "g1" }, key: "SIA", name: "SMART Imaging Access" });
    expect(subOf(p)._criteria.extension[0].valueString).toBe("space=SIA");
    expect(p).toContain("only the sse channel");
  });
});

describe("page prompt", () => {
  const raw = pageComposition({ id: "page-x", title: "Track X", space: "grp", sections: markdownToSections("Intro\n\n## Roles\n\n### Client"), author: "u-you" });
  const page = { ...compositionToPage({ ...raw, meta: { versionId: "3" } }) };
  const p = pagePrompt(withToken("space:grp"), { page, draft: { versionId: "2", authors: ["u-you"] } });
  test("has the onboarding sections; draft, then publish after the person confirms", () => {
    const at = SECTIONS.map((s) => p.indexOf(s));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect(p).toContain("PUT https://jf.test/fhir/Composition/page-x-draft");
    expect(p).toContain('If-Match: W/"<draft versionId>"');
    expect(p).toContain('X-Stoke-Page-Version: <reviewed page versionId>');
    expect(p).toContain("POST https://jf.test/fhir/Composition/page-x/$publish");
    expect(p).toMatch(/publish only after I confirm/);
  });
  test("a reserved minutes page points to the shared draft, pinned template and live query results", () => {
    const page = compositionToPage(pageComposition({ id:"minutes-x", title:"Minutes", space:"grp", parent:"home",
      fromTemplate:"Composition/tpl/_history/4", author:"u-you", sections:[],
      meeting:{series:"Work group",day:"2028-03-21",zone:"America/New_York"} }));
    const prompt = pagePrompt(withToken("draft:minutes-x"), {page, draft:{versionId:"6",authors:["u-you"]}});
    for(const part of ['"Work group"', "2028-03-21 (America/New_York)", "/Composition/home", "/Composition/tpl/_history/4",
      "GET https://jf.test/fhir/Composition/minutes-x-draft", "GET https://jf.test/fhir/Composition/minutes-x/$render?draft=true",
      'If-Match: W/"<draft versionId>"', "section.entry","pages-syntax"]) expect(prompt).toContain(part);
    for(const part of ["$publish","/$move","copy the page's","POST https://jf.test/fhir/Communication"]) expect(prompt).not.toContain(part);
  });
  test("a native draft handoff uses a live passage and verifies the saved draft", () => {
    const prompt = pagePrompt({...withToken("draft:page-x"),scopedWorkspace:true,task:"Edit one example"}, {page});
    for (const part of ["Edit one example","GET https://jf.test/fhir/Composition/page-x/$edit-draft","POST https://jf.test/fhir/Composition/page-x/$edit-draft","GET https://jf.test/fhir/Composition/page-x-draft","lost reply","your cursor"])
      expect(prompt).toContain(part);
    expect(prompt).not.toMatch(/PUT https:|\$publish|DELETE https:/);
  });
  test("a custom task still includes safe shared saves and recovery", () => {
    for (const draft of [undefined, { versionId:"4", authors:["sam"] }]) {
      const prompt = pagePrompt({...withToken("draft:page-x"), task:"Add a summary", subscribe:"sse"}, {page, draft});
      for (const part of ["Add a summary", "You and the person can both save", "409, 412 or 428", "losing a response", "GET the draft again", "Never discard", "If-Match", "X-Stoke-Doc-Lineage"])
        expect(prompt).toContain(part);
      expect(prompt).not.toMatch(/\$publish|POST https:|DELETE https:|If-Match: W\/"4"|wait for my OK/);
      expect(prompt.includes("Only for first creation")).toBe(!draft);
    }
  });
  test("the draft body is the page with status preliminary and draft-of", () => {
    const d = bodies(pagePrompt(withToken("space:grp"), {page})).find((b) => b.id === "page-x-draft");
    expect(d.status).toBe("preliminary");
    expect(d.extension.some((e: any) => e.url.endsWith("/draft-of") && e.valueReference.reference === "Composition/page-x")).toBe(true);
  });
});

describe("onboarding prompt", () => {
  const task = { resourceType: "Task", id: "t42", meta: { versionId: "7" }, status: "ready", priority: "asap", groupIdentifier: { value: "SIA" }, businessStatus: { coding: [{ code: "todo" }] } };
  const p = issuePrompt({ ...withToken("issue:t42"), token: "jft_x.secret", subscribe: "sse" }, { task, key: "SIA-4", summary: "Fix it", tracker: TR, spaceKey: "SIA" });
  test("says what Stoke is, links the guide and the section, and describes the page and its state", () => {
    expect(p).toContain("Stoke is a workspace");
    expect(p).toContain(`${O}/llms.txt`);
    expect(p).toContain(`${O}/llms-full.txt?section=issues`);
    expect(p).toContain("The issue SIA-4, “Fix it” in the tracker SIA (SIA, workflow Connectathon track), owned by the space SIA");
    expect(p).toContain("State todo (Task.status ready), priority High, version 7");
  });
  test("carries the token, its scope and what it can't do", () => {
    expect(p).toContain("Your token: jft_x.secret");
    expect(p).toContain("Authorization: Bearer jft_x.secret");
    expect(p).toContain("Scope `issue:t42`");
    expect(p).toContain("refused with 403");
  });
  test("safety rules and subscribing", () => {
    expect(p).toContain("wait for my OK");
    expect(p).toContain("POST https://jf.test/fhir/Subscription");
  });
  test("a space with a page includes the page's draft and publish requests", () => {
    const raw = pageComposition({ id: "page-t", title: "Track T", space: "g1", sections: markdownToSections("Intro"), author: "u-you" });
    const sp = spacePrompt({ origin: O }, { group: { id: "g1" }, key: "T", name: "Track T", kindLabel: "Connectathon track", page: compositionToPage({ ...raw, meta: { versionId: "1" } }), state: ["2 participants signed up"] });
    expect(sp).toContain("PUT https://jf.test/fhir/Composition/page-t-draft");
    expect(sp).toContain("2 participants signed up");
    expect(sp).toContain("subscribe to the topic space-activity");
  });
});
