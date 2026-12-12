// Mirror HL7 Jira projects into Stoke as read-only trackers (docs/confluence-port.md, "Jira").
//
//   bun scripts/mirror-jira.ts <hapi-base> --db <jira-data.db> [--projects FHIR,PSS] [--dry-run] [--limit N] [--full]
//   e.g. bun scripts/mirror-jira.ts http://localhost:18081/fhir --db ~/hobby/.agent-scratch/trackers/jira-data.db
//
// Reads the SQLite database Josh's fhir-community-search writes (`bun run jira:download`, table `issues`,
// one JSON document per issue) and writes HAPI directly: a mirror's issues are read-only through the
// proxy, and this is its import path.
//  - One tracker per Jira project: Basic tracker-<key>, key prefix = the project key (keys stay as in
//    Jira), read-only, source https://jira.hl7.org/projects/<KEY>; its states, resolutions and issue
//    types are the ones its issues use (a done-category status has no board column), and its fields are
//    the HL7 custom fields (Work Group, Specification, versions, artifacts, pages, vote…).
//  - Each issue: Task jira-<key> in that tracker, owned by the space of its Work Group (WORK_GROUP_SPACE:
//    a ported Confluence space), else by the fallback space (key JIRA, "HL7 Jira: other work groups").
//    Description and comments are converted from Jira markup (src/port/jira.ts). Links to other
//    mirrored issues are issue-links (stored on the side Jira stores them).
//  - Comments: Communication jira-c-<hash of key, time and author>, sender = the mirrored account.
//  - People: an existing account with the same name is reused (as the Confluence port does), else
//    Practitioner jira-<username> (inactive, no sign-in).
//  - Refresh: an issue is rewritten only when Jira's `updated` changed (kept in its import-source);
//    an issue that left Jira gets the label removed-from-jira and is never deleted. A refresh reads from
//    the server only the issues Jira changed since the newest one mirrored (Task.lastModified, less a
//    day), by key; it reads the whole tracker only for its first run, after a MIRROR_VERSION change, when
//    the counts say an issue left Jira, or with --full. (Reading all 50,000 FHIR issues kept one HAPI
//    core busy for 80 s on the 2 vCPU clone and slowed every page while it ran.)
//  - One Provenance per transaction (agent "HL7 Jira mirror"), naming every resource it wrote.
import { Database } from "bun:sqlite";
import { createHash } from "crypto";
import {
  CS_KIND, EXT, SYS_SPACE_KEY, SYS_TRACKER_KEY, fieldExtension, fieldKey, issueToTask, taskSpaceId, trackerToBasic,
  type FieldDef, type Issue, type IssueLink, type Priority, type Tracker, type TrackerResolution, type TrackerType, type WorkflowState,
} from "../src/model";
import { CAT_EXT_GROUP, importSourceExt } from "../src/connectathon/model";
import { jiraToMarkdown } from "../src/port/jira";
import { stampNarrative } from "../src/narrative";

const args = process.argv.slice(2);
const HAPI = (args[0] ?? "").replace(/\/$/, "");
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const DB = opt("--db");
const DRY = args.includes("--dry-run");
const LIMIT = Number(opt("--limit") ?? 0);
const FULL = args.includes("--full");
if (!HAPI || HAPI.startsWith("--") || !DB) { console.error("usage: bun scripts/mirror-jira.ts <hapi-base> --db <jira-data.db> [--projects FHIR,PSS] [--dry-run] [--limit N]"); process.exit(2); }
if (/stoke\.exe\.xyz/.test(HAPI)) throw new Error("Give HAPI itself (e.g. http://localhost:18081/fhir), never production");
const JIRA = "https://jira.hl7.org";
/** Bump when the mapping changes: every issue is rewritten once. */
const MIRROR_VERSION = "mirror-jira v1";
const TODAY = new Date().toISOString().slice(0, 10);

