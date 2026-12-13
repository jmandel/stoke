// Functional tests for workflows (docs/workflows.md), as stories on HL7 Jira's FHIR specification
// feedback workflow: every transition with realistic data, going back (reopen, re-vote, reset), roles,
// agent tokens, concurrency, the import credential, direct edits, workflow changes with a state
// mapping, queries over the extracted fields, and the edge cases of forms.
//
//   bun scripts/test-workflows.ts <stoke-fhir-base> [--hapi <hapi-base>]
//   e.g. bun scripts/test-workflows.ts http://localhost:8433/fhir --hapi http://localhost:8090/fhir
//   --demo-open-members expects scripts/demo-workflows.ts permission rules on the imported workflows.
//   env IMPORT_SECRET=<the server's STOKE_IMPORT_SECRET> adds the importer stories.
//
// Needs a server with scripts/conformance.ts and scripts/migrate-workflows.ts run (the FHIR workflow,
// its forms and the HL7 field set). It makes its own accounts, tracker and issues and deletes them at the
// end. Spaces cannot be created through the proxy: with --hapi it writes its own test space to HAPI (and
// removes it after); without, it uses an existing space, adds its accounts as members and restores it.
// Every request has a timeout (15 s); a run takes about 10 s and stops after 90 s. Exit code 1 if any story fails.
import { CS_KIND, CS_RESOLUTION, CS_STATE, EXT, NS, SYS_SPACE_KEY, SYS_TRACKER_KEY, taskToIssue, trackerToBasic, workflowToBasic, type Workflow } from "../src/model";
import { buildItems, prefillState, stateFromResponse, type Questionnaire, type QuestionnaireResponse } from "../src/forms/model";
import { CAT_EXT_GROUP } from "../src/connectathon/model";
import { formUrl, item, noteItem, transitionForm } from "../src/workflow/forms";
import { pageComposition, markdownToSections } from "../src/wiki/model";

const args = process.argv.slice(2);
const demoOpenMembers = args.includes("--demo-open-members");
const FHIR = (args[0] ?? "").replace(/\/$/, "");
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const HAPI = opt("--hapi")?.replace(/\/$/, "");
const IMPORT_SECRET = process.env.IMPORT_SECRET;
if (!FHIR || FHIR.startsWith("--")) { console.error("usage: bun scripts/test-workflows.ts <stoke-fhir-base> [--hapi <hapi-base>]"); process.exit(2); }
if (/stoke\.exe\.xyz/.test(FHIR) || /stoke\.exe\.xyz/.test(HAPI ?? "")) throw new Error("Refusing to run against production");
const ORIGIN = FHIR.replace(/\/fhir$/, "");
const RND = Math.random().toString(36).slice(2, 7);
const KEY = `WF${RND.replace(/[^a-z]/g, "").toUpperCase().padEnd(3, "X").slice(0, 3)}${Math.floor(Math.random() * 90 + 10)}`;
const STEP_MS = 15_000;
setTimeout(() => { console.error("FAIL: the run took over 90 s (a run takes about 10 s); stopping"); process.exit(1); }, 90_000).unref?.();

