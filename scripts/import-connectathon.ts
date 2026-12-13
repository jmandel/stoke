import {publicReplacer} from "./public-text";
// Import Connectathon 44 into a FHIR server
// (docs/connectathon-design.md, "Data import"), straight to HAPI (not through the app's proxy).
//
//   bun scripts/import-connectathon.ts http://localhost:8090/fhir [--dry-run] [--with-sia-example] [--validate-all] [--overwrite-edits] [--data <dir>]
//   bun scripts/import-connectathon.ts https://… --yes      (anything not on localhost needs --yes)
//
// Reads data/connectathon/{event,tracks,templates}.json (gitignored; --data, or the
// nearest data/connectathon above this script). Writes, with fixed ids and PUT:
//   - Group/cf-fhir hosts the event Composition and track pages (cf-<source page id>).
//   - A template, one participation Questionnaire per track and leads as Practitioners.
//   - With --with-sia-example only, smart-imaging.json adds an example track, tracker and sign-ups.
// Every record carries the import-source extension (source page, import date). A resource is written only if
// it differs from what the server has; each write goes in a transaction with a Provenance by u-importer, so
// running the import twice writes nothing the second time. Excluded as credentials: PIQI's API keys and the
// Track Support page's client secret (the extraction never copied them; assertNoCredentials double-checks).
// Finally every written Questionnaire, QuestionnaireResponse and Composition is checked with HAPI's $validate.

import { archiveRoot } from "../src/wiki/archive";
import { existsSync, readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { EXT, fieldSetToBasic, issueToTask, joinTracker, trackerToBasic, workflowToBasic, SYS_SPACE_KEY, type Issue, type IssueLink } from "../src/model";
import { CONNECTATHON } from "../src/workflow/templates";
import { responseFrom, slug, type Questionnaire, type QuestionnaireResponse } from "../src/forms/model";
import {
  withWikiPlacement, TRACK_EVENT, TRACK_LEAD, CAT_EXT_GROUP, importSourceExt, type ImportSource, type Lead, type Track,
} from "../src/connectathon/model";
import { FORM_DATE } from "../src/connectathon/questionnaires";
import { eventSections, participationFromPage, trackSections, trackTemplateId, trackTemplateSections } from "../src/connectathon/pages";
import { isTemplate, propsMarkdownOf, referencesOf, stampPage, templateIdOf } from "../src/blocks/stamp";
import { propSchema } from "../src/blocks/properties";
import { pageComposition } from "../src/wiki/model";
import { stampNarrative } from "../src/narrative";
import { assertNoCredentials, eventFromSource, smartImagingTrack, trackFromSource, trackName } from "../src/connectathon/source";
import { readRestricted } from "../src/port/restrictions";
import { recoverFieldTable } from "../src/port/confluence";
import { textToMarkdown } from "../src/connectathon/text";
import { exampleParticipation } from "../src/connectathon/examples";

// ---------- arguments ----------
const args = process.argv.slice(2);
const BASE = (args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--data") ?? "").replace(/\/$/, "");
const DRY = args.includes("--dry-run");
const EXAMPLE = args.includes("--with-sia-example");
if (!BASE) { console.error("usage: bun scripts/import-connectathon.ts <fhir-base> [--dry-run] [--data <dir>] [--yes]"); process.exit(2); }
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE) && !args.includes("--yes")) { console.error(`${BASE} is not on localhost; pass --yes to write to it.`); process.exit(2); }
function findData(): string {
  const given = args.includes("--data") ? args[args.indexOf("--data") + 1] : undefined;
  if (given) return resolve(given);
  for (let d = dirname(new URL(import.meta.url).pathname); d !== "/"; d = dirname(d)) if (existsSync(join(d, "data/connectathon/tracks.json"))) return join(d, "data/connectathon");
  throw new Error("data/connectathon not found; pass --data <dir>");
}
const DATA = findData();
const layouts = args.find(arg=>arg.startsWith("--layout-dir="))?.slice("--layout-dir=".length);
const load = (f: string) => JSON.parse(readFileSync(join(DATA, f), "utf8"));
const eventJson = load("event.json"), tracksJson = load("tracks.json"), templates = load("templates.json");
const IMPORTED = tracksJson.importedAt ?? eventJson.importedAt ?? "2026-12-11";
const IMPORTER = "u-importer";