// ---------- what maps to what ----------
/** Jira project names (JQL may say project = "FHIR Specification Feedback"). */
const PROJECT_NAME: Record<string, string> = { FHIR: "FHIR Specification Feedback", PSS: "Project Scope Statement", UP: "UTG Proposals", HTA: "HL7 Terminology Authority" };
/** HL7 work group codes (as Jira stores them) -> their names (what people write in JQL and see). */
const WORK_GROUPS: Record<string, string> = {
  "fhir-i": "FHIR Infrastructure", fm: "Financial Management", oo: "Orders & Observations", pc: "Patient Care", cds: "Clinical Decision Support",
  cqi: "Clinical Quality Information", pher: "Public Health", pa: "Patient Administration", cgp: "Clinical Genomics", pharm: "Pharmacy",
  vocab: "Terminology Infrastructure", brr: "Biomedical Research & Regulation", sd: "Structured Documents", security: "Security",
  "au-fhir": "HL7 Australia FHIR", cic: "Clinical Interoperability Council", inm: "Infrastructure & Messaging", eu: "HL7 Europe", dev: "Devices",
  cg: "Conformance", its: "Implementable Technology Specifications", ii: "Imaging Integration", mnm: "Modeling & Methodology", pe: "Patient Empowerment",
  cbcc: "Community Based Collaborative Care", "us-realm": "US Realm Steering Committee", cimi: "Clinical Information Modeling Initiative",
  pie: "Payer/Provider Information Exchange", ehr: "Electronic Health Records", fmg: "FHIR Management Group", hss: "Human & Social Services",
  "au-core": "HL7 Australia Core", soa: "Services Oriented Architecture", hsi: "Health Standards Integration", tsmg: "Terminology Services Management Group",
  director: "HL7 Director", cgit: "Cross-Group Projects", templates: "Templates", pubs: "Publishing", hta: "HL7 Terminology Authority",
  cdamg: "CDA Management Group", fgb: "FHIR Governance Board",
};
/** Work group code -> the ported Confluence space (by space key) that owns its issues. */
// (Only work groups whose Confluence space is ported; the rest go to FALLBACK until their space is.)
const WORK_GROUP_SPACE: Record<string, string> = { "fhir-i": "FHIRI", fmg: "FMG", sd: "SD", cdamg: "CDA" };
const FALLBACK = { id: "jira-other", key: "JIRA", name: "HL7 Jira: other work groups" };
/** The HL7 custom fields kept as tracker fields: doc property, label, type, multiple. */
const FIELDS: [string, string, FieldDef["type"], boolean][] = [
  ["work_group", "Work Group", "choice", false], ["specification", "Specification", "choice", true],
  ["raised_in_version", "Raised in Version", "choice", true], ["applied_for_version", "Applied for Version", "choice", true],
  ["related_artifacts", "Related Artifact(s)", "choice", true], ["related_pages", "Related Page(s)", "choice", true],
  ["related_sections", "Related Section(s)", "text", false], ["related_url", "Related URL", "link", false],
  ["selected_ballot", "Selected Ballot", "choice", true], ["grouping", "Grouping", "choice", true],
  ["change_category", "Change Category", "choice", false], ["change_impact", "Change Impact", "choice", false],
  ["resolution_description", "Resolution Description", "markdown", false], ["resolution_vote", "Resolution Vote", "text", false],
  ["vote_date", "Vote Date", "date", false], ["proposal_type", "Proposal Type", "choice", false],
];
/** HL7 Jira's workflows in the order an issue moves through them (board columns follow it); any other status comes after. */
const FLOW = ["Submitted", "Triaged", "Waiting for Input", "Resolved - change required", "Applied", "Published", "Resolved - No Change", "Deferred", "Duplicate",
  "Environment Setup", "QC Review", "Proposal Draft", "Content Check", "Consensus Review", "Sent For Implementation", "Tabled", "Proposal Implemented", "Change Not Needed",
  "Ready for Review", "In Progress", "Complete", "Closed", "Withdrawn"];
