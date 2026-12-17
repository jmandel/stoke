import { content } from "../src/port/contentPolicy";
import { ambiguousCutoff, suffixFacts } from "../src/port/jiraRefresh";
import { votePeople } from "../src/port/votePeople";
import {reviewedPeople, reviewedJira} from "../src/port/reviewedPeople";
import { account } from "../src/port/importIdentity";
import {publicReplacer} from "./public-text";
// Mirror HL7 Jira projects into Stoke as live trackers whose issues have a Stoke history
// (docs/confluence-port.md "Jira", docs/workflows.md "Importing history").
//
//   bun scripts/mirror-jira.ts <hapi-base> --db <jira-export.db> [--db <another.db>] [--projects FHIR,HTA,UP,PSS,CDA,BALDEF,BALLOT] [--mode bulk|replay]
//       [--previous-db <earlier Jira export matching the current mirror>]
//       [--app <stoke base> --concurrency 8] [--keys FHIR-1,FHIR-2] [--limit N] [--dry-run]
//   e.g. bun scripts/mirror-jira.ts http://localhost:18081/fhir --db ~/hobby/fhir-community-search/exports/community.db
//        STOKE_IMPORT_SECRET=… bun scripts/mirror-jira.ts http://localhost:18081/fhir --db … --mode replay --app http://localhost:8000
//
// Reads the SQLite database Josh's fhir-community-search writes (`bun run jira:download`, table `issues`,
// one JSON document per issue). Run scripts/migrate-workflows.ts first: it writes the shared workflows
// (FHIR specification feedback, HTA, UTG proposal, PSS), their forms and the HL7 Jira field set.
//  - One tracker per project: Basic tracker-<key>, key prefix = the project key (keys stay as in Jira),
//    on its workflow and the HL7 field set, source https://jira.hl7.org/projects/<KEY>. Not read-only:
//    after the import the issues are ordinary issues (triage, resolve, reopen them in Stoke).
//  - Each issue is replayed (src/workflow/replay.ts): Create with the reporter at the created time, then
//    each status change as the workflow's transition, its form answered with the values Jira had, by the
//    person, at the time; then an edit for labels, links and fields Jira set outside its steps; comments at
//    their own times. The snapshot has no change history, so the steps are synthesised (shortest allowed
//    path, plausible times) and say so in their note and Provenance; a document with `changelog` is
//    followed instead. Required form items Jira did not require then are waived and named in the
//    Provenance; a move the workflow does not allow is reported, never forced.
//  - Two modes, the same result: `replay` goes through the proxy ($create, $transition, PUT) with the
//    import credential (STOKE_IMPORT_SECRET: Authorization: Bearer stoke-import.<secret>, X-Stoke-Acting-As,
//    X-Stoke-Time), issues in parallel; `bulk` (default) runs the same engine here and writes the end state
//    to HAPI directly: the Task's last version, every record, comment and Provenance, with the same ids
//    and times (the Task's own version history is the one difference: one version instead of one per step).
//  - Ids: Task jira-<key>; record jr-<key>-<hash of transition and time>; comment jira-c-<hash>.
//  - People: an existing account with the same name is reused, else Practitioner jira-<username>
//    (inactive, no sign-in); a change by nobody known is by jira-unknown.
//  - Spaces: an issue is owned by the space of its Work Group (src/port/jiraSpaces.ts), else JIRA.
//  - Refresh (a re-run): an issue whose Jira `updated` and mirror version are those of its last import is
//    skipped. A changed one is replayed from where Stoke has it: changelog entries newer than the last
//    import, or (no changelog) the shortest allowed path to Jira's new state, and newer comments. If the
//    issue was changed in Stoke since its import (a Provenance after it by a person who is not the
//    importer), Stoke and Jira have diverged: the issue is reported and left alone. An issue that left
//    Jira gets the label removed-from-jira and is never deleted.
//  - Re-import (an issue a previous mirror version wrote, e.g. a history synthesised before the changelogs
//    were exported): unless someone other than the importer ever changed it in Stoke (then it is reported
//    and left alone), its old transition records and Provenance, and its comments' Provenance, are deleted in
//    the transaction that writes the new history; deleted resources are expunged every --expunge-every
//    issues (default 2000), so the database does not grow by the old history.
//  - Restricted issues (a Jira security level: fields.security, or security / security_level in a
//    flattened export) are dropped as they are read, before anything is planned or written: only their
//    count is printed (keys go to --restricted-keys <file> if asked, never their content). Ones a server
//    already holds halt the import before writing. Also honor the restricted table across exports.
import { Database } from "bun:sqlite";
import { jiraSpaceLookup } from "../src/port/jiraSpaces";
import {jiraSelection} from "../src/port/jiraExport";
import {
  CS_KIND, EXT, SYS_SPACE_KEY, basicToTracker, issueToTask, taskToIssue, trackerToBasic, type Issue,
} from "../src/model";
import { CAT_EXT_GROUP, importSourceExt } from "../src/connectathon/model";
import { jiraToMarkdown } from "../src/port/jira";
import { loadServerLinks, serverResolver } from "../src/port/serverLinks";
import { jiraTemplates as TEMPLATE } from "../src/workflow/jira-projects";
import type { Template } from "../src/workflow/templates";
import {
  fhirTime, IMPORTER, JIRA, MIRROR_VERSION, backfillMeetingFields, currentMirrorMapping, Planner, draftTaskOf, stampDone, withFinalStamp, editedIssue, endDiff, factsOf, needsEdit, planIssue, responseOf, simulate, slug, taskIdOf,
  type Facts, type People, type Plan, type Simulated,
} from "../src/workflow/replay";