// ---------- HTTP ----------
async function req(method: string, path: string, body?: any) {
  const r = await fetch(`${BASE}/${path}`, { method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}) }, body: body ? JSON.stringify(body, publicReplacer) : undefined });
  const text = await r.text();
  const json = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  return { status: r.status, ok: r.ok, json };
}
async function searchAll(path: string) {
  const out: any[] = [];
  let b = (await req("GET", path)).json;
  for (;;) {
    for (const e of b?.entry || []) out.push(e.resource);
    const next = b?.link?.find((l: any) => l.relation === "next")?.url;
    if (!next) break;
    b = (await req("GET", next.replace(/^.*?\/fhir\/?/, ""))).json;
  }
  return out;
}

// ---------- building ----------
const src = (s: Partial<ImportSource>) => importSourceExt({ imported: IMPORTED, ...s });
const withSource = (r: any, s: Partial<ImportSource>) => ({ ...r, extension: [...(r.extension || []).filter((e: any) => e.url !== CAT_EXT_GROUP.importSource), src(s)] });

// Practitioners: existing gh-* reused on an exact name match; otherwise cat-<name>.
const existingByName = new Map<string, string>();
for (const p of await searchAll("Practitioner?_count=500&_sort=_id&_elements=id,name")) {
  const n = p.name?.[0]?.text;
  if (n && p.id.startsWith("gh-")) existingByName.set(n.trim(), p.id);
}
const people = new Map<string, any>();
const leadTracks = new Map<string, string[]>();
function practitionerFor(l: Lead, track: string, page: { url: string; pageId: string }): string {
  const name = l.name.trim();
  const reuse = existingByName.get(name);
  const id = reuse ?? `cat-${slug(name, 56)}`;
  leadTracks.set(id, [...(leadTracks.get(id) || []), track]);
  if (reuse) return id; // never rewrite someone else's record
  const p = people.get(id) ?? { resourceType: "Practitioner", id, active: true, name: [{ text: name }], telecom: [] as any[], extension: [] as any[] };
  if (l.email && !p.telecom.some((t: any) => t.value.toLowerCase() === l.email!.toLowerCase())) p.telecom.push({ system: "email", value: l.email, use: "work" });
  if (l.org && !p.extension.some((e: any) => e.url === CAT_EXT_GROUP.organizationName)) p.extension.push({ url: CAT_EXT_GROUP.organizationName, valueString: l.org });
  if (!p._source) p._source = page;
  people.set(id, p);
  return id;
}

// ---------- writing ----------
/** Drop empty strings, arrays and objects (FHIR does not allow them). */
function clean(v: any): any {
  if (Array.isArray(v)) { const a = v.map(clean).filter((x) => x !== undefined); return a.length ? a : undefined; }
  if (v && typeof v === "object") {
    const o: any = {};
    for (const [k, x] of Object.entries(v)) { const w = clean(x); if (w !== undefined) o[k] = w; }
    return Object.keys(o).length ? o : undefined;
  }
  return v === "" || v === null ? undefined : v;
}
const canon = (v: any): any => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).filter((k) => k !== "meta" && k !== "text").sort().map((k) => [k, canon(v[k])])) : v);
const kept: string[] = [];
const OVERWRITE = args.includes("--overwrite-edits");
/** A page published in the app (its attester is not the importer). */
const editedInApp = (c: any) => (c.attester || []).some((a: any) => a.party?.reference && a.party.reference !== `Practitioner/${IMPORTER}`);
const same = (a: any, b: any) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
/** Same title and sections (a page's content). */
const sameContent = (a: any, b: any) => same({ t: a.title, s: a.section }, { t: b.title, s: b.section });

/**
 * Keep what the app may have changed since the last import: a tracker's counter, a space's non-lead members and
 * the trackers it uses; a page published in the app (by anyone but the importer) and an issue last saved by
 * someone else are left as they are, unless --overwrite-edits is given.
 */
