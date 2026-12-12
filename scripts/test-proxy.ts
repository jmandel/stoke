// Checks the proxy's write rules (server.ts) against a running Stoke server: what the
// app needs still works, everything else is refused, and each write leaves a Provenance.
// It creates and deletes test data, so run it only against a disposable copy.
// usage: bun scripts/test-proxy.ts http://localhost:8103/fhir [http://localhost:8080/fhir (the FHIR server itself, for the expired-token check)]
import { MAX_ANON } from "../src/live/server/subscriptions";
import { CS_ISSUE_TYPE, CS_KIND, CS_TRANSITION, EXT, NS, SYS_ISSUE_KEY, SYS_SPACE_KEY, SYS_TRACKER_KEY, TRACKERS_QUERY, involvedOf, issueToTask, joinTrackers, trackerToBasic, type Issue, type Tracker } from "../src/model";
import { EXT_FORM, ownerOf } from "../src/forms/model";
import { mappingExtension } from "../src/forms/extract";
import { requestInput, requestedForm } from "../src/forms/requests";
import { CAT_EXT_GROUP } from "../src/connectathon/model";
import { participationUrl } from "../src/connectathon/questionnaires";
import { homePageId } from "../src/connectathon/pages";
import { CS_WIKI, EXT_PAGE, compositionToPage, draftComposition, draftIdOf, markdownToSections, pageComposition } from "../src/wiki/model";
import { extensionParts, fhirPathPatch, fpOp } from "../src/patch";
import { merge3 } from "../src/wiki/merge";
import { CS_PRESENCE, presenceBundle, readPresence } from "../src/live/presence";
import { CS_DOC, docBundle, docParams, fromBase64, readDoc } from "../src/live/doc";
import * as Y from "yjs";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";

const FHIR = process.argv[2] ?? "http://localhost:8103/fhir";
if (/\.exe\.xyz/.test(FHIR)) throw new Error("Refusing to run against production");
const A = "u-you", B = "u-joshbot";
let failures = 0;
/** Headers added to every request (the images block sets a forwarded client address). */
let reqHeaders: Record<string, string> = {};

async function req(as: string | null, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const r = await fetch(`${FHIR}/${path}`, {
    method,
    headers: { accept: "application/fhir+json", "content-type": "application/fhir+json", ...(as ? { "x-stoke-acting-as": as } : {}), ...reqHeaders, ...headers },
    body: typeof body === "string" ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json: any;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: r.status, etag: r.headers.get("etag"), location: r.headers.get("location"), headers: r.headers, json };
}
function expect(name: string, got: number, want: number, json?: any) {
  const ok = got === want;
  if (!ok) failures++;
  const why = json?.resourceType === "OperationOutcome" ? ` · ${json.issue?.[0]?.diagnostics?.slice(0, 120)}` : "";
  console.log(`${ok ? "ok  " : "FAIL"} ${name}: ${got}${ok ? "" : ` (wanted ${want})`}${why}`);
}
function assert(name: string, cond: boolean, detail = "") {
  if (!cond) failures++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${detail ? ` · ${detail}` : ""}`);
}
const tx = (entry: any[]) => ({ resourceType: "Bundle", type: "transaction", entry });
const provFor = async (ref: string) => (await req(null, "GET", `Provenance?target=${ref}&_sort=-_lastUpdated`)).json.entry?.map((e: any) => e.resource) ?? [];

// ---- fixtures ----
// The checks use the SMART Imaging Access track (space SIA, whose issues are in the SIA tracker) and, for
// "another space", the PCT track; they need one issue owned by PCT. Trackers and spaces are separate, so
// that fixture issue may well be in the SIA tracker.
const trackerOfKey = async (key: string) => joinTrackers((await req(null, "GET", TRACKERS_QUERY, undefined, { "cache-control": "no-cache" })).json.entry.map((e: any) => e.resource)).trackers.find((t) => t.key === key)!;
const SIA_T = await trackerOfKey("SIA");
/** An issue as the app writes it (for edits): no key (the proxy assigns it), the tracker and the owning space. */
const newIssue = (f: Partial<Issue> = {}, tr: Tracker = SIA_T) => {
  const t = issueToTask({
    id: "", key: "", tracker: tr.id, space: "smart-imaging-2027-01-track", summary: "proxy test issue", description: "", type: "task", status: "todo", done: false,
    priority: "routine", labels: [], fields: {}, links: [], created: new Date().toISOString(), updated: new Date().toISOString(), ...f,
  }, tr);
  delete t.id;
  return t;
};
const keyOfTask = (t: any) => t?.identifier?.find((i: any) => i.system === SYS_ISSUE_KEY)?.value as string;
/** The Create transition's form of each tracker (its canonical, from $populate). */
const createForms = new Map<string, string>();
/**
 * Create an issue as the app does: POST Task/$create with the tracker's Create form answered (summary,
 * type, priority, description) and the rest (parent, links, labels, points, input/owner) in `issue`.
 */
async function createIssue(as: string | null, f: Partial<Issue> = {}, tr: Tracker = SIA_T, headers: Record<string, string> = {}, issue?: any) {
  const space = f.space ?? "smart-imaging-2027-01-track";
  if (!createForms.has(tr.id)) {
    const pop = await req(A, "GET", `Task/$populate?tracker=${tr.key}&space=Group/${space}`);
    const q = pop.json?.parameter?.find((x: any) => x.name === "questionnaire")?.resource;
    if (!q) throw new Error(`no Create form for ${tr.key}: ${JSON.stringify(pop.json).slice(0, 300)}`);
    createForms.set(tr.id, `${q.url}|${q.version}`);
  }
  const item = [
    { linkId: "summary", answer: [{ valueString: f.summary ?? "proxy test issue" }] },
    ...(f.type && f.type !== "fill-form" ? [{ linkId: "type", answer: [{ valueCoding: { code: f.type } }] }] : []),
    { linkId: "priority", answer: [{ valueCoding: { code: f.priority ?? "routine" } }] },
    ...(f.description ? [{ linkId: "description", answer: [{ valueString: f.description }] }] : []),
  ];
  const draft = issue ?? (f.parent || f.links?.length || f.labels?.length || f.points != null ? newIssue(f, tr) : undefined);
  return req(as, "POST", "Task/$create", {
    resourceType: "Parameters", parameter: [
      { name: "tracker", valueString: tr.key }, { name: "space", valueString: `Group/${space}` },
      { name: "questionnaireResponse", resource: { resourceType: "QuestionnaireResponse", questionnaire: createForms.get(tr.id), status: "completed", item } },
      ...(draft ? [{ name: "issue", resource: { ...draft, resourceType: "Task" } }] : []),
    ],
  }, headers);
}
/** Make a transition as the app does: $populate, answer, POST Task/<id>/$transition with If-Match. */
async function transition(as: string | null, task: any, code: string, answers: Record<string, any[]> = {}, headers: Record<string, string> = {}) {
  const pop = await req(as ?? A, "GET", `Task/${task.id}/$populate?transition=${code}`);
  const qr = pop.json?.parameter?.find((x: any) => x.name === "response")?.resource ?? { resourceType: "QuestionnaireResponse", item: [] };
  qr.status = "completed";
  qr.item = [...(qr.item || []).filter((i: any) => !(i.linkId in answers)), ...Object.entries(answers).map(([linkId, answer]) => ({ linkId, answer }))];
  return req(as, "POST", `Task/${task.id}/$transition`, { resourceType: "Parameters", parameter: [{ name: "transition", valueCode: code }, { name: "questionnaireResponse", resource: qr }] },
    { "if-match": `W/"${task.meta?.versionId}"`, ...headers });
}
if (!(await req(null, "GET", "Task?space=Group/cat44-pct&_count=1&_elements=id", undefined, { "cache-control": "no-cache" })).json.entry?.length) {
  const res = await createIssue(A, { summary: "proxy test fixture issue", space: "cat44-pct" });
  if (res.status !== 201) throw new Error(`could not create the PCT fixture issue: ${JSON.stringify(res.json).slice(0, 500)}`);
}

// ---- what the app does ----
console.log("# App writes still work");
const n = (await trackerOfKey("SIA")).counter + 1;
let r = await createIssue(A, { summary: "proxy test issue", type: "task" });
expect("create issue: POST Task/$create with the Create form", r.status, 201, r.json);
const t1 = r.json;
assert("the proxy stamped the next key from the tracker's counter", keyOfTask(t1) === `SIA-${n}`, keyOfTask(t1));
assert("…and the tracker's counter moved to it", (await trackerOfKey("SIA")).counter === n);
assert("modified-by is stamped with the actor", t1.extension.find((e: any) => e.url === EXT.modifiedBy)?.valueReference?.reference === `Practitioner/${A}`);
let prov = await provFor(`Task/${t1.id}`);
assert("Provenance for the create names the Create transition and its record", prov.length === 1 && prov[0].target[0].reference === `Task/${t1.id}/_history/1` && prov[0].agent[0].who.reference === `Practitioner/${A}`
  && prov[0].activity.coding[0].system === CS_TRANSITION && prov[0].activity.coding[0].code === "create" && /^QuestionnaireResponse\//.test(prov[0].target[1]?.reference ?? ""), JSON.stringify(prov[0]?.activity));
assert("…and for the tracker's counter", (await provFor(`Basic/${SIA_T.id}`)).some((p: any) => p.agent[0].who.reference === `Practitioner/${A}` && p.activity.coding[0].code === "UPDATE"));
{
  const rec = (await req(null, "GET", `QuestionnaireResponse?subject=Task/${t1.id}`, undefined, { "cache-control": "no-cache" })).json.entry?.map((e: any) => e.resource) ?? [];
  assert("the Create transition's record: a QuestionnaireResponse on the Task, by the actor", rec.length === 1 && rec[0].author?.reference === `Practitioner/${A}` && rec[0].extension?.some((e: any) => e.url === EXT.transitionRecord), JSON.stringify(rec[0]?.extension));
  // Parallel creates never share a number.
  const par = await Promise.all(Array.from({ length: 4 }, (_, k) => createIssue(A, { summary: `race ${k}` })));
  const keys = par.map((x) => keyOfTask(x.json));
  assert("4 creates at once: all made, 4 different keys", par.every((x) => x.status === 201) && new Set(keys).size === 4, keys.join(" "));
  for (const x of par) await req(A, "DELETE", `Task/${x.json.id}`);
  assert("deleting an issue deletes its transition records", !(await req(null, "GET", `QuestionnaireResponse?subject=Task/${par[0].json.id}`, undefined, { "cache-control": "no-cache" })).json.entry?.length);
}
expect("a plain Task POST is refused (issues are created by the Create transition)", (await req(A, "POST", "Task", newIssue())).status, 403);
expect("…inside a transaction too", (await req(A, "POST", "", tx([{ resource: newIssue(), request: { method: "POST", url: "Task" } }]))).status, 403);
expect("a create without a tracker is refused", (await req(A, "POST", "Task/$create", { resourceType: "Parameters", parameter: [{ name: "space", valueString: "SIA" }] })).status, 422);
expect("a create in a space that does not exist is refused", (await createIssue(A, { space: "no-such-group" })).status, 422);
expect("a create whose type the workflow does not have is refused", (await createIssue(A, { type: "change-request" })).status, 422);
expect("a create without its required summary is refused", (await createIssue(A, { summary: "" })).status, 422);
expect("an importer's key from an ordinary account is refused", (await req(A, "POST", "Task/$create", { resourceType: "Parameters", parameter: [{ name: "tracker", valueString: "SIA" }, { name: "key", valueString: "SIA-99999" }] })).status, 403);
expect("X-Stoke-Time (a past time) from an ordinary account is refused", (await createIssue(A, {}, SIA_T, { "x-stoke-time": "2020-01-01T00:00:00Z" })).status, 403);

r = await req(B, "PUT", `Task/${t1.id}`, { ...t1, description: "edited by B" }, { "if-match": `W/"1"` });
expect("edit Task (If-Match)", r.status, 200, r.json);
assert("single PUT answers with the resource, a W/ ETag and a Location", r.json.meta?.versionId === "2" && r.etag === 'W/"2"' && /Task\/.+\/_history\/2$/.test(r.location ?? ""), `${r.etag} ${r.location}`);
prov = await provFor(`Task/${t1.id}`);
assert("Provenance for the update, on the new version", prov.some((p: any) => p.target[0].reference === `Task/${t1.id}/_history/2` && p.agent[0].who.reference === `Practitioner/${B}` && p.activity.coding[0].code === "UPDATE"));
r = await req(B, "PUT", `Task/${t1.id}`, { ...t1, description: "stale" }, { "if-match": `W/"1"` });
expect("edit with a stale If-Match is a conflict", r.status, 409, r.json);

r = await req(A, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${t1.id}` }], sender: { reference: `Practitioner/${B}` }, payload: [{ contentString: "hi" }] });
expect("comment", r.status, 201, r.json);
const c1 = r.json;
assert("comment sender is stamped with the actor", c1.sender?.reference === `Practitioner/${A}`);
r = await req(A, "PUT", `Communication/${c1.id}`, { ...c1, payload: [{ contentString: "hi, edited" }] }, { "if-match": `W/"1"` });
expect("edit own comment", r.status, 200, r.json);
const c1v2 = r.json;

r = await req(B, "POST", "Basic", { resourceType: "Basic", code: { coding: [{ system: CS_KIND, code: "sprint" }], text: "Proxy test sprint" }, subject: { reference: "Group/smart-imaging-2027-01-track" } });
expect("sprints are gone: creating one is refused", r.status, 403, r.json);
// A Basic that is no tracker (a saved filter of B's), for the kind checks below.
r = await req(B, "POST", "Basic", { resourceType: "Basic", code: { coding: [{ system: CS_KIND, code: "filter" }], text: "Proxy test basic" }, extension: [{ url: EXT.query, valueString: "tracker = SIA" }] });
expect("fixture: a saved filter", r.status, 201, r.json);
const sprint = r.json;

r = await req(A, "POST", "Basic", { resourceType: "Basic", code: { coding: [{ system: CS_KIND, code: "filter" }], text: "proxy test filter" }, author: { reference: `Practitioner/${B}` }, extension: [{ url: EXT.query, valueString: "tracker = SIA" }] });
expect("save filter", r.status, 201, r.json);
const filter = r.json;
assert("filter author is stamped with the actor", filter.author?.reference === `Practitioner/${A}`);

const cur0 = (await req(null, "GET", `Task/${t1.id}`)).json;
r = await req(B, "POST", "", tx([{ resource: { ...cur0, status: "in-progress", businessStatus: { coding: [{ system: `${NS}/CodeSystem/workflow-state`, code: "inprogress" }] } }, request: { method: "PUT", url: `Task/${t1.id}`, ifMatch: `W/"${cur0.meta.versionId}"` } }]));
expect("a status change in a Task PUT is refused (it is a transition)", r.status, 403, r.json);
r = await req(B, "PATCH", `Task/${t1.id}`, [{ op: "replace", path: "/status", value: "in-progress" }], { "content-type": "application/json-patch+json" });
expect("…in a PATCH too", r.status, 403, r.json);
r = await transition(B, cur0, "start", { note: [{ valueString: "starting" }] });
expect("Start: POST Task/<id>/$transition", r.status, 200, r.json);
assert("…the issue is in progress", r.json?.businessStatus?.coding?.[0]?.code === "inprogress" && r.json?.status === "in-progress");
{
  const p = (await provFor(`Task/${t1.id}`))[0];
  assert("…its Provenance names the transition", p?.activity?.coding?.[0]?.code === "start" && /^Start by /.test(p?.reason?.[0]?.text ?? ""), p?.reason?.[0]?.text);
  r = await transition(B, r.json, "reopen");
  expect("Reopen from In progress is refused (it starts from Done)", r.status, 409, r.json);
}
const cur = (await req(null, "GET", `Task/${t1.id}`)).json;
// An issue moves to another space; its key and tracker stay.
{
  const moved = { ...cur, extension: cur.extension.map((e: any) => (e.url === EXT.issueSpace ? { ...e, valueReference: { reference: "Group/cat44-pct" } } : e)) };
  r = await req(B, "PUT", `Task/${t1.id}`, moved, { "if-match": `W/"${cur.meta.versionId}"` });
  expect("move an issue to another space", r.status, 200, r.json);
  assert("…it keeps its key", keyOfTask(r.json) === keyOfTask(cur));
  const back = r.json;
  r = await req(B, "PUT", `Task/${t1.id}`, { ...back, identifier: [{ system: SYS_ISSUE_KEY, value: "SIA-77777" }] }, { "if-match": `W/"${back.meta.versionId}"` });
  expect("change an issue's key", r.status, 403, r.json);
  const pctT = await req(null, "GET", `Basic?identifier=${encodeURIComponent(`${SYS_TRACKER_KEY}|PCT`)}`);
  const other = pctT.json.entry?.[0]?.resource;
  if (other) {
    r = await req(B, "PUT", `Task/${t1.id}`, { ...back, extension: back.extension.map((e: any) => (e.url === EXT.issueTracker ? { ...e, valueReference: { reference: `Basic/${other.id}` } } : e)) }, { "if-match": `W/"${back.meta.versionId}"` });
    expect("change an issue's tracker", r.status, 403, r.json);
  }
  r = await req(B, "PATCH", `Task/${t1.id}`, [{ op: "replace", path: `/extension/${back.extension.findIndex((e: any) => e.url === EXT.issueSpace)}/valueReference/reference`, value: "Group/smart-imaging-2027-01-track" }], { "content-type": "application/json-patch+json" });
  expect("move it back with a PATCH", r.status, 200, r.json);
}

// Spaces: anyone may add or remove members; each change leaves a Provenance.
const g0 = (await req(null, "GET", "Group/smart-imaging-2027-01-track")).json;
const others = (g0.member || []).filter((m: any) => m.entity?.reference !== "Practitioner/u-importer");
r = await req(B, "PUT", "Group/smart-imaging-2027-01-track", { ...g0, member: [...others, { entity: { reference: "Practitioner/u-importer" } }] }, { "if-match": `W/"${g0.meta.versionId}"` });
expect("anyone may add a member to a space", r.status, 200, r.json);
const g1 = r.json;
assert("Provenance for the member change", (await provFor("Group/smart-imaging-2027-01-track")).some((p: any) => p.target[0].reference === `Group/smart-imaging-2027-01-track/_history/${g1.meta.versionId}` && p.agent[0].who.reference === `Practitioner/${B}`));
r = await req(A, "PUT", "Group/smart-imaging-2027-01-track", { ...g1, member: others }, { "if-match": `W/"${g1.meta.versionId}"` });
expect("anyone may remove a member", r.status, 200, r.json);

// Comments and links on any resource, not just issues.
r = await req(A, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: "Group/smart-imaging-2027-01-track" }], payload: [{ contentString: "a comment on the space" }] });
expect("comment on a non-issue resource", r.status, 201, r.json);
const cg = r.json;
expect("someone else cannot delete it", (await req(B, "DELETE", `Communication/${cg.id}`)).status, 403);
expect("its author can", (await req(A, "DELETE", `Communication/${cg.id}`)).status, 200);
const t2 = (await req(null, "GET", `Task/${t1.id}`)).json;
r = await req(A, "PUT", `Task/${t1.id}`, { ...t2, extension: [...t2.extension, { url: EXT.link, extension: [{ url: "type", valueCode: "relates to" }, { url: "target", valueReference: { reference: "Group/smart-imaging-2027-01-track" } }] }] }, { "if-match": `W/"${t2.meta.versionId}"` });
expect("link an issue to a non-issue resource", r.status, 200, r.json);
const inward = (await req(null, "GET", `Task?link-target=Group/smart-imaging-2027-01-track&_elements=id`, undefined, { "cache-control": "no-cache" })).json;
assert("Task?link-target= finds it", (inward.entry || []).some((e: any) => e.resource.id === t1.id), `${inward.total ?? inward.entry?.length} found`);