const args = process.argv.slice(2);
const HAPI = (args[0] ?? "").replace(/\/$/, "");
const opt = (n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
/** One or more exports (--db may repeat or list files with commas): a later file's copy of an issue wins. */
const DBS = args.flatMap((a, i) => (args[i - 1] === "--db" ? a.split(",") : [])).map((x) => x.trim()).filter(Boolean);
const DB = DBS.join(", ");
const DRY = args.includes("--dry-run");
const MODE = (opt("--mode") ?? "bulk") as "bulk" | "replay";
const APP = opt("--app")?.replace(/\/$/, "");
const CONC = Number(opt("--concurrency") ?? 8);
/** Bulk mode: transactions in flight at once (HAPI and Postgres keep up with a few). */
const WRITERS = Number(opt("--writers") ?? 4);
const EXPUNGE_EVERY = Number(opt("--expunge-every") ?? 2000);
let replaced = 0, replacedTotal = 0;
/**
 * --fresh: every issue is written as a first import (its Task, records, comments and Provenance put again),
 * whatever its stamp, and nothing is deleted. For a server whose earlier import's records and Provenance
 * were already removed (e.g. by a delete-expunge of the importer's historical times); never on its own.
 */
const FRESH = args.includes("--fresh");
const BACKFILL_ONLY = args.includes("--backfill-only");
if (BACKFILL_ONLY && (FRESH || MODE !== "bulk")) throw Error("--backfill-only requires bulk mode without --fresh");
const LIMIT = Number(opt("--limit") ?? 0);
const KEYS = opt("--keys")?.split(",").map((k) => k.trim().toUpperCase());
const SECRET = process.env.STOKE_IMPORT_SECRET;
if (!HAPI || HAPI.startsWith("--") || !DB) { console.error("usage: bun scripts/mirror-jira.ts <hapi-base> --db <jira-data.db> [--projects FHIR,HTA,UP,PSS,CDA,BALDEF,BALLOT] [--mode bulk|replay --app <stoke base>] [--keys K-1,K-2] [--limit N] [--dry-run]"); process.exit(2); }
if (/stoke\.exe\.xyz/.test(HAPI)) throw new Error("Give HAPI itself (e.g. http://localhost:18081/fhir), never production");
if (MODE === "replay" && (!APP || !SECRET)) throw new Error("--mode replay needs --app <stoke base> and STOKE_IMPORT_SECRET (the app's import credential)");
const TODAY = new Date().toISOString().slice(0, 10);

/** Jira project names (JQL may say project = "FHIR Specification Feedback"), and each project's workflow. */
const PROJECT_NAME: Record<string, string> = { CDA: "CDA Specification Feedback", BALLOT: "Ballot Submissions", BALDEF: "Ballot Definition", FHIR: "FHIR Specification Feedback", PSS: "Project Scope Statement", UP: "UTG Proposals", HTA: "HL7 Terminology Authority" };
const FALLBACK = { id: "jira-other", key: "JIRA", name: "HL7 Jira: other work groups" };
const UNKNOWN = { id: "jira-unknown", name: "HL7 Jira (unknown person)" };
const byNum = (k: string) => Number(k.split("-")[1] ?? 0);

// ---------- HAPI ----------
async function fhir(method: string, path: string, body?: any) {
  for (let tries = 0; ; tries++) {
    const r = await fetch(path.startsWith("http") ? path : `${HAPI}/${path}`, {
      method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}) }, body: body ? JSON.stringify(body, publicReplacer) : undefined,
    });
    const t = await r.text();
    if (r.ok) return t ? JSON.parse(t) : null;
    if (r.status >= 500 && tries < 3) { await Bun.sleep(2000 * (tries + 1)); continue; }
    // Two transactions in flight deleting one old Provenance (an earlier mirror wrote one for many issues): the loser retries (a transaction is all or nothing).
    if (r.status === 409 && /HAPI-0550|could not execute batch|HAPI-0389|ResourceVersionConflict/.test(t) && tries < 5) { await Bun.sleep(500 + Math.random() * 1500 * (tries + 1)); continue; }
    throw new Error(`${method} ${path.slice(0, 120)} -> ${r.status} ${t.slice(0, 800)}`);
  }
}
import {scanAll} from "../src/scan";
const all=(path:string)=>scanAll(path,p=>fhir("GET",p));
const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canon(v[k])])) : v;
const same = (a: any, b: any) => JSON.stringify(canon({ ...a, meta: undefined, text: undefined })) === JSON.stringify(canon({ ...b, meta: undefined, text: undefined }));
const clean = (r: any) => JSON.parse(JSON.stringify(r).replace(/\\u0000/g, "")); // Postgres refuses NUL characters, which Jira text sometimes holds

let txCount = 0, written = 0;
/** Write resources (PUT by id; Provenance POSTed) in one transaction, with one Provenance for the batch's direct writes when `why` is given. */
async function writeBatch(resources: any[], why?: string, matchVersion = false) {
  if (!resources.length) return;
  if (DRY) { written += resources.length; return; }
  await fhir("POST", "", {
    resourceType: "Bundle", type: "transaction",
    entry: [
      ...resources.map((r) => (r.__delete ? { request: { method: "DELETE", url: r.__delete } } : r.id ? { resource: clean(r), request: { method: "PUT", url: `${r.resourceType}/${r.id}`, ...(matchVersion ? { ifMatch: `W/"${r.meta.versionId}"` } : {}) } } : { resource: clean(r), request: { method: "POST", url: r.resourceType } })),
      ...(why ? [{ resource: {
        resourceType: "Provenance", target: resources.filter((r) => r.id && !r.__delete).map((r) => ({ reference: `${r.resourceType}/${r.id}` })), recorded: new Date().toISOString(),
        meta: { extension: [{ url: "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path", valueString: "target" }] },
        activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: "UPDATE", display: "revise" }] },
        reason: [{ text: `scripts/mirror-jira.ts: ${why}` }], agent: [{ who: { display: "HL7 Jira mirror" } }],
      }, request: { method: "POST", url: "Provenance" } }] : []),
    ],
  });
  txCount++; written += resources.filter((r) => !r.__delete).length;
}