function merge(r: any, cur: any) {
  if (!cur) return r;
  if (!OVERWRITE && r.resourceType === "Composition" && (cur.subject?.reference !== r.subject?.reference || archiveRoot(cur) || editedInApp(cur))) { kept.push(`${r.resourceType}/${r.id}`); return cur; }
  if (r.resourceType === "Composition" && (r.id === CAT || cur.extension?.some((e: any) => e.url === TRACK_EVENT))) r = withWikiPlacement(r, cur);
  // A template whose headings and hints are as generated stays as it is (whatever its other metadata).
  if (r.resourceType === "Composition" && r.type?.coding?.[0]?.code === "wiki-template" && sameContent(cur, r)) return cur;
  const by = cur.extension?.find((e: any) => e.url === EXT.modifiedBy)?.valueReference?.reference;
  if (!OVERWRITE && r.resourceType === "Task" && by && by !== `Practitioner/${IMPORTER}`) { kept.push(`${r.resourceType}/${r.id}`); return cur; }
  if (r.resourceType === "Basic") {
    const counter = (b: any) => b.extension?.find((e: any) => e.url === EXT.trackerCounter)?.valueInteger ?? 0;
    const c = Math.max(counter(r), counter(cur));
    return { ...r, extension: r.extension.map((e: any) => (e.url === EXT.trackerCounter ? { ...e, valueInteger: c } : e)) };
  }
  if (r.resourceType !== "Group") return r;
  const ours = new Set((r.member || []).map((m: any) => m.entity.reference));
  const others = (cur.member || []).filter((m: any) => !ours.has(m.entity?.reference) && !(m.extension || []).some((e: any) => e.url === CAT_EXT_GROUP.memberRole));
  // Trackers added in the app stay, after the import's.
  const trackers = new Set((r.extension || []).filter((e: any) => e.url === EXT.spaceTracker).map((e: any) => e.valueReference.reference));
  const added = (cur.extension || []).filter((e: any) => e.url === EXT.spaceTracker && !trackers.has(e.valueReference?.reference));
  return { ...r, extension: [...r.extension, ...added], member: [...(r.member || []), ...others] };
}

// --- pages ---
const CAT = "cf-"+eventJson.confluencePageId, SPACE = "cf-fhir", SIA_TRACK = "smart-imaging-2027-01-track";
const tplSource = { url: "https://confluence.hl7.org/spaces/FHIR/pages/498537691", note: `Built from templates.json (sources ${(templates.trackTemplate?.sources || []).join(", ")})` };
const pages: any[] = [];
const page = (c: any, s: Partial<ImportSource>) => { const r = withSource(c, s); pages.push(r); return r; };
// Each event has its own "Track page" template; its track pages are copies of it, filled in. A page records the
// template version it was copied from (the version the server will hold once this import has run).
const tplVersion = new Map<string, number>();
/** The event's window for track kickoff calls (the track-lead key date "Host your Track Kick Off Call"), for the template's Kickoff property. */
const kickoffWindow = (() => {
  const d = (eventJson.trackLeadKeyDates || []).find((x: any) => /kick ?off call/i.test(x.event ?? "") && x.dateRange?.length === 2);
  return d ? { start: d.dateRange[0], end: d.dateRange[1] } : undefined;
})();
async function templateFor(eventId: string) {
  const id = trackTemplateId(eventId);
  const t = page(pageComposition({ id, title: "Track page", space: SPACE, type: "wiki-template", sections: trackTemplateSections(templates.trackTemplate, kickoffWindow), author: IMPORTER, date: FORM_DATE }), { ...tplSource, note: "Track page template (headings and hints from templates.json)" });
  const cur = await req("GET", `Composition/${id}`);
  const v = cur.ok ? Number(cur.json.meta.versionId) : 0;
  tplVersion.set(eventId, cur.ok && (!OVERWRITE && editedInApp(cur.json) || sameContent(cur.json, clean(t))) ? v : v + 1);
  return `Composition/${id}/_history/${tplVersion.get(eventId)}`;
}
const pageDate = (d?: string) => d ?? `${IMPORTED}T00:00:00Z`;