// ---------- plumbing ----------
interface Res { status: number; json: any; etag?: string | null }
async function req(as: string | null, method: string, path: string, body?: any, headers: Record<string, string> = {}): Promise<Res> {
  const r = await fetch(path.startsWith("http") ? path : `${FHIR}/${path}`, {
    method, signal: AbortSignal.timeout(STEP_MS),
    headers: { accept: "application/fhir+json", "content-type": "application/fhir+json", "cache-control": "no-cache", ...(as ? { "x-stoke-acting-as": as } : {}), ...headers },
    body: typeof body === "string" ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: r.status, json, etag: r.headers.get("etag") };
}
const hapi = async (method: string, path: string, body?: any) => {
  const r = await fetch(`${HAPI}/${path}`, { method, signal: AbortSignal.timeout(STEP_MS), headers: { accept: "application/fhir+json", "content-type": "application/fhir+json" }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  if (!r.ok && r.status !== 404 && r.status !== 410) throw new Error(`HAPI ${method} ${path} -> ${r.status} ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
};
const why = (r: Res) => (r.json?.resourceType === "OperationOutcome" ? (r.json.issue || []).map((i: any) => i.diagnostics).join(" | ") : "");

interface Story { name: string; checks: number; failed: string[]; error?: string }
const stories: Story[] = [];
let current: Story;
function check(name: string, cond: boolean, detail = "") {
  current.checks++;
  if (!cond) current.failed.push(`${name}${detail ? ` (${detail})` : ""}`);
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${!cond && detail ? ` · ${detail}` : ""}`);
}
function status(name: string, r: Res, want: number, msg?: RegExp) {
  const ok = r.status === want && (!msg || msg.test(why(r)));
  check(name, ok, `${r.status}${r.status === want ? "" : ` (wanted ${want})`}${why(r) ? ` · ${why(r).slice(0, 220)}` : ""}${msg && !msg.test(why(r)) ? ` · message should match ${msg}` : ""}`);
  return ok;
}
async function story(name: string, fn: () => Promise<void>) {
  current = { name, checks: 0, failed: [] };
  stories.push(current);
  console.log(`\n${name}`);
  try { await fn(); } catch (e) { current.error = (e as Error).message; console.log(`  FAIL ${current.error}`); }
}

// ---------- the workflow API ----------
const params = (p: Record<string, any>) => ({
  resourceType: "Parameters",
  parameter: Object.entries(p).filter(([, v]) => v !== undefined).map(([name, v]) => (v?.resourceType ? { name, resource: v } : { name, [typeof v === "string" ? "valueString" : "valueInteger"]: v })),
});
const pieces = (r: Res) => ({ q: r.json?.parameter?.find((p: any) => p.name === "questionnaire")?.resource as Questionnaire, qr: r.json?.parameter?.find((p: any) => p.name === "response")?.resource as QuestionnaireResponse });
/** The answers of a response by linkId (nested items included). */
function answers(qr: QuestionnaireResponse | undefined): Record<string, any[]> {
  const out: Record<string, any[]> = {};
  const visit = (items: any[] | undefined) => { for (const i of items || []) { if (i.answer?.length) out[i.linkId] = i.answer.map((a: any) => a.valueCoding?.code ?? a.valueString ?? a.valueInteger ?? a.valueDecimal ?? a.valueDate ?? a.valueBoolean ?? a.valueReference?.display ?? a.valueUri); visit(i.item); for (const a of i.answer || []) visit(a.item); } };
  visit(qr?.item);
  return out;
}
/** The pre-filled response, edited: values overlay what was pre-filled ("" removes an answer). */
function fill(q: Questionnaire, populated: QuestionnaireResponse, values: Record<string, any>): QuestionnaireResponse {
  const s = prefillState(q, values, stateFromResponse(q, populated));
  return { resourceType: "QuestionnaireResponse", questionnaire: `${q.url}|${q.version}`, status: "completed", item: buildItems(q, s) };
}
const populate = (as: string, taskId: string, code: string) => req(as, "GET", `Task/${taskId}/$populate?transition=${code}`);
const fresh = async (id: string) => (await req(null, "GET", `Task/${id}`)).json;
interface Move { as: string; values?: Record<string, any>; ifMatch?: string; edit?: (qr: QuestionnaireResponse) => void; headers?: Record<string, string>; qr?: QuestionnaireResponse }
async function move(taskId: string, code: string, m: Move): Promise<Res & { populated?: Record<string, any[]> }> {
  const p = await populate(m.as, taskId, code);
  if (p.status !== 200) return p;
  const { q, qr } = pieces(p);
  const out = m.qr ?? fill(q, qr, m.values ?? {});
  m.edit?.(out);
  const v = m.ifMatch ?? `W/"${(await fresh(taskId)).meta.versionId}"`;
  const r = await req(m.as, "POST", `Task/${taskId}/$transition`, params({ transition: code, questionnaireResponse: out }), { "if-match": v, ...m.headers });
  return { ...r, populated: answers(qr) };
}
async function create(as: string, values: Record<string, any>, extra: { tracker?: string; space?: string; headers?: Record<string, string>; key?: string; id?: string } = {}): Promise<Res> {
  const tracker = extra.tracker ?? KEY, space = extra.space ?? SPACE_KEY;
  const p = await req(as, "GET", `Task/$populate?tracker=${tracker}&space=${space}`, undefined, extra.headers);
  if (p.status !== 200) return p;
  const { q, qr } = pieces(p);
  return req(as, "POST", "Task/$create", params({ tracker, space, questionnaireResponse: fill(q, qr, values), key: extra.key, id: extra.id }), extra.headers);
}
const fieldsOf = (t: any) => taskToIssue(t).fields;
const stateOf = (t: any) => taskToIssue(t).status;
const resolutionOf = (t: any) => taskToIssue(t).resolution;
const provs = async (id: string) => ((await req(null, "GET", `Provenance?target=Task/${id}&_sort=-_lastUpdated&_count=50`)).json.entry || []).map((e: any) => e.resource);
const lastProv = async (id: string) => (await provs(id))[0];
const records = async (id: string) => ((await req(null, "GET", `QuestionnaireResponse?subject=Task/${id}&_sort=authored&_count=100`)).json.entry || []).map((e: any) => e.resource);
const recordCode = (qr: any) => qr.extension?.find((e: any) => e.url === EXT.transitionRecord)?.extension?.find((x: any) => x.url === "code")?.valueCode;
const CS_TRANSITION = `${NS}/CodeSystem/transition`;

// ---------- fixtures ----------
const names = { lead: "Lloyd McKenzie", member: "Grahame Grieve", member2: "Gino Canessa", outsider: "Alex Example", agentOwner: "Elliot Silver" };
const P: Record<keyof typeof names, string> = {} as any;
let SPACE_ID = "", SPACE_KEY = "", TRACKER_ID = "";
let spaceBefore: any;
const madeTasks = new Set<string>();
const madeBasics: string[] = [];
const madeForms: string[] = [];
const madeTokens: string[] = [];
const madeComms: string[] = [];
let nativeId = "";
const VOTE_A = { votemover: "Javier Espina", voteseconder: "Elliot Silver", votefor: 10, voteagainst: 0, voteabstain: 1, votedate: "2026-06-01" };
const VOTE_B = { votemover: "Grahame Grieve", voteseconder: "Gino Canessa", votefor: 12, voteagainst: 0, voteabstain: 0, votedate: "2026-03-16" };
const VOTE_C = { votemover: "Grahame Grieve", voteseconder: "Lloyd McKenzie", votefor: 15, voteagainst: 0, voteabstain: 2, votedate: "2026-04-02" };
const remember = (r: Res) => { if (r.json?.resourceType === "Task" && r.json.id) madeTasks.add(r.json.id); return r; };

async function setup() {
  for (const [k, n] of Object.entries(names)) {
    const r = await req(null, "POST", "Practitioner", { resourceType: "Practitioner", name: [{ text: `${n} (workflow test ${RND})` }] });
    if (r.status !== 201) throw new Error(`could not create account ${n}: ${r.status} ${why(r)}`);
    (P as any)[k] = r.json.id;
  }
  const members = [
    { entity: { reference: `Practitioner/${P.lead}` }, extension: [{ url: CAT_EXT_GROUP.memberRole, valueCode: "lead" }] },
    { entity: { reference: `Practitioner/${P.member}` } }, { entity: { reference: `Practitioner/${P.member2}` } }, { entity: { reference: `Practitioner/${P.agentOwner}` } },
  ];
  if (HAPI) {
    SPACE_ID = `wft-${RND}`; SPACE_KEY = `WFT${RND.toUpperCase()}`;
    await hapi("PUT", `Group/${SPACE_ID}`, {
      resourceType: "Group", id: SPACE_ID, identifier: [{ system: SYS_SPACE_KEY, value: SPACE_KEY }], type: "practitioner", actual: true, name: `Workflow test space ${RND}`,
      extension: [{ url: EXT.projectColor, valueString: "#44546F" }], member: members,
    });
  } else {
    const g = (await req(null, "GET", `Group?identifier=${encodeURIComponent(`${SYS_SPACE_KEY}|`)}&_count=1`)).json.entry?.[0]?.resource;
    if (!g) throw new Error("no space to use; pass --hapi to make one");
    spaceBefore = g; SPACE_ID = g.id; SPACE_KEY = g.identifier.find((i: any) => i.system === SYS_SPACE_KEY).value;
    console.log(`(no --hapi: using the existing space ${SPACE_KEY}, its members restored afterwards)`);
    const r = await req(P.lead, "PUT", `Group/${g.id}`, { ...g, member: [...(g.member || []), ...members.map((m) => ({ entity: m.entity }))] }, { "if-match": `W/"${g.meta.versionId}"` });
    if (r.status !== 200) throw new Error(`could not add members to ${SPACE_KEY}: ${why(r)}`);
    // Without HAPI the lead cannot be marked (member-role is allowed through the proxy).
    const g2 = r.json;
    await req(P.lead, "PUT", `Group/${g.id}`, { ...g2, member: g2.member.map((m: any) => (m.entity.reference === `Practitioner/${P.lead}` ? { ...m, extension: [{ url: CAT_EXT_GROUP.memberRole, valueCode: "lead" }] } : m)) }, { "if-match": `W/"${g2.meta.versionId}"` });
  }
  const tr = trackerToBasic({ id: "", key: KEY, name: `Workflow test ${RND}`, counter: 0, workflow: "workflow-fhir-feedback", fieldSet: "fields-hl7-jira" });
  delete tr.id;
  const r = await req(P.member, "POST", "Basic", tr);
  if (r.status !== 201) throw new Error(`could not create tracker ${KEY}: ${r.status} ${why(r)}`);
  TRACKER_ID = r.json.id; madeBasics.push(TRACKER_ID);
  console.log(`setup: space ${SPACE_KEY}, tracker ${KEY} (Basic/${TRACKER_ID}), accounts ${Object.values(P).join(", ")}`);
}

/** Submit an issue (as the member) with realistic fields. */
async function submit(summary: string, wg: string, artifact: string, extra: Record<string, any> = {}) {
  return remember(await create(P.member, { summary, type: "change-request", workgroup: wg, specification: "FHIR-core", relatedartifacts: artifact, raisedinversion: "R6", description: `${summary}\n\n(From the workflow tests.)`, ...extra }));
}
async function submitted(summary: string, wg = "FHIR Infrastructure", artifact = "FHIR-core-CapabilityStatement") {
  const r = await submit(summary, wg, artifact);
  if (r.status !== 201) throw new Error(`could not submit "${summary}": ${r.status} ${why(r)}`);
  return r.json;
}
async function triaged(summary: string, wg?: string, artifact?: string) {
  const t = await submitted(summary, wg, artifact);
  const r = await move(t.id, "triage", { as: P.member });
  if (r.status !== 200) throw new Error(`could not triage ${summary}: ${why(r)}`);
  return r.json;
}
const keyOf = (t: any) => taskToIssue(t).key;
/** One issue left in each state, for the matrix of refused transitions. */
const inState = new Map<string, string>();

// ---------- the stories ----------
async function run() {
  await setup();

  await story("Submit, triage, Persuasive with Modification, apply, publish (FHIR-56264 DeviceAlert “current”)", async () => {
    const c = await submit("What is \"current\" in DeviceAlert?", "Devices", "FHIR-core-DeviceAlert");
    if (!status("Submit (the Create transition) makes the issue", c, 201)) return;
    let t = c.json;
    check("…with the next key of the tracker", keyOf(t) === `${KEY}-1`, keyOf(t));
    check("…in Submitted", stateOf(t) === "submitted" && t.status === "requested", `${stateOf(t)} / ${t.status}`);
    check("…with Work Group, Specification and artifact extracted", fieldsOf(t).workgroup?.[0] === "Devices" && fieldsOf(t).specification?.[0] === "FHIR-core" && fieldsOf(t).relatedartifacts?.[0] === "FHIR-core-DeviceAlert", JSON.stringify(fieldsOf(t)));
    const recs0 = await records(t.id);
    check("…and its record: a QuestionnaireResponse with transition-record create, authored by the submitter", recs0.length === 1 && recordCode(recs0[0]) === "create" && recs0[0].author?.reference === `Practitioner/${P.member}`);
    const p0 = await lastProv(t.id);
    check("…and a Provenance naming Create", p0?.activity?.coding?.[0]?.system === CS_TRANSITION && p0.activity.coding[0].code === "create" && /^Create by Grahame Grieve/.test(p0.reason?.[0]?.text ?? ""), p0?.reason?.[0]?.text);
    check("…whose targets are the Task and the record", (p0?.target || []).some((x: any) => x.reference?.startsWith(`Task/${t.id}`)) && (p0?.target || []).some((x: any) => x.reference?.startsWith("QuestionnaireResponse/")));

    let r = await move(t.id, "triage", { as: P.member, values: { grouping: "Block-Vote-1" } });
    status("Triage", r, 200);
    check("…pre-fills Work Group and Specification from the issue", r.populated?.workgroup?.[0] === "Devices" && r.populated?.specification?.[0] === "FHIR-core", JSON.stringify(r.populated));
    check("…moves to Triaged (Task.status accepted)", stateOf(r.json) === "triaged" && r.json.status === "accepted");
    check("…and records Grouping", fieldsOf(r.json).grouping?.[0] === "Block-Vote-1");

    r = await move(t.id, "resolve-change", { as: P.member, values: { resolution: "not-persuasive-with-modification", changecategory: "Enhancement", changeimpact: "Non-compatible", vote: VOTE_A } });
    status("Resolve (change required) as Not Persuasive with Modification without a Resolution Description is refused", r, 422, /Resolution Description” is required/);
    r = await move(t.id, "resolve-change", { as: P.member, values: { resolution: "persuasive-with-modification", resolutiondescription: "Accept the proposed StructureDefinition changes detailed in the comment by Javier Espina on May 28, 2026.", changecategory: "Enhancement", changeimpact: "Non-compatible", appliedforversion: "R6", vote: VOTE_A } });
    if (!status("Resolve (change required): Persuasive with Modification, with the vote", r, 200)) return;
    t = r.json;
    const f = fieldsOf(t);
    check("…Resolved - change required, not done (Task.status in-progress)", stateOf(t) === "resolved-change-required" && t.status === "in-progress" && !taskToIssue(t).done);
    check("…resolution Persuasive with Modification", resolutionOf(t) === "persuasive-with-modification");
    check("…disposition fields extracted", f.resolutiondescription?.[0]?.startsWith("Accept the proposed") && f.changecategory?.[0] === "Enhancement" && f.changeimpact?.[0] === "Non-compatible" && f.appliedforversion?.[0] === "R6", JSON.stringify(f));
    check("…the vote extracted, structured and as Jira writes it", f.votemover?.[0] === "Javier Espina" && f.voteseconder?.[0] === "Elliot Silver" && f.votefor?.[0] === "10" && f.voteagainst?.[0] === "0" && f.voteabstain?.[0] === "1" && f.votedate?.[0] === "2026-06-01" && f.resolutionvote?.[0] === "Javier Espina / Elliot Silver: 10-0-1", JSON.stringify(f));
    const p1 = await lastProv(t.id);
    check("…Provenance: activity resolve-change, “Resolve: change required by Grahame Grieve: Persuasive with Modification”", p1?.activity?.coding?.[0]?.code === "resolve-change" && /^Resolve: change required by Grahame Grieve \(workflow test \w+\): Persuasive with Modification$/.test(p1?.reason?.[0]?.text ?? ""), p1?.reason?.[0]?.text);
    const recs = await records(t.id);
    const rec = recs.find((x: any) => recordCode(x) === "resolve-change");
    check("…the record holds the answers as asked (no hidden items)", rec && answers(rec).resolution?.[0] === "persuasive-with-modification" && answers(rec).votemover?.[0] === "Javier Espina" && !answers(rec)["resolutiondescription-required"], JSON.stringify(rec && answers(rec)));
    check("…and names the workflow, from and to", JSON.stringify(rec?.extension).includes("workflow-fhir-feedback") && JSON.stringify(rec?.extension).includes("\"triaged\"") && JSON.stringify(rec?.extension).includes("\"resolved-change-required\""));

    const d = pieces(await populate(P.member, t.id, "defer"));
    const deferred = answers(d.qr);
    check("Defer keeps the explanation and starts a fresh vote",
      deferred.resolutiondescription?.[0] === f.resolutiondescription?.[0] && !!f.resolutiondescription?.[0] &&
      ["votemover","voteseconder","votefor","voteagainst","voteabstain","votedate","votetext","resolutionvote"].every(k=>!deferred[k]?.length),
      JSON.stringify(Object.keys(deferred)));

    r = await move(t.id, "apply", { as: P.member2, values: { note: "Committed to the R6 build" } });
    status("Apply", r, 200);
    check("…pre-fills Applied for Version R6", r.populated?.appliedforversion?.[0] === "R6");
    check("…Applied, done, Task.status completed (Persuasive with Modification), resolved time set", stateOf(r.json) === "applied" && r.json.status === "completed" && Boolean(r.json.executionPeriod?.end));
    r = await move(t.id, "publish", { as: P.member });
    status("Publish", r, 200);
    check("…Published", stateOf(r.json) === "published");
    inState.set("published", t.id);
    const all = await provs(t.id);
    check("History: one Provenance per transition (create, triage, resolve, apply, publish)", all.filter((x: any) => x.activity?.coding?.[0]?.system === CS_TRANSITION).length === 5, String(all.length));
  });

  await story("Each change disposition across issues: Persuasive; Not Persuasive with Modification needs its description", async () => {
    const a = await triaged("Observation.value[x] should allow Attachment", "Orders & Observations", "FHIR-core-Observation");
    let r = await move(a.id, "resolve-change", { as: P.member, values: { resolution: "persuasive", changecategory: "Correction", changeimpact: "Non-substantive", vote: VOTE_B } });
    status("Persuasive: no Resolution Description needed", r, 200);
    check("…Resolved - change required, Persuasive", stateOf(r.json) === "resolved-change-required" && resolutionOf(r.json) === "persuasive");
    inState.set("resolved-change-required", a.id);
    const b = await triaged("CapabilityStatement.fhirVersion has no escape valve", "FHIR Infrastructure", "FHIR-core-CapabilityStatement");
    r = await move(b.id, "resolve-change", { as: P.member, values: { resolution: "not-persuasive-with-modification", "resolutiondescription-required": "We will adjust this binding to be version-independent, which will make the problem go away.", changecategory: "Correction", changeimpact: "Compatible, substantive", vote: VOTE_B } });
    status("Not Persuasive with Modification with its description", r, 200);
    check("…description written to Resolution Description", fieldsOf(r.json).resolutiondescription?.[0]?.startsWith("We will adjust") && fieldsOf(r.json).changeimpact?.[0] === "Compatible, substantive");
    r = await move(b.id, "apply", { as: P.member, values: { appliedforversion: "R6" } });
    status("…then Apply", r, 200);
    inState.set("applied", b.id);
    const c = await triaged("Hidden answers are refused", "FHIR Infrastructure");
    r = await move(c.id, "resolve-change", { as: P.member, values: { resolution: "persuasive", changecategory: "Correction", changeimpact: "Non-substantive" },
      edit: (qr) => qr.item!.push({ linkId: "resolutiondescription-required", answer: [{ valueString: "not asked for Persuasive" }] }) });
    status("An answer to an item enableWhen hides (the required description for Persuasive) is refused, naming it", r, 422, /“Resolution Description” is not asked with these answers; leave it out/);
    r = await move(c.id, "resolve-change", { as: P.member, values: { changecategory: "Correction", changeimpact: "Non-substantive" },
      edit: (qr) => qr.item!.unshift({ linkId: "resolution", answer: [{ valueCoding: { system: CS_RESOLUTION, code: "not-persuasive" } }] }) });
    status("A no-change disposition is not a choice of Resolve (change required)", r, 422, /not one of the choices/);
    inState.set("triaged", c.id);
    // Change Category and Impact are asked for change dispositions but optional: HL7 Jira has 2,318 and 3,239 resolved issues without them.
    const d = await triaged("Technical correction approved without category", "FHIR Infrastructure");
    r = await move(d.id, "resolve-change", { as: P.member, values: { resolution: "persuasive" } });
    status("Change Category and Change Impact may be left empty (as in HL7 Jira)", r, 200);
  });

  await story("Resolve no change: each disposition (FHIR-54043 Consent.subject)", async () => {
    const t = await triaged("Consent.subject should allow for additional subjects", "Security", "FHIR-core-Consent");
    let r = await move(t.id, "resolve-no-change", { as: P.member, values: { resolution: "not-persuasive", vote: { votemover: "Dave Pyke", voteseconder: "Kathleen Connor", votefor: 6, voteagainst: 0, voteabstain: 1, votedate: "2026-06-08" } } });
    status("Not Persuasive without its description is refused", r, 422, /Resolution Description” is required/);
    r = await move(t.id, "resolve-no-change", { as: P.member, values: { resolution: "not-persuasive", "resolutiondescription-required": "The given use-case is a Consent with subject of the data subject, with parent as the grantor.", vote: { votemover: "Dave Pyke", voteseconder: "Kathleen Connor", votefor: 6, voteagainst: 0, voteabstain: 1, votedate: "2026-06-08" } } });
    status("Not Persuasive with its description", r, 200);
    check("…Resolved - No Change, done, Task.status cancelled", stateOf(r.json) === "resolved-no-change" && r.json.status === "cancelled" && taskToIssue(r.json).done);
    check("…no Change Category or Impact (not asked)", !fieldsOf(r.json).changecategory && !fieldsOf(r.json).changeimpact);
    check("…vote as Jira writes it", fieldsOf(r.json).resolutionvote?.[0] === "Dave Pyke / Kathleen Connor: 6-0-1");
    inState.set("resolved-no-change", t.id);
    for (const [res, summary] of [["considered-question-answered", "How is Bundle.link used in a batch-response?"], ["considered-no-action-required", "Typo in the Patient page heading"]]) {
      const x = await triaged(summary);
      r = await move(x.id, "resolve-no-change", { as: P.member, values: { resolution: res } });
      status(`${res}: no description required`, r, 200);
      check(`…resolved ${res}, Task.status completed`, resolutionOf(r.json) === res && r.json.status === "completed");
    }
    const sub = await submitted("Submitted issues can be resolved straight away (technical correction)");
    r = await move(sub.id, "resolve-change", { as: P.member, values: { resolution: "persuasive", changecategory: "Correction", changeimpact: "Non-substantive" } });
    status("A technical correction resolved from Submitted, without a vote", r, 200);
  });

  await story("Waiting for input and back", async () => {
    const t = await triaged("Which version of the Extensions pack applies to R6?");
    let r = await move(t.id, "request-input", { as: P.member, values: {} });
    status("Request input without saying what is needed is refused", r, 422, /required/);
    r = await move(t.id, "request-input", { as: P.member, values: { note: "Submitter: which IG did you see this in?" } });
    status("Request input", r, 200);
    check("…Waiting for Input (Task.status on-hold)", stateOf(r.json) === "waiting-for-input" && r.json.status === "on-hold");
    r = await move(t.id, "provide-input", { as: P.outsider, values: { note: "US Core 8.0.0" } });
    status("Provide requested information (anyone, here a non-member)", r, 200);
    check("…back to Triaged", stateOf(r.json) === "triaged");
    r = await move(t.id, "request-input", { as: P.member, values: { note: "And which profile?" } });
    status("…and waiting again", r, 200);
    inState.set("waiting-for-input", t.id);
  });

  await story("Propose disposition stays in Triaged with the proposed resolution", async () => {
    const t = await triaged("Search parameter for Task.businessStatus is missing a binding");
    const r = await move(t.id, "propose", { as: P.outsider, values: { resolution: "persuasive", resolutiondescription: "Add the binding.", changecategory: "Enhancement", changeimpact: "Non-substantive" } });
    status("Propose disposition (anyone)", r, 200);
    check("…still Triaged, resolution Persuasive, description and category recorded", stateOf(r.json) === "triaged" && resolutionOf(r.json) === "persuasive" && fieldsOf(r.json).resolutiondescription?.[0] === "Add the binding." && fieldsOf(r.json).changecategory?.[0] === "Enhancement");
    const p = await lastProv(t.id);
    check("…its Provenance names Propose disposition and the resolution", p?.activity?.coding?.[0]?.code === "propose" && /: Persuasive$/.test(p?.reason?.[0]?.text ?? ""), p?.reason?.[0]?.text);
  });

  await story("Defer, then reopen from Deferred", async () => {
    const t = await triaged("Support for multi-part quantities in SampledData");
    let r = await move(t.id, "defer", { as: P.member, values: { resolutiondescription: "Considered for R7.", vote: VOTE_B } });
    status("Defer", r, 200);
    check("…Deferred, resolution Considered for Future Use (set by the transition)", stateOf(r.json) === "deferred" && resolutionOf(r.json) === "considered-for-future-use");
    const d2 = await triaged("Another deferred issue (kept deferred)");
    status("…a second issue deferred", await move(d2.id, "defer", { as: P.member, values: {} }), 200);
    inState.set("deferred", d2.id);
    r = await move(t.id, "reopen", { as: P.member, values: { note: "Re-open post R6 publication", motion: "Lynn Laakso / Grahame Grieve: 9-0-0" } });
    status("Reopen from Deferred", r, 200);
    check("…Triaged, resolution and vote cleared, description kept", stateOf(r.json) === "triaged" && !resolutionOf(r.json) && !fieldsOf(r.json).votemover && !fieldsOf(r.json).resolutionvote && fieldsOf(r.json).resolutiondescription?.[0] === "Considered for R7.", JSON.stringify(fieldsOf(r.json)));
    const rec = (await records(t.id)).find((x: any) => recordCode(x) === "reopen");
    check("…the motion to reopen is kept in the record (not an issue field)", answers(rec).motion?.[0] === "Lynn Laakso / Grahame Grieve: 9-0-0");
  });

  await story("Duplicate, linked to the issue it duplicates", async () => {
    const orig = inState.get("published")!;
    const origKey = keyOf(await fresh(orig));
    const t = await submitted("DeviceAlert current flag is unclear (again)", "Devices", "FHIR-core-DeviceAlert");
    let r = await move(t.id, "duplicate", { as: P.outsider, values: { duplicateof: { valueReference: { display: `${KEY}-99999` } } } });
    status("Duplicate of an issue that does not exist is refused", r, 422, /No issue/);
    r = await move(t.id, "duplicate", { as: P.outsider, values: { duplicateof: { valueReference: { display: origKey } }, note: "Same as the DeviceAlert one" } });
    status(`Duplicate of ${origKey} (anyone)`, r, 200);
    const i = taskToIssue(r.json);
    check("…Duplicate, resolution Duplicate (a fresh issue), Task.status cancelled", i.status === "duplicate" && i.resolution === "duplicate" && r.json.status === "cancelled");
    check("…linked: issue-link duplicates -> the original", i.links.some((l) => l.type === "duplicates" && l.target === orig), JSON.stringify(i.links));
    inState.set("duplicate", t.id);
    const plain = await triaged("Duplicate without a target");
    status("Duplicate without saying of what is refused", await move(plain.id, "duplicate", { as: P.member, values: {} }), 422, /Duplicate of” is required/);
  });

  await story("Withdraw: Resolved - No Change, Retracted", async () => {
    const t = await submitted("Please ignore: filed against the wrong spec");
    const r = await move(t.id, "withdraw", { as: P.member, values: { note: "Wrong specification" } });
    status("Withdraw", r, 200);
    check("…Resolved - No Change, Retracted, Task.status cancelled", stateOf(r.json) === "resolved-no-change" && resolutionOf(r.json) === "retracted" && r.json.status === "cancelled");
    inState.set("submitted", (await submitted("An issue left in Submitted")).id);
  });

  await story("Not Persuasive with Modification, applied, then reopened after a re-vote and resolved no change (FHIR-55151)", async () => {
    const t = await triaged("CapabilityStatement.fhirVersion has no escape valve (re-vote)", "FHIR Infrastructure", "FHIR-core-CapabilityStatement");
    let r = await move(t.id, "resolve-change", { as: P.member, values: { resolution: "not-persuasive-with-modification", "resolutiondescription-required": "Make the binding version-independent.", changecategory: "Correction", changeimpact: "Compatible, substantive", vote: VOTE_B } });
    status("Resolve (change required), vote 12-0-0", r, 200);
    const v1 = r.json.meta.versionId;
    status("Apply", await move(t.id, "apply", { as: P.member, values: { appliedforversion: "R6" } }), 200);
    r = await move(t.id, "reopen", { as: P.member, values: {} });
    status("Reopen without a reason is refused", r, 422, /Why reopen\?” is required/);
    r = await move(t.id, "reopen", { as: P.member, values: { note: "Implementers object: breaking for R4 servers", motion: "Grahame Grieve / Yunwei Wang: 16-0-1" } });
    status("Reopen from Applied (members)", r, 200);
    check("…Triaged, resolution and vote cleared, description and change category kept", stateOf(r.json) === "triaged" && !resolutionOf(r.json) && !fieldsOf(r.json).votefor && fieldsOf(r.json).resolutiondescription?.[0] === "Make the binding version-independent." && fieldsOf(r.json).changecategory?.[0] === "Correction");
    check("…not done any more: resolved time cleared", !r.json.executionPeriod?.end);
    const pre = pieces(await populate(P.member, t.id, "resolve-no-change"));
    check("The re-vote form pre-fills the kept description, no vote (it was cleared; Vote Date defaults to today)", answers(pre.qr).resolutiondescription?.[0] === "Make the binding version-independent." && !answers(pre.qr).votemover && !answers(pre.qr).resolutionvote, JSON.stringify(answers(pre.qr)));
    r = await move(t.id, "resolve-no-change", { as: P.member, values: { resolution: "not-persuasive", "resolutiondescription-required": "Not persuasive after implementer feedback: keep the binding.", vote: VOTE_C } });
    status("Re-vote: Resolve (no change), Not Persuasive, 15-0-2", r, 200);
    check("…fields updated to the new disposition and vote", resolutionOf(r.json) === "not-persuasive" && fieldsOf(r.json).votefor?.[0] === "15" && fieldsOf(r.json).resolutionvote?.[0] === "Grahame Grieve / Lloyd McKenzie: 15-0-2" && fieldsOf(r.json).resolutiondescription?.[0]?.startsWith("Not persuasive after"));
    check("…Change Category stays: Resolve (no change) does not ask it", fieldsOf(r.json).changecategory?.[0] === "Correction");
    const recs = await records(t.id);
    const codes = recs.map(recordCode);
    check("The earlier record is kept: create, triage, resolve-change, apply, reopen, resolve-no-change", JSON.stringify(codes) === JSON.stringify(["create", "triage", "resolve-change", "apply", "reopen", "resolve-no-change"]), codes.join());
    check("…the first resolve record still says 12-0-0 Not Persuasive with Modification", answers(recs[2]).votefor?.[0] === 12 && answers(recs[2]).resolution?.[0] === "not-persuasive-with-modification");
    const old = (await req(null, "GET", `Task/${t.id}/_history/${v1}`)).json;
    check("Task/_history keeps the earlier values (vote 12, Not Persuasive with Modification)", fieldsOf(old).votefor?.[0] === "12" && resolutionOf(old) === "not-persuasive-with-modification");
    r = await move(t.id, "reopen", { as: P.member, values: { note: "Reset for the next ballot" } });
    status("Reset to Triaged again (reopen from Resolved - No Change)", r, 200);
    check("…Triaged", stateOf(r.json) === "triaged");
    status("…and it can carry on: Propose disposition", await move(t.id, "propose", { as: P.member, values: { resolution: "considered-for-future-use", resolutiondescription: "Revisit in R7." } }), 200);
  });

  await story("Transitions the workflow does not allow are refused from each state", async () => {
    const wf = basicToWf((await req(null, "GET", "Basic/workflow-fhir-feedback")).json);
    let refused = 0, wrong: string[] = [];
    for (const st of wf.states) {
      const id = inState.get(st.code);
      if (!id) { check(`an issue in ${st.name} to try`, false, "none left in that state by the stories"); continue; }
      const t = await fresh(id);
      if (stateOf(t) !== st.code) { check(`${st.name}: issue still there`, false, stateOf(t)); continue; }
      for (const tx of wf.transitions.filter((x) => x.from.length && !x.from.includes(st.code) && !x.from.includes("*"))) {
        const r = await req(P.member, "POST", `Task/${id}/$transition`, params({ transition: tx.code, questionnaireResponse: { resourceType: "QuestionnaireResponse", status: "completed" } }), { "if-match": `W/"${t.meta.versionId}"` });
        const ok = r.status === 409 && new RegExp(`^${esc(tx.name)} is not available from ${esc(st.name)} \\(it starts from .+\\); from here: `).test(why(r));
        if (ok) refused++; else wrong.push(`${st.code} × ${tx.code}: ${r.status} ${why(r).slice(0, 100)}`);
      }
      const r = await req(P.member, "POST", `Task/${id}/$transition`, params({ transition: "create", questionnaireResponse: { resourceType: "QuestionnaireResponse" } }), { "if-match": `W/"${t.meta.versionId}"` });
      if (r.status !== 422 || !/creates an issue; use POST Task\/\$create/.test(why(r))) wrong.push(`${st.code} × create: ${r.status} ${why(r)}`); else refused++;
    }
    check(`every disallowed transition refused with 409 "<Transition> is not available from <State> (it starts from …); from here: …" (${refused} tried)`, wrong.length === 0, wrong.slice(0, 5).join(" | "));
    const sample = await req(P.member, "POST", `Task/${inState.get("published")}/$transition`, params({ transition: "triage", questionnaireResponse: { resourceType: "QuestionnaireResponse" } }));
    console.log(`    e.g. ${why(sample)}`);
    status("an unknown transition is 422 listing the workflow's", await req(P.member, "POST", `Task/${inState.get("triaged")}/$transition`, params({ transition: "approve", questionnaireResponse: { resourceType: "QuestionnaireResponse" } })), 422, /has no transition approve/);
  });

  // ---- roles, native workflows, tokens ----
  let NATIVE: Workflow | undefined, NATIVE_TRACKER = "", NATIVE_KEY = "";
  await story("A native workflow made through the proxy; members, leads and anyone", async () => {
    const wkey = `wft-${RND}`;
    const wf: Workflow = {
      id: "", key: wkey, name: `Review flow ${RND}`, description: "Test workflow: a lead signs off.",
      states: [
        { code: "todo", name: "To do", category: "new", taskStatus: "ready", column: "To do" },
        { code: "parked", name: "Parked", category: "new", taskStatus: "draft" },
        { code: "review", name: "In review", category: "indeterminate", taskStatus: "in-progress", column: "In review" },
        { code: "done", name: "Done", category: "done", taskStatus: "completed", column: "Done" },
      ],
      resolutions: [{ code: "done", name: "Done", taskStatus: "completed" }], types: [{ code: "task", name: "Task", pickable: true }], locked: [],
      transitions: [
        { code: "create", name: "Create", from: [], to: "todo", who: "anyone", form: formUrl(wkey, "create") },
        { code: "park", name: "Park", from: ["todo"], to: "parked", who: "anyone", form: formUrl(wkey, "park") },
        { code: "submit", name: "Submit for review", from: ["todo", "parked"], to: "review", who: "members", form: formUrl(wkey, "submit") },
        { code: "signoff", name: "Sign off", from: ["review"], to: "done", who: "leads", form: formUrl(wkey, "signoff"), resolution: "done" },
      ],
    };
    const b = workflowToBasic(wf); delete b.id;
    let r = await req(P.member, "POST", "Basic", b);
    if (!status("POST Basic (workflow) through the proxy", r, 201)) return;
    NATIVE = basicToWf(r.json); nativeId = r.json.id;
    const forms = [
      transitionForm(NATIVE, "create", "Create", [item("summary", "Summary", "string", { required: true, fills: "Task.description" }), item("type", "Type", "choice", { fills: "Task.code", options: [{ code: "task", display: "Task" }], initial: "'task'" })]),
      transitionForm(NATIVE, "park", "Park", [noteItem()]), transitionForm(NATIVE, "submit", "Submit for review", [noteItem()]),
      transitionForm(NATIVE, "signoff", "Sign off", [item("ok", "Checked?", "boolean", { required: true })]),
    ];
    for (const q of forms) {
      const { id: _id, publisher: _p, ...body } = q;
      const fr = await req(P.member, "POST", "Questionnaire", body);
      if (fr.status === 201) madeForms.push(fr.json.id);
      status(`…its form “${q.title}”`, fr, 201);
    }
    const bad = workflowToBasic({ ...wf, key: `${wkey}x`, transitions: wf.transitions.map((t) => (t.code === "park" ? { ...t, to: "nowhere" } : t)) }); delete bad.id;
    status("a workflow whose transition goes to a state it does not have is refused", await req(P.member, "POST", "Basic", bad), 422, /goes to nowhere, which is not a state/);
    NATIVE_KEY = `WN${KEY.slice(2)}`;
    const tb = trackerToBasic({ id: "", key: NATIVE_KEY, name: `Native ${RND}`, counter: 0, workflow: NATIVE.id, fieldSet: "fields-none" }); delete tb.id;
    r = await req(P.member, "POST", "Basic", tb);
    if (!status("a tracker on it", r, 201)) return;
    NATIVE_TRACKER = r.json.id; madeBasics.push(NATIVE_TRACKER);
    const c = remember(await create(P.outsider, { summary: "Review the R6 ballot reconciliation" }, { tracker: NATIVE_KEY }));
    status("Create (anyone: a non-member)", c, 201);
    r = await move(c.json.id, "submit", { as: P.outsider });
    status("Submit for review by a non-member is refused (members)", r, 403, /Submit for review is for members of Workflow test space/);
    status("…by a member", await move(c.json.id, "submit", { as: P.member }), 200);
    r = await move(c.json.id, "signoff", { as: P.member, values: { ok: true } });
    status("Sign off by a member is refused (leads)", r, 403, /Sign off is for the leads of/);
    r = await move(c.json.id, "signoff", { as: P.lead, values: { ok: true } });
    status("…by the lead", r, 200);
    check("…Done, resolution Done (the transition's)", stateOf(r.json) === "done" && resolutionOf(r.json) === "done");
    const f = await triaged("Check FHIR voting permissions");
    const reopen = await move(inState.get("deferred")!, "reopen", { as: P.outsider, values: { note: "Reconsider the issue" } });
    const resolve = await move(f.id, "resolve-change", { as: P.outsider, values: { resolution: "persuasive" } });
    if (demoOpenMembers) {
      status("Signed-in demo participant can reopen", reopen, 200);
      status("Signed-in demo participant can resolve", resolve, 200);
      check("Both demo transitions reached their destinations",stateOf(reopen.json)==="triaged" && stateOf(resolve.json)==="resolved-change-required");
    } else {
      status("FHIR workflow: Reopen by a non-member is refused", reopen, 403, /Reopen is for members/);
      status("FHIR workflow: Resolve by a non-member is refused", resolve, 403, /is for members/);
    }
  });

  await story("Agent tokens: inside their scope (attributed “via agent”), refused outside", async () => {
    const t = await submitted("Agent-triaged issue");
    const other = await submitted("Another issue the agent may not touch");
    const mint = await fetch(`${ORIGIN}/auth/agent-tokens`, { method: "POST", signal: AbortSignal.timeout(STEP_MS), headers: { "content-type": "application/json", "x-stoke-acting-as": P.member }, body: JSON.stringify({ scope: `issue:${t.id}`, label: "Triage bot" }) });
    const tok = await mint.json();
    check("mint a token scoped to one issue", mint.status === 201 && Boolean(tok.token), JSON.stringify(tok).slice(0, 200));
    madeTokens.push(tok.id);
    const bearer = { authorization: `Bearer ${tok.token}` };
    let r = await move(t.id, "triage", { as: "", headers: bearer } as any);
    status("Triage with the token (acts as its owner, a member)", r, 200);
    const p = await lastProv(t.id);
    check("…Provenance: author the owner, performer the token's Device (via agent)", p?.agent?.some((a: any) => a.who?.reference === `Practitioner/${P.member}`) && p?.agent?.some((a: any) => a.who?.reference?.startsWith("Device/") && a.who.display === "Triage bot"), JSON.stringify(p?.agent));
    check("…the Task says via agent", JSON.stringify(r.json?.extension ?? []).includes("Triage bot"));
    r = await move(other.id, "triage", { as: "", headers: bearer } as any);
    status("Triage of another issue with that token is refused", r, 403, /scope issue:/);
    status("X-Stoke-Time from an agent token is refused", await req(null, "GET", `Task/${t.id}`, undefined, { ...bearer, "x-stoke-time": "2020-01-01T00:00:00Z" }), 403, /only for the import credential/);
  });

  await story("Two people transition the same issue at once; a transition races a field edit", async () => {
    const t = await submitted("Concurrent triage");
    const v = `W/"${t.meta.versionId}"`;
    const [a, b] = await Promise.all([move(t.id, "triage", { as: P.member, ifMatch: v }), move(t.id, "request-input", { as: P.member2, ifMatch: v, values: { note: "Need the IG" } })]);
    const codes = [a.status, b.status].sort();
    check("one wins (200), the other gets 409", JSON.stringify(codes) === "[200,409]", codes.join());
    const loser = a.status === 409 ? a : b;
    check("…the 409 names the current version and state", /has changed: version \d+ is current \(status (triaged|waiting-for-input)\)/.test(why(loser)), why(loser));
    const u = await fresh(t.id);
    const v2 = `W/"${u.meta.versionId}"`;
    const patch = await req(P.member2, "PATCH", `Task/${t.id}`, [{ op: "replace", path: "/description", value: "Concurrent triage (summary edited)" }], { "content-type": "application/json-patch+json", "if-match": v2 });
    status("a summary edit with If-Match", patch, 200);
    const r = await move(t.id, "propose", { as: P.member, ifMatch: v2, values: { resolution: "persuasive", changecategory: "Correction", changeimpact: "Non-substantive" } });
    status("…then a transition filled on the version before the edit: 409 (reload, the form is pre-filled again)", r, 409, /has changed/);
    const u2 = await fresh(t.id);
    const r2 = await move(t.id, "propose", { as: P.member, ifMatch: `W/"${u2.meta.versionId}"`, values: { resolution: "persuasive", changecategory: "Correction", changeimpact: "Non-substantive" } });
    status("…with the current version it goes through, keeping the edited summary", r2, 200);
    check("…summary kept", r2.json?.description === "Concurrent triage (summary edited)");
    const stale = await req(P.member2, "PATCH", `Task/${t.id}`, [{ op: "replace", path: "/description", value: "late edit" }], { "content-type": "application/json-patch+json", "if-match": v2 });
    status("…and an edit made on the version before the transition is 409", stale, 409);
  });

  await story("Direct edits: state and locked fields only through transitions; other fields freely", async () => {
    const t = await fresh(inState.get("resolved-change-required")!);
    const v = `W/"${t.meta.versionId}"`;
    const jp = { "content-type": "application/json-patch+json", "if-match": v };
    let r = await req(P.member, "PATCH", `Task/${t.id}`, [{ op: "replace", path: "/businessStatus/coding/0/code", value: "applied" }, { op: "replace", path: "/status", value: "completed" }], jp);
    status("PATCH of the state is refused, pointing at $transition and the transitions from here", r, 403, /status changes only through its workflow; change it with a transition: POST Task\/.+\/\$transition \(from Resolved - change required: .*apply \(Apply\)/);
    r = await req(P.member, "PUT", `Task/${t.id}`, { ...t, statusReason: { coding: [{ system: CS_RESOLUTION, code: "persuasive-with-modification" }] } }, { "if-match": v });
    status("PUT changing the resolution is refused", r, 403, /resolution changes only through its workflow/);
    const withField = (key: string, value: string) => ({ ...t, extension: t.extension.map((e: any) => (e.url === EXT.issueField && e.extension.find((x: any) => x.url === "key").valueCode === key ? { ...e, extension: e.extension.map((x: any) => (x.url === "value" ? { url: "value", valueString: value } : x.url === "index" ? { ...x, valueCoding: { ...x.valueCoding, code: value.toLowerCase().replace(/[^a-z0-9]+/g, "-") } } : x)) } : e)) });
    r = await req(P.member, "PUT", `Task/${t.id}`, withField("changeimpact", "Non-compatible"), { "if-match": v });
    status("PUT of a locked field (Change Impact) is refused", r, 403, /Change Impact is set by FHIR specification feedback's transitions/);
    r = await req(P.member, "PUT", `Task/${t.id}`, withField("workgroup", "Patient Care"), { "if-match": v });
    status("PUT of Work Group (not locked) is allowed", r, 200);
    r = await req(P.member, "PATCH", `Task/${t.id}`, [{ op: "replace", path: "/description", value: "Observation.value[x] should allow Attachment (clarified)" }], { "content-type": "application/json-patch+json", "if-match": r.etag ?? "" });
    status("PATCH of the summary is allowed", r, 200);
    r = await req(P.member, "POST", "Task", { resourceType: "Task", status: "requested", intent: "order", extension: [{ url: EXT.issueTracker, valueReference: { reference: `Basic/${TRACKER_ID}` } }] });
    status("a plain POST Task is refused, pointing at $create", r, 403, /POST Task\/\$create/);
    const restore = await req(P.member, "PUT", `Task/${t.id}`, undefined, { "x-stoke-restore-from": "1" });
    status("restoring a version in another state is refused (state changes only by transition)", restore, 403, /only through its workflow/);
  });

  await story("A tracker with a source behaves like any other; the import credential alone writes history", async () => {
    const tb = (await req(null, "GET", `Basic/${TRACKER_ID}`)).json;
    status("a normal user may not give a tracker a source", await req(P.member, "PUT", `Basic/${TRACKER_ID}`, { ...tb, extension: [...tb.extension, { url: EXT.trackerSource, valueUrl: "https://jira.hl7.org/projects/FHIR" }] }, { "if-match": `W/"${tb.meta.versionId}"` }), 403, /source .* is set by its import/);
    const nb = trackerToBasic({ id: "", key: `WS${KEY.slice(2)}`, name: "Sourced", counter: 0, workflow: "workflow-fhir-feedback", fieldSet: "fields-hl7-jira", source: "https://jira.example.org/projects/X" }); delete nb.id;
    status("…nor create a tracker with one", await req(P.member, "POST", "Basic", nb), 403, /created by their import/);
    if (HAPI) {
      const sid = `tracker-wfsrc-${RND}`;
      await hapi("PUT", `Basic/${sid}`, { ...trackerToBasic({ id: sid, key: `WS${KEY.slice(2)}`, name: "Mirrored (test)", counter: 0, workflow: "workflow-fhir-feedback", fieldSet: "fields-hl7-jira", source: "https://jira.example.org/projects/WS" }) });
      madeBasics.push(sid);
      const c = remember(await create(P.member, { summary: "Issue in a mirrored tracker", type: "question", workgroup: "Security", specification: "FHIR-core", description: "x" }, { tracker: `WS${KEY.slice(2)}` }));
      status("an issue in a tracker with a source is created through the proxy", c, 201);
      if (c.status === 201) status("…and transitioned (no read-only flag any more)", await move(c.json.id, "triage", { as: P.member }), 200);
      const cm = await req(P.member, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${c.json.id}` }], payload: [{ contentString: "Comment here, as on any issue" }] });
      status("…and commented on", cm, 201);
      if (cm.status === 201) madeComms.push(cm.json.id);
    } else console.log("  (skip: a tracker with a source needs --hapi to make)");
    status("X-Stoke-Time from a normal user is refused", await req(P.member, "GET", "metadata", undefined, { "x-stoke-time": "2020-01-01T00:00:00Z" }), 403, /only for the import credential/);
    const p = await req(P.member, "GET", `Task/$populate?tracker=${KEY}&space=${SPACE_KEY}`);
    const { q, qr } = pieces(p);
    status("…and so is giving a new issue its key", await req(P.member, "POST", "Task/$create", params({ tracker: KEY, space: SPACE_KEY, key: `${KEY}-500`, questionnaireResponse: fill(q, qr, { summary: "x", workgroup: "Security", specification: "FHIR-core", description: "x" }) })), 403, /Only the importer/);
    status("a wrong import credential is 401", await req(null, "GET", "metadata", undefined, { authorization: "Bearer stoke-import.wrong", "x-stoke-acting-as": P.member }), 401);
    if (!IMPORT_SECRET) { console.log("  (skip importer: set IMPORT_SECRET to the server's STOKE_IMPORT_SECRET)"); return; }
    const imp = (who: string, time: string) => ({ authorization: `Bearer stoke-import.${IMPORT_SECRET}`, "x-stoke-acting-as": who, "x-stoke-time": time });
    const T0 = "2024-03-01T10:00:00Z", T1 = "2024-03-14T16:30:00Z";
    const id = `wft-imp-${RND}`;
    const c = remember(await create(P.member2, { summary: "Imported: Bundle.timestamp semantics", workgroup: "FHIR Infrastructure", specification: "FHIR-core", description: "From Jira" }, { headers: imp(P.member2, T0), key: `${KEY}-500`, id }));
    if (!status("the importer creates with the issue's own key and id, at its time, as its reporter", c, 201)) return;
    madeTasks.add(id);
    check("…id, key, authoredOn and reporter as given", c.json.id === id && keyOf(c.json) === `${KEY}-500` && c.json.authoredOn?.startsWith("2024-03-01") && c.json.requester?.reference === `Practitioner/${P.member2}`, `${c.json.id} ${keyOf(c.json)} ${c.json.authoredOn}`);
    const p0 = await lastProv(id);
    check("…Provenance recorded at that time, author the person, auth method import", p0?.recorded?.startsWith("2024-03-01T10:00:00") && p0?.agent?.[0]?.who?.reference === `Practitioner/${P.member2}` && JSON.stringify(p0?.agent).includes("\"import\""), `${p0?.recorded}`);
    const r = await move(id, "triage", { as: "", headers: imp(P.member, T1) } as any);
    status("…a transition at a past time", r, 200);
    const recs = await records(id);
    check("…its record authored then, by that person", recs.at(-1)?.authored?.startsWith("2024-03-14T16:30") && recs.at(-1)?.author?.reference === `Practitioner/${P.member}`, recs.at(-1)?.authored);
    check("…Provenance recorded then", (await lastProv(id))?.recorded?.startsWith("2024-03-14T16:30:00"));
    const counter = basicToTr((await req(null, "GET", `Basic/${TRACKER_ID}`)).json).counter;
    check("…the counter moved past the imported key", counter >= 500, String(counter));
  });

  await story("Changing a workflow that removes a state in use: a mapping moves the issues", async () => {
    if (!NATIVE) { check("needs the native workflow", false); return; }
    const ids: string[] = [];
    for (const s of ["Parked one", "Parked two"]) {
      const c = remember(await create(P.member, { summary: s }, { tracker: NATIVE_KEY }));
      status(`create “${s}”`, c, 201);
      status("…and park it", await move(c.json.id, "park", { as: P.member }), 200);
      ids.push(c.json.id);
    }
    const cur = (await req(null, "GET", `Basic/${NATIVE.id}`)).json;
    const without = workflowToBasic({ ...basicToWf(cur), states: NATIVE.states.filter((s) => s.code !== "parked"), transitions: NATIVE.transitions.filter((t) => t.code !== "park").map((t) => ({ ...t, from: t.from.filter((f) => f !== "parked") })) });
    without.id = NATIVE.id;
    status("a plain PUT removing a state with issues in it is refused (409, with counts)", await req(P.member, "PUT", `Basic/${NATIVE.id}`, without, { "if-match": `W/"${cur.meta.versionId}"` }), 409, /parked: 2.*\$update-workflow/);
    status("$update-workflow without a mapping is refused, listing the issues", await req(P.member, "POST", `Basic/${NATIVE.id}/$update-workflow`, { resourceType: "Parameters", parameter: [{ name: "workflow", resource: without }] }), 422, /parked \(2 in WN/);
    const r = await req(P.member, "POST", `Basic/${NATIVE.id}/$update-workflow`, { resourceType: "Parameters", parameter: [{ name: "workflow", resource: without }, { name: "map", part: [{ name: "from", valueCode: "parked" }, { name: "to", valueCode: "todo" }] }] });
    status("…with parked -> todo it goes through", r, 200);
    for (const id of ids) {
      const t = await fresh(id);
      check(`${keyOf(t)}: moved to To do (Task.status ready)`, stateOf(t) === "todo" && t.status === "ready", `${stateOf(t)} ${t.status}`);
      const p = await lastProv(id);
      check("…its Provenance says the workflow changed and where it moved", /Workflow Review flow \w+ changed: Parked moved to To do/.test(p?.reason?.[0]?.text ?? ""), p?.reason?.[0]?.text);
    }
    const after = basicToWf((await req(null, "GET", `Basic/${NATIVE.id}`)).json);
    check("the workflow no longer has Parked", !after.states.some((s) => s.code === "parked"));
    NATIVE = after;
  });

  await story("Stale forms: a transition filled on an older version of its form is refused", async () => {
    if (!NATIVE) { check("needs the native workflow", false); return; }
    const c = remember(await create(P.member, { summary: "Form version test" }, { tracker: NATIVE_KEY }));
    status("create", c, 201);
    const p = pieces(await populate(P.member, c.json.id, "submit"));
    check("the form is version 1", p.q.version === "1");
    const { id: _i, meta: _m, publisher: _p, ...v2 } = { ...p.q, version: "2", title: "Submit for review (v2)", item: [...(p.q.item ?? []), item("checklist", "Checklist done?", "boolean")] } as any;
    const nv = await req(P.lead, "POST", "Questionnaire", v2);
    status("a member of no special standing publishes version 2 of the transition's form (anyone may change a native workflow)", nv, 201);
    if (nv.status === 201) madeForms.push(nv.json.id);
    const qr = fill(p.q, p.qr, { note: "Ready" });
    const r = await req(P.member, "POST", `Task/${c.json.id}/$transition`, params({ transition: "submit", questionnaireResponse: qr }), { "if-match": `W/"${c.json.meta.versionId}"` });
    status("the response to version 1 is refused: 409 “changed since it was loaded”", r, 409, /changed since it was loaded: version 2 is current, the response is to version 1/);
    const r2 = await move(c.json.id, "submit", { as: P.member, values: { note: "Ready", checklist: true } });
    status("…filled again on version 2 it goes through", r2, 200);
    const rec = (await records(c.json.id)).at(-1);
    check("…its record names version 2", rec?.questionnaire?.endsWith("|2"), rec?.questionnaire);
    status("a response to another form is refused", await req(P.member, "POST", `Task/${c.json.id}/$transition`, params({ transition: "signoff", questionnaireResponse: qr }), { "if-match": `W/"${r2.json.meta.versionId}"` }), 403, /leads/);
  });

  await story("Lists and queries over the extracted fields; board columns; history", async () => {
    const base = `Task?tracker=Basic/${TRACKER_ID}`;
    const n = async (q: string) => (await req(null, "GET", `${base}&${q}&_summary=count`)).json.total;
    const pwmNC = await n(`resolution=${encodeURIComponent(`${CS_RESOLUTION}|persuasive-with-modification`)}&field=${encodeURIComponent(`${NS}/field/changeimpact`)}|non-compatible`);
    check("Task?resolution=persuasive-with-modification&field=…changeimpact|non-compatible counts the DeviceAlert issue", pwmNC === 1, String(pwmNC));
    const np = await n(`resolution=${encodeURIComponent(`${CS_RESOLUTION}|not-persuasive`)}`);
    check("…resolution=not-persuasive counts the Consent issue (the re-voted one was reset since)", np === 1, String(np));
    const wg = await n(`field=${encodeURIComponent(`${NS}/field/workgroup`)}|devices`);
    check("…field=workgroup|devices counts the DeviceAlert issue and its duplicate", wg === 2, String(wg));
    const states = await n(`business-status=${encodeURIComponent(`${CS_STATE}|triaged`)}`);
    check("…business-status=triaged finds the triaged issues", states >= 4, String(states));
    const wf = basicToWf((await req(null, "GET", "Basic/workflow-fhir-feedback")).json);
    check("board columns: one per FHIR state, in Jira's order", wf.states.map((s) => s.column).join("|") === "Submitted|Triaged|Waiting for Input|Resolved - change required|Applied|Published|Resolved - No Change|Deferred|Duplicate");
    // A page in the test space with a live list over the same fields ($render: the resolver the browser runs).
    const md = `## Changes\n\n\`\`\`issues\ntracker = ${KEY} AND resolution = "Persuasive with Modification" AND changeimpact = "Non-compatible"\nshow key, summary, status\n\`\`\`\n\n## Not persuasive\n\n\`\`\`issues\ntracker = ${KEY} AND resolution = "Not Persuasive"\nshow key\n\`\`\`\n`;
    const pg = await req(P.member, "POST", "Composition", pageComposition({ title: `Workflow test page ${RND}`, space: SPACE_ID, sections: markdownToSections(md), author: P.member }));
    if (status("a page with issues lists over resolution and Change Impact", pg, 201)) {
      const rr = await req(null, "GET", `Composition/${pg.json.id}/$render`);
      status("…$render", rr, 200);
      const embeds = (rr.json.parameter || []).filter((x: any) => x.name === "embed").map((e: any) => (e.part || []).filter((x: any) => x.name === "row").length);
      check("…rows: 1 Persuasive with Modification / Non-compatible, 1 Not Persuasive", JSON.stringify(embeds) === "[1,1]", JSON.stringify(embeds) + " " + JSON.stringify((rr.json.parameter || []).filter((x: any) => x.name === "embed").map((e: any) => (e.part || []).filter((x: any) => x.name === "note" || x.name === "error").map((x: any) => x.valueString))));
      await req(P.member, "DELETE", `Composition/${pg.json.id}`);
    }
    const id = inState.get("published")!;
    const ps = (await provs(id)).filter((x: any) => x.activity?.coding?.[0]?.system === CS_TRANSITION).map((x: any) => x.activity.coding[0].code).reverse();
    check("history of the published issue: create, triage, resolve-change, apply, publish", ps.join() === "create,triage,resolve-change,apply,publish", ps.join());
  });
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
import { basicToWorkflow as basicToWf, basicToTracker as basicToTr } from "../src/model";

async function cleanup() {
  console.log("\ncleanup");
  for (const id of madeComms) await req(P.member, "DELETE", `Communication/${id}`);
  for (const id of madeTasks) { const r = await req(P.member, "DELETE", `Task/${id}`); if (r.status >= 300) console.log(`  could not delete Task/${id}: ${r.status} ${why(r)}`); }
  for (const id of madeTokens) await fetch(`${ORIGIN}/auth/agent-tokens/${id}/revoke`, { method: "POST", headers: { "x-stoke-acting-as": P.member } }).catch(() => {});
  // Trackers (a workflow in use can't go), then the native workflow's forms and the workflow.
  for (const id of madeBasics) {
    if (HAPI && id.startsWith("tracker-wfsrc-")) { await hapiDelete(`Basic/${id}`); continue; }
    const r = await req(P.member, "DELETE", `Basic/${id}`); if (r.status >= 300) console.log(`  could not delete Basic/${id}: ${r.status} ${why(r)}`);
  }
  if (!HAPI) {
    if (nativeId) console.log(`  left the native workflow Basic/${nativeId} and its forms (deleting them needs --hapi)`);
    if (spaceBefore) {
      const g = (await req(null, "GET", `Group/${spaceBefore.id}`)).json;
      await req(P.lead, "PUT", `Group/${g.id}`, { ...g, member: spaceBefore.member }, { "if-match": `W/"${g.meta.versionId}"` });
    }
    console.log(`  left the test accounts ${Object.values(P).join(", ")} (Practitioners cannot be deleted through the proxy)`);
    return;
  }
  for (const id of madeForms) await hapiDelete(`Questionnaire/${id}`);
  if (nativeId) await hapiDelete(`Basic/${nativeId}`);
  for (const id of madeTokens) { await hapiDelete(`Basic/${id}`); await hapiDelete(`Device/agent-${id.slice(3)}`); }
  // Anything else that still points at the test accounts or space (records, comments, Provenance agents).
  for (const id of Object.values(P)) {
    for (const q of ["QuestionnaireResponse?author", "Communication?sender", "Provenance?agent"]) {
      for (const e of (await hapi("GET", `${q}=Practitioner/${id}&_elements=id&_count=500`))?.entry ?? []) await hapiDelete(`${e.resource.resourceType}/${e.resource.id}`);
    }
  }
  await hapiDelete(`Group/${SPACE_ID}`);
  for (const id of Object.values(P)) await hapiDelete(`Practitioner/${id}`);
}
/** Delete in HAPI with the Provenance that points at it. */
async function hapiDelete(ref: string) {
  try {
    for (let i = 0; i < 5; i++) {
      const b = await hapi("GET", `Provenance?target=${ref}&_elements=id&_count=500`);
      if (!b?.entry?.length) break;
      for (const e of b.entry) await hapi("DELETE", `Provenance/${e.resource.id}`);
    }
    for (const q of (await hapi("GET", `Provenance?agent=${ref}&_elements=id&_count=500`))?.entry ?? []) await hapi("DELETE", `Provenance/${q.resource.id}`);
    await hapi("DELETE", ref);
  } catch (e) { console.log(`  could not delete ${ref}: ${(e as Error).message.slice(0, 200)}`); }
}

const t0 = Date.now();
try { await run(); } catch (e) { console.log(`setup failed: ${(e as Error).message}`); stories.push({ name: "setup", checks: 0, failed: [(e as Error).message] }); }
try { await cleanup(); } catch (e) { console.log(`cleanup failed: ${(e as Error).message}`); }
console.log(`\n${"=".repeat(72)}\nWorkflow stories (${Math.round((Date.now() - t0) / 1000)} s, ${FHIR}):`);
let failed = 0;
for (const s of stories) {
  const ok = !s.failed.length && !s.error;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${s.name} (${s.checks} checks${ok ? "" : `; ${s.failed.length + (s.error ? 1 : 0)} failed`})`);
  for (const f of s.failed) console.log(`        - ${f.slice(0, 240)}`);
  if (s.error) console.log(`        - error: ${s.error.slice(0, 240)}`);
}
console.log(`${stories.length - failed}/${stories.length} stories passed`);
process.exit(failed ? 1 : 0);