// ---------- read the export ----------
const t0 = Date.now();
const docs = new Map<string, any[]>();
import { CommentCredits } from "../src/port/sourceCredits";
import { JiraCommentAccounts } from "../src/port/jiraAccounts";
const jiraAccounts = process.env.STOKE_REVIEWED_PEOPLE ? new JiraCommentAccounts() : undefined;
const {byKey,excluded,include,connectBallots}=jiraSelection(jiraAccounts, "full", "required");
const selectedProjects=opt("--projects")?.split(",").map(k=>k.trim().toUpperCase());
if (MODE==="replay" && selectedProjects?.some(k=>k==="BALLOT" || k==="BALDEF")) throw Error("Use --mode bulk to preserve Jira ballot updates without attributing unobserved transitions.");
const readProjects = selectedProjects && new Set(selectedProjects);
if(readProjects?.has("BALLOT"))readProjects.add("BALDEF");
for (const path of DBS) {
  const db = new Database(path, { readonly: true });
  try { include(db,readProjects); } finally { db.close(); }
}
if(!readProjects||readProjects.has("BALLOT")){
  const {records,matched}=connectBallots();
  if(records)console.log(matched,"of",records,"ballot records match a unique ballot code");
}
const restricted=[...excluded];
for (const [key, d] of byKey) { const p = key.split("-")[0]; (docs.get(p) ?? docs.set(p, []).get(p)!).push(d); }
const withHistory = [...byKey.values()].filter((d) => d.changelog?.histories?.length).length;
console.log(`${byKey.size} issues from ${DBS.length} export${DBS.length === 1 ? "" : "s"}, ${withHistory} with Jira's change history (the rest are synthesised)`);
console.log(`excluded ${restricted.length} restricted keys (security fields or restriction table)`);
if (opt("--restricted-keys")) await Bun.write(opt("--restricted-keys")!, restricted.join("\n") + (restricted.length ? "\n" : ""));
const wanted = selectedProjects ?? [...docs.keys()].filter((p) => content.jira.mirrorDefaults.includes(p));
for (const p of wanted) if (!docs.has(p)) console.warn(`project ${p} is not in ${DB}; export it first (fhir-community-search: bun run jira:download --project ${p})`);
for (const p of wanted) if (!TEMPLATE[p]) throw new Error(`project ${p} has no workflow here (src/workflow/hl7.ts): ${Object.keys(TEMPLATE).join(", ")}`);
for (const [p, ds] of docs) {
  ds.sort((a, b) => byNum(a.key) - byNum(b.key));
  docs.set(p, KEYS ? ds.filter((d) => KEYS.includes(d.key)) : LIMIT ? ds.slice(-LIMIT) : ds);
}
const projects = wanted.filter((p) => docs.has(p));
console.log(`read ${projects.map((p) => `${p} ${docs.get(p)!.length}`).join(", ")} issues in ${Date.now() - t0} ms (${MODE}${DRY ? ", dry run" : ""})`);

// ---------- what the server has ----------
for (const p of projects) {
  const id = TEMPLATE[p].workflow.id;
  if (!(await fhir("GET", `Basic/${id}`).catch(() => undefined))) throw new Error(`Basic/${id} (workflow ${TEMPLATE[p].workflow.name}) is missing: run scripts/migrate-workflows.ts first`);
}
const existingTrackers = new Map((await all(`Basic?code=${encodeURIComponent(CS_KIND + "|tracker")}&_count=200`)).map((b: any) => [b.id, b]));
const groups = await all(`Group?identifier=${encodeURIComponent(SYS_SPACE_KEY + "|")}&_count=500`);
const groupByKey = new Map(groups.map((g: any) => [g.identifier.find((i: any) => i.system === SYS_SPACE_KEY).value as string, g]));
const practs = await all("Practitioner?_count=1000&_elements=id,name");
const nameOf = new Map<string, string>(practs.map((p: any) => [p.id, p.name?.[0]?.text ?? p.id]));
const reviewed = reviewedPeople(practs);
const byName = new Map<string, string>();
// Prefer accounts people use, then the Confluence port's imported ones.
for (const pr of [...practs].sort((a, b) => Number(a.id.startsWith("cf-") || a.id.startsWith("jira-")) - Number(b.id.startsWith("cf-") || b.id.startsWith("jira-")))) {
  const n = pr.name?.[0]?.text?.trim().toLowerCase();
  if (n && !byName.has(n)) byName.set(n, pr.id);
}