// --- Connectathon 44 ---
assertNoCredentials(eventJson, "event.json");
const cat44 = eventFromSource(eventJson);
const catSrc = { url: eventJson.url, pageId: eventJson.confluencePageId, title: eventJson.confluenceTitle, lastEditedBy: eventJson.lastEditedBy, lastEdited: eventJson.lastEditedAt };
const host = await req("GET", "Group/"+SPACE);
const groups: any[] = [host.ok ? host.json : {
  resourceType:"Group", id:SPACE, type:"practitioner", actual:true, name:"FHIR",
  identifier:[{system:SYS_SPACE_KEY,value:"FHIR"}], extension:[{url:EXT.projectColor,valueString:"#156889"}],
}];
page(pageComposition({id:CAT, space:SPACE, title:cat44.name, sections:eventSections(cat44), author:IMPORTER, date:pageDate()}),catSrc);
const catTemplate = await templateFor(CAT);

const perTrackForms: Questionnaire[] = [];
const responses: QuestionnaireResponse[] = [];
const trackers: any[] = [];
const tasks: any[] = [];
const qrFields = (id: string, authored: string, author = IMPORTER) => ({ id, status: "completed" as const, authored, author: { reference: `Practitioner/${author}` } });
function trackPage(id:string,title:string,sections:any[],date:string,source:Partial<ImportSource>, leads:string[] = []) {
  const c = pageComposition({id,title,sections,date,space:SPACE,parent:CAT,fromTemplate:catTemplate,author:IMPORTER});
  c.extension.push({url:TRACK_EVENT,valueReference:{reference:"Composition/"+CAT}});
  for(const lead of new Set(leads)) c.extension.push({url:TRACK_LEAD,valueReference:{reference:"Practitioner/"+lead}});
  const q = participationFromPage(id,{title,sections});
  for (const u of q.useContext ?? []) u.valueReference.reference = "Group/"+SPACE;
  perTrackForms.push(withSource(q,{...source,note:"Generated from the track page's roles and scenarios"}));
  return page(c,source);
}
for (const x of tracksJson.tracks) {
  assertNoCredentials(x, `track ${x.confluencePageId}`);
  const id = "cf-"+x.confluencePageId;
  const t = trackFromSource(x, templates);
  if (layouts && /^\d+$/.test(x.confluencePageId) && existsSync(join(layouts,x.confluencePageId+".json"))) {
    const original=JSON.parse(readFileSync(join(layouts,x.confluencePageId+".json"),"utf8"));
    if (original.space?.key!=="FHIR" || String(original.id)!==String(x.confluencePageId) ||
        !Array.isArray(original.ancestors) || [original,...original.ancestors].some(node=>readRestricted(node)!==false))
      throw Error("Cannot verify unrestricted source layout for "+id);
    const storage=original.body?.storage?.value;
    if (storage?.includes("<ac:task-list")) {
      for(const field of t.otherSections){
        const flat=field.heading && x.otherSections?.[field.heading];
        if(typeof flat!=="string" || !flat.trim()) continue;
        const restored=recoverFieldTable(flat,storage);
        if(restored) field.text=[textToMarkdown(restored.intro),restored.table].filter(Boolean).join("\n\n");
      }
      assertNoCredentials(t, "recovered layout "+id);
    }
  }
  const src0 = { url: x.url, pageId: x.confluencePageId };
  const leads = t.leads.filter((l) => l.name.trim()).map((l) => practitionerFor(l, trackName(t.title), src0));
  const s0 = { url: x.url, pageId: x.confluencePageId, title: x.title, lastEditedBy: x.lastEditedBy, lastEdited: x.lastEditedAt };
  trackPage(id, trackName(t.title), trackSections(t,{confluenceUrl:x.url}),pageDate(x.lastEditedAt),s0,leads);
}