// ---- search by POST (the query language's merge step: an id list too long for a URL) ----
console.log("# Search by POST");
{
  const ids = ((await req(null, "GET", "Task?_count=1000&_elements=id")).json.entry || []).map((e: any) => e.resource.id);
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const viaGet = (await req(null, "GET", `Task?_id=${ids.slice(0, 5).join(",")}&_sort=_id&_elements=id`)).json;
  const viaPost = await req(null, "POST", "Task/_search", `_id=${ids.slice(0, 5).join(",")}&_sort=_id&_elements=id`, form);
  expect("POST Task/_search with a form body: 200", viaPost.status, 200, viaPost.json);
  assert("…the same entries as the GET", JSON.stringify(viaPost.json?.entry?.map((e: any) => e.resource.id)) === JSON.stringify(viaGet.entry?.map((e: any) => e.resource.id)), `${viaPost.json?.entry?.length} vs ${viaGet.entry?.length}`);
  // Hundreds of fake ids (a ~15 kB request line): every real one still comes back.
  const many = [...ids, ...Array.from({ length: 400 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`)];
  const big = await req(null, "POST", "Task/_search", `_id=${many.join(",")}&_count=1000&_elements=id`, form);
  expect("…with an id list too long for a URL", big.status, 200, big.json);
  assert("…finds every real one", (big.json?.entry || []).length === ids.length, `${big.json?.entry?.length} of ${ids.length}`);
  expect("…a FHIR JSON body is refused", (await req(null, "POST", "Task/_search", { resourceType: "Parameters" })).status, 415);
  expect("…a bad token is refused there too", (await req(null, "POST", "Task/_search", "_id=x", { ...form, authorization: "Bearer jft_bogus" })).status, 401);
}

// ---- what is refused ----
console.log("# Refused");
expect("no account", (await req(null, "PUT", `Task/${t1.id}`, cur)).status, 401);
r = await req(B, "PUT", `Communication/${c1.id}`, { ...c1v2, payload: [{ contentString: "B rewrote A's comment" }] });
expect("edit someone else's comment", r.status, 403, r.json);
r = await req(B, "POST", "", tx([{ resource: { ...c1v2, payload: [{ contentString: "via transaction" }] }, request: { method: "PUT", url: `Communication/${c1.id}` } }]));
expect("edit someone else's comment inside a transaction", r.status, 403, r.json);
r = await req(B, "DELETE", `Communication/${c1.id}`);
expect("delete someone else's comment", r.status, 403, r.json);
assert("A's comment is untouched", (await req(null, "GET", `Communication/${c1.id}`)).json.payload[0].contentString === "hi, edited");
r = await req(B, "POST", "", tx([{ request: { method: "DELETE", url: "Task?status=draft" } }]));
expect("conditional DELETE inside a transaction", r.status, 403, r.json);
r = await req(B, "POST", "", tx([{ resource: cur, request: { method: "PUT", url: `Task?identifier=${SYS_ISSUE_KEY}|SIA-${n}` } }]));
expect("conditional PUT inside a transaction", r.status, 403, r.json);
expect("conditional DELETE", (await req(B, "DELETE", "Communication?part-of=Task/sia-1")).status, 403);
expect("conditional PUT", (await req(B, "PUT", `Task?identifier=${SYS_ISSUE_KEY}|SIA-${n}`, cur)).status, 403);
expect("POST to an existing id", (await req(B, "POST", `Task/${t1.id}`, cur)).status, 403);
expect("batch Bundle", (await req(B, "POST", "", { resourceType: "Bundle", type: "batch", entry: [] })).status, 400);
expect("GET entry inside a transaction", (await req(B, "POST", "", tx([{ request: { method: "GET", url: "Task" } }]))).status, 403);
expect("unparsable JSON", (await req(B, "PUT", `Task/${t1.id}`, "{not json")).status, 400);
expect("operation: $meta-delete", (await req(B, "POST", `Task/${t1.id}/$meta-delete`, { resourceType: "Parameters" })).status, 403);
expect("operation: $expunge", (await req(B, "POST", `Task/$expunge`)).status, 403);
expect("id in URL and body differ", (await req(B, "PUT", `Task/${t1.id}`, { ...cur, id: "sia-1" })).status, 400);
expect("body type differs from URL", (await req(B, "PUT", `Task/${t1.id}`, { ...c1v2, id: t1.id })).status, 400);
expect("write a Provenance directly", (await req(B, "POST", "Provenance", { resourceType: "Provenance", target: [{ reference: "Task/sia-1" }], recorded: new Date().toISOString(), agent: [{ who: { reference: `Practitioner/${A}` } }] })).status, 403);
expect("write a Provenance in a transaction", (await req(B, "POST", "", tx([{ resource: { resourceType: "Provenance", target: [{ reference: "Task/sia-1" }], recorded: new Date().toISOString(), agent: [{ who: { reference: `Practitioner/${A}` } }] }, request: { method: "POST", url: "Provenance" } }]))).status, 403);
expect("edit a Practitioner", (await req(B, "PUT", `Practitioner/${A}`, { resourceType: "Practitioner", id: A, name: [{ text: "pwned" }] })).status, 403);
const proj2 = (await req(null, "GET", "Group/smart-imaging-2027-01-track")).json;
const ext2 = (p: any, url: string, v: any) => ({ ...p, extension: p.extension.map((e: any) => (e.url === url ? { url, ...v } : e)) });
expect("rename a space", (await req(B, "PUT", "Group/smart-imaging-2027-01-track", { ...proj2, name: "pwned" })).status, 403);
expect("change a space's colour", (await req(B, "PUT", "Group/smart-imaging-2027-01-track", ext2(proj2, EXT.projectColor, { valueString: "#000000" }))).status, 403);
// Trackers: the counter is the proxy's; the key never changes; a space lists only trackers.
{
  const trB = (await req(null, "GET", `Basic/${SIA_T.id}`, undefined, { "cache-control": "no-cache" })).json;
  const withCounter = (k: number) => ({ ...trB, extension: trB.extension.map((e: any) => (e.url === EXT.trackerCounter ? { ...e, valueInteger: k } : e)) });
  expect("bump a tracker's counter by hand", (await req(B, "PUT", `Basic/${SIA_T.id}`, withCounter(SIA_T.counter + 50))).status, 403);
  expect("reset a tracker's counter", (await req(B, "PUT", `Basic/${SIA_T.id}`, withCounter(1))).status, 403);
  expect("change a tracker's key", (await req(B, "PUT", `Basic/${SIA_T.id}`, { ...trB, identifier: [{ system: SYS_TRACKER_KEY, value: "PWN" }] })).status, 403);
  expect("give a tracker a source (mirror) by hand", (await req(B, "PUT", `Basic/${SIA_T.id}`, { ...trB, extension: [...trB.extension, { url: EXT.trackerSource, valueUrl: "https://jira.example.org/projects/SIA" }] })).status, 403);
  expect("point a tracker at a workflow that does not exist", (await req(B, "PUT", `Basic/${SIA_T.id}`, { ...trB, extension: trB.extension.map((e: any) => (e.url === EXT.trackerWorkflow ? { ...e, valueReference: { reference: "Basic/no-such-workflow" } } : e)) })).status, 422);
  expect("move a tracker with issues to a workflow without their states", (await req(B, "PUT", `Basic/${SIA_T.id}`, { ...trB, extension: trB.extension.map((e: any) => (e.url === EXT.trackerWorkflow ? { ...e, valueReference: { reference: "Basic/workflow-fhir-feedback" } } : e)) })).status, 409);
  r = await req(B, "PUT", `Basic/${SIA_T.id}`, { ...trB, code: { ...trB.code, text: `${trB.code.text} (renamed)` } }, { "if-match": `W/"${trB.meta.versionId}"` });
  expect("rename a tracker", r.status, 200, r.json);
  await req(B, "PUT", `Basic/${SIA_T.id}`, { ...r.json, code: trB.code }, { "if-match": `W/"${r.json.meta.versionId}"` });
  expect("delete a tracker with issues", (await req(B, "DELETE", `Basic/${SIA_T.id}`)).status, 409);
  const key = `PT${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const fresh = { id: "", key, name: "Proxy test tracker", counter: 0, workflow: "workflow-basic", fieldSet: "fields-none" };
  const { id: _i, ...body } = trackerToBasic(fresh);
  r = await req(B, "POST", "Basic", body);
  expect("create a tracker", r.status, 201, r.json);
  const made = r.json;
  expect("…the same key twice", (await req(B, "POST", "Basic", body)).status, 409);
  expect("…starting at a counter other than 0", (await req(B, "POST", "Basic", trackerToBasic({ ...fresh, id: "", key: `${key}X`, counter: 5 }))).status, 422);
  expect("…a mirrored tracker (with a source)", (await req(B, "POST", "Basic", trackerToBasic({ ...fresh, id: "", key: `${key}Y`, source: "https://example.org" }))).status, 403);
  // A space may list it, in order; only trackers.
  const g = (await req(null, "GET", "Group/smart-imaging-2027-01-track", undefined, { "cache-control": "no-cache" })).json;
  r = await req(B, "PUT", "Group/smart-imaging-2027-01-track", { ...g, extension: [...g.extension, { url: EXT.spaceTracker, valueReference: { reference: `Basic/${made.id}` } }] }, { "if-match": `W/"${g.meta.versionId}"` });
  expect("a space uses another tracker", r.status, 200, r.json);
  const g2 = r.json;
  expect("…a space lists a saved filter as a tracker", (await req(B, "PUT", "Group/smart-imaging-2027-01-track", { ...g2, extension: [...g2.extension, { url: EXT.spaceTracker, valueReference: { reference: `Basic/${sprint.id}` } }] })).status, 422);
  r = await req(B, "PUT", "Group/smart-imaging-2027-01-track", g, { "if-match": `W/"${g2.meta.versionId}"` });
  expect("…and stops using it", r.status, 200, r.json);
  expect("delete a tracker without issues", (await req(B, "DELETE", `Basic/${made.id}`)).status, 200);
}
// Workflows and field sets: shared; a mirrored one (with a source) is its import's; one in use can't be deleted.
{
  const wfB = (await req(null, "GET", "Basic/workflow-fhir-feedback")).json;
  if (wfB?.resourceType === "Basic") {
    expect("change a mirrored workflow (FHIR specification feedback)", (await req(B, "PUT", "Basic/workflow-fhir-feedback", { ...wfB, code: { ...wfB.code, text: "pwned" } })).status, 403);
    const form = (await req(null, "GET", "Questionnaire/wf-fhir-feedback-triage")).json;
    expect("change a mirrored workflow's form", (await req(B, "PUT", "Questionnaire/wf-fhir-feedback-triage", { ...form, title: "pwned" })).status, 403);
  }
  const basic = (await req(null, "GET", "Basic/workflow-connectathon-track", undefined, { "cache-control": "no-cache" })).json;
  expect("delete a workflow trackers use", (await req(B, "DELETE", "Basic/workflow-connectathon-track")).status, 409);
  const st = basic.extension.filter((e: any) => e.url === EXT.workflowState);
  expect("remove a state issues are in with a plain PUT", (await req(B, "PUT", "Basic/workflow-connectathon-track", { ...basic, extension: basic.extension.filter((e: any) => e !== st[0]) })).status, 409);
  const bad = { ...basic, extension: basic.extension.map((e: any) => (e.url === EXT.workflowTransition ? { ...e, extension: e.extension.map((x: any) => (x.url === "to" ? { url: "to", valueCode: "nowhere" } : x)) } : e)) };
  expect("a transition to a state the workflow does not have", (await req(B, "PUT", "Basic/workflow-connectathon-track", bad)).status, 422);
  const fs = (await req(null, "GET", "Basic/fields-connectathon-track")).json;
  expect("delete a field set trackers use", (await req(B, "DELETE", "Basic/fields-connectathon-track")).status, 409);
  expect("a field set field without a type", (await req(B, "PUT", "Basic/fields-connectathon-track", { ...fs, extension: [...fs.extension, { url: EXT.fieldSetField, extension: [{ url: "key", valueCode: "x" }, { url: "name", valueString: "X" }] }] })).status, 422);
}
expect("add a non-Practitioner member", (await req(B, "PUT", "Group/smart-imaging-2027-01-track", { ...proj2, member: [...(proj2.member || []), { entity: { reference: "Task/sia-1" } }] })).status, 403);
expect("delete a space", (await req(B, "DELETE", "Group/smart-imaging-2027-01-track")).status, 403);
expect("create a space", (await req(B, "POST", "Group", { ...proj2, id: undefined, meta: undefined, identifier: [{ system: SYS_SPACE_KEY, value: "PWN" }] })).status, 403);
expect("create a project as a Basic", (await req(B, "POST", "Basic", { resourceType: "Basic", code: { coding: [{ system: CS_KIND, code: "project" }] }, identifier: [{ system: SYS_SPACE_KEY, value: "PWN" }] })).status, 403);
expect("turn a saved filter into a project", (await req(B, "PUT", `Basic/${sprint.id}`, { ...sprint, code: { coding: [{ system: CS_KIND, code: "project" }] } })).status, 403);
expect("Basic of another kind", (await req(B, "POST", "Basic", { resourceType: "Basic", code: { text: "anything" } })).status, 403);
{
  const topic = (await req(null, "GET", "Basic/topic-presence")).json;
  if (topic?.resourceType === "Basic") {
    r = await req(B, "PUT", "Basic/topic-presence", { resourceType: "Basic", id: "topic-presence", code: { coding: [{ system: CS_KIND, code: "sprint" }] } });
    expect("overwrite a Basic of no kind (a stored SubscriptionTopic) with a sprint", r.status, 403, r.json);
  }
  // If-None-Exist: HAPI answers a matching conditional create with the existing resource, and the
  // Provenance written for the "create" would credit the caller with it.
  const prov0 = (await provFor(`Task/${t1.id}`)).length;
  const dup = { ...newIssue(), identifier: cur.identifier };
  r = await req(B, "POST", "", tx([{ fullUrl: "urn:uuid:7b0b4f43-58c6-4b6e-9d0b-5b0ad1a8a0ff", resource: dup, request: { method: "POST", url: "Task", ifNoneExist: `identifier=${cur.identifier[0].system}|${cur.identifier[0].value}` } }]));
  expect("a conditional create matching an existing issue key", r.status, 409, r.json);
  expect("a conditional create on any other search", (await req(B, "POST", "Task", dup, { "if-none-exist": `_id=${t1.id}` })).status, 403);
  assert("…and neither left a Provenance on the existing issue", (await provFor(`Task/${t1.id}`)).length === prov0);
  // A JSON Patch path through __proto__ once changed Object.prototype for the whole server.
  r = await req(B, "PATCH", `Task/${t1.id}`, [{ op: "add", path: "/__proto__/practitioner", value: A }, { op: "add", path: "/__proto__/method", value: "github" }], { "content-type": "application/json-patch+json" });
  expect("a JSON Patch through __proto__", r.status, 400, r.json);
  expect("…and anonymous writes are still anonymous", (await req(null, "POST", "Task", { resourceType: "Task", status: "draft", intent: "order" })).status, 401);
}
expect("edit someone else's filter", (await req(B, "PUT", `Basic/${filter.id}`, { ...filter, extension: [{ url: EXT.query, valueString: "x" }] })).status, 403);
expect("delete someone else's filter", (await req(B, "DELETE", `Basic/${filter.id}`)).status, 403);

// ---- forms: Questionnaire and QuestionnaireResponse ----
console.log("# Forms");
const rnd = Math.random().toString(36).slice(2, 7);
const fid = `pt-form-${rnd}`, furl = `${NS}/Questionnaire/${fid}`;
const formBody = (extra: any = {}) => ({
  resourceType: "Questionnaire", id: fid, url: furl, version: "1", name: "ProxyTestForm", title: "Proxy test form", status: "draft",
  useContext: [{ code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "workflow" }, valueReference: { reference: "Group/smart-imaging-2027-01-track" } }],
  extension: [{ url: EXT_FORM.owner, valueReference: { reference: `Practitioner/${B}` } }],
  item: [{ linkId: "summary", type: "string", text: "Summary", required: true }, { linkId: "notes", type: "text", text: "Notes" }],
  ...extra,
});
expect("create a form without an account", (await req(null, "PUT", `Questionnaire/${fid}`, formBody())).status, 401);
r = await req(A, "PUT", `Questionnaire/${fid}`, formBody());
expect("create a form (PUT to a new id)", r.status, 201, r.json);
let f1 = r.json;
assert("form-owner is stamped with the actor, not the body's value", ownerOf(f1) === A, JSON.stringify(f1.extension));
assert("publisher is the actor's name", typeof f1.publisher === "string" && f1.publisher.length > 0 && f1.publisher !== B, f1.publisher);
prov = await provFor(`Questionnaire/${fid}`);
assert("Provenance for the form create", prov.length === 1 && prov[0].agent[0].who.reference === `Practitioner/${A}` && prov[0].activity.coding[0].code === "CREATE");
expect("someone else cannot edit the form", (await req(B, "PUT", `Questionnaire/${fid}`, { ...f1, title: "B's title" })).status, 403);
expect("someone else cannot delete the form", (await req(B, "DELETE", `Questionnaire/${fid}`)).status, 403);
expect("the url cannot change", (await req(A, "PUT", `Questionnaire/${fid}`, { ...f1, url: `${furl}-x` })).status, 403);
expect("the version cannot change in place", (await req(A, "PUT", `Questionnaire/${fid}`, { ...f1, version: "7" })).status, 403);
r = await req(B, "PUT", `Questionnaire/${fid}-v2`, { ...f1, id: `${fid}-v2`, version: "2", meta: undefined });
expect("someone else cannot add a version (same url, new id)", r.status, 403, r.json);
r = await req(A, "PUT", `Questionnaire/${fid}-dup`, { ...f1, id: `${fid}-dup`, meta: undefined });
expect("a second resource with the same url and version is refused", r.status, 409, r.json);
r = await req(A, "POST", "QuestionnaireResponse", { resourceType: "QuestionnaireResponse", questionnaire: `${furl}|1`, status: "completed", item: [{ linkId: "summary", answer: [{ valueString: "x" }] }] });
expect("no responses to a draft form", r.status, 403, r.json);
r = await req(A, "PUT", `Questionnaire/${fid}`, { ...f1, status: "active", extension: [{ url: EXT_FORM.owner, valueReference: { reference: `Practitioner/${B}` } }] }, { "if-match": `W/"${f1.meta.versionId}"` });
expect("owner publishes the form", r.status, 200, r.json);
f1 = r.json;
assert("the owner cannot be changed by an edit", ownerOf(f1) === A);

const qrBody = (extra: any = {}) => ({ resourceType: "QuestionnaireResponse", questionnaire: `${furl}|1`, status: "in-progress", author: { reference: `Practitioner/${B}` }, item: [{ linkId: "summary", answer: [{ valueString: "proxy test answer" }] }], ...extra });
expect("anonymous response to a form that is not public", (await req(null, "POST", "QuestionnaireResponse", qrBody({ status: "completed" }))).status, 401);
expect("response to a form that does not exist", (await req(A, "POST", "QuestionnaireResponse", qrBody({ questionnaire: `${NS}/Questionnaire/nope-${rnd}` }))).status, 422);
r = await req(A, "POST", "QuestionnaireResponse", qrBody({ extension: [{ url: EXT_FORM.responseIssue, valueReference: { reference: "Task/sia-1" } }] }));
expect("save a draft response", r.status, 201, r.json);
let q1 = r.json;
assert("author is stamped with the actor", q1.author?.reference === `Practitioner/${A}`);
assert("a client cannot set response-issue", !q1.extension?.some((e: any) => e.url === EXT_FORM.responseIssue));
assert("Provenance for the response", (await provFor(`QuestionnaireResponse/${q1.id}`)).some((p: any) => p.agent[0].who.reference === `Practitioner/${A}`));
expect("someone else cannot edit the response", (await req(B, "PUT", `QuestionnaireResponse/${q1.id}`, { ...q1, status: "completed" })).status, 403);
expect("a response's form cannot change", (await req(A, "PUT", `QuestionnaireResponse/${q1.id}`, { ...q1, questionnaire: `${furl}|2` })).status, 403);
r = await req(A, "PUT", `QuestionnaireResponse/${q1.id}`, { ...q1, status: "completed" }, { "if-match": `W/"${q1.meta.versionId}"` });
expect("author submits the draft (in-progress -> completed)", r.status, 200, r.json);
q1 = r.json;
expect("completed -> in-progress is refused", (await req(A, "PUT", `QuestionnaireResponse/${q1.id}`, { ...q1, status: "in-progress" })).status, 403);
r = await req(A, "PUT", `QuestionnaireResponse/${q1.id}`, { ...q1, status: "amended" });
expect("completed -> amended", r.status, 200, r.json);
q1 = r.json;
expect("delete a form that has responses", (await req(A, "DELETE", `Questionnaire/${fid}`)).status, 409);
expect("someone else cannot delete the response", (await req(B, "DELETE", `QuestionnaireResponse/${q1.id}`)).status, 403);

// Public form: anonymous submissions.
r = await req(A, "PUT", `Questionnaire/${fid}`, { ...f1, extension: [...f1.extension, { url: EXT_FORM.public, valueBoolean: true }] });
expect("owner makes the form public", r.status, 200, r.json);
f1 = r.json;
expect("anonymous draft is refused", (await req(null, "POST", "QuestionnaireResponse", qrBody())).status, 403);
r = await req(null, "POST", "QuestionnaireResponse", qrBody({ status: "completed" }));
expect("anonymous submission to a public form", r.status, 201, r.json);
const qAnon = r.json;
assert("anonymous response's author is “Anonymous”", qAnon.author?.display === "Anonymous" && !qAnon.author?.reference, JSON.stringify(qAnon.author));
prov = await provFor(`QuestionnaireResponse/${qAnon.id}`);
assert("anonymous response has a Provenance with agent “Anonymous”", prov.length === 1 && prov[0].agent[0].who.display === "Anonymous");
expect("anonymous edit is refused", (await req(null, "PUT", `QuestionnaireResponse/${qAnon.id}`, { ...qAnon, status: "amended" })).status, 401);
expect("anonymous delete is refused", (await req(null, "DELETE", `QuestionnaireResponse/${qAnon.id}`)).status, 401);
expect("the form's owner may delete any response to it", (await req(A, "DELETE", `QuestionnaireResponse/${qAnon.id}`)).status, 200);

// New version: retire the old one (If-Match) and PUT the new one, in one transaction.
const v2id = `${fid}-v2`;
r = await req(A, "POST", "", tx([
  { resource: { ...f1, status: "retired" }, request: { method: "PUT", url: `Questionnaire/${fid}`, ifMatch: `W/"${f1.meta.versionId}"` } },
  { resource: { ...f1, id: v2id, version: "2", meta: undefined, item: [...f1.item, { linkId: "extra", type: "boolean", text: "Extra" }] }, request: { method: "PUT", url: `Questionnaire/${v2id}` } },
]), { prefer: "return=representation" });
expect("new version: retire old + PUT new in one transaction", r.status, 200, r.json);
assert("…answered with both resources", r.json.entry?.length === 2 && r.json.entry[0].resource?.status === "retired" && r.json.entry[1].resource?.version === "2");
const f2 = r.json.entry[1].resource;
r = await req(A, "POST", "QuestionnaireResponse", qrBody({ status: "completed" }));
expect("no new responses to a retired version", r.status, 403, r.json);

// Form requests: a fill-form Task closed by the response that answers it (form-request extension).
const fillTask = (extra: any = {}) => ({
  ...newIssue({ summary: "Fill in: proxy test form", type: "fill-form", priority: "urgent", assignee: B, reporter: A }),
  input: requestInput(`${furl}|2`), ...extra,
});
const askFor = (extra: any = {}) => createIssue(A, { summary: "Fill in: proxy test form", type: "fill-form", priority: "urgent" }, SIA_T, {}, fillTask(extra));
r = await askFor({ owner: undefined });
expect("form request without an owner is refused", r.status, 422, r.json);
r = await askFor({ input: requestInput(`${NS}/Questionnaire/nope-${rnd}`) });
expect("form request for a form that does not exist is refused", r.status, 422, r.json);
r = await askFor();
expect("ask someone to fill in a form (fill-form Task, by $create)", r.status, 201, r.json);
const ask = r.json;
assert("…it is a form request", ask?.code?.coding?.[0]?.code === "fill-form" && ask?.owner?.reference === `Practitioner/${B}`, JSON.stringify(ask?.code));
const q2body = (extra: any = {}) => qrBody({ questionnaire: `${furl}|2`, status: "completed", extension: [{ url: EXT_FORM.request, valueReference: { reference: `Task/${ask.id}` } }], ...extra });
expect("anonymous answer to a request is refused", (await req(null, "POST", "QuestionnaireResponse", q2body())).status, 403);
// another form, same request -> refused
const oid = `pt-other-${rnd}`;
r = await req(A, "PUT", `Questionnaire/${oid}`, { ...formBody(), id: oid, url: `${NS}/Questionnaire/${oid}`, status: "active" });
expect("create a second form", r.status, 201, r.json);
expect("answering a request with another form is refused", (await req(B, "POST", "QuestionnaireResponse", q2body({ questionnaire: `${NS}/Questionnaire/${oid}|1` }))).status, 422);
r = await req(B, "POST", "QuestionnaireResponse", q2body({ status: "in-progress" }));
expect("a draft based on the request", r.status, 201, r.json);
let qReq = r.json;
assert("…leaves the request open", (await req(null, "GET", `Task/${ask.id}`)).json.status === "ready");
r = await req(B, "PUT", `QuestionnaireResponse/${qReq.id}`, { ...qReq, status: "completed" }, { "if-match": `W/"${qReq.meta.versionId}"` });
expect("submitting it", r.status, 200, r.json);
qReq = r.json;
let askNow = (await req(null, "GET", `Task/${ask.id}`)).json;
assert("…moves the request to Done in the same transaction", askNow.status === "completed" && askNow.businessStatus?.coding?.[0]?.code === "done" && askNow.statusReason?.coding?.[0]?.code === "done",
  `${askNow.status} ${askNow.businessStatus?.coding?.[0]?.code}`);
assert("…with the response as its output", askNow.output?.some((o: any) => o.valueReference?.reference === `QuestionnaireResponse/${qReq.id}`));
assert("…stamped and with a Provenance by the responder", askNow.extension?.find((e: any) => e.url === EXT.modifiedBy)?.valueReference?.reference === `Practitioner/${B}`
  && (await provFor(`Task/${ask.id}`)).some((p: any) => p.target[0].reference === `Task/${ask.id}/_history/${askNow.meta.versionId}` && p.agent[0].who.reference === `Practitioner/${B}`));
assert("…and the input is kept", requestedForm(askNow) === `${furl}|2`);

// Form -> issue: a form with the form-creates-issue mapping.
const mid = `pt-bug-${rnd}`, murl = `${NS}/Questionnaire/${mid}`;
const mapped = {
  ...formBody(), id: mid, url: murl, status: "active",
  extension: [{ url: EXT_FORM.public, valueBoolean: true }, mappingExtension({ space: "SIA", fields: [{ target: "summary", linkId: "summary" }, { target: "description", linkId: "notes" }, { target: "type", value: "bug" }], labels: ["from-form"] })],
};
r = await req(A, "PUT", `Questionnaire/${mid}`, mapped);
expect("create a form that creates issues", r.status, 201, r.json);
const counter = async () => (await trackerOfKey("SIA")).counter;
const c0 = await counter();
r = await req(null, "POST", "QuestionnaireResponse", { resourceType: "QuestionnaireResponse", questionnaire: `${murl}|1`, status: "completed", item: [{ linkId: "summary", answer: [{ valueString: "Anonymous bug from proxy test" }] }, { linkId: "notes", answer: [{ valueString: "details" }] }] });
expect("anonymous bug report", r.status, 201, r.json);
const qBug = r.json;
const issueRef = qBug.extension?.find((e: any) => e.url === EXT_FORM.responseIssue)?.valueReference?.reference;
assert("the response links to the new issue (response-issue)", /^Task\/[^/]+$/.test(issueRef ?? ""), issueRef);
const made = issueRef ? (await req(null, "GET", issueRef)).json : {};
assert("the issue is in the mapped space, in its first tracker, with the next key", made.extension?.find((e: any) => e.url === EXT.issueSpace)?.valueReference?.reference === "Group/smart-imaging-2027-01-track"
  && made.extension?.find((e: any) => e.url === EXT.issueTracker)?.valueReference?.reference === `Basic/${SIA_T.id}` && made.identifier?.find((i: any) => i.system === SYS_ISSUE_KEY)?.value === `SIA-${c0 + 1}` && (await counter()) === c0 + 1,
  `${made.identifier?.[0]?.value} counter ${c0}`);
assert("summary, type and labels come from the mapping", made.description === "Anonymous bug from proxy test" && made.code?.coding?.[0]?.code === "bug" && made.extension?.some((e: any) => e.url === EXT.label && e.valueCoding?.code === "from-form"));
assert("the issue links back to the response", made.extension?.some((e: any) => e.url === EXT.link && e.extension?.find((x: any) => x.url === "target")?.valueReference?.reference === `QuestionnaireResponse/${qBug.id}`));
assert("no reporter for an anonymous report", !made.requester);
prov = issueRef ? await provFor(issueRef) : [];
assert("the issue has a CREATE Provenance with agent “Anonymous”", prov.length === 1 && prov[0].activity.coding[0].code === "CREATE" && prov[0].agent[0].who.display === "Anonymous");
r = await req(A, "POST", "QuestionnaireResponse", { resourceType: "QuestionnaireResponse", questionnaire: `${murl}|1`, status: "in-progress", item: [{ linkId: "summary", answer: [{ valueString: "Signed-in bug" }] }] });
expect("signed-in draft bug report", r.status, 201, r.json);
let qBug2 = r.json;
assert("a draft creates no issue", !qBug2.extension && (await counter()) === c0 + 1);
r = await req(A, "PUT", `QuestionnaireResponse/${qBug2.id}`, { ...qBug2, status: "completed" });
expect("submitting the draft", r.status, 200, r.json);
qBug2 = r.json;
const issue2 = qBug2.extension?.find((e: any) => e.url === EXT_FORM.responseIssue)?.valueReference?.reference;
const made2 = issue2 ? (await req(null, "GET", issue2)).json : {};
assert("…creates the issue, reported by the author", made2.requester?.reference === `Practitioner/${A}` && made2.identifier?.[0]?.value === `SIA-${c0 + 2}`, made2.identifier?.[0]?.value);
r = await req(A, "PUT", `QuestionnaireResponse/${qBug2.id}`, { ...qBug2, status: "amended", extension: undefined });
expect("amending it", r.status, 200, r.json);
assert("…creates no second issue and keeps the link", (await counter()) === c0 + 2 && r.json.extension?.[0]?.valueReference?.reference === issue2);
r = await req(B, "DELETE", issue2!);
expect("deleting the issue (anyone may delete an issue)", r.status, 200, r.json);
assert("…drops the response's link to it in the same transaction", !(await req(null, "GET", `QuestionnaireResponse/${qBug2.id}`)).json.extension);

// Reads and $validate stay open.
expect("Questionnaire/$validate needs no account", (await req(null, "POST", "Questionnaire/$validate", { ...f2, meta: undefined })).status, 200);
expect("QuestionnaireResponse/$validate needs no account", (await req(null, "POST", "QuestionnaireResponse/$validate", { ...qReq, meta: undefined })).status, 200);
r = await req(null, "GET", `Questionnaire?url=${encodeURIComponent(furl)}`);
expect("search forms by url", r.status, 200);
assert("…finds both versions", r.json.total === 2 || r.json.entry?.length === 2);

// Clean up: the issue + response pairs go together (they refer to each other).
console.log("# Clean up forms");
r = await req(A, "POST", "", tx([{ request: { method: "DELETE", url: issueRef! } }, { request: { method: "DELETE", url: `QuestionnaireResponse/${qBug.id}` } }]));
expect("delete an issue with the response that created it", r.status, 200, r.json);
r = await req(A, "POST", "", tx([{ request: { method: "DELETE", url: `Task/${ask.id}` } }, { request: { method: "DELETE", url: `QuestionnaireResponse/${qReq.id}` } }]));
expect("form owner deletes a request with its response", r.status, 200, r.json);
for (const id of [q1.id, qBug2.id]) expect(`author deletes QuestionnaireResponse/${id}`, (await req(A, "DELETE", `QuestionnaireResponse/${id}`)).status, 200);
for (const id of [v2id, fid, oid, mid]) expect(`owner deletes Questionnaire/${id} (no responses left)`, (await req(A, "DELETE", `Questionnaire/${id}`)).status, 200);

// ---- connectathon: lead members, decision issues, connectathon forms ----
// Needs the connectathon import (scripts/import-connectathon.ts) on the server.
console.log("# Connectathon");
const SIA = "smart-imaging-2027-01-track";
{
  const g = (await req(null, "GET", `Group/${SIA}`)).json;
  const role = (code: string, url = CAT_EXT_GROUP.memberRole) => ({ extension: [{ url, valueCode: code }], entity: { reference: "Practitioner/u-importer" } });
  const base = (g.member || []).filter((m: any) => m.entity?.reference !== "Practitioner/u-importer");
  r = await req(B, "PUT", `Group/${SIA}`, { ...g, member: [...base, role("lead")] }, { "if-match": `W/"${g.meta.versionId}"` });
  expect("add a member with member-role lead to a track", r.status, 200, r.json);
  const g2 = r.json;
  expect("member-role with an unknown role", (await req(B, "PUT", `Group/${SIA}`, { ...g2, member: [...base, role("boss")] })).status, 403);
  expect("another extension on a member", (await req(B, "PUT", `Group/${SIA}`, { ...g2, member: [...base, role("lead", `${NS}/StructureDefinition/anything`)] })).status, 403);
  expect("member-role on a non-Practitioner member", (await req(B, "PUT", `Group/${SIA}`, { ...g2, member: [...base, { ...role("lead"), entity: { reference: "Group/cat44" } }] })).status, 403);
  expect("change a track's event (part-of-event)", (await req(B, "PUT", `Group/${SIA}`, { ...g2, extension: g2.extension.map((e: any) => (e.url === CAT_EXT_GROUP.partOfEvent ? { url: e.url, valueReference: { reference: "Group/cat44-pct" } } : e)) })).status, 403);
  expect("create a track Group", (await req(B, "POST", "Group", { ...g2, id: undefined, meta: undefined, identifier: [{ system: SYS_SPACE_KEY, value: "PWN" }] })).status, 403);
  r = await req(A, "PUT", `Group/${SIA}`, { ...g2, member: base }, { "if-match": `W/"${g2.meta.versionId}"` });
  expect("remove the lead member again", r.status, 200, r.json);
}
{
  // A decision issue in the track space, created as the app does (a Task POST; the proxy assigns the key).
  r = await createIssue(A, { summary: "proxy test decision", type: "decision", space: SIA });
  expect("create a decision issue in a track space", r.status, 201, r.json);
  let d = r.json;
  // Decide is for the track's members: a non-member is refused, a member records the outcome.
  const g = (await req(null, "GET", `Group/${SIA}`, undefined, { "cache-control": "no-cache" })).json;
  const outsider = (g.member || []).some((m: any) => m.entity?.reference === `Practitioner/${B}`) ? "u-lloydbot" : B;
  const decide = { outcome: [{ valueString: "Agreed" }], decision: [{ valueString: "Use WADO-RS" }], decidedon: [{ valueDate: "2027-01-12" }] };
  if (!(g.member || []).some((m: any) => m.entity?.reference === `Practitioner/${outsider}`)) {
    r = await transition(outsider, d, "decide", decide);
    expect("Decide by someone who is not a member of the track", r.status, 403, r.json);
  }
  const member = (g.member || []).map((m: any) => m.entity?.reference?.replace("Practitioner/", "")).find(Boolean);
  if (member) {
    r = await transition(member, d, "decide", { outcome: [{ valueString: "Agreed" }] });
    expect("Decide without the required decision", r.status, 422, r.json);
    r = await transition(member, d, "decide", { ...decide, rationale: [{ valueString: "not asked when agreed" }] });
    expect("Decide with an answer to a question it does not ask (rationale, shown only when not agreed)", r.status, 422, r.json);
    r = await transition(member, d, "decide", decide);
    expect("Decide by a member of the track", r.status, 200, r.json);
    assert("…the outcome is in the issue's fields and it is resolved Decided", r.json?.status === "completed" && r.json?.statusReason?.coding?.[0]?.code === "decided"
      && r.json?.extension?.some((e: any) => e.url === EXT.issueField && e.extension?.some((x: any) => x.valueString === "Use WADO-RS")), r.json?.statusReason?.coding?.[0]?.code);
    if (r.status === 200) d = r.json;
    const locked = { ...d, extension: d.extension.map((e: any) => (e.url === EXT.issueField && e.extension?.some((x: any) => x.url === "key" && x.valueCode === "decision") ? { ...e, extension: e.extension.map((x: any) => (x.url === "value" ? { url: "value", valueString: "rewritten" } : x)) } : e)) };
    expect("edit a field only transitions change (the decision) directly", (await req(member, "PUT", `Task/${d.id}`, locked, { "if-match": `W/"${d.meta.versionId}"` })).status, 403);
    expect("edit its summary directly (not locked)", (await req(member, "PUT", `Task/${d.id}`, { ...d, description: "proxy test decision, renamed" }, { "if-match": `W/"${d.meta.versionId}"` })).status, 200);
  }
  const found = (await req(null, "GET", `Task?code=${encodeURIComponent(`${CS_ISSUE_TYPE}|decision`)}&space=Group/smart-imaging-2027-01-track&_elements=id`, undefined, { "cache-control": "no-cache" })).json;
  assert("Task?code=…|decision finds it", (found.entry || []).some((e: any) => e.resource.id === d?.id));
  if (d) expect("delete the decision issue", (await req(A, "DELETE", `Task/${d.id}`)).status, 200);
}
{
  // Connectathon forms are generated from the track pages, not edited through the proxy.
  const pf = (await req(null, "GET", `Questionnaire?url=${encodeURIComponent(participationUrl(SIA))}`)).json.entry?.[0]?.resource;
  expect("edit a participation form", (await req(A, "PUT", `Questionnaire/${pf.id}`, { ...pf, title: "pwned" })).status, 403);
  expect("delete a participation form", (await req(A, "DELETE", `Questionnaire/${pf.id}`)).status, 403);
  expect("add a version of a participation form", (await req(A, "POST", "Questionnaire", { ...pf, id: undefined, meta: undefined, version: "99" })).status, 403);
  expect("create a new form claiming to be a connectathon form", (await req(A, "POST", "Questionnaire", { ...pf, id: undefined, meta: undefined, url: undefined })).status, 403);

  // Participation: any account signs up; only the author edits.
  const part = { resourceType: "QuestionnaireResponse", questionnaire: participationUrl(SIA), status: "completed", subject: { reference: `Group/${SIA}` }, item: [{ linkId: "org", answer: [{ valueString: "Proxy Test Org" }] }, { linkId: "system", answer: [{ valueString: "Proxy Test System" }] }] };
  expect("anonymous sign-up", (await req(null, "POST", "QuestionnaireResponse", part)).status, 401);
  r = await req(A, "POST", "QuestionnaireResponse", part);
  expect("sign up a system", r.status, 201, r.json);
  const p1 = r.json;
  expect("someone else edits the sign-up", (await req(B, "PUT", `QuestionnaireResponse/${p1.id}`, { ...p1, status: "amended" })).status, 403);
  expect("its author amends the sign-up", (await req(A, "PUT", `QuestionnaireResponse/${p1.id}`, { ...p1, status: "amended" })).status, 200);
  expect("someone else deletes the sign-up", (await req(B, "DELETE", `QuestionnaireResponse/${p1.id}`)).status, 403);
  expect("its author deletes the sign-up", (await req(A, "DELETE", `QuestionnaireResponse/${p1.id}`)).status, 200);

}

// ---- wiki pages (Composition): open to any account; published pages change only through $publish ----
console.log("# Wiki pages");
{
  const C = "u-lloydbot";
  const newPage = (over: any = {}) => pageComposition({ title: `Proxy test page ${Date.now()}`, space: "smart-imaging-2027-01-track", sections: markdownToSections("Intro\n\n## Notes\n\nSome notes."), author: A, ...over });
  expect("anonymous page create", (await req(null, "POST", "Composition", newPage())).status, 401);
  expect("a page whose subject is not a space", (await req(A, "POST", "Composition", { ...newPage(), subject: { reference: "Practitioner/u-you" } })).status, 422);
  expect("a page in a space that does not exist", (await req(A, "POST", "Composition", { ...newPage(), subject: { reference: "Group/no-such-space" } })).status, 422);
  expect("a Composition that is not a wiki page", (await req(A, "POST", "Composition", { ...newPage(), type: { coding: [{ system: "http://loinc.org", code: "11488-4" }] } })).status, 403);
  expect("a new page that is not final", (await req(A, "POST", "Composition", { ...newPage(), status: "preliminary" })).status, 422);
  expect("a home page made through the proxy", (await req(A, "POST", "Composition", { ...newPage(), category: [{ coding: [{ system: CS_WIKI, code: "home" }] }] })).status, 403);
  expect("a page naming someone else as author", (await req(A, "POST", "Composition", { ...newPage(), author: [{ reference: `Practitioner/${C}` }] })).status, 403);
  r = await req(A, "POST", "Composition", { ...newPage(), date: "2001-01-01", section: [{ ...newPage().section[0], text: { status: "generated", div: '<div xmlns="http://www.w3.org/1999/xhtml">stale</div>' } }] });
  expect("create a page", r.status, 201, r.json);
  const pg = r.json;
  assert("…author and attester stamped, date now, narrative regenerated", pg.author?.[0]?.reference === `Practitioner/${A}` && pg.attester?.[0]?.party?.reference === `Practitioner/${A}` && pg.date > "2026" && pg.section[0].text.div.includes("Intro"));
  assert("…with a Provenance", (await provFor(`Composition/${pg.id}`)).length === 1);
  expect("PUT a published page directly", (await req(B, "PUT", `Composition/${pg.id}`, { ...pg, title: "direct" }, { "if-match": `W/"${pg.meta.versionId}"` })).status, 403);
  expect("PATCH a published page directly", (await req(B, "PATCH", `Composition/${pg.id}`, [{ op: "replace", path: "/title", value: "patched" }], { "content-type": "application/json-patch+json" })).status, 403);

  // The shared draft
  const draftId = draftIdOf(pg.id);
  const draftOf = (base: any, title: string, text: string) => draftComposition(pg, { title, sections: markdownToSections(text) }, base);
  expect("a draft at another id", (await req(B, "PUT", `Composition/${pg.id}-x`, { ...draftOf(undefined, "x", "x"), id: `${pg.id}-x` })).status, 422);
  expect("a draft POSTed (its id is fixed)", (await req(B, "POST", "Composition", { ...draftOf(undefined, "x", "x"), id: undefined })).status, 422);
  expect("a draft of a page in another space", (await req(B, "PUT", `Composition/${draftId}`, { ...draftOf(undefined, "x", "x"), subject: { reference: "Group/cat44-pct" } })).status, 422);
  expect("anonymous draft", (await req(null, "PUT", `Composition/${draftId}`, draftOf(undefined, "x", "x"))).status, 401);
  r = await req(B, "PUT", `Composition/${draftId}`, draftOf(undefined, "Edited title", "Intro by B\n\n## Notes\n\nMore notes."));
  expect("another account starts the draft (PUT, no If-Match)", r.status, 201, r.json);
  let dr = r.json;
  assert("…its author list is the contributors (B), status preliminary, no attester", JSON.stringify(dr.author) === JSON.stringify([{ reference: `Practitioner/${B}` }]) && dr.status === "preliminary" && !dr.attester, JSON.stringify(dr.author));
  expect("a draft write naming someone else as author", (await req(A, "PUT", `Composition/${draftId}`, { ...dr, author: [{ reference: `Practitioner/${C}` }] }, { "if-match": `W/"${dr.meta.versionId}"` })).status, 403);
  expect("a draft that moves to another space", (await req(A, "PUT", `Composition/${draftId}`, { ...dr, subject: { reference: "Group/cat44-pct" } }, { "if-match": `W/"${dr.meta.versionId}"` })).status, 403);
  expect("a draft that stops being a draft", (await req(A, "PUT", `Composition/${draftId}`, { ...dr, extension: [] }, { "if-match": `W/"${dr.meta.versionId}"` })).status, 403);
  r = await req(A, "PUT", `Composition/${draftId}`, draftOf(dr, "Edited title", "Intro by B and A\n\n## Notes\n\nMore notes."), { "if-match": `W/"${dr.meta.versionId}"` });
  expect("a second contributor saves the draft (If-Match)", r.status, 200, r.json);
  const stale = dr;
  dr = r.json;
  assert("…both are contributors", dr.author.map((x: any) => x.reference).join() === `Practitioner/${B},Practitioner/${A}`);
  expect("a draft save with a stale If-Match", (await req(B, "PUT", `Composition/${draftId}`, draftOf(stale, "t", "t"), { "if-match": `W/"${stale.meta.versionId}"` })).status, 409);
  r = await req(B, "PATCH", `Composition/${draftId}`, [{ op: "test", path: "/title", value: "Edited title" }, { op: "replace", path: "/title", value: "Edited title (patched)" }], { "content-type": "application/json-patch+json" });
  expect("PATCH the draft (JSON Patch with test)", r.status, 200, r.json);
  dr = r.json;

  // Publish
  expect("anonymous publish", (await req(null, "POST", `Composition/${pg.id}/$publish`)).status, 401);
  expect("publish with a stale draft version", (await req(A, "POST", `Composition/${pg.id}/$publish`, undefined, { "if-match": `W/"${stale.meta.versionId}"` })).status, 409);
  r = await req(C, "POST", `Composition/${pg.id}/$publish`, undefined, { "if-match": `W/"${dr.meta.versionId}"` });
  expect("publish the draft", r.status, 200, r.json);
  const pub = r.json;
  assert("…the page's next version has the draft's content, status amended", pub.id === pg.id && pub.meta.versionId === "2" && pub.title === "Edited title (patched)" && pub.status === "amended" && pub.section[0].extension[0].valueMarkdown === "Intro by B and A");
  assert("…authors: creator and contributors and publisher; attester: the publisher", pub.author.map((x: any) => x.reference).join() === [A, B, C].map((x) => `Practitioner/${x}`).join() && pub.attester[0].party.reference === `Practitioner/${C}`, JSON.stringify(pub.author));
  const kept = (await req(null, "GET", `Composition/${draftId}`)).json;
  assert("…the draft stays, untouched (it is the shared working copy; publishing is a snapshot)", kept?.meta?.versionId === dr.meta.versionId, `${kept?.meta?.versionId} vs ${dr.meta.versionId}`);
  const pp = (await provFor(`Composition/${pg.id}`)).find((p: any) => p.target[0].reference.endsWith("/_history/2"));
  assert("…one Provenance names the publisher and each contributor", pp && pp.agent.map((x: any) => x.who.reference).join() === [C, B, A].map((x) => `Practitioner/${x}`).join(), JSON.stringify(pp?.agent?.map((x: any) => x.who.reference)));
  // The draft's earlier versions are expunged on publish; its current version stays (and stays readable).
  // (It runs just after the publish is answered.)
  let draftHistory: any;
  for (let i = 0; i < 50; i++) {
    draftHistory = (await req(null, "GET", `Composition/${draftId}/_history?_since=1970-01-01T00:00:00Z`, undefined, { "cache-control": "no-cache" })).json;
    if ((draftHistory.entry || []).length <= 1) break;
    await new Promise((res) => setTimeout(res, 200));
  }
  assert("…the draft keeps only its current version", (draftHistory.entry || []).length === 1 && draftHistory.entry[0].resource?.meta?.versionId === dr.meta.versionId, `${(draftHistory.entry || []).map((e: any) => e.resource?.meta?.versionId).join(",")} (current ${dr.meta.versionId})`);
  expect("…an earlier draft version is gone", (await req(null, "GET", `Composition/${draftId}/_history/1`, undefined, { "cache-control": "no-cache" })).status, 404);
  expect("…the draft is still readable", (await req(null, "GET", `Composition/${draftId}`)).status, 200);
  await new Promise((res) => setTimeout(res, 1100)); // Provenance.recorded is to the millisecond; keep the next save clearly after the publish
  r = await req(B, "PATCH", `Composition/${draftId}`, [{ op: "replace", path: "/title", value: "Edited again by B" }], { "content-type": "application/json-patch+json", "if-match": `W/"${dr.meta.versionId}"` });
  expect("keep editing the same draft after publishing", r.status, 200, r.json);
  r = await req(A, "POST", `Composition/${pg.id}/$publish`, undefined, { "if-match": `W/"${r.json.meta.versionId}"` });
  expect("publish again", r.status, 200, r.json);
  const pp2 = (await provFor(`Composition/${pg.id}`)).find((p: any) => p.target[0].reference.endsWith("/_history/3"));
  assert("…its Provenance credits only who wrote the draft since the last publish (A publishing, B editing)", pp2 && pp2.agent.map((x: any) => x.who.reference).join() === [A, B].map((x) => `Practitioner/${x}`).join(), JSON.stringify(pp2?.agent?.map((x: any) => x.who.reference)));
  const pub2 = r.json;
  expect("delete the draft (discard)", (await req(A, "DELETE", `Composition/${draftId}`)).status, 200);
  expect("publish with no draft", (await req(A, "POST", `Composition/${pg.id}/$publish`)).status, 409);
  expect("publish something that is not a page", (await req(A, "POST", `Composition/no-such-page/$publish`)).status, 404);

  // The page tree
  r = await req(A, "POST", "Composition", newPage({ parent: pg.id, title: "Child page" }));
  expect("a child page", r.status, 201, r.json);
  const child = r.json;
  expect("a parent in another space", (await req(A, "POST", "Composition", { ...newPage(), subject: { reference: "Group/cat44-pct" }, extension: child.extension })).status, 422);
  expect("a draft that would make a cycle", (await req(A, "PUT", `Composition/${draftId}`, draftComposition(pub, { title: "x", sections: [], parent: child.id }))).status, 422);
  expect("delete a page that has a child page", (await req(A, "DELETE", `Composition/${pg.id}`)).status, 409);
  r = await req(B, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Composition/${child.id}` }], payload: [{ contentString: "a comment on a page" }] });
  expect("comment on a page", r.status, 201, r.json);
  expect("delete the child page with its comment", (await req(A, "POST", "", tx([{ request: { method: "DELETE", url: `Communication/${r.json.id}` } }, { request: { method: "DELETE", url: `Composition/${child.id}` } }]))).status, 200);
  r = await req(B, "PUT", `Composition/${draftId}`, draftComposition(pub2, { title: "x", sections: [] }));
  expect("…a new draft", r.status, 201, r.json);
  expect("delete the page with its draft (any account)", (await req(B, "POST", "", tx([{ request: { method: "DELETE", url: `Composition/${draftId}` } }, { request: { method: "DELETE", url: `Composition/${pg.id}` } }]))).status, 200);
  assert("…and their Provenance", (await provFor(`Composition/${pg.id}`)).length === 0);

  // Publishing a track's home page rewrites its sign-up form from the page's roles and scenarios.
  const home = (await req(null, "GET", `Composition/${homePageId(SIA)}`)).json;
  if (home?.resourceType === "Composition") {
    const hp = compositionToPage(home);
    const plus = { ...hp, sections: hp.sections.map((x) => (x.code === "roles" ? { ...x, sections: [...(x.sections || []), { title: "Proxy test role", code: "role", markdown: "Added by the proxy test." }] } : x)) };
    const dId = draftIdOf(home.id);
    const old = (await req(null, "GET", `Composition/${dId}`)).json;
    if (old?.resourceType === "Composition") await req(A, "DELETE", `Composition/${dId}`);
    expect("draft a track page with a new role", (await req(A, "PUT", `Composition/${dId}`, draftComposition(home, { title: hp.title, sections: plus.sections }))).status, 201);
    expect("publish it", (await req(A, "POST", `Composition/${home.id}/$publish`)).status, 200);
    let q = (await req(null, "GET", `Questionnaire?url=${encodeURIComponent(participationUrl(SIA))}`, undefined, { "cache-control": "no-cache" })).json.entry[0].resource;
    const roleOptions = (q: any) => q.item.find((i: any) => i.linkId === "roles").answerOption.map((o: any) => o.valueCoding.display);
    assert("…the sign-up form offers the new role", roleOptions(q).includes("Proxy test role"), roleOptions(q).join(" | "));
    const now = (await req(null, "GET", `Composition/${home.id}`)).json;
    const kept = (await req(null, "GET", `Composition/${dId}`)).json;
    expect("draft it back (the same draft: publishing kept it)", (await req(A, "PUT", `Composition/${dId}`, draftComposition(now, { title: hp.title, sections: hp.sections }, kept), { "if-match": `W/"${kept.meta.versionId}"` })).status, 200);
    expect("publish it", (await req(A, "POST", `Composition/${home.id}/$publish`)).status, 200);
    q = (await req(null, "GET", `Questionnaire?url=${encodeURIComponent(participationUrl(SIA))}`, undefined, { "cache-control": "no-cache" })).json.entry[0].resource;
    assert("…and no longer once it is removed", !roleOptions(q).includes("Proxy test role"));
  } else assert("the SMART Imaging track has a home page (run scripts/import-connectathon.ts)", false);
}

// ---- page building blocks (src/blocks, docs/page-blocks.md) ----
console.log("# Page blocks");
{
  const stamp = Date.now();
  const mk = (title: string, md: string, over: any = {}) => pageComposition({ title, space: SIA, sections: markdownToSections(md), author: A, ...over });
  const ext = (c: any, name: string) => (c?.extension || []).filter((e: any) => e.url.endsWith(`/${name}`));
  const part = (e: any, u: string) => e.extension?.find((x: any) => x.url === u);
  // A template declaring properties, then a page made from it.
  r = await req(A, "POST", "Composition", mk(`Blocks template ${stamp}`, "## Properties\n\n- Status: <!-- status: Proposed | Scheduled -->\n- Kickoff: <!-- date -->", { type: "wiki-template" }));
  expect("a template declaring properties", r.status, 201, r.json);
  const tpl = r.json;
  const body = [
    `Chair: @lloydbot`, "", `![[Blocks template ${stamp}#Properties]]`, "",
    "## Properties", "", "- Status: scheduled", "- Kickoff: next week", "- Room: B12", "",
    "## Tracks", "", "```pages", `from template "Blocks template ${stamp}"`, "show title, Status, Kickoff, count(responses where space = row.space) as Sign-ups", "```", "",
    "## Actions", "", "- [ ] @lloydbot Draft the charter by 2027-01-07", "- [ ] Bring snacks",
  ].join("\n");
  const forged = { url: `${NS}/StructureDefinition/page-property`, extension: [{ url: "key", valueCode: "forged" }, { url: "label", valueString: "Forged" }, { url: "type", valueCode: "text" }] };
  const p0 = mk(`Blocks page ${stamp}`, body, { fromTemplate: `Composition/${tpl.id}/_history/1` });
  r = await req(A, "POST", "Composition", { ...p0, extension: [...(p0.extension || []), forged] });
  expect("a page from the template, with a property, an action item, a list and a transclusion", r.status, 201, r.json);
  const pg = r.json;
  const props = ext(pg, "page-property");
  const prop = (k: string) => props.find((e: any) => part(e, "key")?.valueCode === k);
  assert("properties are derived from the Markdown (a forged one is dropped)", props.length === 3 && !prop("forged"), props.map((e: any) => part(e, "key")?.valueCode).join());
  assert("…typed by the template: Status is its declared option, indexed status|scheduled", part(prop("status"), "value")?.valueString === "Scheduled" && part(prop("status"), "index")?.valueCoding?.code === "scheduled");
  assert("…a value that does not fit is kept as text and flagged", part(prop("kickoff"), "text")?.valueString === "next week" && /Not a date/.test(part(prop("kickoff"), "problem")?.valueString ?? "") && !part(prop("kickoff"), "value"));
  assert("…an undeclared key is plain text", part(prop("room"), "type")?.valueCode === "text");
  const items = ext(pg, "action-item");
  assert("one action item (the line naming a person), owner and due from the line", items.length === 1 && part(items[0], "owner")?.valueReference?.reference === "Practitioner/u-lloydbot" && part(items[0], "due")?.valueDate === "2027-01-07" && part(items[0], "done")?.valueBoolean === false);
  const itemId = part(items[0], "id")?.valueString;
  assert("mentions are derived (page-mention)", ext(pg, "page-mention").map((e: any) => e.valueReference.reference).join() === "Practitioner/u-lloydbot");
  const links = ext(pg, "issue-link").map((e: any) => `${part(e, "type")?.valueCode}|${part(e, "target")?.valueReference?.reference}`);
  assert("references resolve to ids (transcludes, names)", links.includes(`transcludes|Composition/${tpl.id}`) && links.includes(`names|Composition/${tpl.id}`), links.join(" "));
  const found = async (q: string) => ((await req(null, "GET", `Composition?${q}&_elements=id`, undefined, { "cache-control": "no-cache" })).json.entry || []).map((e: any) => e.resource.id);
  assert("Composition?property=status|scheduled finds it", (await found(`property=${encodeURIComponent("https://stoke.exe.xyz/fhir/property/status")}|scheduled`)).includes(pg.id));
  assert("Composition?action-owner-done=Practitioner/u-lloydbot|false finds it, |true does not", (await found(`action-owner-done=${encodeURIComponent("https://stoke.exe.xyz/fhir/Practitioner/u-lloydbot")}|false`)).includes(pg.id) && !(await found(`action-owner-done=${encodeURIComponent("https://stoke.exe.xyz/fhir/Practitioner/u-lloydbot")}|true`)).includes(pg.id));
  assert("Composition?mentioned=Practitioner/u-lloydbot finds it", (await found("mentioned=Practitioner/u-lloydbot")).includes(pg.id));
  assert("Composition?link-target=Composition/<template> finds it", (await found(`link-target=Composition/${tpl.id}`)).includes(pg.id));
  assert("Composition?from-template:below=Composition/<template>/_history/ finds it", (await found(`from-template:below=${encodeURIComponent(`Composition/${tpl.id}/_history/`)}`)).includes(pg.id));

  // The draft is stamped too, and keeps the item's id.
  const draftId = draftIdOf(pg.id);
  r = await req(A, "PUT", `Composition/${draftId}`, draftComposition(pg, { title: pg.title, sections: markdownToSections(body.replace("Draft the charter", "Draft the new charter")) }));
  expect("a draft write", r.status, 201, r.json);
  const dItems = ext(r.json, "action-item");
  assert("…is stamped; an edited line keeps its action item id", dItems.length === 1 && part(dItems[0], "id")?.valueString === itemId, `${part(dItems[0], "id")?.valueString} vs ${itemId}`);

  // $render: the same resolver as the browser, as the caller.
  r = await req(null, "GET", `Composition/${pg.id}/$render`);
  expect("$render (anonymous: reads are open)", r.status, 200, r.json);
  const p = (n: string) => (r.json.parameter || []).filter((x: any) => x.name === n);
  const emb = p("embed")[0]?.part || [];
  const rows = emb.filter((x: any) => x.name === "row");
  assert("…a list's FHIR search and rows (this page, made from the template)", emb.some((x: any) => x.name === "search" && /from-template:below=/.test(x.valueString)) && rows.length === 1 && rows[0].part[0].valueReference.reference === `Composition/${pg.id}`);
  assert("…a cell flags a value that does not fit", JSON.stringify(rows[0]).includes("Not a date"));
  const signups = (await req(null, "GET", `QuestionnaireResponse?subject=Group/${SIA}&_summary=count`, undefined, { "cache-control": "no-cache" })).json.total;
  const signupCell = rows[0].part.find((x: any) => x.name === "cell" && x.part[0].valueString === "Sign-ups")?.part.find((x: any) => x.name === "text")?.valueString;
  assert("…a count column: one search for the list's rows, and each row's count (sign-ups: responses about the row's space)",
    emb.some((x: any) => x.name === "column" && x.valueString === "Sign-ups") && emb.some((x: any) => x.name === "search" && x.valueString.includes(`QuestionnaireResponse?`) && x.valueString.includes(`subject=Group/${SIA}`)) && signupCell === String(signups), `${signupCell} vs ${signups}`);
  const tr = p("transclusion")[0]?.part || [];
  assert("…a transclusion's Markdown", tr.find((x: any) => x.name === "target")?.valueReference?.reference === `Composition/${tpl.id}` && /Status:/.test(tr.find((x: any) => x.name === "markdown")?.valueMarkdown ?? ""));
  expect("$render with ?draft=true", (await req(null, "POST", `Composition/${pg.id}/$render?draft=true`)).status, 200);
  expect("$render of something that is not a page", (await req(null, "GET", `Composition/no-such-page/$render`)).status, 404);

  // $tick: one click from the reader view edits the line (page and draft), under the normal rules.
  const tick = (as: string | null, done: boolean) => req(as, "POST", `Composition/${pg.id}/$tick`, { resourceType: "Parameters", parameter: [{ name: "item", valueString: itemId }, { name: "done", valueBoolean: done }] });
  expect("anonymous $tick", (await tick(null, true)).status, 401);
  expect("$tick of an item that does not exist", (await req(B, "POST", `Composition/${pg.id}/$tick`, { resourceType: "Parameters", parameter: [{ name: "item", valueString: "nope" }, { name: "done", valueBoolean: true }] })).status, 404);
  const md = (c: any) => compositionToPage(c).sections.map((s) => s.markdown).join("\n");
  const draftBefore = (await req(null, "GET", `Composition/${draftId}`)).json;
  r = await tick(B, true);
  expect("$tick", r.status, 200, r.json);
  assert("…the page's line is ticked, the item done, a new version by the ticker", /- \[x\] @lloydbot Draft the charter/.test(md(r.json)) && part(ext(r.json, "action-item")[0], "done")?.valueBoolean === true && r.json.attester?.[0]?.party?.reference === `Practitioner/${B}` && r.json.author.some((a: any) => a.reference === `Practitioner/${B}`) && r.json.author.some((a: any) => a.reference === `Practitioner/${A}`));
  const dr = (await req(null, "GET", `Composition/${draftId}`)).json;
  assert("…the draft, where that line was since edited, has the same item ticked by id, the editor's wording kept", /- \[x\] @lloydbot Draft the new charter/.test(md(dr)) && !/Draft the charter/.test(md(dr)) && r.headers.get("x-stoke-tick-draft") === "ticked", `${r.headers.get("x-stoke-tick-draft")} · ${md(dr).match(/- \[.\] @lloydbot.*/)?.[0]}`);
  assert("…as an ordinary draft write: a new version, no co-editing lineage (open editors merge it as an outside change)", Number(dr.meta.versionId) === Number(draftBefore.meta.versionId) + 1 && !(dr.extension || []).some((e: any) => e.url === EXT_PAGE.lineage));
  {
    // What an open editor does with it (src/wiki/coedit.ts): 3-way, from the draft it last saw to the new one, onto its unsaved text.
    const typing = md(draftBefore).replace("- [ ] Bring snacks", "- [ ] Bring snacks and coffee");
    const merged = merge3(md(draftBefore), typing, md(dr));
    assert("…an editor typing elsewhere keeps their typing and gets the tick", merged.includes("- [x] @lloydbot Draft the new charter") && merged.includes("Bring snacks and coffee"), merged.match(/- \[.\].*/g)?.join(" | "));
  }
  const tp = (await provFor(`Composition/${pg.id}`))[0];
  assert("…with a Provenance saying what was ticked, by whom", /^tick: @lloydbot Draft the charter/.test(tp?.reason?.[0]?.text ?? "") && tp.agent[0].who.reference === `Practitioner/${B}`, tp?.reason?.[0]?.text);
  assert("…and the owner's open items no longer find it", !(await found(`action-owner-done=${encodeURIComponent("https://stoke.exe.xyz/fhir/Practitioner/u-lloydbot")}|false`)).includes(pg.id));
  expect("a direct PUT of the published page is still refused", (await req(B, "PUT", `Composition/${pg.id}`, { ...r.json, title: "x" }, { "if-match": `W/"${r.json.meta.versionId}"` })).status, 403);
  {
    // Publishing the draft keeps the tick (before, the draft's edited line won at publish, unticked).
    expect("publish the draft", (await req(A, "POST", `Composition/${pg.id}/$publish`)).status, 200);
    const pub = (await req(null, "GET", `Composition/${pg.id}`, undefined, { "cache-control": "no-cache" })).json;
    assert("…the published page has the editor's wording, still ticked, same item id", /- \[x\] @lloydbot Draft the new charter/.test(md(pub)) && part(ext(pub, "action-item")[0], "id")?.valueString === itemId && part(ext(pub, "action-item")[0], "done")?.valueBoolean === true);
  }
  {
    // An item deleted from the draft: the page changes, the draft is left alone, and the Provenance says so.
    const cur = (await req(null, "GET", `Composition/${draftId}`)).json;
    const without = md(cur).split("\n").filter((l) => !/@lloydbot Draft the new charter/.test(l)).join("\n");
    expect("draft: delete the action item's line", (await req(A, "PUT", `Composition/${draftId}`, draftComposition(pg, { title: pg.title, sections: markdownToSections(without) }, cur), { "if-match": `W/"${cur.meta.versionId}"` })).status, 200);
    const before = (await req(null, "GET", `Composition/${draftId}`)).json;
    r = await tick(B, false);
    expect("$tick (untick) an item the draft no longer has", r.status, 200, r.json);
    const after = (await req(null, "GET", `Composition/${draftId}`)).json;
    const reason = (await provFor(`Composition/${pg.id}`))[0]?.reason?.[0]?.text ?? "";
    assert("…the page is unticked, the draft is left alone, and that is noted", /- \[ \] @lloydbot Draft the new charter/.test(md(r.json)) && after.meta.versionId === before.meta.versionId && r.headers.get("x-stoke-tick-draft") === "missing" && /draft no longer has this item/.test(reason), `${r.headers.get("x-stoke-tick-draft")} · ${reason}`);
  }
  {
    // An agent ticks with its token: attributed to the token's owner, via the agent's Device.
    const ORIGIN = FHIR.replace(/\/fhir\/?$/, "");
    const mint = await fetch(`${ORIGIN}/auth/agent-tokens`, { method: "POST", headers: { "content-type": "application/json", "x-stoke-acting-as": A }, body: JSON.stringify({ scope: `space:${SIA}`, label: "Tick agent" }) });
    const tk = await mint.json();
    expect("mint a space token for the page's space", mint.status, 201, tk);
    r = await req(null, "POST", `Composition/${pg.id}/$tick`, { resourceType: "Parameters", parameter: [{ name: "item", valueString: itemId }, { name: "done", valueBoolean: true }] }, { authorization: `Bearer ${tk.token}` });
    expect("$tick with an agent token", r.status, 200, r.json);
    const ap = (await provFor(`Composition/${pg.id}`))[0];
    assert("…the line is ticked, the version is the owner's, and the Provenance names the agent's Device as performer (shown as “via agent”)",
      /- \[x\] @lloydbot Draft the new charter/.test(md(r.json)) && r.json.attester?.[0]?.party?.reference === `Practitioner/${A}` && ap?.agent?.[0]?.who?.reference === `Practitioner/${A}` && ap?.agent?.some((a: any) => a.who?.reference === `Device/${tk.device}`) && /^tick:/.test(ap?.reason?.[0]?.text ?? ""),
      JSON.stringify(ap?.agent?.map((a: any) => a.who?.reference)));
    const other = await fetch(`${ORIGIN}/auth/agent-tokens`, { method: "POST", headers: { "content-type": "application/json", "x-stoke-acting-as": A }, body: JSON.stringify({ scope: "space:cat44-pct", label: "Other space agent" }) }).then((x) => x.json());
    expect("…a token for another space may not tick it", (await req(null, "POST", `Composition/${pg.id}/$tick`, { resourceType: "Parameters", parameter: [{ name: "item", valueString: itemId }, { name: "done", valueBoolean: false }] }, { authorization: `Bearer ${other.token}` })).status, 403);
  }

  // $rename: a declared property, across the template and every page made from it, in one transaction.
  r = await req(B, "POST", `Composition/${tpl.id}/$rename`, { resourceType: "Parameters", parameter: [{ name: "property", valueString: "Status" }, { name: "to", valueString: "State" }] });
  expect("$rename a property on the template", r.status, 200, r.json);
  const after = (await req(null, "GET", `Composition/${pg.id}`)).json;
  assert("…the page (published and draft) and the template use the new key", r.json.parameter?.[0]?.valueInteger === 3 && /- State: scheduled/.test(md(after)) && /- State: scheduled/.test(md((await req(null, "GET", `Composition/${draftId}`)).json)) && /- State:/.test(md((await req(null, "GET", `Composition/${tpl.id}`)).json)), String(r.json.parameter?.[0]?.valueInteger));
  expect("$rename a property on a page that is not a template", (await req(B, "POST", `Composition/${pg.id}/$rename`, { resourceType: "Parameters", parameter: [{ name: "property", valueString: "Room" }, { name: "to", valueString: "Venue" }] })).status, 422);

  // A renamed page: references to it resolve by id, and $rename rewrites them to the new title.
  r = await req(A, "POST", "Composition", mk(`Blocks referrer ${stamp}`, `See [[Blocks page ${stamp}#Actions]].`));
  expect("a page linking to it", r.status, 201, r.json);
  const ref = r.json;
  const cur = (await req(null, "GET", `Composition/${draftId}`)).json;
  const now = (await req(null, "GET", `Composition/${pg.id}`)).json;
  expect("draft a new title", (await req(A, "PUT", `Composition/${draftId}`, draftComposition(now, { title: `Blocks page renamed ${stamp}`, sections: compositionToPage(now).sections }, cur), { "if-match": `W/"${cur.meta.versionId}"` })).status, 200);
  expect("publish it", (await req(A, "POST", `Composition/${pg.id}/$publish`)).status, 200);
  r = await req(B, "POST", `Composition/${pg.id}/$rename`, { resourceType: "Parameters", parameter: [{ name: "title", valueString: `Blocks page ${stamp}` }] });
  expect("$rename the references to the old title", r.status, 200, r.json);
  assert("…the referring page now says the new title, section kept", md((await req(null, "GET", `Composition/${ref.id}`)).json).includes(`[[Blocks page renamed ${stamp}#Actions]]`));

  // Clean up.
  for (const id of [ref.id, draftId, pg.id, draftIdOf(tpl.id), tpl.id]) await req(A, "DELETE", `Composition/${id}`);
}

// ---- read-only operations ----
console.log("# Reads");
r = await req(null, "POST", `Task/$validate?profile=${encodeURIComponent(`${EXT.sprint.replace("/sprint", "/issue")}`)}`, cur);
expect("$validate needs no account", r.status, 200, null);

// ---- the proxy's read cache (src/readCache.ts): shared by everyone, current after every write ----
console.log("# Read cache");
{
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const x = await fetch(`${FHIR}/${path}`, { headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...headers } });
    return { status: x.status, how: x.headers.get("x-stoke-cache"), type: x.headers.get("content-type") ?? "", text: await x.text() };
  };
  const taskUrl = `Task/${t1.id}`, commentsUrl = `Communication?part-of=Task/${t1.id}&_sort=sent&_count=500`;
  await get(taskUrl);
  const again = await get(taskUrl, { "x-stoke-acting-as": B });
  assert("a second read (by someone else) is answered from the cache", again.how === "hit", `${again.how}`);
  const before = JSON.parse(again.text).meta.versionId;
  r = await req(B, "PATCH", taskUrl, [{ op: "replace", path: "/priority", value: "asap" }], { "content-type": "application/json-patch+json" });
  expect("someone changes the issue", r.status, 200, r.json);
  const after = await get(taskUrl);
  assert("the next read sees the change at once (the write invalidated it)", after.how !== "hit" && JSON.parse(after.text).meta.versionId !== before && JSON.parse(after.text).priority === "asap");
  await get(commentsUrl);
  r = await req(A, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: taskUrl }], payload: [{ contentString: "read-cache check" }] });
  expect("post a comment", r.status, 201, r.json);
  const mine = await get(commentsUrl, { "x-stoke-acting-as": A });
  assert("the writer's next read of the comment list has the new comment (read-your-writes)", mine.text.includes(r.json.id));
  await req(A, "DELETE", `Communication/${r.json.id}`);
  assert("…and after deleting it, it is gone from the list", !(await get(commentsUrl)).text.includes(r.json.id));
  const xml = await get(taskUrl, { accept: "application/fhir+xml" });
  assert("Accept is part of the key: XML stays XML", /xml/.test(xml.type) && xml.text.trimStart().startsWith("<"), xml.type);
  assert("…and JSON stays JSON", (await get(taskUrl)).text.trimStart().startsWith("{"));
  expect("a bad token is refused even for an answer the cache holds", (await get(taskUrl, { authorization: "Bearer jft_bad.nope" })).status, 401);
  expect("an unknown acting-as account is refused even for an answer the cache holds", (await get(taskUrl, { "x-stoke-acting-as": "no-such-account-xyz" })).status, 401);
  assert("Cache-Control: no-store goes to the FHIR server", (await get(taskUrl, { "cache-control": "no-store" })).how === "bypass");
  const big = await fetch(`${FHIR}/Practitioner?_count=200`, { headers: { accept: "application/fhir+json", "accept-encoding": "gzip" } });
  assert("answers over 1 kB are gzipped for a client that accepts it", big.headers.get("content-encoding") === "gzip" && (await big.json()).resourceType === "Bundle");
  const plain = await fetch(`${FHIR}/Practitioner?_count=200`, { headers: { accept: "application/fhir+json", "accept-encoding": "identity" }, decompress: false } as any);
  assert("…and plain for one that doesn't", !plain.headers.get("content-encoding") && (await plain.text()).startsWith("{"));
  const stats = await (await fetch(`${FHIR.replace(/\/fhir\/?$/, "")}/ops/stats`)).json();
  assert("/ops/stats counts hits and misses", stats.readCache?.hits > 0 && stats.readCache?.misses > 0, JSON.stringify(stats.readCache));
}