// ---------- people ----------
const newPeople = new Map<string, any>();
const personId = new Map<string, string>();
const reviewedActors = reviewed && reviewedJira(reviewed, UNKNOWN.id, jiraAccounts);
const people: People = reviewedActors ?? {
  fallback: UNKNOWN.id,
  id(u) {
    if (!u?.username && !u?.name) return undefined;
    const k = (u.username ?? u.name)!.toLowerCase();
    if (personId.has(k)) return personId.get(k);
    const name = u.name && account.label(u.name);
    const display = name ?? account.label(u.username!);
    const id = (name && byName.get(name.trim().toLowerCase())) ?? `jira-${slug(account.label(u.username ?? u.name!))}`;
    personId.set(k, id);
    if (!nameOf.has(id) && !newPeople.has(id)) {
      newPeople.set(id, {
        resourceType: "Practitioner", id, active: false, name: [{ text: display }],
        extension: [importSourceExt({ url: account.masked(u.username) ? JIRA : `${JIRA}/secure/ViewProfile.jspa?name=${encodeURIComponent(u.username ?? "")}`, title: name, imported: TODAY, note: "Imported HL7 Jira account (no sign-in)" })],
      });
      nameOf.set(id, display ?? id);
    }
    return id;
  },
  handle: (username: string) => personId.get(username.toLowerCase()) ?? `jira-${slug(account.label(username))}`,
};
// Resolve email-based mentions before converting descriptions, even if the
// first mention precedes the reporter whose name matches a Confluence user.
if (process.env.STOKE_SPACES === "public") {
  const register = (u: any) => { if (account.masked(u?.username)) people.id(u); };
  for (const p of projects) for (const d of docs.get(p)!) {
    register(d.reporter); register(d.assignee);
    if (!d.reporter) register(d.creator);
    for (const c of d.comments ?? []) register(c.author);
    for (const h of d.changelog?.histories ?? []) register(h.author);
  }
}
if (!nameOf.has(IMPORTER.id)) { newPeople.set(IMPORTER.id, { resourceType: "Practitioner", id: IMPORTER.id, active: false, name: [{ text: IMPORTER.name }] }); nameOf.set(IMPORTER.id, IMPORTER.name); }
if (!nameOf.has(UNKNOWN.id)) { newPeople.set(UNKNOWN.id, { resourceType: "Practitioner", id: UNKNOWN.id, active: false, name: [{ text: UNKNOWN.name }] }); nameOf.set(UNKNOWN.id, UNKNOWN.name); }
// Links to ported Confluence pages and mirrored issues point inside Stoke (src/port/links.ts).
import {createLegacyWikiResolver} from "../src/port/legacyWiki";
const workspaceLinks = await loadServerLinks(all);
const serverLinks = serverResolver(workspaceLinks);
serverLinks.legacyWiki = createLegacyWikiResolver([...workspaceLinks.pages.values()]
  .filter(p=>/^cf-\d+$/.test(p.id))
  .map(p=>({id:p.id.slice(3),title:p.title,space:{key:p.group?.replace(/^cf-/,"").toUpperCase()??""}})));
const links = { ...serverLinks, issue: (k: string) => serverLinks.issue(k) || allKeys.has(k) }; // this run's issues count too
const toMarkdown = (s: string | null | undefined) => jiraToMarkdown(s, { user: people.handle, links });

// ---------- spaces ----------
const fallback = groupByKey.get(FALLBACK.key) ?? {
  resourceType: "Group", id: FALLBACK.id, identifier: [{ system: SYS_SPACE_KEY, value: FALLBACK.key }], type: "practitioner", actual: true, name: FALLBACK.name,
  extension: [{ url: EXT.projectDesc, valueMarkdown: "Issues mirrored from HL7 Jira whose work group has no space here yet (and issues with no work group)." }, { url: EXT.projectColor, valueString: "#44546F" }, { url: EXT.projectSource, valueUrl: JIRA }],
};
const spaceOf = jiraSpaceLookup(groups);

// ---------- plan every issue ----------
// The issues this run writes, and the mirrored issues already on the server (any project): links and
// duplicates may point at those; a link to anything else (a project not mirrored, a restricted issue) is dropped and counted.
const allKeys = new Set<string>(projects.flatMap((p) => docs.get(p)!.map((d) => d.key)));
const otherMirrored = new Set<string>();
for (const [id, b] of existingTrackers) {
  if (projects.some((p) => `tracker-${p.toLowerCase()}` === id) || !b.extension?.some((e: any) => e.url === EXT.trackerSource)) continue;
  for (const t of await all(`Task?tracker=Basic/${id}&_count=1000&_elements=identifier`)) { otherMirrored.add(t.id); const k = t.identifier?.find((i: any) => i.system?.endsWith("issue-key"))?.value; if (k) allKeys.add(k); }
}
const serverTasks = new Map<string, any>();
for (const p of projects) {
  const id = `tracker-${p.toLowerCase()}`;
  if (existingTrackers.has(id)) for (const t of await all(`Task?tracker=Basic/${id}&_count=1000`)) serverTasks.set(t.id, t);
}
for (const t of serverTasks.values()) { const k = t.identifier?.find((i: any) => i.system?.endsWith("issue-key"))?.value; if (k) allKeys.add(k); }
const heldRestricted = restricted.filter((k) => serverTasks.has(taskIdOf(k)) || otherMirrored.has(taskIdOf(k)) || allKeys.has(k));
if (heldRestricted.length) throw Error(`${heldRestricted.length} restricted issues exist in the prior mirror. Stop serving that copy and cleanly reseed the disposable instance before sharing it.`);
for (const k of restricted) allKeys.delete(k);
const stampOf = (t: any) => {
  const e = (t?.extension || []).find((x: any) => x.url === CAT_EXT_GROUP.importSource);
  const v = (u: string) => e?.extension?.find((x: any) => x.url === u);
  return { lastEdited: v("last-edited")?.valueDateTime as string | undefined, note: v("note")?.valueString as string | undefined };
};
/** Changed in Stoke since its import: a Provenance after the import by a person who is not the importer. */
async function divergedSince(taskId: string, since: string): Promise<string | undefined> {
  const path = `Provenance?target=Task/${taskId}&recorded=gt${encodeURIComponent(since)}&_elements=agent,recorded,activity&_count=100`;
  const first = await fhir("GET", path + "&_total=accurate");
  const rows = first.entry ?? [];
  const ps = rows.length === first.total ? rows.map((e: any) => e.resource) : await all(path);
  const p = ps.find((x: any) => (x.agent || []).some((a: any) => a.who?.reference?.startsWith("Practitioner/") && !(a.extension || []).some((e: any) => e.valueCoding?.code === "import")));
  return p ? `${p.activity?.text ?? p.activity?.coding?.[0]?.display ?? "changed"} at ${p.recorded}` : undefined;
}