const flow = (s: { name: string }) => { const k = FLOW.indexOf(s.name); return k < 0 ? FLOW.length : k; };
const PRIORITY: Record<string, Priority> = { highest: "stat", blocker: "stat", critical: "stat", high: "asap", major: "asap", medium: "urgent", low: "routine", lowest: "routine", minor: "routine", trivial: "routine" };
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "none";
/** Jira writes +0000; FHIR needs +00:00. */
const fhirTime = (t?: string | null) => (t ? t.replace(/([+-]\d{2})(\d{2})$/, "$1:$2") : undefined);
const asList = (v: any): string[] => (v == null ? [] : (Array.isArray(v) ? v : [v]).map((x) => (typeof x === "object" ? x?.key ?? x?.name ?? x?.value ?? JSON.stringify(x) : String(x))).filter((x) => x.trim()));
const taskId = (key: string) => `jira-${key.toLowerCase()}`;

// ---------- HAPI ----------
async function fhir(method: string, path: string, body?: any) {
  for (let tries = 0; ; tries++) {
    const r = await fetch(path.startsWith("http") ? path : `${HAPI}/${path}`, {
      method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    const t = await r.text();
    if (r.ok) return t ? JSON.parse(t) : null;
    if (r.status >= 500 && tries < 3) { await Bun.sleep(2000 * (tries + 1)); continue; }
    throw new Error(`${method} ${path.slice(0, 120)} -> ${r.status} ${t.slice(0, 800)}`);
  }
}
/** Every result, by _offset pages in _id order (HAPI's next links stop after about 3,000 results). */
async function all(path: string) {
  const out: any[] = [];
  const count = Number(/[?&]_count=(\d+)/.exec(path)?.[1] ?? 1000);
  for (let offset = 0; ; offset += count) {
    const b = await fhir("GET", `${path}${path.includes("?") ? "&" : "?"}_sort=_id&_offset=${offset}${/_count=/.test(path) ? "" : `&_count=${count}`}`);
    const rs = (b.entry || []).map((e: any) => e.resource);
    out.push(...rs);
    if (rs.length < count) return out;
  }
}
const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canon(v[k])])) : v;
const same = (a: any, b: any) => JSON.stringify(canon({ ...a, meta: undefined, text: undefined })) === JSON.stringify(canon({ ...b, meta: undefined, text: undefined }));

let txCount = 0, written = 0;
async function writeBatch(resources: any[], why: string) {
  if (!resources.length || DRY) { written += DRY ? resources.length : 0; return; }
  await fhir("POST", "", {
    resourceType: "Bundle", type: "transaction",
    entry: [
      // Postgres refuses NUL characters, which Jira text sometimes holds.
      ...resources.map((r) => ({ resource: JSON.parse(JSON.stringify(r).replace(/\\u0000/g, "")), request: { method: "PUT", url: `${r.resourceType}/${r.id}` } })),
      { resource: {
        resourceType: "Provenance", target: resources.map((r) => ({ reference: `${r.resourceType}/${r.id}` })), recorded: new Date().toISOString(),
        meta: { extension: [{ url: "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path", valueString: "target" }] },
        activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: "UPDATE", display: "revise" }] },
        reason: [{ text: `scripts/mirror-jira.ts: ${why}` }], agent: [{ who: { display: "HL7 Jira mirror" } }],
      }, request: { method: "POST", url: "Provenance" } },
    ],
  });
  txCount++; written += resources.length;
}