// ---- clean up, as the app's delete does ----
console.log("# Clean up");
expect("owner deletes own filter", (await req(A, "DELETE", `Basic/${filter.id}`)).status, 200);
expect("delete the fixture filter", (await req(B, "DELETE", `Basic/${sprint.id}`)).status, 200);
r = await req(B, "POST", "", tx([{ request: { method: "DELETE", url: `Communication/${c1.id}` } }, { request: { method: "DELETE", url: `Task/${t1.id}` } }]));
expect("delete issue with someone else's comment in one transaction", r.status, 200, r.json);
assert("its Provenance is gone too", (await provFor(`Task/${t1.id}`)).length === 0);

// ======================================================================================
// ---- agent tokens, scopes, attribution and the security layering (docs/security-model.md) ----
// Kept as one block so it merges cleanly with other additions. Needs the FHIR server itself as
// a second argument (or FHIR_UPSTREAM) to fake an expired token; that check is skipped without it.
{
  console.log("# Agent tokens and security layering");
  const UP = process.argv[3] ?? process.env.FHIR_UPSTREAM;
  if (UP && /\.exe\.xyz/.test(UP)) throw new Error("Refusing to run against production");
  const ORIGIN = FHIR.replace(/\/fhir\/?$/, "");
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const tok = async (as: string | null, body: any, headers: Record<string, string> = {}) => {
    const x = await fetch(`${ORIGIN}/auth/agent-tokens`, { method: "POST", headers: { "content-type": "application/json", ...(as ? { "x-stoke-acting-as": as } : {}), ...headers }, body: JSON.stringify(body) });
    return { status: x.status, json: await x.json().catch(() => null) };
  };
  let rt: { status: number; json: any };
  const rnd2 = Math.random().toString(36).slice(2, 7);
  // Fixtures, as A: an issue in SIA and an active form in SIA.
  const issueBody = (space = "smart-imaging-2027-01-track") => newIssue({ summary: "agent test issue", space });
  r = await createIssue(A, { summary: "agent test issue" });
  expect("fixture: an issue", r.status, 201, r.json);
  const ti = r.json;
  const fid2 = `pt-agent-form-${rnd2}`, furl2 = `${NS}/Questionnaire/${fid2}`;
  r = await req(A, "PUT", `Questionnaire/${fid2}`, {
    resourceType: "Questionnaire", id: fid2, url: furl2, version: "1", name: "AgentTestForm", title: "Agent test form", status: "active",
    useContext: [{ code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "workflow" }, valueReference: { reference: "Group/smart-imaging-2027-01-track" } }],
    item: [{ linkId: "summary", type: "string", text: "Summary", required: true }],
  });
  expect("fixture: an active form", r.status, 201, r.json);
  const others = (await req(null, "GET", "Questionnaire?status=active&_count=50&_elements=url")).json.entry.map((e: any) => e.resource.url).filter((u: string) => u && u !== furl2);
  const otherTask = (await req(null, "GET", "Task?space=Group/cat44-pct&_count=1")).json.entry[0].resource;

  // Minting
  console.log("## Minting");
  rt = await tok(null, { scope: `issue:${ti.id}` });
  expect("minting without an account is refused", rt.status, 401);
  rt = await tok("no-such-person-xyz", { scope: `issue:${ti.id}` });
  expect("minting as an account that does not exist is refused", rt.status, 401);
  rt = await tok(A, { scope: "issue:does-not-exist-xyz" });
  expect("minting for a scope whose target does not exist is refused", rt.status, 400);
  rt = await tok(A, { scope: "everything" });
  expect("minting with an unknown scope is refused", rt.status, 400);
  rt = await tok(A, { scope: `issue:${ti.id}`, expiresInDays: 9999 });
  expect("minting beyond the maximum lifetime is refused", rt.status, 400);
  const mint = async (scope: string, label: string) => { const x = await tok(A, { scope, label }); expect(`mint ${scope}`, x.status, 201, x.json); return x.json; };
  const tForm = await mint(`form:${furl2}`, "Form agent");
  assert("default lifetime is one year", Math.abs(Date.parse(tForm.expires) - Date.parse(tForm.created) - 365 * 864e5) < 5000, `${tForm.created} → ${tForm.expires}`);
  assert("bearer is jft_<id>.<secret> with 256 bits of secret", new RegExp(`^jft_${tForm.id}\\.[A-Za-z0-9_-]{43}$`).test(tForm.token));
  const stored = (await req(null, "GET", `Basic/${tForm.id}`)).json;
  assert("the stored record holds a hash, not the secret", !JSON.stringify(stored).includes(tForm.token.split(".")[1]) && JSON.stringify(stored).includes("secretHash"));
  const dev = (await req(null, "GET", `Device/${tForm.device}`)).json;
  assert("one Device per token: type agent, named by the label, noting its owner", dev.type?.coding?.[0]?.code === "agent" && dev.deviceName?.[0]?.name === "Form agent" && dev.note?.[0]?.authorReference?.reference === `Practitioner/${A}`);
  const tIssue = await mint(`issue:${ti.id}`, "Issue agent");
  const tSpace = await mint("space:smart-imaging-2027-01-track", "Space agent");
  const tAcct = await mint("account", "Account agent");
  rt = await tok(null, { scope: "account" }, bearer(tAcct.token));
  expect("a token cannot mint tokens", rt.status, 403);

  // Unforgeable records
  console.log("## Records clients cannot write");
  const tokBasic = { resourceType: "Basic", code: { coding: [{ system: CS_KIND, code: "agent-token" }] }, author: { reference: `Practitioner/${A}` } };
  expect("POST an agent-token Basic through /fhir", (await req(A, "POST", "Basic", tokBasic)).status, 403);
  expect("PUT over an existing agent-token Basic", (await req(A, "PUT", `Basic/${tForm.id}`, { ...stored, extension: [] })).status, 403);
  expect("DELETE an agent-token Basic", (await req(A, "DELETE", `Basic/${tForm.id}`)).status, 403);
  expect("…nor with an account-scope token", (await req(null, "POST", "Basic", tokBasic, bearer(tAcct.token))).status, 403);
  expect("POST a Device", (await req(A, "POST", "Device", { resourceType: "Device", status: "active" })).status, 403);
  expect("PUT over an agent Device", (await req(A, "PUT", `Device/${tForm.device}`, { ...dev, deviceName: [{ name: "forged", type: "user-friendly-name" }] })).status, 403);
  const forged = { resourceType: "Provenance", target: [{ reference: `Task/${ti.id}` }], recorded: new Date().toISOString(), agent: [{ who: { reference: `Practitioner/${B}` } }] };
  expect("POST a Provenance", (await req(A, "POST", "Provenance", forged)).status, 403);
  expect("POST a Provenance with an account-scope token", (await req(null, "POST", "Provenance", forged, bearer(tAcct.token))).status, 403);
  expect("a Provenance inside a transaction", (await req(A, "POST", "", tx([{ resource: forged, request: { method: "POST", url: "Provenance" } }]))).status, 403);

  // Bad tokens and transport
  console.log("## Bad tokens");
  const [head, secret] = tAcct.token.split(".");
  const tampered = `${head}.${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`;
  expect("tampered secret", (await req(null, "GET", `Task/${ti.id}`, undefined, bearer(tampered))).status, 401);
  expect("unknown token id", (await req(null, "GET", `Task/${ti.id}`, undefined, bearer(`jft_at-0000000000000000.${secret}`))).status, 401);
  expect("not a jft_ token", (await req(null, "POST", "Communication", { resourceType: "Communication" }, { authorization: "Bearer abc" })).status, 401);
  expect("token in the query string is refused", (await req(null, "GET", `Task?_id=${ti.id}&access_token=${tAcct.token}`)).status, 400);
  expect("token anywhere in the URL is refused", (await req(null, "GET", `Task?_content=${tAcct.token}`)).status, 400);
  expect("acting as an account that does not exist", (await req("no-such-person-xyz", "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${ti.id}` }] })).status, 401);
  expect("an oversize body is refused", (await req(A, "POST", "Communication", JSON.stringify({ resourceType: "Communication", status: "completed", payload: [{ contentString: "x".repeat(2_100_000) }] }))).status, 413);
  expect("malformed JSON is refused", (await req(A, "POST", "Communication", "{not json")).status, 400);

  // form: scope
  console.log("## form: scope");
  const qr = { resourceType: "QuestionnaireResponse", questionnaire: `${furl2}|1`, status: "completed", item: [{ linkId: "summary", answer: [{ valueString: "from an agent" }] }] };
  expect("$validate with a form token", (await req(null, "POST", "QuestionnaireResponse/$validate", qr, bearer(tForm.token))).status, 200);
  r = await req(null, "POST", "QuestionnaireResponse", qr, bearer(tForm.token));
  expect("submit a response to its form", r.status, 201, r.json);
  const aqr = r.json;
  assert("the response's author is the token's owner", aqr.author?.reference === `Practitioner/${A}`);
  assert("the response carries agent-via → the Device", aqr.extension?.some((e: any) => e.url.endsWith("/agent-via") && e.valueReference?.reference === `Device/${tForm.device}` && e.valueReference.display === "Form agent"));
  prov = await provFor(`QuestionnaireResponse/${aqr.id}`);
  const pa = prov[0]?.agent ?? [];
  assert("Provenance: owner as author (auth method token), Device as performer on their behalf",
    pa[0]?.who?.reference === `Practitioner/${A}` && pa[0]?.extension?.[0]?.valueCoding?.code === "token"
    && pa[1]?.who?.reference === `Device/${tForm.device}` && pa[1]?.type?.coding?.[0]?.code === "performer" && pa[1]?.onBehalfOf?.reference === `Practitioner/${A}`, JSON.stringify(pa));
  if (others[0]) expect("a response to another form", (await req(null, "POST", "QuestionnaireResponse", { ...qr, questionnaire: others[0] }, bearer(tForm.token))).status, 403);
  expect("amend without If-Match (428)", (await req(null, "PUT", `QuestionnaireResponse/${aqr.id}`, { ...aqr, status: "amended" }, bearer(tForm.token))).status, 428);
  r = await req(null, "PUT", `QuestionnaireResponse/${aqr.id}`, { ...aqr, status: "amended" }, { ...bearer(tForm.token), "if-match": `W/"${aqr.meta.versionId}"` });
  expect("amend own response with If-Match", r.status, 200, r.json);
  expect("delete the response (not in a form scope)", (await req(null, "DELETE", `QuestionnaireResponse/${aqr.id}`, undefined, bearer(tForm.token))).status, 403);
  expect("form token used on an issue", (await req(null, "PUT", `Task/${ti.id}`, ti, { ...bearer(tForm.token), "if-match": `W/"${ti.meta.versionId}"` })).status, 403);

  // issue: scope
  console.log("## issue: scope");
  r = await req(null, "PUT", `Task/${ti.id}`, { ...ti, description: "edited by an agent" }, { ...bearer(tIssue.token), "if-match": `W/"${ti.meta.versionId}"` });
  expect("update its Task with If-Match", r.status, 200, r.json);
  const ti2 = r.json;
  assert("Task carries modified-by = owner and agent-via", ti2.extension.some((e: any) => e.url === EXT.modifiedBy && e.valueReference.reference === `Practitioner/${A}`) && ti2.extension.some((e: any) => e.url.endsWith("/agent-via")));
  expect("update another Task", (await req(null, "PUT", `Task/${otherTask.id}`, otherTask, { ...bearer(tIssue.token), "if-match": `W/"${otherTask.meta.versionId}"` })).status, 403);
  r = await req(null, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${ti.id}` }], payload: [{ contentString: "agent comment" }] }, bearer(tIssue.token));
  expect("comment on its Task", r.status, 201, r.json);
  const ac = r.json;
  assert("comment sender is the owner, with agent-via", ac.sender?.reference === `Practitioner/${A}` && ac.extension?.some((e: any) => e.url.endsWith("/agent-via")));
  expect("comment on another Task", (await req(null, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${otherTask.id}` }], payload: [{ contentString: "x" }] }, bearer(tIssue.token))).status, 403);
  r = await req(null, "POST", "", tx([
    { resource: { ...ti2, description: "allowed part" }, request: { method: "PUT", url: `Task/${ti.id}`, ifMatch: `W/"${ti2.meta.versionId}"` } },
    { resource: { ...otherTask, description: "smuggled" }, request: { method: "PUT", url: `Task/${otherTask.id}`, ifMatch: `W/"${otherTask.meta.versionId}"` } },
  ]), bearer(tIssue.token));
  expect("a transaction with one out-of-scope entry is refused as a whole", r.status, 403, r.json);
  assert("…and nothing in it was written", (await req(null, "GET", `Task/${ti.id}`)).json.meta.versionId === ti2.meta.versionId);
  r = await req(A, "PUT", `Task/${ti.id}`, ti2, { "if-match": `W/"${ti2.meta.versionId}"` });
  assert("a later write by the person (picked) clears agent-via", r.status === 200 && !r.json.extension.some((e: any) => e.url.endsWith("/agent-via")));
  prov = await provFor(`Task/${ti.id}`);
  assert("…and its Provenance says the account was picked (an unverified claim)", prov[0]?.agent?.[0]?.extension?.[0]?.valueCoding?.code === "picked" && prov[0].agent.length === 1);
  const ti3 = r.json;

  // space: scope
  console.log("## space: scope");
  r = await createIssue(null, { summary: "agent test issue" }, SIA_T, bearer(tSpace.token));
  expect("create an issue in its space (the proxy bumps the tracker's counter)", r.status, 201, r.json);
  const ts = r.json;
  expect("create an issue in another space", (await createIssue(null, { summary: "agent test issue", space: "cat44-pct" }, SIA_T, bearer(tSpace.token))).status, 403);
  {
    r = await transition(null, ts, "start", {}, bearer(tSpace.token));
    expect("a transition on an issue in its space", r.status, 200, r.json);
    const p = (await provFor(`Task/${ts.id}`))[0];
    assert("…its Provenance names the transition and the agent (via agent)", p?.activity?.coding?.[0]?.code === "start" && p?.agent?.some((a: any) => a.who?.reference?.startsWith("Device/")), JSON.stringify(p?.agent?.map((a: any) => a.who)));
    const pct = (await req(null, "GET", "Task?space=Group/cat44-pct&_count=1", undefined, { "cache-control": "no-cache" })).json.entry?.[0]?.resource;
    if (pct) expect("a transition on an issue in another space", (await transition(null, pct, "start", {}, bearer(tSpace.token))).status, 403);
  }
  expect("comment on an issue in its space", (await req(null, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${ti.id}` }], payload: [{ contentString: "space agent" }] }, bearer(tSpace.token))).status, 201);
  expect("comment on an issue elsewhere", (await req(null, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${otherTask.id}` }], payload: [{ contentString: "x" }] }, bearer(tSpace.token))).status, 403);
  {
    const page = pageComposition({ title: `Space agent page ${rnd2}`, space: "smart-imaging-2027-01-track", sections: markdownToSections("By an agent."), author: A });
    r = await req(null, "POST", "Composition", page, bearer(tSpace.token));
    expect("create a page in its space", r.status, 201, r.json);
    const sp = r.json;
    expect("create a page in another space", (await req(null, "POST", "Composition", { ...page, subject: { reference: "Group/cat44-pct" } }, bearer(tSpace.token))).status, 403);
    r = await req(null, "PUT", `Composition/${draftIdOf(sp.id)}`, draftComposition(sp, { title: sp.title, sections: markdownToSections("Edited by an agent.") }), bearer(tSpace.token));
    expect("start the page's draft (a PUT that creates needs no If-Match)", r.status, 201, r.json);
    expect("save the draft again without If-Match", (await req(null, "PUT", `Composition/${draftIdOf(sp.id)}`, r.json, bearer(tSpace.token))).status, 428);
    expect("publish it", (await req(null, "POST", `Composition/${sp.id}/$publish`, undefined, bearer(tSpace.token))).status, 200);
    expect("an issue token can't write pages", (await req(null, "POST", "Composition", page, bearer(tIssue.token))).status, 403);
    expect("delete the page with its draft", (await req(null, "POST", "", tx([{ request: { method: "DELETE", url: `Composition/${draftIdOf(sp.id)}` } }, { request: { method: "DELETE", url: `Composition/${sp.id}` } }]), bearer(tSpace.token))).status, 200);
  }
  expect("a saved filter is outside any space", (await req(null, "POST", "Basic", { resourceType: "Basic", code: { coding: [{ system: CS_KIND, code: "filter" }], text: "x" }, extension: [{ url: EXT.query, valueString: "x" }] }, bearer(tSpace.token))).status, 403);

  // account scope, writes count
  console.log("## account scope");
  r = await req(null, "POST", "Basic", { resourceType: "Basic", code: { coding: [{ system: CS_KIND, code: "filter" }], text: `agent filter ${rnd2}` }, extension: [{ url: EXT.query, valueString: "type = Bug" }] }, bearer(tAcct.token));
  expect("account token saves a filter", r.status, 201, r.json);
  const af = r.json;
  const list = await (await fetch(`${ORIGIN}/auth/agent-tokens`, { headers: { "x-stoke-acting-as": A } })).json();
  const row = list.tokens.find((t: any) => t.id === tIssue.id);
  assert("the token list counts writes per token (Provenance by its Device)", row?.writes === 2, JSON.stringify(row));
  assert("the token list never shows a hash or secret", !JSON.stringify(list).includes("secretHash") && !JSON.stringify(list).includes(secret));
  assert("…and shows last used", Boolean(row?.lastUsed));

  // Expiry and revocation
  console.log("## Expiry and revocation");
  if (UP) {
    const tExp = await mint("account", "Soon expired");
    const b = await (await fetch(`${UP}/Basic/${tExp.id}`)).json();
    const parts = b.extension[0].extension.map((p: any) => (p.url === "expires" ? { url: "expires", valueDateTime: "2020-01-01T00:00:00Z" } : p));
    await fetch(`${UP}/Basic/${tExp.id}`, { method: "PUT", headers: { "content-type": "application/fhir+json" }, body: JSON.stringify({ ...b, extension: [{ ...b.extension[0], extension: parts }] }) });
    expect("an expired token is refused", (await req(null, "POST", "Basic", { resourceType: "Basic" }, bearer(tExp.token))).status, 401);
  } else console.log("skip expired-token check (pass the FHIR server as the second argument)");
  const rv = await fetch(`${ORIGIN}/auth/agent-tokens/${tIssue.id}/revoke`, { method: "POST", headers: { "x-stoke-acting-as": B } });
  expect("someone else cannot revoke your token", rv.status, 404);
  const rv2 = await fetch(`${ORIGIN}/auth/agent-tokens/${tIssue.id}/revoke`, { method: "POST", headers: { "x-stoke-acting-as": A } });
  expect("revoke", rv2.status, 200);
  expect("a revoked token is refused at once (write)", (await req(null, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${ti.id}` }], payload: [{ contentString: "x" }] }, bearer(tIssue.token))).status, 401);
  expect("…and for reads", (await req(null, "GET", `Task/${ti.id}`, undefined, bearer(tIssue.token))).status, 401);
  assert("its Device is now inactive", (await req(null, "GET", `Device/${tIssue.device}`)).json.status === "inactive");
  const ra = await fetch(`${ORIGIN}/auth/agent-tokens/revoke-all`, { method: "POST", headers: { "x-stoke-acting-as": A } });
  expect("revoke all", ra.status, 200);
  expect("every token is dead after revoke all", (await req(null, "GET", `Task/${ti.id}`, undefined, bearer(tAcct.token))).status, 401);

  // Clean up (as A)
  console.log("## Clean up agent fixtures");
  expect("delete the agent's filter", (await req(A, "DELETE", `Basic/${af.id}`)).status, 200);
  expect("delete the agent's response", (await req(A, "DELETE", `QuestionnaireResponse/${aqr.id}`)).status, 200);
  expect("delete the form", (await req(A, "DELETE", `Questionnaire/${fid2}`)).status, 200);
  for (const t of [ti3, ts].filter(Boolean)) {
    const cs = (await req(null, "GET", `Communication?part-of=Task/${t.id}&_elements=id`)).json.entry ?? [];
    r = await req(A, "POST", "", tx([...cs.map((e: any) => ({ request: { method: "DELETE", url: `Communication/${e.resource.id}` } })), { request: { method: "DELETE", url: `Task/${t.id}` } }]));
    expect(`delete Task/${t.id} with its comments`, r.status, 200, r.json);
  }
}

// ======================================================================================
// ---- PATCH (JSON Patch with test, FHIRPath Patch) and restore (docs/realtime-design.md section 4) ----
// The proxy applies the patch to the version it read and runs every rule on the computed result.
{
  console.log("# PATCH and restore");
  const ORIGIN = FHIR.replace(/\/fhir\/?$/, "");
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const JP = { "content-type": "application/json-patch+json" };
  const jp = (as: string | null, path: string, ops: any[], h: Record<string, string> = {}) => req(as, "PATCH", path, ops, { ...JP, ...h });
  const fp = (as: string | null, path: string, ops: any[], h: Record<string, string> = {}) => req(as, "PATCH", path, fhirPathPatch(ops), h);
  const get = async (path: string) => (await req(null, "GET", path, undefined, { "cache-control": "no-cache" })).json;
  const LBL = (code: string) => ({ url: EXT.label, valueCoding: { system: `${NS}/CodeSystem/label`, code } });
  // HAPI caches identical searches for a minute; these must see the latest Provenance.
  const provFor = async (ref: string) => (await req(null, "GET", `Provenance?target=${ref}&_sort=-_lastUpdated`, undefined, { "cache-control": "no-cache" })).json.entry?.map((e: any) => e.resource) ?? [];
  r = await createIssue(A, { summary: "patch test issue", points: 1 });
  expect("fixture: an issue", r.status, 201, r.json);
  const tp = r.json;
  r = await createIssue(A, { summary: "patch test issue 2" });
  expect("fixture: a second Task", r.status, 201, r.json);
  const tq = r.json;

  console.log("## JSON Patch");
  r = await jp(B, `Task/${tp.id}`, [{ op: "test", path: "/priority", value: "routine" }, { op: "replace", path: "/priority", value: "stat" }, { op: "add", path: "/extension/-", value: { url: EXT.modifiedBy, valueReference: { reference: `Practitioner/${A}` } } }]);
  expect("JSON Patch with a passing test", r.status, 200, r.json);
  assert("answers with the new version and its ETag", r.json?.priority === "stat" && r.json?.meta?.versionId === "2" && r.etag === 'W/"2"', `${r.etag}`);
  assert("modified-by is stamped with the actor, whatever the patch said", r.json?.extension?.filter((e: any) => e.url === EXT.modifiedBy).map((e: any) => e.valueReference.reference).join() === `Practitioner/${B}`);
  let prov = await provFor(`Task/${tp.id}`);
  const pe = prov[0]?.extension?.find((e: any) => e.url === EXT.patch);
  assert("its Provenance records the patch (format and document)", prov[0]?.target?.[0]?.reference === `Task/${tp.id}/_history/2` && pe?.extension?.[0]?.valueCode === "json-patch" && JSON.parse(pe.extension[1].valueString)[0].op === "test");
  r = await jp(A, `Task/${tp.id}`, [{ op: "test", path: "/priority", value: "routine" }, { op: "replace", path: "/priority", value: "asap" }]);
  expect("a failing test is a conflict", r.status, 409, r.json);
  assert("…naming the path", r.json?.issue?.[0]?.expression?.[0] === "/priority" && /priority/.test(r.json?.issue?.[0]?.diagnostics), JSON.stringify(r.json?.issue?.[0]));
  assert("…and nothing was written", (await get(`Task/${tp.id}`)).meta.versionId === "2");
  expect("If-Match on the current version", (await jp(A, `Task/${tp.id}`, [{ op: "replace", path: "/description", value: "patched" }], { "if-match": 'W/"2"' })).status, 200);
  expect("a stale If-Match is a conflict", (await jp(A, `Task/${tp.id}`, [{ op: "replace", path: "/description", value: "stale" }], { "if-match": 'W/"2"' })).status, 409);
  expect("a path that doesn't exist", (await jp(A, `Task/${tp.id}`, [{ op: "replace", path: "/restriction/period/end", value: "2027-01-01" }])).status, 422);
  expect("an unknown op", (await jp(A, `Task/${tp.id}`, [{ op: "frobnicate", path: "/priority" }])).status, 400);
  expect("a patch that changes the id", (await jp(A, `Task/${tp.id}`, [{ op: "replace", path: "/id", value: "sia-1" }])).status, 422);
  expect("a patch that changes the resourceType", (await jp(A, `Task/${tp.id}`, [{ op: "replace", path: "/resourceType", value: "Basic" }])).status, 422);
  expect("a whole resource as the PATCH body", (await req(A, "PATCH", `Task/${tp.id}`, tp)).status, 415);
  expect("without an account", (await jp(null, `Task/${tp.id}`, [{ op: "replace", path: "/priority", value: "routine" }])).status, 401);
  expect("PATCH a resource that doesn't exist", (await jp(A, "Task/no-such-task-xyz", [{ op: "replace", path: "/priority", value: "routine" }])).status, 404);
  expect("conditional PATCH", (await jp(A, `Task?identifier=${SYS_ISSUE_KEY}|${keyOfTask(tp)}`, [{ op: "replace", path: "/priority", value: "routine" }])).status, 403);
  expect("PATCH without an id (bulk)", (await jp(A, "Task", [{ op: "replace", path: "/priority", value: "routine" }])).status, 403);
  expect("PATCH an operation", (await jp(A, `Task/${tp.id}/$meta-add`, [])).status, 403);

  console.log("## FHIRPath Patch");
  r = await fp(A, `Task/${tp.id}`, [
    fpOp("add", "Task", { name: "extension", parts: extensionParts(LBL("fp-one")) }),
    fpOp("add", "Task", { name: "extension", parts: extensionParts(LBL("fp-two")) }),
    fpOp("replace", `Task.extension.where(url = '${EXT.points}').value`, { value: ["Decimal", 5.5] }),
  ]);
  expect("FHIRPath Patch: add labels, replace a where()-filtered value", r.status, 200, r.json);
  assert("…applied", r.json?.extension?.filter((e: any) => e.url === EXT.label).length === 2 && r.json.extension.find((e: any) => e.url === EXT.points)?.valueDecimal === 5.5);
  r = await fp(A, `Task/${tp.id}`, [fpOp("delete", `Task.extension.where(url = '${EXT.label}' and valueCoding.code = 'fp-one')`)]);
  expect("FHIRPath Patch: delete one label by value", r.status, 200, r.json);
  assert("…only that label is gone", r.json?.extension?.filter((e: any) => e.url === EXT.label).map((e: any) => e.valueCoding.code).join() === "fp-two");
  prov = await provFor(`Task/${tp.id}`);
  assert("its Provenance records a fhirpath-patch", prov[0]?.extension?.find((e: any) => e.url === EXT.patch)?.extension?.[0]?.valueCode === "fhirpath-patch");
  expect("unsupported FHIRPath", (await fp(A, `Task/${tp.id}`, [fpOp("delete", "Task.extension.select(url)")])).status, 422);
  expect("a malformed Parameters", (await req(A, "PATCH", `Task/${tp.id}`, { resourceType: "Parameters", parameter: [{ name: "nope" }] })).status, 400);

  console.log("## Races: concurrent patches to different fields all apply");
  const codes = ["r1", "r2", "r3", "r4", "r5", "r6"];
  const results = await Promise.all(codes.map((c) => fp(c.endsWith("1") ? A : B, `Task/${tp.id}`, [fpOp("add", "Task", { name: "extension", parts: extensionParts(LBL(c)) })])));
  assert("6 concurrent label adds all succeed (re-read and re-applied on a race)", results.every((x) => x.status === 200), results.map((x) => x.status).join());
  const after = await get(`Task/${tp.id}`);
  assert("…and every label is there", codes.every((c) => after.extension.some((e: any) => e.url === EXT.label && e.valueCoding.code === c)));
  const [pa, pb] = await Promise.all([
    jp(A, `Task/${tp.id}`, [{ op: "test", path: "/priority", value: "stat" }, { op: "replace", path: "/priority", value: "routine" }]),
    jp(B, `Task/${tp.id}`, [{ op: "test", path: "/description", value: "patched" }, { op: "replace", path: "/description", value: "both applied" }]),
  ]);
  assert("two people patching different fields at once both apply", pa.status === 200 && pb.status === 200, `${pa.status} ${pb.status}`);
  const both = await get(`Task/${tp.id}`);
  assert("…with both changes in the result", both.priority === "routine" && both.description === "both applied");

  console.log("## Transactions with PATCH entries");
  const bin = (ops: any[]) => ({ resourceType: "Binary", contentType: "application/json-patch+json", data: Buffer.from(JSON.stringify(ops)).toString("base64") });
  r = await req(A, "POST", "", tx([
    { fullUrl: `Task/${tp.id}`, resource: bin([{ op: "test", path: "/priority", value: "routine" }, { op: "replace", path: "/priority", value: "asap" }]), request: { method: "PATCH", url: `Task/${tp.id}` } },
    { resource: fhirPathPatch([fpOp("replace", "Task.priority", { value: ["Code", "stat"] })]), request: { method: "PATCH", url: `Task/${tq.id}` } },
  ]));
  expect("a transaction of JSON Patch (Binary) and FHIRPath Patch entries", r.status, 200, r.json);
  assert("…both applied", (await get(`Task/${tp.id}`)).priority === "asap" && (await get(`Task/${tq.id}`)).priority === "stat");
  const v0 = (await get(`Task/${tp.id}`)).meta.versionId;
  r = await req(A, "POST", "", tx([
    { resource: fhirPathPatch([fpOp("replace", "Task.description", { value: ["String", "should not stick"] })]), request: { method: "PATCH", url: `Task/${tq.id}` } },
    { resource: bin([{ op: "test", path: "/priority", value: "stat" }]), request: { method: "PATCH", url: `Task/${tp.id}` } },
  ]));
  expect("a transaction where one entry's test fails", r.status, 409, r.json);
  assert("…writes nothing", (await get(`Task/${tp.id}`)).meta.versionId === v0 && (await get(`Task/${tq.id}`)).description === "patch test issue 2");
  expect("conditional PATCH inside a transaction", (await req(A, "POST", "", tx([{ resource: bin([]), request: { method: "PATCH", url: `Task?identifier=${SYS_ISSUE_KEY}|${keyOfTask(tp)}` } }]))).status, 403);

  console.log("## Rules run on the computed result");
  r = await req(A, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${tp.id}` }], payload: [{ contentString: "A's comment" }] });
  expect("fixture: A's comment", r.status, 201, r.json);
  const cA = r.json;
  expect("the author patches their comment", (await jp(A, `Communication/${cA.id}`, [{ op: "replace", path: "/payload/0/contentString", value: "A, edited by patch" }])).status, 200);
  expect("someone else patches the comment's text", (await jp(B, `Communication/${cA.id}`, [{ op: "replace", path: "/payload/0/contentString", value: "B was here" }])).status, 403);
  expect("someone else patches the comment's sender to themselves", (await jp(B, `Communication/${cA.id}`, [{ op: "replace", path: "/sender", value: { reference: `Practitioner/${B}` } }])).status, 403);
  r = await jp(A, `Communication/${cA.id}`, [{ op: "replace", path: "/sender", value: { reference: `Practitioner/${B}` } }, { op: "replace", path: "/sent", value: "2001-01-01T00:00:00Z" }]);
  assert("the author can't re-attribute or backdate it either (sender and sent are stamped)", r.status === 200 && r.json.sender.reference === `Practitioner/${A}` && r.json.sent === cA.sent, `${r.status} ${r.json?.sender?.reference} ${r.json?.sent}`);
  const gp = await get("Group/smart-imaging-2027-01-track");
  expect("patch a space's name", (await fp(B, "Group/smart-imaging-2027-01-track", [fpOp("replace", "Group.name", { value: ["String", "pwned"] })])).status, 403);
  expect("patch a tracker's counter up by 2", (await fp(B, `Basic/${SIA_T.id}`, [fpOp("replace", `Basic.extension.where(url = '${EXT.trackerCounter}').value`, { value: ["Integer", (await trackerOfKey("SIA")).counter + 2] })])).status, 403);
  expect("patch a space's colour", (await fp(B, "Group/smart-imaging-2027-01-track", [fpOp("replace", `Group.extension.where(url = '${EXT.projectColor}').value`, { value: ["String", gp.extension.find((e: any) => e.url === EXT.projectColor)?.valueString === "#000000" ? "#111111" : "#000000"] })])).status, 403);
  expect("patch a space's member to a non-Practitioner", (await fp(B, "Group/smart-imaging-2027-01-track", [fpOp("add", "Group", { name: "member", parts: [{ name: "entity", valueReference: { reference: "Task/sia-1" } }] })])).status, 403);
  r = await fp(B, "Group/smart-imaging-2027-01-track", [fpOp("add", "Group", { name: "member", parts: [{ name: "entity", valueReference: { reference: "Practitioner/u-importer" } }] })]);
  expect("patch a space: add a member (allowed)", r.status, 200, r.json);
  if (r.status === 200) expect("…and remove it again", (await fp(B, "Group/smart-imaging-2027-01-track", [fpOp("delete", "Group.member.where(entity.reference = 'Practitioner/u-importer')")])).status, 200);
  r = await req(A, "POST", "Basic", { resourceType: "Basic", code: { coding: [{ system: CS_KIND, code: "filter" }], text: "patch test filter" }, extension: [{ url: EXT.query, valueString: "tracker = SIA" }] });
  const fl = r.json;
  expect("someone else patches your filter", (await jp(B, `Basic/${fl.id}`, [{ op: "replace", path: "/code/text", value: "mine now" }])).status, 403);
  expect("…or its author", (await jp(B, `Basic/${fl.id}`, [{ op: "replace", path: "/author", value: { reference: `Practitioner/${B}` } }])).status, 403);
  expect("patch a filter into an agent token", (await jp(A, `Basic/${fl.id}`, [{ op: "replace", path: "/code/coding/0/code", value: "agent-token" }])).status, 403);
  expect("PATCH a Provenance", (await jp(A, `Provenance/${prov[0].id}`, [{ op: "replace", path: "/recorded", value: "2001-01-01T00:00:00Z" }])).status, 403);
  expect("PATCH a Practitioner", (await jp(A, `Practitioner/${B}`, [{ op: "replace", path: "/name/0/text", value: "pwned" }])).status, 403);
  expect("PATCH a Subscription", (await jp(A, "Subscription/x", [{ op: "replace", path: "/status", value: "off" }])).status, 403);

  console.log("## Token scope applies to patches");
  const tok = async (scope: string, label: string) => {
    const x = await fetch(`${ORIGIN}/auth/agent-tokens`, { method: "POST", headers: { "content-type": "application/json", "x-stoke-acting-as": A }, body: JSON.stringify({ scope, label }) });
    return x.json();
  };
  const tI = await tok(`issue:${tp.id}`, "Patch issue agent");
  const tS = await tok("space:smart-imaging-2027-01-track", "Patch space agent");
  const tF = await tok(`form:${NS}/Questionnaire/none`, "Patch form agent").catch(() => null);
  const cur0 = await get(`Task/${tp.id}`);
  r = await jp(null, `Task/${tp.id}`, [{ op: "test", path: "/priority", value: cur0.priority }, { op: "replace", path: "/priority", value: "stat" }], bearer(tI.token));
  expect("issue token patches its issue (no If-Match needed: the proxy guards the version)", r.status, 200, r.json);
  assert("…stamped via agent", r.json?.extension?.some((e: any) => e.url.endsWith("/agent-via") && e.valueReference?.reference === `Device/${tI.device}`));
  prov = await provFor(`Task/${tp.id}`);
  assert("…and its Provenance names the agent's Device as performer", prov[0]?.agent?.[1]?.who?.reference === `Device/${tI.device}`);
  const otherSia = (await req(null, "GET", `Task?space=Group/smart-imaging-2027-01-track&_count=2&_elements=id`)).json.entry.map((e: any) => e.resource.id).find((id: string) => id !== tp.id);
  expect("issue token patches another issue", (await jp(null, `Task/${otherSia}`, [{ op: "replace", path: "/priority", value: "stat" }], bearer(tI.token))).status, 403);
  expect("space token patches an issue in its space", (await jp(null, `Task/${tp.id}`, [{ op: "replace", path: "/priority", value: "routine" }], bearer(tS.token))).status, 200);
  {
    const t = await get(`Task/${tp.id}`);
    const ix = t.extension.findIndex((e: any) => e.url === EXT.issueSpace);
    expect("space token patches an issue out of its space (judged on the result)", (await jp(null, `Task/${tp.id}`, [{ op: "replace", path: `/extension/${ix}/valueReference/reference`, value: "Group/cat44-pct" }], bearer(tS.token))).status, 403);
  }
  const pct = (await req(null, "GET", "Task?space=Group/cat44-pct&_count=1&_elements=id")).json.entry[0].resource.id;
  expect("space token patches an issue in another space", (await jp(null, `Task/${pct}`, [{ op: "replace", path: "/priority", value: "stat" }], bearer(tS.token))).status, 403);
  if (tF?.token) expect("form token patches an issue", (await jp(null, `Task/${tp.id}`, [{ op: "replace", path: "/priority", value: "stat" }], bearer(tF.token))).status, 403);

  console.log("## Restore a version");
  const rs = (as: string | null, path: string, v: string, h: Record<string, string> = {}) => req(as, "PUT", path, undefined, { "x-stoke-restore-from": v, ...h });
  r = await rs(A, `Task/${tp.id}`, "1");
  expect("restore version 1 of the issue", r.status, 200, r.json);
  assert("…the content is version 1's, as a new version", r.json?.description === "patch test issue" && r.json?.priority === "routine" && Number(r.json?.meta?.versionId) > 1 && !r.json.extension.some((e: any) => e.url === EXT.label));
  assert("…stamped with the actor, not version 1's editor", r.json?.extension?.find((e: any) => e.url === EXT.modifiedBy)?.valueReference?.reference === `Practitioner/${A}` && !r.json.extension.some((e: any) => e.url.endsWith("/agent-via")));
  prov = await provFor(`Task/${tp.id}`);
  assert("…and its Provenance says what it restores", prov[0]?.extension?.find((e: any) => e.url === EXT.restoredFrom)?.valueUri === `Task/${tp.id}/_history/1` && prov[0]?.entity?.[0]?.role === "source");
  expect("restore a version that doesn't exist", (await rs(A, `Task/${tp.id}`, "999")).status, 404);
  expect("restore with a stale If-Match", (await rs(A, `Task/${tp.id}`, "1", { "if-match": 'W/"1"' })).status, 409);
  expect("restore someone else's comment", (await rs(B, `Communication/${cA.id}`, "1")).status, 403);
  expect("the author restores their comment", (await rs(A, `Communication/${cA.id}`, "1")).status, 200);
  expect("restore an old version of a space (rules forbid)", (await rs(B, "Group/smart-imaging-2027-01-track", "1")).status, 403);
  expect("restore header on a POST", (await req(A, "POST", "Task", { resourceType: "Task" }, { "x-stoke-restore-from": "1" })).status, 400);

  console.log("## Clean up PATCH fixtures");
  for (const t of [tI, tS, tF].filter((x) => x?.id)) await fetch(`${ORIGIN}/auth/agent-tokens/${t.id}/revoke`, { method: "POST", headers: { "x-stoke-acting-as": A } });
  expect("delete the filter", (await req(A, "DELETE", `Basic/${fl.id}`)).status, 200);
  r = await req(A, "POST", "", tx([{ request: { method: "DELETE", url: `Communication/${cA.id}` } }, { request: { method: "DELETE", url: `Task/${tp.id}` } }, { request: { method: "DELETE", url: `Task/${tq.id}` } }]));
  expect("delete the issue and its comment", r.status, 200, r.json);
}
// ======================================================================================