// Issues an earlier mirror version wrote are re-imported, unless someone other than the importer changed them in Stoke.
const changedInStoke = new Map<string, string>();
{
  const older: string[] = [];
  for (const p of projects) for (const doc of docs.get(p)!) {
    const id = taskIdOf(doc.key), task = serverTasks.get(id);
    if (task && (FRESH || !currentMirrorMapping(stampOf(task).note, doc))) older.push(id);
  }
  let k = 0;
  await Promise.all(Array.from({ length: 12 }, async () => { while (k < older.length) { const id = older[k++]; const why = await divergedSince(id, "1900-01-01T00:00:00Z"); if (why) changedInStoke.set(id, why); } }));
  if (older.length) console.log(`${older.length} issues to check for local edits before migration; ${changedInStoke.size} changed in Stoke (left alone)`);
}
const problemCounts = new Map<string, number>();
const note = (p: string) => { const k = p.replace(/\b[A-Z]+-\d+\b/g, "<key>"); problemCounts.set(k, (problemCounts.get(k) ?? 0) + 1); };
interface Job { bylines?: CommentCredits; project: string; pl: Planner; f: Facts; plan: Plan; from?: any; space: any; rank: number; /** Written by an earlier mirror version: its old history goes. */ replace?: boolean }
const jobs: Job[] = [];
const backfills: any[] = [];
const dupDropped: string[] = [];
const diverged: string[] = [];
let unchanged = 0;
// Keep the earlier cut separate. It may establish an exact event prefix,
// never supply a missing current issue or override a current restriction.
const previousPath = opt("--previous-db");
const previous = previousPath && !FRESH ? jiraSelection(undefined, "full", "required") : undefined;
if (previous && previousPath) {
  const changed = new Set<string>();
  for (const [key, doc] of byKey) {
    const stamp = stampOf(serverTasks.get(taskIdOf(key)));
    if (stamp.lastEdited && stamp.lastEdited !== fhirTime(doc.updated_at)) changed.add(key);
  }
  if (changed.size) {
    const db = new Database(previousPath, { readonly: true });
    try { previous.include(db, readProjects, changed); } finally { db.close(); }
  }
}
for (const p of projects) {
  // The transition forms as the server has them (migrate-workflows.ts adds a new version when a template changes): responses answer the latest.
  const current = new Map<string, any>();
  for (const t of TEMPLATE[p].workflow.transitions) {
    const vs = ((await fhir("GET", `Questionnaire?url=${encodeURIComponent(t.form)}&_count=100`))?.entry || []).map((e: any) => e.resource).filter((q: any) => q.status === "active");
    const latest = vs.sort((a: any, b: any) => (parseInt(a.version ?? "1", 10) || 1) - (parseInt(b.version ?? "1", 10) || 1)).pop();
    if (!latest) throw new Error(`the form of ${t.name} (${t.form}) is not on the server: run scripts/migrate-workflows.ts first`);
    current.set(t.form, latest);
  }
  const pl = new Planner(TEMPLATE[p], `tracker-${p.toLowerCase()}`, p, current);
  for (const d of docs.get(p)!) {
    const f = factsOf(d, people, toMarkdown);
    // A duplicate of an issue that is not mirrored keeps its state, without the link (counted below).
    if (f.duplicateOf && !allKeys.has(f.duplicateOf)) { dupDropped.push(`${f.key} -> ${f.duplicateOf}`); f.duplicateOf = undefined; }
    if(f.submissionKey && !allKeys.has(f.submissionKey)) f.submissionKey=undefined;
    const cur = serverTasks.get(f.taskId);
    const st = stampOf(cur);
    const refresh = !FRESH && cur && currentMirrorMapping(st.note, d);
    if (refresh && st.lastEdited === f.updated) { unchanged++; continue; }
    // A refresh replays from where Stoke has the issue; an earlier mirror's snapshot (not replayed) is imported afresh.
    if (cur && !refresh && changedInStoke.has(f.taskId)) { diverged.push(`${f.key}: ${changedInStoke.get(f.taskId)} (not re-imported)`); continue; }
    if (!FRESH && MODE === "bulk" && cur && st.note === "mirror-jira v3" && st.lastEdited === f.updated) {
      backfills.push(backfillMeetingFields(cur, f, TODAY));
      continue;
    }
    if (refresh) {
      const why = await divergedSince(f.taskId, st.lastEdited ?? cur.meta.lastUpdated);
      if (why) { diverged.push(`${f.key}: ${why}`); continue; }
    }
    let facts = f, since = st.lastEdited;
    if (refresh) {
      const existing = taskToIssue(cur);
      if (existing.summary !== f.summary || (existing.description ?? "") !== f.description ||
          JSON.stringify(existing.fields.workgroup ?? []) !== JSON.stringify(f.end.fields.workgroup ?? [])) {
        diverged.push(f.key + ": review changed text or work group before refreshing");
        continue;
      }
      if (previous) {
        const prior = previous.byKey.get(f.key);
        try {
          if (!prior || !since) throw Error("Missing earlier issue");
          facts = suffixFacts(factsOf(prior, people, toMarkdown), f, since);
          since = undefined; // Even a same-instant new comment belongs to the suffix.
        } catch {
          diverged.push(f.key + ": source prefix changed or missing");
          continue;
        }
      } else if (!since || ambiguousCutoff(since, f)) {
        diverged.push(f.key + ": imprecise source time, supply --previous-db");
        continue;
      }
    }
    const plan = planIssue(pl, facts, refresh ? { from: taskToIssue(cur), since } : {});
    let bylines: CommentCredits | undefined;
    if (reviewed?.hasRepairs && reviewedActors && jiraAccounts) {
      if (cur && !refresh) throw Error("Use a fresh shadow for historical attribution. Existing history must be preserved.");
      // The ordinary suffix comparison uses the original bindings. Only
      // new comment steps carry repaired author credit, never transitions.
      const byId = new Map(f.comments.map((c, i) => [c.id, d.comments[i]]));
      for (const step of plan.steps) if (step.kind === "comment") {
        const comment = byId.get(step.comment!.id);
        const credit = reviewedActors.comment(comment.author, jiraAccounts.commentKey(comment));
        if (credit && credit !== step.who) {
          if (MODE !== "bulk") throw Error("Historical comment credit requires offline bulk replay");
          (bylines ??= new CommentCredits()).record(step.comment!.id, step.who, credit);
        }
      }
    }
    plan.problems.forEach(note);
    const space = Array.isArray(d.work_group) && d.work_group.length > 1 ? fallback : spaceOf(f.workGroup) ?? fallback;
    jobs.push({ bylines, project: p, pl, f, plan, from: refresh ? cur : undefined, space, rank: byNum(f.key), replace: Boolean(cur && !refresh && !FRESH) });
  }
}
console.log(`${jobs.length} issues to replay, ${backfills.length} field updates, ${unchanged} unchanged, ${diverged.length} changed in Stoke since their import (left alone), ${newPeople.size} new accounts; planned in ${Date.now() - t0} ms`);
for (const x of diverged.slice(0, 20)) console.log(`  diverged: ${x}`);