if (EXAMPLE) {
  const smart = load("smart-imaging.json");
  // Additional example, separate from the 26 imported pages.
  // --- SMART Imaging Access (a Connectathon 44 track; its testing is a separate virtual session) ---
  assertNoCredentials(smart, "smart-imaging.json");
  const siaSrc = { url: "https://confluence.hl7.org/spaces/FHIRI/pages/513540505", pageId: "513540505", title: smart.name, note: "Drafted from smart-imaging.json (IG proposal 506659034, call notes 504660578-515408544)" };
  const siaTrack = smartImagingTrack(smart, eventJson.dates);
  trackPage(SIA_TRACK, siaTrack.title+" (example)",trackSections(siaTrack),pageDate(),siaSrc);
  const siaQPart = perTrackForms.at(-1)!;
  const example = (q: Questionnaire, e: { id: string; author: string; authored: string; values: any }) =>
    withSource(responseFrom(q, e.values, { ...qrFields(e.id, e.authored, e.author), subject: { reference: `Composition/${SIA_TRACK}` } }), { note: "Example data authored by a demo account (not a real sign-up)" });
  for (const e of exampleParticipation()) responses.push(example(siaQPart, e));

  // Issues in the SMART Imaging track space: decision items, GitHub issues, Dec 17 proposals.
  // Their tracker: key prefix SIA, on the shared Connectathon track workflow (an explicit tracker, separate from the space).
  const SIA_TRACKER = "tracker-sia";
  const issues: Issue[] = [];
  const issue = (n: number, f: Partial<Issue> & { summary: string; description: string; type: string; status: string; source?: string }): Issue => ({
    id: `sia-${n}`, key: `SIA-${n}`, tracker: SIA_TRACKER, space: SPACE, done: false, priority: "urgent", labels: [], fields: {}, links: [],
    created: `${IMPORTED}T00:00:00Z`, updated: `${IMPORTED}T00:00:00Z`, reporter: IMPORTER, modifiedBy: IMPORTER, ...f,
  });
  const gh: any[] = smart.openTechnicalIssues?.github || [];
  const ghN = (i: number) => 11 + i, propN = (i: number) => 11 + gh.length + i;
  (smart.decisionItems || []).forEach((d: any, i: number) => {
    const decided = /decided/i.test(d.status ?? "");
    issues.push(issue(i + 1, {
      summary: d.decision, type: "decision", status: decided ? "inprogress" : "todo",
      labels: ["decision"],
      description: d.decision,
      links: d.id === "D9" ? gh.map((_: any, k: number): IssueLink => ({ type: "relates to", target: `sia-${ghN(k)}` })) : [],
    }));
  });
  gh.forEach((g: any, i: number) => {
    issues.push(issue(ghN(i), {
      summary: `#${g.number} ${g.title}`, type: "task", status: "todo", labels: ["github"], source: g.url,
      description: [`GitHub issue [argonautproject/smart-imaging#${g.number}](${g.url}) (${g.state} on ${IMPORTED}).`, g.relatedPR ? `Related PR #${g.relatedPR.number}: ${g.relatedPR.title} (${g.relatedPR.state}).` : "", `Proposal for the Dec 17 call: SIA-${propN(i)}.`].filter(Boolean).join("\n\n"),
    }));
    const commit = `https://github.com/argonautproject/smart-imaging/commit/${g.commit}`;
    issues.push(issue(propN(i), {
      summary: `Dec 17 proposal for #${g.number}: ${g.title}`, type: "improvement", status: "inprogress", labels: ["dec-17-proposal"], source: commit,
      description: [g.dec17Proposal, `Commit [${g.commit}](${commit}) on branch dec-17.`].join("\n\n"),
      links: [{ type: "relates to", target: `sia-${ghN(i)}` }],
    }));
  });
  const siaRecord = { id: SIA_TRACKER, key: "SIA", name: "SMART Imaging Access", counter: issues.length, workflow: CONNECTATHON.workflow.id, fieldSet: CONNECTATHON.fieldSet.id };
  const siaTracker = joinTracker(siaRecord, CONNECTATHON.workflow, CONNECTATHON.fieldSet);
  // The shared workflow, its forms and field set: written when missing (a server that ran scripts/migrate-workflows.ts has them, maybe changed in the app).
  const definitions: any[] = [];
  for (const r of [fieldSetToBasic(CONNECTATHON.fieldSet), workflowToBasic(CONNECTATHON.workflow), ...CONNECTATHON.forms]) if (!(await req("GET", `${r.resourceType}/${r.id}`)).ok) definitions.push(r);
  trackers.push(...definitions, trackerToBasic(siaRecord));
  tasks.push(...issues.map((i) => withSource(issueToTask(i, siaTracker), i.source ? { url: i.source } : { note: "smart-imaging.json decision items" })));
  if (!groups[0].extension?.some((e:any)=>e.url===EXT.spaceTracker && e.valueReference?.reference==="Basic/"+SIA_TRACKER))
    (groups[0].extension ??= []).push({url:EXT.spaceTracker,valueReference:{reference:"Basic/"+SIA_TRACKER}});
}