// ---------- read the export ----------
const t0 = Date.now();
const db = new Database(DB, { readonly: true });
const projectOf = (key: string) => key.split("-")[0];
const docs = new Map<string, any[]>();
for (const row of db.query("SELECT key, data FROM issues ORDER BY key").iterate() as Iterable<{ key: string; data: string }>) {
  const p = projectOf(row.key);
  (docs.get(p) ?? docs.set(p, []).get(p)!).push(JSON.parse(row.data));
}
const wanted = opt("--projects")?.split(",").map((x) => x.trim().toUpperCase()) ?? [...docs.keys()];
for (const p of wanted) if (!docs.has(p)) console.warn(`project ${p} is not in ${DB}; export it first (fhir-community-search: bun run jira:download --project ${p})`);
const byNum = (k: string) => Number(k.split("-")[1] ?? 0);
for (const [p, ds] of docs) { ds.sort((a, b) => byNum(a.key) - byNum(b.key)); if (LIMIT) docs.set(p, ds.slice(-LIMIT)); }
const projects = wanted.filter((p) => docs.has(p));
console.log(`read ${projects.map((p) => `${p} ${docs.get(p)!.length}`).join(", ")} issues in ${Date.now() - t0} ms`);

// ---------- trackers ----------
function trackerFor(p: string, ds: any[], old?: any): Tracker {
  const states = new Map<string, WorkflowState>(), res = new Map<string, TrackerResolution>(), types = new Map<string, TrackerType>();
  const options = new Map<string, Set<string>>();
  for (const d of ds) {
    if (d.status) {
      const cat = d.status_category === "done" ? "done" : d.status_category === "new" ? "new" : "indeterminate";
      if (!states.has(slug(d.status))) states.set(slug(d.status), { code: slug(d.status), name: d.status, category: cat, taskStatus: cat === "done" ? "completed" : cat === "new" ? "ready" : "in-progress", ...(cat !== "done" ? { column: d.status } : {}) });
    }
    if (d.resolution && !res.has(slug(d.resolution))) res.set(slug(d.resolution), { code: slug(d.resolution), name: d.resolution, taskStatus: /retract|withdraw|duplicate|not persuasive/i.test(d.resolution) ? "cancelled" : "completed" });
    if (d.issue_type && !types.has(slug(d.issue_type))) types.set(slug(d.issue_type), { code: slug(d.issue_type), name: d.issue_type, pickable: true });
    for (const [prop, , type] of FIELDS) if (type === "choice") for (const v of fieldValues(d, prop)) (options.get(prop) ?? options.set(prop, new Set()).get(prop)!).add(v);
  }
  const order = (s: WorkflowState) => ({ new: 0, indeterminate: 1, done: 2 })[s.category];
  const oldCounter = old?.extension?.find((e: any) => e.url === EXT.trackerCounter)?.valueInteger ?? 0;
  return {
    id: `tracker-${p.toLowerCase()}`, key: p, name: PROJECT_NAME[p] ?? p, readOnly: true, source: `${JIRA}/projects/${p}`,
    description: `Mirrored from HL7 Jira (${JIRA}/projects/${p}): read-only here; discuss and change issues in Jira.`,
    counter: Math.max(oldCounter, ...ds.map((d) => byNum(d.key))),
    states: [...states.values()].sort((a, b) => order(a) - order(b) || flow(a) - flow(b)),
    resolutions: [...res.values()],
    types: [...types.values()],
    fields: FIELDS.filter(([prop]) => ds.some((d) => fieldValues(d, prop).length)).map(([prop, name, type, multiple]) => ({
      key: fieldKey(name), name, type, multiple, ...(options.get(prop)?.size && options.get(prop)!.size <= 400 ? { options: [...options.get(prop)!].sort() } : {}),
    })),
  };
}
function fieldValues(d: any, prop: string): string[] {
  const vs = asList(d[prop]);
  if (prop === "work_group") return vs.map((v) => WORK_GROUPS[v] ?? v);
  if (prop === "vote_date") return vs.map((v) => v.slice(0, 10));
  return vs;
}