// A scoped upgrade writes only matching Task revisions and their Provenance.
// Refuse any mixed import before writing the first transaction.
if (BACKFILL_ONLY && jobs.length) throw Error("The export includes issues needing replay. Run a full preserving refresh.");
for (let i = 0; i < backfills.length; i += 100) {
  await writeBatch(backfills.slice(i, i + 100), "Imported Scheduling and Request in-person from Jira", true);
}
if (backfills.length) console.log(DRY ? "Planned" : "Applied", backfills.length, "meeting field backfills, existing workflow history retained");
if (BACKFILL_ONLY) process.exit(0);

// ---------- people, spaces, trackers (direct: the import's own records) ----------
const ps = [...newPeople.values()];
for (let i = 0; i < ps.length; i += 200) await writeBatch(ps.slice(i, i + 200), "mirrored Jira accounts");
const spaceWrites: any[] = [];
for (const p of projects) {
  const id = `tracker-${p.toLowerCase()}`;
  const old = existingTrackers.get(id);
  const tpl = TEMPLATE[p];
  const counter = docs.get(p)!.reduce((n:number,d:any)=>Math.max(n,byNum(d.key)),old?basicToTracker(old).counter:0);
  const next = trackerToBasic({ id, key: p, name: PROJECT_NAME[p] ?? p, counter, workflow: tpl.workflow.id, fieldSet: tpl.fieldSet.id, source: `${JIRA}/projects/${p}`,
    description: `Mirrored from HL7 Jira (${JIRA}/projects/${p}), with each issue's history replayed as ${tpl.workflow.name} transitions. Issues can be worked on here; a refresh brings in what changed in Jira.` });
  if (!old || !same(next, old)) await writeBatch([next], `tracker ${p}`);
  // Every space that holds the tracker's issues lists it.
  for (const g of new Set(jobs.filter((j) => j.project === p).map((j) => j.space))) {
    const uses = (g.extension || []).filter((e: any) => e.url === EXT.spaceTracker).map((e: any) => e.valueReference.reference);
    if (uses.includes(`Basic/${id}`) && g.meta) continue;
    const { meta: _m, ...rest } = g;
    const nextG = { ...rest, extension: [...(g.extension || []).filter((e: any) => e.url !== EXT.spaceTracker), ...[...uses, `Basic/${id}`].filter((x, k, a) => a.indexOf(x) === k).map((reference) => ({ url: EXT.spaceTracker, valueReference: { reference } }))] };
    Object.assign(g, nextG, { meta: g.meta ?? { versionId: "new" } });
    if (!spaceWrites.includes(g)) spaceWrites.push(g);
  }
}
await writeBatch(spaceWrites.map(({ meta: _m, ...g }) => g), "spaces that hold mirrored issues");

// ---------- issues ----------
const issueIdOf = (k: string) => (allKeys.has(k) ? taskIdOf(k) : undefined);
// Links whose target is not mirrored: dropped, counted, keys to --dropped-links <file>.
const droppedLinks = [...dupDropped, ...jobs.flatMap((j) => j.f.links.map((l) => l.key).filter((k) => !allKeys.has(k)).map((k) => `${j.f.key} -> ${k}`))];
console.log(`${droppedLinks.length} links to issues that are not mirrored (another project, restricted, or gone) are left out`);
if (opt("--dropped-links")) await Bun.write(opt("--dropped-links")!, droppedLinks.join("\n") + "\n");
const endProblems = new Map<string, number>();
let equal = 0;
const t1 = Date.now();
if (MODE === "bulk") await bulk(); else await replay();
const secs = (Date.now() - t1) / 1000;

// Issues that left Jira: noted with a label, never deleted.
if (!LIMIT && !KEYS) {
  const inJira = new Set([...docs.values()].flat().map((d) => taskIdOf(d.key)));
  const gone = [...serverTasks.values()].filter((t) => !inJira.has(t.id) && !(t.extension || []).some((e: any) => e.url === EXT.label && e.valueCoding?.code === "removed-from-jira"));
  for (let i = 0; i < gone.length; i += 80) await writeBatch(gone.slice(i, i + 80).map((t) => ({ ...t, extension: [...t.extension, { url: EXT.label, valueCoding: { system: "https://stoke.exe.xyz/fhir/CodeSystem/label", code: "removed-from-jira" } }] })), "issues removed from Jira");
  if (gone.length) console.log(`${gone.length} issues noted as removed from Jira`);
}