// Practitioners last-minute: source = first track page they lead; note lists their tracks.
// Page blocks (src/blocks/stamp.ts): each page's properties (typed by its template's declarations),
// action items, references and mentions, exactly as the proxy derives them on a write.
{
  const accounts = [...(await searchAll("Practitioner?_count=1000&_sort=_id&_elements=id,name,extension")), ...people.values()];
  const byHandle = new Map<string, string>();
  for (const a of accounts) {
    const name = a.name?.[0]?.text?.trim();
    if (name) byHandle.set(name.toLowerCase(), a.id);
    const login = (a.extension || []).find((e: any) => e.url === EXT.githubLogin)?.valueString;
    if (login) byHandle.set(login.toLowerCase(), a.id);
    byHandle.set(a.id.toLowerCase(), a.id);
  }
  const person = (h: string) => byHandle.get(h.trim().replace(/^@/, "").toLowerCase());
  for (const [k, p] of pages.entries()) {
    const tplId = templateIdOf(p);
    const tpl = tplId && pages.find((x) => x.id === tplId);
    const links = referencesOf(p).flatMap((r) => {
      const hit = r.kind === "template" ? pages.find((x) => isTemplate(x) && x.title === r.text && x.subject?.reference === p.subject?.reference)
        : r.page ? pages.find((x) => !isTemplate(x) && x.title === r.page) : undefined;
      return hit ? [{ type: r.type, target: `Composition/${hit.id}`, text: r.text }] : [];
    });
    pages[k] = stampPage(p, { schema: tpl ? propSchema(propsMarkdownOf(tpl)) : undefined, person, links, newId: (it) => new Bun.CryptoHasher("sha256").update(it.text).digest("hex").slice(0, 8) });
  }
}

const practitioners = [...people.values()].map(({ _source, ...p }) => withSource({ ...p, telecom: p.telecom.length ? p.telecom : undefined, extension: p.extension }, { ..._source, note: `Track lead of: ${leadTracks.get(p.id)!.join(", ")}` }));

// Order matters for referential integrity: people, spaces, pages, forms, responses, issues.
// The accounts the import writes as (u-importer) and the example sign-ups' authors: created when missing, never changed.
const accounts = [
  { id: IMPORTER, name: "Import Bot" }, { id: "u-you", name: "Demo User" },
  ...(EXAMPLE ? [
    { id: "u-joshbot", name: "jmandel-bot", login: "jmandel-bot" },
    { id: "u-lloydbot", name: "lloydbot" },
  ] : []),
].map((a) => ({ resourceType: "Practitioner", id: a.id, active: true, name: [{ text: a.name }], ...(a.login ? { extension: [{ url: EXT.githubLogin, valueString: a.login }] } : {}) }));
const missingAccounts: any[] = [];
for (const a of accounts) if (!(await req("GET", `Practitioner/${a.id}`)).ok) missingAccounts.push(a);

const all = [...missingAccounts, ...practitioners, ...trackers, ...groups, ...pages, ...perTrackForms, ...responses, ...tasks].map(clean);

const AUTO_VERSION = "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path";
const provenance = (target: string, activity: "CREATE" | "UPDATE") => ({
  resourceType: "Provenance",
  meta: { extension: [{ url: AUTO_VERSION, valueString: "target" }] },
  target: [{ reference: target }], recorded: new Date().toISOString(),
  activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: activity, display: activity === "CREATE" ? "create" : "revise" }] },
  agent: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/provenance-participant-type", code: "author", display: "Author" }] }, who: { reference: `Practitioner/${IMPORTER}` } }],
});

const tally = { created: 0, updated: 0, unchanged: 0 };
const byType: Record<string, { created: number; updated: number; unchanged: number }> = {};
const pending: { r: any; activity: "CREATE" | "UPDATE" }[] = [];
for (const r0 of all) {
  const cur = (await req("GET", `${r0.resourceType}/${r0.id}`));
  const current = cur.ok ? cur.json : undefined;
  const r = clean(merge(r0, current));
  const t = (byType[r.resourceType] ??= { created: 0, updated: 0, unchanged: 0 });
  if (current && same(current, r)) { tally.unchanged++; t.unchanged++; continue; }
  const activity = current ? "UPDATE" : "CREATE";
  if (activity === "CREATE") { tally.created++; t.created++; } else { tally.updated++; t.updated++; }
  pending.push({ r: stampNarrative(r), activity });
}