// ======================================================================================
// ---- stored Subscriptions and the $stream channel (src/live/server, docs/realtime-design.md) ----
// Kept as one block so it merges cleanly with other additions. rest-hook checks need the app
// server outside production (plain http to a loopback receiver is allowed only then).
{
  console.log("# Subscriptions");
  const ORIGIN = FHIR.replace(/\/fhir\/?$/, "");
  const BPX = "http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition";
  const TOPIC = (c: string) => `${NS}/SubscriptionTopic/${c}`;
  const OWNER = `${NS}/StructureDefinition/subscription-owner`;
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const sub = (topic: string, filters: string[], channel: any = "sse", extra: any = {}) => ({
    resourceType: "Subscription", status: "requested", reason: "test-proxy", criteria: TOPIC(topic),
    ...(filters.length ? { _criteria: { extension: filters.map((f) => ({ url: `${BPX}/backport-filter-criteria`, valueString: f })) } } : {}),
    channel: channel === "sse"
      ? { type: "rest-hook", _type: { extension: [{ url: `${BPX}/backport-channel-type`, valueCoding: { system: `${NS}/CodeSystem/subscription-channel-type`, code: "sse" } }] } }
      : { type: "rest-hook", endpoint: channel, payload: "application/fhir+json" },
    ...extra,
  });
  const made: { id: string; as: string | null; headers?: Record<string, string> }[] = [];
  const create = async (as: string | null, body: any, headers: Record<string, string> = {}) => {
    const x = await req(as, "POST", "Subscription", body, headers);
    if (x.status === 201) made.push({ id: x.json.id, as, headers });
    return x;
  };

  // Create, own, change, delete
  r = await create(A, sub("space-activity", ["space=SIA"]));
  expect("create an sse Subscription", r.status, 201, r.json);
  const s1 = r.json;
  assert("the owner is stamped (subscription-owner = the actor)", s1.extension?.find((e: any) => e.url === OWNER)?.valueReference?.reference === `Practitioner/${A}`);
  assert("it is active, with the backport profile, filter as Type?name=value and endpoint = $stream",
    s1.status === "active" && s1.meta?.profile?.[0]?.endsWith("/backport-subscription") && s1._criteria?.extension?.[0]?.valueString === "Task?space=SIA" && /\/fhir\/\$stream$/.test(s1.channel?.endpoint ?? ""), JSON.stringify([s1.status, s1._criteria, s1.channel?.endpoint]));
  const listed = (await req(null, "GET", "Subscription?status=active&_elements=id&_count=200", undefined, { "cache-control": "no-cache" })).json;
  assert("GET Subscription?status=active lists it", (listed.entry || []).some((e: any) => e.resource.id === s1.id));
  r = await req(A, "PUT", `Subscription/${s1.id}`, { ...sub("space-activity", ["space=PCT"]), id: s1.id });
  expect("its owner changes its filters", r.status, 200, r.json);
  assert("…and the change is stored", r.json._criteria?.extension?.[0]?.valueString === "Task?space=PCT");
  expect("someone else cannot change it", (await req(B, "PUT", `Subscription/${s1.id}`, { ...sub("space-activity", ["space=SIA"]), id: s1.id })).status, 403);
  expect("someone else cannot delete it", (await req(B, "DELETE", `Subscription/${s1.id}`)).status, 403);
  expect("someone else cannot ask its $status", (await req(B, "GET", `Subscription/${s1.id}/$status`)).status, 403);
  r = await req(A, "GET", `Subscription/${s1.id}/$status`);
  expect("its owner asks $status", r.status, 200, r.json);
  assert("$status is a searchset with a SubscriptionStatus Parameters", r.json.type === "searchset" && r.json.entry?.[0]?.resource?.parameter?.some((p: any) => p.name === "type" && p.valueCode === "query-status"));
  const st = await fetch(`${FHIR}/$stream?subscription=${s1.id}`, { headers: { "x-stoke-acting-as": B } });
  expect("someone else cannot stream it", st.status, 403);
  await st.body?.cancel().catch(() => {});

  // The stream
  const ac = new AbortController();
  const sr = await fetch(`${FHIR}/$stream?subscription=${s1.id}`, { headers: { "x-stoke-acting-as": A }, signal: ac.signal });
  expect("its owner streams it", sr.status, 200);
  let text = "";
  const rd = sr.body!.pipeThrough(new TextDecoderStream()).getReader();
  for (let i = 0; i < 5 && !text.includes("handshake"); i++) text += (await rd.read()).value ?? "";
  ac.abort();
  assert("the stream starts with a fhir-notification handshake", /event: fhir-notification/.test(text) && text.includes('"handshake"'), text.slice(0, 120));
  expect("a token in the $stream URL is refused", (await fetch(`${FHIR}/$stream?subscription=${s1.id}&access_token=jft_x`)).status, 400);
  r = await req(A, "POST", `Subscription/${s1.id}/$binding-token`);
  expect("its owner gets a binding token for EventSource", r.status, 200, r.json);
  const bt = r.json.parameter?.find((p: any) => p.name === "token")?.valueString;
  const b1 = await fetch(`${FHIR}/$stream?subscription=${s1.id}&binding-token=${bt}`);
  expect("the binding token opens the stream without headers", b1.status, 200);
  await b1.body?.cancel().catch(() => {});
  const b2 = await fetch(`${FHIR}/$stream?subscription=${s1.id}&binding-token=${bt}`);
  expect("…once", b2.status, 401);
  await b2.body?.cancel().catch(() => {});

  // Refused shapes
  r = await req(A, "POST", "Subscription", { ...sub("space-activity", []), extension: [{ url: OWNER, valueReference: { reference: `Practitioner/${B}` } }] });
  expect("a forged owner is refused", r.status, 403, r.json);
  r = await req(A, "POST", "Subscription", { ...sub("space-activity", []), extension: [{ url: `${NS}/StructureDefinition/subscription-token`, valueReference: { reference: "Basic/at-x" } }] });
  expect("a forged token stamp is refused", r.status, 403, r.json);
  expect("an unknown topic", (await req(A, "POST", "Subscription", { ...sub("space-activity", []), criteria: "Task?status=ready" })).status, 422);
  expect("a filter the topic does not offer", (await req(A, "POST", "Subscription", sub("issue-changed", ["Task?color=red"]))).status, 422);
  expect("object-activity without a focus", (await req(A, "POST", "Subscription", sub("object-activity", []))).status, 422);
  expect("a conditional delete", (await req(A, "DELETE", "Subscription?status=active")).status, 403);
  expect("a conditional update", (await req(A, "PUT", "Subscription?criteria=x", sub("space-activity", []))).status, 403);
  expect("a Subscription inside a transaction", (await req(A, "POST", "", tx([{ resource: sub("space-activity", []), request: { method: "POST", url: "Subscription" } }]))).status, 403);
  expect("a Subscription not made through the proxy can't be changed here (or doesn't exist)", (await req(A, "DELETE", "Subscription/no-such-sub-xyz")).status, 404);
  expect("rest-hook to plain http on a public host", (await req(A, "POST", "Subscription", sub("issue-changed", ["space=SIA"], "http://example.org/hook"))).status, 422);
  expect("rest-hook whose handshake fails", (await req(A, "POST", "Subscription", sub("issue-changed", ["space=SIA"], "http://127.0.0.1:9/hook"))).status, 422);

  // Anonymous visitors
  console.log("## Subscriptions without an account");
  r = await create(null, sub("object-activity", ["focus=Group/smart-imaging-2027-01-track"]));
  expect("anonymous sse Subscription", r.status, 201, r.json);
  const an = r.json;
  assert("…owned by Anonymous, ending within 15 minutes", an.extension?.find((e: any) => e.url === OWNER)?.valueReference?.display === "Anonymous" && Date.parse(an.end) - Date.now() <= 15 * 60_000 + 5000, an.end);
  expect("anonymous rest-hook", (await req(null, "POST", "Subscription", sub("issue-changed", ["space=SIA"], "https://example.org/hook"))).status, 401);
  expect("anonymous doc-update (needs write access)", (await req(null, "POST", "Subscription", sub("doc-update", ["doc=Task/x#description"]))).status, 401);
  expect("an account cannot delete an anonymous visitor's Subscription", (await req(A, "DELETE", `Subscription/${an.id}`)).status, 403);
  let capped = 0;
  // The app under test must run with the same ANON_SUBSCRIPTIONS_PER_ADDRESS as this script (default 1,500).
  for (let i = 0; i < MAX_ANON + 1 && !capped; i++) { const x = await create(null, sub("space-activity", ["space=SIA"])); if (x.status === 429) capped = i + 2; else if (x.status !== 201) break; }
  assert(`anonymous Subscriptions are capped per client address (${MAX_ANON})`, capped > 0 && capped <= MAX_ANON + 1, `capped at ${capped}`);
  expect("the anonymous visitor deletes its own", (await req(null, "DELETE", `Subscription/${an.id}`)).status, 200);
  made.splice(made.findIndex((m) => m.id === an.id), 1);

  // Per-account cap
  let ownCap = 0;
  for (let i = 0; i < 45 && !ownCap; i++) { const x = await create(B, sub("space-activity", ["space=SIA"])); if (x.status === 429) ownCap = i + 1; else if (x.status !== 201) { console.log(x.json); break; } }
  assert("Subscriptions per account are capped (40)", ownCap > 0 && ownCap <= 41, `the ${ownCap}th was refused`);

  // Token scopes
  console.log("## Subscriptions with agent tokens");
  const mint = async (scope: string) => (await (await fetch(`${ORIGIN}/auth/agent-tokens`, { method: "POST", headers: { "content-type": "application/json", "x-stoke-acting-as": A }, body: JSON.stringify({ scope, label: "Subscription test", expiresInDays: 1 }) })).json());
  const siaTask = (await req(null, "GET", "Task?space=Group/smart-imaging-2027-01-track&_count=1&_elements=id")).json.entry[0].resource;
  const pctTask = (await req(null, "GET", "Task?space=Group/cat44-pct&_count=1&_elements=id")).json.entry[0].resource;
  const anyForm = (await req(null, "GET", "Questionnaire?status=active&_count=2&_elements=url")).json.entry.map((e: any) => e.resource.url);
  const tI = await mint(`issue:${siaTask.id}`), tS = await mint("space:smart-imaging-2027-01-track"), tF = await mint(`form:${anyForm[0]}`);
  r = await create(null, sub("object-activity", [`focus=Task/${siaTask.id}`]), bearer(tI.token));
  expect("issue token: object-activity on its Task", r.status, 201, r.json);
  assert("…stamped with the token and its owner", r.json.extension?.some((e: any) => e.url.endsWith("/subscription-token") && e.valueReference.reference === `Basic/${tI.id}`) && r.json.extension?.some((e: any) => e.url === OWNER && e.valueReference.reference === `Practitioner/${A}`));
  const tokSub = r.json;
  expect("issue token: another Task", (await req(null, "POST", "Subscription", sub("object-activity", [`focus=Task/${pctTask.id}`]), bearer(tI.token))).status, 403);
  expect("issue token: issue-changed for a whole space", (await req(null, "POST", "Subscription", sub("issue-changed", ["space=SIA"]), bearer(tI.token))).status, 403);
  expect("space token: its space", (await create(null, sub("issue-changed", ["space=SIA"]), bearer(tS.token))).status, 201);
  expect("space token: comments on an issue in its space", (await create(null, sub("comment-posted", [`focus=Task/${siaTask.id}`]), bearer(tS.token))).status, 201);
  expect("space token: another space", (await req(null, "POST", "Subscription", sub("issue-changed", ["space=PCT"]), bearer(tS.token))).status, 403);
  expect("space token: the whole site", (await req(null, "POST", "Subscription", sub("site-activity", []), bearer(tS.token))).status, 403);
  expect("form token: responses to its form", (await create(null, sub("form-response-submitted", [`form=${anyForm[0]}`]), bearer(tF.token))).status, 201);
  if (anyForm[1]) expect("form token: another form", (await req(null, "POST", "Subscription", sub("form-response-submitted", [`form=${anyForm[1]}`]), bearer(tF.token))).status, 403);
  await fetch(`${ORIGIN}/auth/agent-tokens/${tI.id}/revoke`, { method: "POST", headers: { "x-stoke-acting-as": A } });
  const rs = await fetch(`${FHIR}/$stream?subscription=${tokSub.id}`, { headers: bearer(tI.token) });
  expect("a revoked token cannot stream", rs.status, 401);
  await rs.body?.cancel().catch(() => {});

  // rest-hook delivery to a local receiver
  console.log("## rest-hook");
  const got: any[] = [];
  const secrets: string[] = [];
  const hook = Bun.serve({ port: 0, async fetch(q) { secrets.push(q.headers.get("x-secret") ?? ""); got.push(await q.json()); return new Response(null, { status: 200 }); } });
  const hookSub = sub("issue-changed", ["space=SIA"], `http://127.0.0.1:${hook.port}/hook`);
  hookSub.channel.header = ["X-Secret: s3cr3t-value"];
  r = await create(A, hookSub);
  expect("rest-hook Subscription (handshake answered)", r.status, 201, r.json);
  const rh = r.json;
  assert("channel.header is stored encrypted (Subscriptions are readable by anyone)", !JSON.stringify((await req(null, "GET", `Subscription/${r.json.id}`)).json).includes("s3cr3t-value"));
  assert("…and sent in clear to the endpoint", secrets[0] === "s3cr3t-value");
  assert("the receiver got the handshake first", got[0]?.entry?.[0]?.resource?.parameter?.some((p: any) => p.name === "type" && p.valueCode === "handshake"));
  // The sealed value is public; copied into another Subscription the server would unseal it for the copier.
  const sealed = (await req(null, "GET", `Subscription/${rh.id}`)).json.channel.header[0];
  const stolen: string[] = [];
  const thief = Bun.serve({ port: 0, fetch(q) { stolen.push(q.headers.get("x-secret") ?? ""); return new Response(null, { status: 200 }); } });
  const copy = sub("issue-changed", ["space=SIA"], `http://127.0.0.1:${thief.port}/steal`);
  copy.channel.header = [sealed];
  expect("a sealed header copied into someone else's Subscription is refused", (await create(B, copy)).status, 422);
  expect("…and into its owner's Subscription to another endpoint", (await req(A, "PUT", `Subscription/${rh.id}`, { ...copy, id: rh.id })).status, 422);
  assert("…and was never sent anywhere", !stolen.includes("s3cr3t-value"), JSON.stringify(stolen));
  thief.stop(true);
  const keep = { ...hookSub, id: rh.id, reason: "renamed" };
  keep.channel = { ...hookSub.channel, header: [sealed] };
  expect("its owner keeps the sealed header on the same endpoint", (await req(A, "PUT", `Subscription/${rh.id}`, keep)).status, 200);
  const tk = (await req(null, "GET", `Task/${siaTask.id}`)).json;
  r = await req(A, "PUT", `Task/${tk.id}`, tk, { "if-match": `W/"${tk.meta.versionId}"` });
  for (let i = 0; i < 50 && got.length < 2; i++) await new Promise((res) => setTimeout(res, 100));
  const note = got.find((b) => b.entry?.[0]?.resource?.parameter?.some((p: any) => p.name === "type" && p.valueCode === "event-notification"));
  assert("an issue change in SIA is POSTed as an event-notification Bundle", Boolean(note) && note.type === "history" && note.entry[1]?.fullUrl?.endsWith(`/Task/${tk.id}`), JSON.stringify(note?.entry?.[1]));
  r = await req(A, "GET", `Subscription/${rh.id}/$events`);
  assert("$events returns it too", r.status === 200 && r.json.type === "history" && r.json.entry?.some((e: any) => e.fullUrl?.endsWith(`/Task/${tk.id}`)));
  hook.stop(true);

  // Clean up
  console.log("## Clean up Subscriptions");
  await fetch(`${ORIGIN}/auth/agent-tokens/revoke-all`, { method: "POST", headers: { "x-stoke-acting-as": A } });
  let cleaned = 0;
  for (const m of made) {
    const owner = m.as ?? (m.headers?.authorization ? A : null);
    const x = await req(owner, "DELETE", `Subscription/${m.id}`);
    if (x.status === 200) cleaned++;
  }
  assert("every test Subscription deleted by its owner", cleaned === made.length, `${cleaned}/${made.length}`);
}