console.log(`\n${jobs.length} issues in ${secs.toFixed(1)} s (${(jobs.length / Math.max(secs, 0.001)).toFixed(1)} issues/s); ${DRY ? "would write" : "wrote"} ${written} resources in ${txCount} transactions; total ${Math.round((Date.now() - t0) / 1000)} s`);
console.log(`end state equal to Jira: ${equal} of ${jobs.length}`);
if (problemCounts.size) { console.log("not replayable as Jira has it (the workflow does not allow it; reported, not forced):"); for (const [k, n] of [...problemCounts].sort((a, b) => b[1] - a[1]).slice(0, 40)) console.log(`  ${n} × ${k}`); }
if (endProblems.size) { console.log("end-state differences:"); for (const [k, n] of [...endProblems].sort((a, b) => b[1] - a[1]).slice(0, 30)) console.log(`  ${n} × ${k}`); }

function tally(f: Facts, issue: Issue | undefined) {
  const d = endDiff(issue, f);
  if (!d.length) equal++;
  for (const x of d) { const k = x.replace(/:.*/, ""); endProblems.set(k, (endProblems.get(k) ?? 0) + 1); }
}

// ---------- bulk: the engine here, the end state straight to HAPI ----------
async function bulk() {
  const tagVotePeople=votePeople(nameOf);
  // Issues HAPI has committed: a reference to any other (in a batch still in flight, or later) waits for the last pass.
  const writtenIds = new Set<string>([...serverTasks.keys(), ...otherMirrored]);
  const later: any[] = [];
  let batch: any[] = [], batchIds: string[] = [];
  const refsIn = (r: any) => [...JSON.stringify(r).matchAll(/"reference":"Task\/([A-Za-z0-9.-]+)"/g)].map((m) => m[1]);
  const inflight = new Set<Promise<void>>();
  const flush = async () => {
    const [b, ids] = [batch, batchIds];
    batch = []; batchIds = [];
    const p = writeBatch(b).then(() => { for (const id of ids) writtenIds.add(id); });
    inflight.add(p);
    p.finally(() => inflight.delete(p));
    if (inflight.size >= WRITERS) await Promise.race(inflight);
  };
  let n = 0;
  for (const j of jobs) {
    const sim: Simulated = simulate(j.pl, j.plan, { spaceId: j.space.id, trackerId: j.pl.tracker.id, names: (id) => nameOf.get(id) ?? id, issueIdOf }, TODAY, j.from);
    sim.problems.filter((p) => !j.plan.problems.includes(p)).forEach(note);
    tally(j.f, sim.result);
    if (!sim.task) continue;
    j.bylines?.apply(sim.resources);
    if(!reviewed)tagVotePeople(sim.task); // No source identity on free-text vote names.
    batchIds.push(j.f.taskId);
    // This job can reference itself and already committed issues. Copying
    // the whole committed set for every issue makes a full import quadratic.
    const available = (id: string) => id === j.f.taskId || writtenIds.has(id);
    // A re-import: the earlier history goes in the same transaction (deletes are done before writes).
    if (j.replace) {
      batch.push({ __delete: `QuestionnaireResponse?subject=Task/${j.f.taskId}` }, { __delete: `Provenance?target=Task/${j.f.taskId}` });
      for (const c of j.f.comments) batch.push({ __delete: `Provenance?target=Communication/${c.id}` });
      replaced++; replacedTotal++;
    }
    // HAPI checks every reference: a link or a duplicate's record naming an issue written later goes in again at the end.
    const res = [sim.task, ...sim.resources];
    const pending = res.filter((r) => r.resourceType !== "Provenance" && refsIn(r).some((id) => !available(id)));
    for (const r of res) {
      if (!pending.includes(r)) { batch.push(r); continue; }
      later.push(r);
      batch.push(stripRefs(r, available));
    }
    if (batch.length >= 100) await flush();
    if (++n % 5000 === 0) console.log(`  ${n} issues planned and sent (${Math.round((Date.now() - t1) / 1000)} s)`);
    if (replaced >= EXPUNGE_EVERY) { await flush(); await Promise.all(inflight); await expungeDeleted(); replaced = 0; }
  }
  await flush();
  await Promise.all(inflight);
  if (replacedTotal) await expungeDeleted();
  // Every Task of the run is written now: the resources held back go in whole. A reference HAPI still
  // cannot resolve (an issue deleted meanwhile) is dropped from that one resource, never failing the rest.
  for (let i = 0; i < later.length; i += 100) {
    const b = later.slice(i, i + 100);
    try { await writeBatch(b); } catch {
      for (const r of b) {
        try { await writeBatch([r]); } catch (e) {
          const missing = /Resource Task\/([A-Za-z0-9.-]+) not found/.exec((e as Error).message)?.[1];
          if (!missing) throw e;
          droppedLinks.push(`${r.resourceType}/${r.id} -> Task/${missing} (not on the server)`);
          await writeBatch([stripRefs(r, (id) => id !== missing && writtenIds.has(id), true)]);
        }
      }
    }
  }
  if (later.length) console.log(`  ${later.length} resources written again with links to issues written after them`);
}
/** Remove deleted resources for good (the old histories of re-imported issues), so the database does not keep them. */
async function expungeDeleted() {
  if (DRY) return;
  for (const type of ["QuestionnaireResponse", "Provenance"]) {
    await fhir("POST", `${type}/$expunge`, { resourceType: "Parameters", parameter: [{ name: "expungeDeletedResources", valueBoolean: true }, { name: "limit", valueInteger: 1000000 }] });
  }
}
/** A resource without the references HAPI cannot resolve yet (issue links, a duplicate's answer). */
function stripRefs(r: any, have: (id: string) => boolean, final = false) {
  const x = structuredClone(r);
  // Held back for the last pass: the stamp says so, so a run that stops before it re-imports this issue.
  if (!final && x.resourceType === "Task") for (const e of x.extension || []) if (e.url === CAT_EXT_GROUP.importSource) for (const p of e.extension || []) if (p.url === "note") p.valueString = `${MIRROR_VERSION} (links pending)`;
  const ok = (ref?: string) => !ref?.startsWith("Task/") || have(ref.slice(5));
  if (x.resourceType === "Task" && x.partOf) x.partOf=x.partOf.filter((p:any)=>ok(p.reference));
  if (x.resourceType === "Task") x.extension = x.extension.filter((e: any) => e.url !== EXT.link || ok(e.extension?.find((p: any) => p.url === "target")?.valueReference?.reference));
  if (x.resourceType === "QuestionnaireResponse") {
    const visit = (items: any[]) => { for (const it of items || []) { it.answer = (it.answer || []).map((a: any) => (a.valueReference && !ok(a.valueReference.reference) ? { valueString: a.valueReference.display } : a)); visit(it.item); } };
    visit(x.item);
  }
  return x;
}