let problems = 0;
if (DRY) {
  console.log(`dry run: nothing written to ${BASE}`);
} else {
  // One transaction per resource type (in dependency order), at most 100 resources each; links between
  // issues stay within one transaction.
  const chunks: typeof pending[] = [];
  for (const type of [...new Set(pending.map((p) => p.r.resourceType))]) {
    const ofType = pending.filter((p) => p.r.resourceType === type);
    for (let i = 0; i < ofType.length; i += 100) chunks.push(ofType.slice(i, i + 100));
  }
  for (const chunk of chunks) {
    const res = await req("POST", "", {
      resourceType: "Bundle", type: "transaction",
      entry: chunk.flatMap(({ r, activity }) => [
        { resource: r, request: { method: "PUT", url: `${r.resourceType}/${r.id}` } },
        { resource: provenance(`${r.resourceType}/${r.id}`, activity), request: { method: "POST", url: "Provenance" } },
      ]),
    });
    if (!res.ok) throw new Error(`transaction failed (HTTP ${res.status}): ${JSON.stringify(res.json?.issue ?? res.json).slice(0, 1500)}`);
  }
  // $validate every form and response that was written (forms first, so responses resolve their canonical).
  const toCheck = (args.includes("--validate-all") ? all : pending.map((p) => p.r)).filter((r) => ["Questionnaire", "QuestionnaireResponse", "Composition"].includes(r.resourceType));
  for (const r of toCheck) {
    const { meta: _m, ...body } = r;
    const oo = (await req("POST", `${r.resourceType}/$validate`, body)).json;
    const issues = (oo?.issue || []).filter((i: any) => (i.severity === "error" || i.severity === "fatal") && !/dom-6/.test(i.diagnostics ?? ""));
    const warn = (oo?.issue || []).filter((i: any) => i.severity === "warning" && !/dom-6/.test(i.diagnostics ?? ""));
    problems += issues.length;
    if (issues.length || warn.length) console.log(`${r.resourceType}/${r.id}: ${issues.length} errors, ${warn.length} warnings`);
    for (const i of [...issues, ...warn].slice(0, 6)) console.log(`   ${i.severity}: ${i.diagnostics} ${(i.expression ?? i.location ?? [])[0] ?? ""}`);
  }
  console.log(`$validate: ${toCheck.length} forms, responses and pages checked, ${problems} errors`);
}

const count = (type: string, pred: (r: any) => boolean = () => true) => all.filter((r) => r.resourceType === type && pred(r)).length;
console.log(`
Imported (source ${DATA}, import date ${IMPORTED}) into ${BASE}:
  event Groups ${count("Group", (g) => g.code?.coding?.[0]?.code === "event")}, track Groups ${count("Group", (g) => g.code?.coding?.[0]?.code === "track")}
  Practitioners ${count("Practitioner")} new (${[...leadTracks.keys()].filter((id) => id.startsWith("gh-")).length} existing gh-* reused: ${[...leadTracks.keys()].filter((id) => id.startsWith("gh-")).join(", ")})
  Compositions ${count("Composition")} (1 track page template, 1 event page, ${perTrackForms.length} track pages)
  Questionnaires ${count("Questionnaire")} (${perTrackForms.length} participation)
  QuestionnaireResponses ${count("QuestionnaireResponse")} (${responses.length} example sign-ups)
  Supplemental SIA tasks ${count("Task")}
  writes: ${tally.created} created, ${tally.updated} updated, ${tally.unchanged} unchanged${DRY ? " (dry run: would be)" : ""}
  ${Object.entries(byType).map(([k, v]) => `${k} ${v.created}/${v.updated}/${v.unchanged}`).join(", ")}  (created/updated/unchanged)${kept.length ? `\n  kept as edited in the app (--overwrite-edits to replace): ${kept.join(", ")}` : ""}`);
process.exit(problems ? 1 : 0);