// ======================================================================================
{
  console.log("# Presence ($process-message)");
  const ORIGIN = FHIR.replace(/\/fhir\/?$/, "");
  const BPX = "http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition";
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const pm = (as: string | null, body: any, headers: Record<string, string> = {}) => req(as, "POST", "$process-message", body, headers);
  const msg = (subject: string, x: any = {}) => presenceBundle({ subject, session: "test-proxy-session", state: "viewing", ...x });
  const siaTask = (await req(null, "GET", "Task?space=Group/smart-imaging-2027-01-track&_count=1&_elements=id")).json.entry[0].resource;
  const pctTask = (await req(null, "GET", "Task?space=Group/cat44-pct&_count=1&_elements=id")).json.entry[0].resource;
  // What changed in HAPI since the start, by type (Subscriptions excluded: tabs and the sweeper
  // change those). HAPI caches type-level _history counts, so this searches _lastUpdated instead.
  const TYPES = ["Task", "Communication", "Basic", "Group", "Questionnaire", "QuestionnaireResponse", "Practitioner", "Device", "Provenance", "MessageHeader", "Bundle"];
  await new Promise((res) => setTimeout(res, 1100)); // writes of the sections above are older than `since`
  const since = new Date().toISOString();
  const changedSince = async () => Object.fromEntries(await Promise.all(TYPES.map(async (t) => [t, (await req(null, "GET", `${t}?_lastUpdated=gt${encodeURIComponent(since)}&_summary=count`, undefined, { "cache-control": "no-cache" })).json?.total])));

  // A presence stream (anonymous visitors may watch), to see what others receive.
  const ps = await req(null, "POST", "Subscription", { resourceType: "Subscription", status: "requested", reason: "test-proxy presence", criteria: `${NS}/SubscriptionTopic/presence`,
    _criteria: { extension: [{ url: `${BPX}/backport-filter-criteria`, valueString: `subject=Task/${siaTask.id}` }] },
    channel: { type: "rest-hook", _type: { extension: [{ url: `${BPX}/backport-channel-type`, valueCoding: { system: `${NS}/CodeSystem/subscription-channel-type`, code: "sse" } }] } } });
  expect("an anonymous visitor may subscribe to presence", ps.status, 201, ps.json);
  const frames: any[] = [];
  const ac = new AbortController();
  const reading = (async () => {
    const res = await fetch(`${FHIR}/$stream?subscription=${ps.json.id}`, { signal: ac.signal });
    const rd = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await rd.read();
      if (done) return;
      buf += value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const f = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^event: presence$/m.test(f)) frames.push(JSON.parse(/^data: (.*)$/m.exec(f)![1]));
      }
    }
  })().catch(() => {});
  const waitFor = async (pred: () => boolean, ms = 3000) => { for (let t = 0; t < ms && !pred(); t += 50) await new Promise((res) => setTimeout(res, 50)); return pred(); };
  await new Promise((res) => setTimeout(res, 300));

  expect("anonymous visitors cannot broadcast presence", (await pm(null, msg(`Task/${siaTask.id}`))).status, 401);
  expect("a bad token cannot either", (await pm(null, msg(`Task/${siaTask.id}`), bearer("jft_nope.nope"))).status, 401);
  const forged = msg(`Task/${siaTask.id}`);
  forged.entry[1].resource.parameter.push({ name: "who", valueReference: { reference: `Practitioner/${B}` } }, { name: "space", valueString: "PCT" });
  r = await pm(A, forged);
  expect("presence from an account", r.status, 200, r.json);
  assert("…answered with a response message (ok) and the stamped payload", r.json?.type === "message" && r.json.entry?.[0]?.resource?.response?.code === "ok");
  const got = await waitFor(() => frames.some((f) => readPresence(f.data)?.session === "test-proxy-session"));
  const seen = frames.map((f) => readPresence(f.data)).find((x) => x?.session === "test-proxy-session");
  assert("subscribers get event: presence", got);
  assert("a forged who (and space) is overwritten with the real principal", seen?.who === A && seen?.space === "SIA", `${seen?.who} ${seen?.space}`);
  assert("…and MessageHeader.sender is stamped", frames.at(-1)?.data?.entry?.[0]?.resource?.sender?.reference === `Practitioner/${A}`);

  // Late joiner: a second stream gets the current presence at once (replay buffer).
  const t0 = Date.now();
  const late = await fetch(`${FHIR}/$stream?subscription=${ps.json.id}`);
  const lr = late.body!.pipeThrough(new TextDecoderStream()).getReader();
  let lbuf = "";
  while (!/event: presence/.test(lbuf) && Date.now() - t0 < 3000) { const x = await Promise.race([lr.read(), new Promise<any>((res) => setTimeout(() => res({ value: "" }), 3000))]); lbuf += x.value ?? ""; if (x.done) break; }
  lr.cancel().catch(() => {});
  assert("a late joiner's stream replays current presence immediately", /event: presence/.test(lbuf) && /"replay":true/.test(lbuf), `${Date.now() - t0} ms`);

  // Shape and size.
  expect("not JSON", (await pm(A, "{nope")).status, 400);
  expect("not a message Bundle", (await pm(A, { resourceType: "Bundle", type: "transaction", entry: [] })).status, 422);
  const other = msg(`Task/${siaTask.id}`); other.entry[0].resource.eventCoding.system = "http://example.org/events";
  expect("an event from another code system", (await pm(A, other)).status, 422);
  const extra = msg(`Task/${siaTask.id}`); extra.entry[1].resource.parameter.push({ name: "html", valueString: "<b>x</b>" });
  expect("an unknown parameter", (await pm(A, extra)).status, 422);
  expect("a subject that does not exist", (await pm(A, msg("Task/no-such-task-xyz"))).status, 422);
  expect("a subject type presence is not about", (await pm(A, msg("Patient/x"))).status, 422);
  expect("a ttl out of range", (await pm(A, msg(`Task/${siaTask.id}`, { ttl: 99999 }))).status, 422);
  expect("an oversize message", (await pm(A, msg(`Task/${siaTask.id}`, { section: "x".repeat(20_000) }))).status, 413);
  expect("GET $process-message", (await req(A, "GET", "$process-message")).status, 405);

  // Token scope must cover the subject.
  const mint = async (scope: string) => (await (await fetch(`${ORIGIN}/auth/agent-tokens`, { method: "POST", headers: { "content-type": "application/json", "x-stoke-acting-as": A }, body: JSON.stringify({ scope, label: "Presence test", expiresInDays: 1 }) })).json());
  const tI = await mint(`issue:${siaTask.id}`), tS = await mint("space:smart-imaging-2027-01-track");
  r = await pm(null, msg(`Task/${siaTask.id}`, { session: "test-proxy-agent" }), bearer(tI.token));
  expect("issue token: presence on its Task", r.status, 200, r.json);
  const ag = readPresence(r.json);
  assert("…the response's MessageHeader carries the presence event", r.json.entry?.[0]?.resource?.eventCoding?.system === CS_PRESENCE);
  assert("…stamped as the owner via the agent's Device", ag?.who === A && Boolean(ag?.via?.device) && ag?.via?.label === "Presence test", JSON.stringify(ag?.via));
  expect("issue token: another Task", (await pm(null, msg(`Task/${pctTask.id}`), bearer(tI.token))).status, 403);
  expect("space token: the space itself", (await pm(null, msg("Group/smart-imaging-2027-01-track"), bearer(tS.token))).status, 200);
  expect("space token: an issue in it", (await pm(null, msg(`Task/${siaTask.id}`), bearer(tS.token))).status, 200);
  expect("space token: an issue in another space", (await pm(null, msg(`Task/${pctTask.id}`), bearer(tS.token))).status, 403);
  await fetch(`${ORIGIN}/auth/agent-tokens/${tI.id}/revoke`, { method: "POST", headers: { "x-stoke-acting-as": A } });
  expect("a revoked token cannot send presence", (await pm(null, msg(`Task/${siaTask.id}`), bearer(tI.token))).status, 401);
  await fetch(`${ORIGIN}/auth/agent-tokens/${tS.id}/revoke`, { method: "POST", headers: { "x-stoke-acting-as": A } });

  // left removes it from the replay buffer.
  expect("left", (await pm(A, msg(`Task/${siaTask.id}`, { state: "left" }))).status, 200);

  // Rate limit (per account): a burst is fine, a flood is refused.
  let limited = 0;
  const FLOOD = "u-importer"; // an account the app's tabs don't use, so its bucket starts full
  for (let i = 0; i < 45 && !limited; i++) { const x = await pm(FLOOD, msg(`Task/${siaTask.id}`, { session: "test-proxy-flood" })); if (x.status === 429) limited = i + 1; else if (x.status !== 200) break; }
  assert("presence is rate limited per account (30 at once)", limited > 0 && limited <= 31, `number ${limited} in a burst was refused`);
  await new Promise((res) => setTimeout(res, 2100));
  expect("…and refills (one every 2 s)", (await pm(FLOOD, msg(`Task/${siaTask.id}`, { session: "test-proxy-flood", state: "left" }))).status, 200);

  ac.abort();
  await reading;
  await req(null, "DELETE", `Subscription/${ps.json.id}`);
  const changed = await changedSince();
  const wrote = TYPES.filter((t) => changed[t] !== 0 && !(t === "Basic" || t === "Device"));
  assert("nothing was written to HAPI (no resource changed since the presence checks began, apart from the test tokens' Basic and Device)", wrote.length === 0 && changed.Basic <= 2 && changed.Device <= 2,
    TYPES.map((t) => `${t} ${changed[t]}`).join(", "));
}
// ======================================================================================
{
  console.log("# Co-editing (doc messages through $process-message)");
  const ORIGIN = FHIR.replace(/\/fhir\/?$/, "");
  const BPX = "http://hl7.org/fhir/uv/subscriptions-backport/StructureDefinition";
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  const pm = (as: string | null, body: any, headers: Record<string, string> = {}) => req(as, "POST", "$process-message", body, headers);
  const waitFor = async (pred: () => boolean, ms = 3000) => { for (let t = 0; t < ms && !pred(); t += 50) await new Promise((res) => setTimeout(res, 50)); return pred(); };
  // A fresh page to co-edit.
  r = await req(A, "POST", "Composition", pageComposition({ title: `Co-edit test ${Date.now()}`, space: "smart-imaging-2027-01-track", sections: markdownToSections("Intro"), author: A }));
  expect("a page to co-edit", r.status, 201, r.json);
  const pg = r.json;
  const doc = `Composition/${draftIdOf(pg.id)}`;
  const LIN = "test-proxy-lineage";
  const ydoc = new Y.Doc();
  ydoc.getMap("meta").set("title", pg.title);
  ydoc.getText("markdown").insert(0, "Intro");
  const dm = (code: any, x: any = {}) => docBundle({ code, doc, session: "test-proxy-doc", lineage: LIN, base: `Composition/${pg.id}/_history/1`, ...x });
  const typed = (s: string) => { const before = Y.encodeStateVector(ydoc); ydoc.getText("markdown").insert(ydoc.getText("markdown").length, s); return Y.encodeStateAsUpdate(ydoc, before); };
  const awareness = (name: string) => { const e = encoding.createEncoder(); encoding.writeVarUint(e, 1); encoding.writeVarUint(e, 4242); encoding.writeVarUint(e, 1); encoding.writeVarString(e, JSON.stringify({ user: { name, color: "#333" }, editor: true, session: "test-proxy-doc" })); return encoding.toUint8Array(e); };
  const TYPES = ["Composition", "Provenance", "Task", "Communication", "Group", "MessageHeader", "Bundle"];
  await new Promise((res) => setTimeout(res, 1100));
  const since = new Date().toISOString();
  const changedSince = async () => Object.fromEntries(await Promise.all(TYPES.map(async (t) => [t, (await req(null, "GET", `${t}?_lastUpdated=gt${encodeURIComponent(since)}&_summary=count`, undefined, { "cache-control": "no-cache" })).json?.total])));

  // A doc stream, as another account, to see what co-editors receive.
  const ds = await req(B, "POST", "Subscription", { resourceType: "Subscription", status: "requested", reason: "test-proxy doc", criteria: `${NS}/SubscriptionTopic/doc-update`,
    _criteria: { extension: [{ url: `${BPX}/backport-filter-criteria`, valueString: `doc=${doc}` }] },
    channel: { type: "rest-hook", _type: { extension: [{ url: `${BPX}/backport-channel-type`, valueCoding: { system: `${NS}/CodeSystem/subscription-channel-type`, code: "sse" } }] } } });
  expect("an account may subscribe to a doc's updates", ds.status, 201, ds.json);
  const frames: any[] = [];
  const ac = new AbortController();
  const reading = (async () => {
    const res = await fetch(`${FHIR}/$stream?subscription=${ds.json.id}`, { signal: ac.signal, headers: { "x-stoke-acting-as": B } });
    const rd = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await rd.read();
      if (done) return;
      buf += value;
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const f = buf.slice(0, i); buf = buf.slice(i + 2);
        if (/^event: doc-update$/m.test(f)) frames.push(JSON.parse(/^data: (.*)$/m.exec(f)![1]));
      }
    }
  })().catch(() => {});
  await new Promise((res) => setTimeout(res, 300));

  expect("anonymous visitors cannot co-edit", (await pm(null, dm("join", { update: Y.encodeStateAsUpdate(ydoc), state: Y.encodeStateVector(ydoc) }))).status, 401);
  expect("an update before anyone joined (no session)", (await pm(A, dm("update", { update: Y.encodeStateAsUpdate(new Y.Doc()) }))).status, 409);
  r = await pm(A, dm("join", { update: Y.encodeStateAsUpdate(ydoc), state: Y.encodeStateVector(ydoc) }));
  expect("join (the first editor starts the session)", r.status, 200, r.json);
  assert("…answered with fresh = true and the session's lineage", docParams(r.json).get("fresh")?.valueBoolean === true && docParams(r.json).get("lineage")?.valueString === LIN && r.json.entry?.[0]?.resource?.eventCoding?.system === CS_DOC);
  const forged = dm("update", { update: typed(" typed by A") });
  forged.entry[1].resource.parameter.push({ name: "who", valueReference: { reference: `Practitioner/${B}` } });
  expect("an update", (await pm(A, forged)).status, 200);
  assert("co-editors get event: doc-update, stamped with the real sender", await waitFor(() => frames.some((f) => readDoc(f.data)?.code === "update")) && readDoc(frames.find((f) => readDoc(f.data)?.code === "update")?.data)?.who === A,
    String(readDoc(frames.at(-1)?.data)?.who));
  expect("awareness", (await pm(A, dm("awareness", { update: awareness("Someone Else") }))).status, 200);
  await waitFor(() => frames.some((f) => readDoc(f.data)?.code === "awareness"));
  const aw = readDoc(frames.find((f) => readDoc(f.data)?.code === "awareness")?.data);
  const awState = (() => { try { const d = decoding.createDecoder(aw!.update!); decoding.readVarUint(d); decoding.readVarUint(d); decoding.readVarUint(d); return JSON.parse(decoding.readVarString(d)); } catch { return undefined; } })();
  assert("…the name on a cursor is stamped (a forged name is replaced)", awState?.user?.who === A && awState?.user?.name !== "Someone Else" && awState?.user?.color === "#333", JSON.stringify(awState?.user));
  expect("an update from another lineage", (await pm(A, dm("update", { update: typed(" y"), lineage: "another-lineage-x" }))).status, 409);
  expect("an update that is not a Yjs update", (await pm(A, dm("update", { update: new Uint8Array([255, 255, 255, 255, 1, 2, 3]) }))).status, 422);
  expect("a doc that is not a draft id", (await pm(A, dm("join", { doc: `Composition/${pg.id}`, update: Y.encodeStateAsUpdate(ydoc) }))).status, 422);
  expect("a draft of a page that does not exist", (await pm(A, dm("join", { doc: "Composition/no-such-page-xyz-draft", base: undefined, update: Y.encodeStateAsUpdate(ydoc) }))).status, 403);
  expect("an oversize message", (await pm(A, dm("update", { update: new Uint8Array(600_000) }))).status, 413);
  const unknown = dm("update", { update: typed("!") }); unknown.entry[1].resource.parameter.push({ name: "html", valueString: "x" });
  expect("an unknown parameter", (await pm(A, unknown)).status, 422);

  // A late joiner (a new copy, another lineage) gets the saved text plus everything typed since.
  r = await pm(B, docBundle({ code: "join", doc, session: "test-proxy-late", lineage: "test-proxy-late-lineage", update: Y.encodeStateAsUpdate(new Y.Doc()), state: Y.encodeStateVector(new Y.Doc()) }));
  const lateDoc = new Y.Doc();
  Y.applyUpdate(lateDoc, fromBase64(docParams(r.json).get("update")?.valueBase64Binary ?? ""));
  assert("a late joiner gets the session's text (saved text + unsaved typing) and the others' cursors", r.status === 200 && lateDoc.getText("markdown").toString() === "Intro typed by A" && docParams(r.json).get("lineage")?.valueString === LIN && docParams(r.json).all("awareness").length === 1,
    `${r.status} ${JSON.stringify(lateDoc.getText("markdown").toString())}`);

  // Token scope: a token must cover the page (same rules as writing its draft).
  const mint = async (scope: string) => (await (await fetch(`${ORIGIN}/auth/agent-tokens`, { method: "POST", headers: { "content-type": "application/json", "x-stoke-acting-as": A }, body: JSON.stringify({ scope, label: "Doc test", expiresInDays: 1 }) })).json());
  const siaTask = (await req(null, "GET", "Task?space=Group/smart-imaging-2027-01-track&_count=1&_elements=id")).json.entry[0].resource;
  const tS = await mint("space:smart-imaging-2027-01-track"), tO = await mint("space:cat44-pct"), tI = await mint(`issue:${siaTask.id}`);
  expect("space token of the page's space: may co-edit", (await pm(null, dm("update", { update: typed("."), session: "test-proxy-agent" }), bearer(tS.token))).status, 200);
  expect("space token of another space: refused", (await pm(null, dm("update", { update: typed("."), session: "test-proxy-agent" }), bearer(tO.token))).status, 403);
  expect("issue token: refused", (await pm(null, dm("update", { update: typed("."), session: "test-proxy-agent" }), bearer(tI.token))).status, 403);
  for (const t of [tS, tO, tI]) await fetch(`${ORIGIN}/auth/agent-tokens/${t.id}/revoke`, { method: "POST", headers: { "x-stoke-acting-as": A } });

  // Rate: a typing allowance of its own, separate from presence's.
  const X = "u-lloydbot";
  expect("…join as another account", (await pm(X, dm("join", { session: "test-proxy-rate", update: Y.encodeStateAsUpdate(ydoc), state: Y.encodeStateVector(ydoc) }))).status, 200);
  let limited = 0;
  for (let i = 0; i < 260 && !limited; i++) { const x = await pm(X, dm("awareness", { session: "test-proxy-rate", update: awareness("x") })); if (x.status === 429) limited = i + 1; else if (x.status !== 200) break; }
  assert("doc messages are rate limited per account (a burst of 200 for typing)", limited > 150 && limited <= 202, `number ${limited} in a burst was refused`);
  const siaT = (await req(null, "GET", "Task?space=Group/smart-imaging-2027-01-track&_count=1&_elements=id")).json.entry[0].resource;
  expect("…while presence from the same account still goes through (its own allowance)", (await pm(X, presenceBundle({ subject: `Task/${siaT.id}`, session: "test-proxy-rate", state: "viewing" }))).status, 200);
  let pLimited = 0;
  for (let i = 0; i < 45 && !pLimited; i++) { const x = await pm(X, presenceBundle({ subject: `Task/${siaT.id}`, session: "test-proxy-rate", state: "viewing" })); if (x.status === 429) pLimited = i + 1; }
  assert("…and presence floods hit presence's own limit", pLimited > 0 && pLimited <= 31, `number ${pLimited} refused`);
  await new Promise((res) => setTimeout(res, 200)); // the doc allowance refills 25 a second
  expect("…while typing goes on", (await pm(X, dm("awareness", { session: "test-proxy-rate", update: awareness("x") }))).status, 200);
  await pm(X, presenceBundle({ subject: `Task/${siaT.id}`, session: "test-proxy-rate", state: "left" }));

  ac.abort();
  await reading;
  await req(B, "DELETE", `Subscription/${ds.json.id}`);
  const changed = await changedSince();
  assert("nothing was written to HAPI by doc messages", TYPES.every((t) => changed[t] === 0), TYPES.map((t) => `${t} ${changed[t]}`).join(", "));

  // Checkpoints: the session's co-editors are the draft's contributors; the lineage is stamped from the header only.
  const draft = draftComposition(pg, { title: pg.title, sections: markdownToSections(ydoc.getText("markdown").toString()) });
  r = await req(X, "PUT", doc, draft, { "x-stoke-doc-lineage": LIN });
  expect("a checkpoint (PUT of the draft with the session's lineage)", r.status, 201, r.json);
  const authors = (r.json.author || []).map((a: any) => a.reference).sort();
  assert("…lists everyone who typed in the session as the draft's authors", [A, X].every((x) => authors.includes(`Practitioner/${x}`)), authors.join(", "));
  assert("…stamps the lineage on the draft", r.json.extension?.some((e: any) => e.url === EXT_PAGE.lineage && e.valueString === LIN));
  const cp = (await provFor(doc))[0];
  assert("…and its Provenance names the co-editors as authors", [A, X].every((x) => cp?.agent?.some((a: any) => a.who?.reference === `Practitioner/${x}`)), JSON.stringify(cp?.agent?.map((a: any) => a.who?.reference)));
  r = await req(B, "PATCH", doc, [{ op: "replace", path: "/title", value: "Patched by an agent" }], { "content-type": "application/json-patch+json", "if-match": `W/"${r.json.meta.versionId}"` });
  expect("an outside PATCH of the draft", r.status, 200, r.json);
  assert("…drops the lineage (it did not come from the session)", !r.json.extension?.some((e: any) => e.url === EXT_PAGE.lineage));
  expect("a lineage header on anything but a PUT", (await req(A, "PATCH", doc, [{ op: "replace", path: "/title", value: "x" }], { "content-type": "application/json-patch+json", "x-stoke-doc-lineage": LIN })).status, 400);
  expect("delete the draft", (await req(A, "DELETE", doc)).status, 200);
  expect("delete the page", (await req(A, "DELETE", `Composition/${pg.id}`)).status, 200);
}
// ======================================================================================
// ---- images: Binary uploads, serving and the sweeper (src/binary, docs/security-model.md "Images") ----
// Kept as one block so it merges cleanly with other additions. The sweeper check needs the FHIR
// server itself as a second argument (or FHIR_UPSTREAM); it is skipped without it.
{
  console.log("# Images (Binary)");
  const UP = process.argv[3] ?? process.env.FHIR_UPSTREAM;
  if (UP && /\.exe\.xyz/.test(UP)) throw new Error("Refusing to run against production");
  const ORIGIN = FHIR.replace(/\/fhir\/?$/, "");
  // Uploads are limited per client address too. The proxy takes the address from X-Forwarded-For
  // on a loopback connection, so each run uploads from its own address (198.18.0.0/15, a test range).
  const fwd = () => ({ "x-forwarded-for": `198.${18 + Math.floor(Math.random() * 2)}.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}` });
  reqHeaders = fwd();
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
  // Tokens are B's, so these runs don't add to A's token list (which the agent block reads).
  const mintTok = async (scope: string) => {
    const x = await fetch(`${ORIGIN}/auth/agent-tokens`, { method: "POST", headers: { "content-type": "application/json", "x-stoke-acting-as": B }, body: JSON.stringify({ scope, label: `Image test ${scope.split(":")[0]}` }) });
    return (await x.json()).token as string;
  };
  const b64 = (b: number[]) => Buffer.from(b).toString("base64");
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const JPEG = b64([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
  const WEBP = b64([...Buffer.from("RIFF"), 26, 0, 0, 0, ...Buffer.from("WEBPVP8L"), 13, 0, 0, 0, 0x2f, 0, 0, 0, 0x10, 7, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 7, 0]);
  const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString("base64");
  const img = (contentType: string, data: string, ctx: string) => ({ resourceType: "Binary", contentType, securityContext: { reference: ctx }, data });

  // Fixtures, as A: an issue in SIA; a PCT issue for "another space".
  r = await createIssue(A, { summary: "image test issue" });
  expect("fixture: an issue", r.status, 201, r.json);
  const it = r.json;
  const pct = (await req(null, "GET", "Task?space=Group/cat44-pct&_count=1")).json.entry[0].resource;
  const ctx = `Task/${it.id}`;

  console.log("## Uploads");
  const made: string[] = [];
  for (const [type, data] of [["image/png", PNG], ["image/jpeg", JPEG], ["image/gif", GIF], ["image/webp", WEBP]] as const) {
    r = await req(A, "POST", "Binary", img(type, data, ctx));
    expect(`upload ${type}`, r.status, 201, r.json);
    if (r.json?.id) made.push(r.json.id);
  }
  const [pngId, jpegId, gifId] = made;
  r = await req(A, "POST", "Binary", { ...img("image/png", PNG, ctx), meta: { tag: [{ code: "x" }] }, id: "chosen-id", extension: [{ url: "x", valueString: "y" }] });
  expect("an upload with extra fields", r.status, 201, r.json);
  made.push(r.json.id);
  assert("…is stored with only contentType, securityContext and data (the server picks the id)", r.json.id !== "chosen-id" && !r.json.extension && !r.json.meta?.tag, JSON.stringify(r.json).slice(0, 200));
  assert("…and the answer leaves out the bytes", r.json.data === undefined && r.json.contentType === "image/png");
  const pv = await provFor(`Binary/${pngId}`);
  assert("an upload has a Provenance naming the uploader", pv.length === 1 && pv[0].agent[0].who.reference === `Practitioner/${A}` && pv[0].activity.coding[0].code === "CREATE");

  console.log("## Refused uploads");
  r = await req(A, "POST", "Binary", img("image/svg+xml", SVG, ctx));
  expect("SVG", r.status, 415, r.json);
  r = await req(A, "POST", "Binary", img("image/png", SVG, ctx));
  expect("SVG bytes declared as PNG", r.status, 415, r.json);
  r = await req(A, "POST", "Binary", img("image/png", JPEG, ctx));
  expect("JPEG bytes declared as PNG (type and bytes disagree)", r.status, 415, r.json);
  r = await req(A, "POST", "Binary", img("text/html", Buffer.from("<script>alert(1)</script>").toString("base64"), ctx));
  expect("text/html", r.status, 415, r.json);
  r = await req(A, "POST", "Binary", img("image/png", "not base64!", ctx));
  expect("data that is not base64", r.status, 400, r.json);
  const big = Buffer.alloc(5 * 1024 * 1024 + 10_000); Buffer.from(PNG, "base64").copy(big);
  r = await req(A, "POST", "Binary", img("image/png", big.toString("base64"), ctx));
  expect("a 5 MB + 10 kB image (body under the upload cap, decoded over 5 MB)", r.status, 413, r.json);
  r = await req(A, "POST", "Binary", JSON.stringify(img("image/png", PNG + "A".repeat(7_100_000), ctx)));
  expect("a body over the upload cap", r.status, 413, r.json);
  r = await req(null, "POST", "Binary", img("image/png", PNG, ctx));
  expect("no account", r.status, 401, r.json);
  r = await req(A, "POST", "Binary", img("image/png", PNG, "Task/does-not-exist-xyz"));
  expect("securityContext that does not exist", r.status, 422, r.json);
  r = await req(A, "POST", "Binary", img("image/png", PNG, "Practitioner/u-you"));
  expect("securityContext of a type images can't belong to", r.status, 422, r.json);
  r = await req(A, "POST", "Binary", { resourceType: "Binary", contentType: "image/png", data: PNG });
  expect("no securityContext", r.status, 422, r.json);
  const draft = (await req(null, "GET", "Composition?status=preliminary&_count=1&_elements=id")).json.entry?.[0]?.resource;
  if (draft) expect("an image on a page's draft (images belong to the page)", (await req(A, "POST", "Binary", img("image/png", PNG, `Composition/${draft.id}`))).status, 422);
  r = await req(A, "POST", "Binary", img("image/png", PNG, ctx), { "if-none-exist": "_id=x" });
  expect("conditional create", r.status, 403, r.json);
  r = await req(A, "POST", "Binary?_format=xml", img("image/png", PNG, ctx));
  expect("POST Binary?_format=…", r.status, 403, r.json);
  r = await req(A, "POST", "Binary", Buffer.from(PNG, "base64").toString("latin1"), { "content-type": "image/png" });
  expect("raw image bytes as the body (not a FHIR Binary)", r.status, 415, r.json);
  r = await req(A, "PUT", "Binary/new-image-id-xyz", { ...img("image/png", PNG, ctx), id: "new-image-id-xyz" });
  expect("PUT to a new id", r.status, 403, r.json);
  r = await req(A, "PUT", `Binary/${pngId}`, { ...img("image/gif", GIF, ctx), id: pngId });
  expect("PUT over an image", r.status, 403, r.json);
  r = await req(A, "PATCH", `Binary/${pngId}`, [{ op: "replace", path: "/contentType", value: "text/html" }], { "content-type": "application/json-patch+json" });
  expect("PATCH an image", r.status, 403, r.json);
  r = await req(A, "POST", "", tx([{ resource: img("image/png", PNG, ctx), request: { method: "POST", url: "Binary" } }]));
  expect("an upload inside a transaction", r.status, 403, r.json);
  r = await req(A, "POST", "", tx([{ resource: { ...img("text/html", SVG, ctx), id: pngId }, request: { method: "PUT", url: `Binary/${pngId}` } }]));
  expect("a Binary PUT inside a transaction", r.status, 403, r.json);
  r = await req(null, "GET", `Binary/${pngId}/$binary-access-read?path=Binary`);
  expect("HAPI's $binary-access-read", r.status, 403, r.json);

  console.log("## Tokens");
  const formUrl = (await req(null, "GET", "Questionnaire?status=active&_count=1&_elements=url")).json.entry[0].resource.url;
  const [tForm, tIssue, tSpace] = [await mintTok(`form:${formUrl}`), await mintTok(`issue:${it.id}`), await mintTok("space:smart-imaging-2027-01-track")];
  expect("a form token may not upload", (await req(null, "POST", "Binary", img("image/png", PNG, ctx), bearer(tForm))).status, 403);
  r = await req(null, "POST", "Binary", img("image/png", PNG, ctx), bearer(tIssue));
  expect("an issue token on its own Task", r.status, 201, r.json);
  if (r.json?.id) made.push(r.json.id);
  expect("an issue token on another Task", (await req(null, "POST", "Binary", img("image/png", PNG, `Task/${pct.id}`), bearer(tIssue))).status, 403);
  r = await req(null, "POST", "Binary", img("image/png", PNG, ctx), bearer(tSpace));
  expect("a space token on a Task in its space", r.status, 201, r.json);
  if (r.json?.id) made.push(r.json.id);
  expect("a space token on a Task in another space", (await req(null, "POST", "Binary", img("image/png", PNG, `Task/${pct.id}`), bearer(tSpace))).status, 403);

  console.log("## Serving");
  let x = await fetch(`${FHIR}/Binary/${pngId}`, { headers: { accept: "image/avif,image/webp,image/*,*/*;q=0.8" } });
  const bytes = Buffer.from(await x.arrayBuffer());
  assert("GET with Accept image/*: the raw bytes", x.status === 200 && bytes.equals(Buffer.from(PNG, "base64")), `${x.status} ${bytes.length} bytes`);
  const want: Record<string, string> = {
    "content-type": "image/png", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; img-src 'self' data:; sandbox",
    "content-disposition": "inline", "cache-control": "public, max-age=31536000, immutable",
  };
  for (const [h, v] of Object.entries(want)) assert(`…${h}: ${v}`, x.headers.get(h) === v, String(x.headers.get(h)));
  x = await fetch(`${FHIR}/Binary/${pngId}`, { headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "sec-fetch-dest": "document" } });
  assert("a browser tab opening it gets the image too", x.status === 200 && x.headers.get("content-type") === "image/png");
  x = await fetch(`${FHIR}/Binary/${jpegId}/_history/1`, { headers: { accept: "image/*" } });
  assert("a version of it (_history/1) too", x.status === 200 && x.headers.get("content-type") === "image/jpeg");
  r = await req(null, "GET", `Binary/${pngId}`);
  assert("GET with Accept application/fhir+json: the FHIR Binary", r.status === 200 && r.json?.resourceType === "Binary" && r.json.data === PNG && r.json.securityContext?.reference === ctx);
  x = await fetch(`${FHIR}/Binary/${pngId}?_format=json`);
  assert("…and with _format=json", x.status === 200 && (await x.json()).resourceType === "Binary");
  x = await fetch(`${FHIR}/Binary/does-not-exist-xyz`, { headers: { accept: "image/*" } });
  assert("a missing image is 404", x.status === 404, String(x.status));
  // Paths that miss the image route but still reach HAPI's raw-bytes answer only ever download.
  const base = FHIR.replace(/\/fhir$/, "");
  for (const [label, url, h] of [
    ["/fhir//Binary/<id>", `${base}/fhir//Binary/${pngId}`, {}], ["/fhir/%42inary/<id>", `${base}/fhir/%42inary/${pngId}`, {}],
    ["Binary/<id>/", `${FHIR}/Binary/${pngId}/`, {}], ["?_format=image/png", `${FHIR}/Binary/${pngId}?_format=image/png`, {}],
    ["Accept: application/json, text/html", `${FHIR}/Binary/${pngId}`, { accept: "application/json, text/html" }],
  ] as [string, string, Record<string, string>][]) {
    x = await fetch(url, { headers: h });
    await x.arrayBuffer();
    assert(`${label}: raw bytes only as a sandboxed download`, !/^image\//.test(x.headers.get("content-type") ?? "") || (x.headers.get("x-content-type-options") === "nosniff" && /sandbox/.test(x.headers.get("content-security-policy") ?? "")),
      `${x.status} ${x.headers.get("content-type")} ${x.headers.get("content-disposition")}`);
    assert(`…${label}: nosniff`, x.headers.get("x-content-type-options") === "nosniff");
  }

  console.log("## Delete (undo)");
  expect("someone else can't delete my upload", (await req(B, "DELETE", `Binary/${jpegId}`)).status, 403);
  expect("the uploader can, within a day", (await req(A, "DELETE", `Binary/${jpegId}`)).status, 200);
  await new Promise((res) => setTimeout(res, 500)); // the expunge runs after the answer
  x = await fetch(`${FHIR}/Binary/${jpegId}/_history/1`, { headers: { accept: "image/*" } });
  assert("…and its bytes are expunged (no old version to read)", x.status === 404, String(x.status));

  if (UP) {
    console.log("## Sweeper");
    const { sweepBinaries } = await import("../src/binary/sweep");
    // Refer to the PNG from a comment on the issue; leave the GIF unreferenced.
    const cm = await req(A, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: ctx }], payload: [{ contentString: `see ![shot](/fhir/Binary/${pngId})` }] });
    expect("a comment showing the PNG", cm.status, 201, cm.json);
    const logs: string[] = [];
    let s = await sweepBinaries({ upstream: UP, only: [pngId, gifId], log: (m) => logs.push(m) });
    assert("nothing is swept before it is a day old", s.deleted.length === 0 && s.kept.length === 0, JSON.stringify(s));
    s = await sweepBinaries({ upstream: UP, now: Date.now() + 25 * 3600_000, only: [pngId, gifId], log: (m) => logs.push(m) });
    assert("a day later: the unreferenced image is deleted", s.deleted.length === 1 && s.deleted[0] === gifId, JSON.stringify(s));
    assert("…the referenced one is kept", s.kept.length === 1 && s.kept[0] === pngId);
    assert("…the deletion is logged", logs.some((l) => l.includes(`Binary/${gifId}`)), logs.join(" | "));
    x = await fetch(`${FHIR}/Binary/${gifId}`, { headers: { accept: "image/*" } });
    assert("…and it is gone", x.status === 404, String(x.status));
    // An image pasted into a comment after the scan, before the delete: the re-check finds it.
    const race = await req(B, "POST", "Binary", img("image/gif", GIF, ctx)); // B: A has used much of its upload allowance by now
    expect("an image for the race check", race.status, 201, race.json);
    made.push(race.json.id);
    let cm2: any;
    s = await sweepBinaries({ upstream: UP, now: Date.now() + 25 * 3600_000, only: [race.json.id], log: (m) => logs.push(m), afterScan: async () => {
      cm2 = await req(A, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: ctx }], payload: [{ contentString: `pasted ![late](/fhir/Binary/${race.json.id})` }] });
    } });
    assert("an image referenced between the scan and the delete is kept", cm2?.status === 201 && s.deleted.length === 0 && s.kept[0] === race.json.id, JSON.stringify(s));
    assert("…and that is logged", logs.some((l) => l.includes(`kept Binary/${race.json.id}`)), logs.slice(-2).join(" | "));
    expect("clean up: the comments", (await req(A, "DELETE", `Communication/${cm.json.id}`)).status, 200);
    if (cm2?.json?.id) await req(A, "DELETE", `Communication/${cm2.json.id}`);
  } else console.log("skip sweeper (needs the FHIR server's URL as the second argument)");

  console.log("## Who takes part (the involves index)");
  {
    const fresh = async (path: string) => (await req(null, "GET", path, undefined, { "cache-control": "no-cache" })).json;
    r = await createIssue(B, { summary: "involves test issue" });
    expect("fixture: an issue by B", r.status, 201, r.json);
    const ti = r.json;
    const before = await fresh(`Task/${ti.id}`);
    assert("the writer takes part (issue-involved)", involvedOf(before).includes(B), JSON.stringify(involvedOf(before)));
    r = await req(A, "POST", "Communication", { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${ti.id}` }], recipient: [{ reference: "Practitioner/u-lloydbot" }], payload: [{ contentString: "@lloydbot have a look" }] });
    expect("a comment by A that mentions lloydbot", r.status, 201, r.json);
    const cm = r.json;
    const after = await fresh(`Task/${ti.id}`);
    assert("…the commenter and the mentioned person take part", involvedOf(after).includes(A) && involvedOf(after).includes("u-lloydbot"), JSON.stringify(involvedOf(after)));
    assert("…and a comment is no change to the issue: lastModified stays", after.lastModified === before.lastModified, `${before.lastModified} -> ${after.lastModified}`);
    for (const who of [A, "u-lloydbot"]) assert(`…Task?involves=Practitioner/${who} finds it`, (await fresh(`Task?involves=Practitioner/${who}&_id=${ti.id}&_summary=count`))?.total === 1);
    assert("…and an outsider does not", (await fresh(`Task?involves=Practitioner/u-securitywg&_id=${ti.id}&_summary=count`))?.total === 0);
    r = await req(A, "POST", "", { resourceType: "Bundle", type: "transaction", entry: ["one", "two"].map((x) => ({ resource: { resourceType: "Communication", status: "completed", partOf: [{ reference: `Task/${ti.id}` }], payload: [{ contentString: x }] }, request: { method: "POST", url: "Communication" } })) });
    expect("two comments on one issue in one transaction (one stamp of the issue)", r.status, 200, r.json);
    expect("clean up: the comment", (await req(A, "DELETE", `Communication/${cm.id}`)).status, 200);
  }

  console.log("## Rate limit");
  const cp = await req(null, "POST", "Practitioner", { resourceType: "Practitioner", name: [{ text: "Image rate test" }] });
  // Each from another address, so only the account's own limit applies. A run soon after another
  // may meet the site-wide limit (60 a minute); that refusal is waited out, not counted.
  let limited: Response | undefined, n = 0, siteWaits = 0;
  while (n < 40 && !limited) {
    const y = await fetch(`${FHIR}/Binary`, { method: "POST", headers: { "content-type": "application/fhir+json", "x-stoke-acting-as": cp.json.id, ...fwd() }, body: JSON.stringify(img("image/gif", GIF, ctx)) });
    const j = await y.json().catch(() => null);
    if (y.status === 429 && /^The site/.test(j?.issue?.[0]?.diagnostics ?? "") && siteWaits++ < 70) { await new Promise((res) => setTimeout(res, 1000 * Number(y.headers.get("retry-after") ?? 1))); continue; }
    n++;
    if (y.status === 429) limited = Object.assign(y, { outcome: j });
    else if (j?.id) await req(cp.json.id, "DELETE", `Binary/${j.id}`);
  }
  const why = (limited as any)?.outcome?.issue?.[0]?.diagnostics ?? "";
  assert("uploads past the account's burst are refused (429)", Boolean(limited) && n >= 31 && /this account/.test(why), `${n} uploads; ${why}`);
  assert("…with Retry-After", Number(limited?.headers.get("retry-after")) > 0, String(limited?.headers.get("retry-after")));
  reqHeaders = {};

  // Clean up: the uploader (A, or B for the token uploads) may delete for a day.
  for (const id of made.filter((id) => id !== jpegId && id !== gifId)) if ((await req(A, "DELETE", `Binary/${id}`)).status === 403) await req(B, "DELETE", `Binary/${id}`);
  await req(A, "POST", "", tx([{ request: { method: "DELETE", url: `Task/${it.id}` } }]));
}
// ======================================================================================

console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