// ---------- replay: through the proxy, as the people who made each change ----------
async function api(method: string, path: string, who: string, time: string, body?: any, ifMatch?: string) {
  for (let tries = 0; ; tries++) {
    const r = await fetch(`${APP}/fhir/${path}`, {
      method, body: body ? JSON.stringify(body, publicReplacer) : undefined,
      headers: {
        accept: "application/fhir+json", "content-type": "application/fhir+json", authorization: `Bearer stoke-import.${SECRET}`,
        "x-stoke-acting-as": who, "x-stoke-time": time, ...(ifMatch ? { "if-match": ifMatch } : {}),
      },
    });
    const t = await r.text();
    if (r.ok) return { body: t ? JSON.parse(t) : null, etag: r.headers.get("etag") ?? undefined };
    if ((r.status === 503 || r.status >= 500) && tries < 3) { await Bun.sleep(1000 * (tries + 1)); continue; }
    throw new Error(`${method} ${path} as ${who} at ${time} -> ${r.status} ${t.slice(0, 600)}`);
  }
}
function params(xs: Record<string, any>) {
  return { resourceType: "Parameters", parameter: Object.entries(xs).filter(([, v]) => v != null).map(([name, v]) => (v?.resourceType ? { name, resource: v } : { name, valueString: String(v) })) };
}
async function pool<T>(items: T[], fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(CONC, items.length) }, async () => { while (i < items.length) { const x = items[i++]; await fn(x); } }));
}
async function replay() {
  if (DRY) return;
  const failed: string[] = [];
  const state = new Map<string, { task: any }>();
  // Phase 1: every issue's Create, so every link and duplicate has its target when phase 2 names it.
  await pool(jobs, async (j) => {
    const step = j.plan.steps.find((s) => s.kind === "create");
    if (!step) { if (j.from) state.set(j.f.taskId, { task: j.from }); return; }
    try {
      const r = await api("POST", "Task/$create", step.who, step.time, params({
        tracker: j.pl.tracker.key, space: j.space.identifier.find((i: any) => i.system === SYS_SPACE_KEY).value, transition: step.transition,
        key: j.f.key, id: j.f.taskId, recordId: step.recordId, issue: draftTaskOf(j.f, {}, TODAY), questionnaireResponse: responseOf(j.pl, step),
      }));
      state.set(j.f.taskId, { task: r.body });
      written += 2;
    } catch (e) { failed.push(`${j.f.key} create: ${(e as Error).message.slice(0, 300)}`); }
  });
  // Phase 2: each issue's steps in time order (issues in parallel).
  let n = 0;
  await pool(jobs, async (j) => {
    const s = state.get(j.f.taskId);
    if (!s) return;
    try {
      for (const step of j.plan.steps) {
        if (step.kind === "create") continue;
        if (step.kind === "comment") {
          const c = step.comment!;
          await api("PUT", `Communication/${c.id}`, step.who, step.time, { resourceType: "Communication", id: c.id, status: "completed", partOf: [{ reference: `Task/${j.f.taskId}` }], sender: { reference: `Practitioner/${step.who}` }, sent: step.time, payload: [{ contentString: c.body }] });
          written++;
          continue;
        }
        if (step.kind === "edit") {
          const i = taskToIssue(s.task);
          const e = { ...step.edit!, links: step.edit!.links.filter((l) => issueIdOf(l.target.replace(/^jira-/, "").toUpperCase())) };
          const changes = needsEdit(i, e);
          if (!changes && stampDone(s.task, j.f)) continue;
          const tr = j.pl.tracker;
          const next = issueToTask({ ...i, ...editedIssue(i, e), raw: withFinalStamp(s.task, j.f, TODAY) }, tr);
          delete next.meta;
          s.task = (await api("PUT", `Task/${j.f.taskId}`, changes ? step.who : IMPORTER.id, step.time, next, `W/"${s.task.meta.versionId}"`)).body;
          written++;
          continue;
        }
        const r = await api("POST", `Task/${j.f.taskId}/$transition`, step.who, step.time,
          params({ transition: step.transition, recordId: step.recordId, questionnaireResponse: responseOf(j.pl, step) }), `W/"${s.task.meta.versionId}"`);
        s.task = r.body;
        written += 2;
      }
    } catch (e) { failed.push(`${j.f.key}: ${(e as Error).message.slice(0, 300)}`); }
    tally(j.f, taskToIssue(s.task));
    if (++n % 500 === 0) console.log(`  ${n} issues replayed (${Math.round((Date.now() - t1) / 1000)} s)`);
  });
  if (failed.length) { console.log(`${failed.length} issues failed:`); for (const x of failed.slice(0, 30)) console.log(`  ${x}`); }
}