// ---------- read the server ----------
const existingTrackers = new Map((await all(`Basic?code=${encodeURIComponent(CS_KIND + "|tracker")}&_count=200`)).map((b: any) => [b.id, b]));
const groups = await all(`Group?identifier=${encodeURIComponent(SYS_SPACE_KEY + "|")}&_count=500`);
const groupByKey = new Map(groups.map((g: any) => [g.identifier.find((i: any) => i.system === SYS_SPACE_KEY).value as string, g]));
const people = await all("Practitioner?_count=1000&_elements=id,name");
const byName = new Map<string, string>();
// Prefer accounts people use, then the Confluence port's imported ones.
for (const pr of [...people].sort((a, b) => Number(a.id.startsWith("cf-") || a.id.startsWith("jira-")) - Number(b.id.startsWith("cf-") || b.id.startsWith("jira-")))) {
  const n = pr.name?.[0]?.text?.trim().toLowerCase();
  if (n && !byName.has(n)) byName.set(n, pr.id);
}
const existingIds = new Set(people.map((p: any) => p.id));

// ---------- people ----------
const newPeople = new Map<string, any>();
const personId = new Map<string, string>();
function person(u: any): string | undefined {
  if (!u?.username && !u?.name) return undefined;
  const k = (u.username ?? u.name).toLowerCase();
  if (personId.has(k)) return personId.get(k);
  const id = (u.name && byName.get(u.name.trim().toLowerCase())) ?? `jira-${slug(u.username ?? u.name)}`;
  personId.set(k, id);
  if (!existingIds.has(id) && !newPeople.has(id)) {
    newPeople.set(id, {
      resourceType: "Practitioner", id, active: false, name: [{ text: u.name ?? u.username }],
      extension: [importSourceExt({ url: `${JIRA}/secure/ViewProfile.jspa?name=${encodeURIComponent(u.username ?? "")}`, title: u.name, imported: TODAY, note: "Imported HL7 Jira account (no sign-in)" })],
    });
  }
  return id;
}
const handle = (username: string) => personId.get(username.toLowerCase()) ?? `jira-${slug(username)}`;

// ---------- spaces ----------
const spaceWrites: any[] = [];
const fallback = groupByKey.get(FALLBACK.key) ?? {
  resourceType: "Group", id: FALLBACK.id, identifier: [{ system: SYS_SPACE_KEY, value: FALLBACK.key }], type: "practitioner", actual: true, name: FALLBACK.name,
  extension: [{ url: EXT.projectDesc, valueMarkdown: "Issues mirrored from HL7 Jira whose work group has no space here yet (and issues with no work group)." }, { url: EXT.projectColor, valueString: "#44546F" }, { url: EXT.projectSource, valueUrl: JIRA }],
};
const spaceOfWg = (wg?: string) => {
  const key = wg ? WORK_GROUP_SPACE[wg] : undefined;
  const g = key ? groupByKey.get(key) : undefined;
  return g ?? fallback;
};
const mapping = new Map<string, { space: string; issues: number }>();

// ---------- issues ----------
const LINK: Record<string, IssueLink["type"]> = { duplicate: "duplicates", related: "relates to" };
function issueFor(d: any, tr: Tracker, known: Set<string>, deferred: Set<string>): any {
  const g = spaceOfWg(asList(d.work_group)[0]);
  const fields: Record<string, string[]> = {};
  for (const [prop, name, type] of FIELDS) {
    if (!tr.fields.some((f) => f.name === name)) continue;
    const vs = fieldValues(d, prop).map((v) => (type === "markdown" ? jiraToMarkdown(v, { user: handle }) : v));
    if (vs.length) fields[fieldKey(name)] = vs;
  }
  const links: IssueLink[] = [];
  let partial = false;
  for (const l of d.links || []) {
    if (l.derived || l.direction !== "out" || !l.key || l.key === d.key) continue;
    const type: IssueLink["type"] = LINK[l.relation] ?? (/block/i.test(l.label ?? "") ? (/is blocked/i.test(l.label) ? "is blocked by" : "blocks") : /duplicat/i.test(l.label ?? "") ? "duplicates" : "relates to");
    if (!known.has(l.key)) { if (docsByKey.has(l.key)) { partial = true; deferred.add(d.key); } continue; }
    if (!links.some((x) => x.target === taskId(l.key) && x.type === type)) links.push({ type, target: taskId(l.key) });
  }
  const status = slug(d.status ?? "none");
  const issue: Issue = {
    id: taskId(d.key), key: d.key, tracker: tr.id, space: g.id, summary: d.summary ?? d.key,
    description: jiraToMarkdown(d.description, { user: handle }), type: slug(d.issue_type ?? "issue"), status,
    done: tr.states.find((s) => s.code === status)?.category === "done", resolution: d.resolution ? slug(d.resolution) : undefined,
    priority: PRIORITY[(d.priority ?? "medium").toLowerCase()] ?? "urgent", assignee: person(d.assignee), reporter: person(d.reporter),
    labels: asList(d.labels).map((x) => x.toLowerCase()), fields, rank: byNum(d.key), links,
    created: fhirTime(d.created_at)!, updated: fhirTime(d.updated_at ?? d.created_at)!, resolved: fhirTime(d.resolved_at), source: d.url ?? `${JIRA}/browse/${d.key}`,
  };
  const t = issueToTask(issue, tr);
  if (!issue.resolved && issue.done) delete t.executionPeriod.end;
  t.extension.push(importSourceExt({ url: issue.source, title: d.key, lastEdited: issue.updated, imported: TODAY, note: `${MIRROR_VERSION}${partial ? " (links pending)" : ""}` }));
  stampNarrative(t);
  return t;
}
function commentsFor(d: any): any[] {
  // Two comments by one person in the same second (a double post) get -2, -3… in Jira's order.
  const used = new Map<string, number>();
  return (d.comments || []).map((c: any) => {
    const who = person(c.author);
    const base = `jira-c-${createHash("sha1").update(`${d.key}|${c.created_at}|${c.author?.username ?? ""}`).digest("hex").slice(0, 20)}`;
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    const id = n === 1 ? base : `${base}-${n}`;
    return {
      resourceType: "Communication", id, status: "completed", partOf: [{ reference: `Task/${taskId(d.key)}` }],
      ...(who ? { sender: { reference: `Practitioner/${who}` } } : {}), sent: fhirTime(c.created_at),
      payload: [{ contentString: jiraToMarkdown(c.body, { user: handle }) || "(empty)" }],
    };
  });
}
const docsByKey = new Map<string, any>();
for (const p of projects) for (const d of docs.get(p)!) docsByKey.set(d.key, d);

// What the server has: each mirrored issue's import stamp (Jira's updated time and the mirror version).
const stampOf = (t: any) => {
  const e = (t.extension || []).find((x: any) => x.url === CAT_EXT_GROUP.importSource);
  const v = (u: string) => e?.extension?.find((x: any) => x.url === u);
  return `${v("last-edited")?.valueDateTime ?? ""}|${v("note")?.valueString ?? ""}`;
};
const summary: string[] = [];
const BATCH = 80;
// What the server holds of every mirrored project (links cross projects: an HTA issue may point at FHIR).
const onServerOf = new Map<string, any[]>();
/** Projects read incrementally: every issue of theirs not read is on the server, unchanged. */
const incremental = new Map<string, Set<string>>();
const LEAN = "_elements=identifier,extension,label";
const jiraTime = (s?: string) => Date.parse(String(s ?? "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
for (const p of projects) {
  const id = `tracker-${p.toLowerCase()}`;
  if (!existingTrackers.has(id)) { onServerOf.set(p, []); continue; }
  const [newest] = FULL || LIMIT ? [] : (await fhir("GET", `Task?tracker=Basic/${id}&_sort=-modified&_count=1&${LEAN},lastModified`)).entry?.map((e: any) => e.resource) ?? [];
  if (!newest || !stampOf(newest).endsWith(`|${MIRROR_VERSION}`)) {
    onServerOf.set(p, await all(`Task?tracker=Basic/${id}&_count=1000&${LEAN}`));
    continue;
  }
  // Jira's changes since the newest issue mirrored (a day's margin for clock skew and late indexing).
  const since = Date.parse(newest.lastModified) - 86_400_000;
  const keys = docs.get(p)!.filter((d) => !(jiraTime(d.updated_at) < since)).map((d) => d.key);
  const got: any[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    const b = await fhir("GET", `Task?identifier=${keys.slice(i, i + 100).map((k) => encodeURIComponent(`https://stoke.exe.xyz/fhir/sid/issue-key|${k}`)).join(",")}&_count=100&${LEAN}`);
    got.push(...(b.entry || []).map((e: any) => e.resource));
  }
  onServerOf.set(p, got);
  incremental.set(p, new Set(keys));
  console.log(`${p}: ${keys.length} issues changed in Jira since ${new Date(since).toISOString().slice(0, 16)} (the newest mirrored, less a day); ${got.length} of them on the server`);
}
const serverStamp = new Map([...onServerOf.values()].flat().map((t: any) => [t.id, stampOf(t)]));
const known = new Set<string>([...onServerOf.values()].flat().map((t: any) => t.identifier?.find((i: any) => i.system?.endsWith("issue-key"))?.value).filter(Boolean));
// An incremental project's other issues are on the server already (an earlier run wrote them).
for (const p of incremental.keys()) { const read = new Set(onServerOf.get(p)!.map((t: any) => t.id)); for (const d of docs.get(p)!) if (!read.has(taskId(d.key)) && !serverStamp.has(taskId(d.key))) known.add(d.key); }
/** Issues whose links name an issue written later (in this or a later project): written again at the end. */
const deferredAll = new Map<string, Tracker>();
let batch: any[] = [];
for (const p of projects) {
  const ds = docs.get(p)!;
  const tr = trackerFor(p, ds, existingTrackers.get(`tracker-${p.toLowerCase()}`));
  const trB = trackerToBasic(tr);
  const t1 = Date.now();
  if (!existingTrackers.has(tr.id) || !same(trB, existingTrackers.get(tr.id))) await writeBatch([trB], `tracker ${p}`);
  const onServer = onServerOf.get(p)!;
  const deferred = new Set<string>();
  let changed = 0, comments = 0;
  const flush = async () => { await writeBatch(batch, `${p} issues and comments`); batch = []; };
  // First the people and spaces the issues will point at (HAPI checks every reference).
  const spacesUsed = new Set<string>();
  for (const d of ds) {
    for (const u of [d.reporter, d.assignee, ...(d.comments || []).map((c: any) => c.author)]) person(u);
    const wg = asList(d.work_group)[0];
    const key = spaceOfWg(wg).identifier[0].value;
    spacesUsed.add(key);
    const label = `${wg ?? "(none)"} -> ${key}`;
    const m = mapping.get(label) ?? { space: key, issues: 0 };
    m.issues++; mapping.set(label, m);
  }
  if (newPeople.size) {
    const ps = [...newPeople.values()];
    for (let i = 0; i < ps.length; i += 200) await writeBatch(ps.slice(i, i + 200), "mirrored Jira accounts");
    console.log(`  ${ps.length} accounts ${DRY ? "would be " : ""}added`);
    for (const id of newPeople.keys()) existingIds.add(id);
    newPeople.clear();
  }
  // The spaces: the fallback, and every space that holds this tracker's issues lists the tracker.
  for (const key of spacesUsed) {
    const g = key === FALLBACK.key ? fallback : groupByKey.get(key);
    if (!g) continue;
    const uses = (g.extension || []).filter((e: any) => e.url === EXT.spaceTracker).map((e: any) => e.valueReference.reference);
    if (uses.includes(`Basic/${tr.id}`) && g.meta) continue;
    const next = { ...g, extension: [...(g.extension || []).filter((e: any) => e.url !== EXT.spaceTracker), ...[...uses, `Basic/${tr.id}`].filter((x, k, a) => a.indexOf(x) === k).map((reference) => ({ url: EXT.spaceTracker, valueReference: { reference } }))] };
    spaceWrites.push(next);
    if (key === FALLBACK.key) Object.assign(fallback, next, { meta: { versionId: "x" } }); else groupByKey.set(key, { ...next, meta: g.meta });
  }
  if (spaceWrites.length) { await writeBatch(spaceWrites.map(({ meta: _m, ...g }) => g), "spaces that hold mirrored issues"); spaceWrites.length = 0; }
  for (const d of ds) {
    if (incremental.has(p) && !incremental.get(p)!.has(d.key)) continue; // unchanged in Jira since the last run
    const t = issueFor(d, tr, known, deferred);
    known.add(d.key);
    if (serverStamp.get(t.id) === stampOf(t)) continue;
    const cs = commentsFor(d);
    changed++; comments += cs.length;
    batch.push(t, ...cs);
    if (batch.length >= BATCH) await flush();
    if (changed % 2000 === 0) console.log(`  ${p}: ${changed} issues written (${Math.round((Date.now() - t1) / 1000)} s)`);
  }
  await flush();
  for (const key of deferred) deferredAll.set(key, tr);
  // Issues that left Jira: noted with a label, never deleted. An incremental run reads the whole tracker
  // only when the server holds more issues than Jira plus those already noted.
  const inJira = new Set(ds.map((d) => taskId(d.key)));
  let whole = onServer;
  if (incremental.has(p) && !DRY) {
    const count = async (q: string) => (await fhir("GET", `Task?tracker=Basic/${tr.id}${q}&_summary=count`)).total ?? 0;
    const [onSrv, noted] = await Promise.all([count(""), count(`&label=${encodeURIComponent("https://stoke.exe.xyz/fhir/CodeSystem/label|removed-from-jira")}`)]);
    whole = onSrv > ds.length + noted ? await all(`Task?tracker=Basic/${tr.id}&_count=1000&${LEAN}`) : [];
  }
  const gone = LIMIT ? [] : whole.filter((t: any) => !inJira.has(t.id) && !(t.extension || []).some((e: any) => e.url === EXT.label && e.valueCoding?.code === "removed-from-jira"));
  for (const t of gone) {
    const full = await fhir("GET", `Task/${t.id}`);
    full.extension.push({ url: EXT.label, valueCoding: { system: "https://stoke.exe.xyz/fhir/CodeSystem/label", code: "removed-from-jira" } });
    batch.push(full);
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  summary.push(`${p}: ${ds.length} issues in Jira, ${changed} ${DRY ? "would be written" : "written"} (${comments} comments), ${gone.length} noted as removed; ${Math.round((Date.now() - t1) / 1000)} s`);
  console.log(summary.at(-1));
}
// Links to issues written after the one that names them: those issues again, now with every link
// (only if that changes them: a link to an issue that is in no mirrored project stays out).
let relinked = 0;
for (const [key, tr] of deferredAll) {
  const t = issueFor(docsByKey.get(key), tr, known, new Set());
  if (serverStamp.get(t.id) === stampOf(t) && !DRY) continue;
  batch.push(t); relinked++;
  if (batch.length >= BATCH) { await writeBatch(batch, "forward links"); batch = []; }
}
await writeBatch(batch, "forward links");
summary.push(`${relinked} issues rewritten with links to issues written after them`);
console.log(`\nwork group -> space:\n${[...mapping].sort((a, b) => b[1].issues - a[1].issues).map(([k, m]) => `  ${k}: ${m.issues}`).join("\n")}`);
console.log(`\n${summary.join("\n")}\n${DRY ? "would write" : "wrote"} ${written} resources in ${txCount} transactions, ${Math.round((Date.now() - t0) / 1000)} s`);
