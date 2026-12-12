// Import Connectathon 44 (with its SMART Imaging Access track) into a FHIR server
// (docs/connectathon-design.md, "Data import"), straight to HAPI (not through the app's proxy).
//
//   bun scripts/import-connectathon.ts http://localhost:8090/fhir [--dry-run] [--validate-all] [--overwrite-edits] [--data <dir>]
//   bun scripts/import-connectathon.ts https://… --yes      (anything not on localhost needs --yes)
//
// Reads data/connectathon/{event,tracks,templates,smart-imaging}.json (gitignored; --data, or the
// nearest data/connectathon above this script). Writes, with fixed ids and PUT:
//   - per event: a "Track page" template (Composition/template-<event>-track, a wiki template in the
//     event space, from templates.json) and the event's home page (Composition/page-<event>)
//   - Group/cat44 (event); 26 track Groups (cat44-<slug>), each with its home page
//     (Composition/page-<track>: a copy of the event's template filled with the Confluence content,
//     from-template set) and a Participation (sign-up) form whose choices are the page's roles and scenarios
//   - the demo accounts it writes as or for (u-importer, u-joshbot "jmandel-bot", u-lloydbot, u-you), only when missing
//   - leads as Practitioners (cat-<name>; an existing gh-* Practitioner is reused only on an exact name match),
//     added to their track Group as members with role lead
//   - Group/smart-imaging-2027-01-track (SIA), a Connectathon 44 track that runs as its own virtual session on Jan 21
//     2027: the drafted track page (a copy of the cat44 template), decision items D1-D10, GitHub issues #13/#22/#23 and their Dec 17 proposals as issues, and example
//     sign-ups from the demo accounts (u-joshbot, u-lloydbot, u-you), each marked "Example data"
// Every record carries the import-source extension (source page, import date). A resource is written only if
// it differs from what the server has; each write goes in a transaction with a Provenance by u-importer, so
// running the import twice writes nothing the second time. Excluded as credentials: PIQI's API keys and the
// Track Support page's client secret (the extraction never copied them; assertNoCredentials double-checks).
// Finally every written Questionnaire, QuestionnaireResponse and Composition is checked with HAPI's $validate.

import { existsSync, readFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { EXT, fieldSetToBasic, issueToTask, joinTracker, trackerToBasic, workflowToBasic, SYS_SPACE_KEY, type Issue, type IssueLink } from "../src/model";
import { CONNECTATHON } from "../src/workflow/templates";
import { responseFrom, slug, type Questionnaire, type QuestionnaireResponse } from "../src/forms/model";
import {
  CAT_EXT_GROUP, importSourceExt, leadMember, spaceKindCode, type ImportSource, type Lead, type Track,
} from "../src/connectathon/model";
import { FORM_DATE } from "../src/connectathon/questionnaires";
import { eventSections, homePage, participationFromPage, trackSections, trackTemplateId, trackTemplateSections } from "../src/connectathon/pages";
import { isTemplate, propsMarkdownOf, referencesOf, stampPage, templateIdOf } from "../src/blocks/stamp";
import { propSchema } from "../src/blocks/properties";
import { pageComposition } from "../src/wiki/model";
import { stampNarrative } from "../src/narrative";
import { assertNoCredentials, eventFromSource, smartImagingTrack, trackFromSource, trackKey, trackName } from "../src/connectathon/source";
import { exampleParticipation } from "../src/connectathon/examples";

// ---------- arguments ----------
const args = process.argv.slice(2);
const BASE = (args.find((a) => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--data") ?? "").replace(/\/$/, "");
const DRY = args.includes("--dry-run");
if (!BASE) { console.error("usage: bun scripts/import-connectathon.ts <fhir-base> [--dry-run] [--data <dir>] [--yes]"); process.exit(2); }
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE) && !args.includes("--yes")) { console.error(`${BASE} is not on localhost; pass --yes to write to it.`); process.exit(2); }
function findData(): string {
  const given = args.includes("--data") ? args[args.indexOf("--data") + 1] : undefined;
  if (given) return resolve(given);
  for (let d = dirname(new URL(import.meta.url).pathname); d !== "/"; d = dirname(d)) if (existsSync(join(d, "data/connectathon/tracks.json"))) return join(d, "data/connectathon");
  throw new Error("data/connectathon not found; pass --data <dir>");
}
const DATA = findData();
const load = (f: string) => JSON.parse(readFileSync(join(DATA, f), "utf8"));
const eventJson = load("event.json"), tracksJson = load("tracks.json"), templates = load("templates.json"), smart = load("smart-imaging.json");
const IMPORTED = tracksJson.importedAt ?? eventJson.importedAt ?? "2026-12-11";
const IMPORTER = "u-importer";

// ---------- HTTP ----------
async function req(method: string, path: string, body?: any) {
  const r = await fetch(`${BASE}/${path}`, { method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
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
for (const p of await searchAll("Practitioner?_count=500&_elements=id,name")) {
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

const COLORS = { event: "#6E5DC6", track: "#1F845A" };
function eventGroup(id: string, key: string, name: string, description: string, sourceUrl: string | undefined, s: Partial<ImportSource>) {
  return {
    resourceType: "Group", id,
    extension: [
      { url: EXT.projectDesc, valueMarkdown: description }, { url: EXT.projectColor, valueString: COLORS.event },
      ...(sourceUrl ? [{ url: EXT.projectSource, valueUrl: sourceUrl }] : []), src(s),
    ],
    identifier: [{ system: SYS_SPACE_KEY, value: key }], type: "practitioner", actual: true, code: spaceKindCode("event"), name, member: [] as any[],
  };
}
function trackGroup(id: string, key: string, name: string, eventId: string, t: Track, leads: string[], trackers: string[], sourceUrl: string | undefined, s: Partial<ImportSource>) {
  return {
    resourceType: "Group", id,
    extension: [
      ...(t.shortDescription ? [{ url: EXT.projectDesc, valueMarkdown: t.shortDescription }] : []), { url: EXT.projectColor, valueString: COLORS.track },
      ...(sourceUrl ? [{ url: EXT.projectSource, valueUrl: sourceUrl }] : []),
      ...(leads[0] ? [{ url: EXT.projectLead, valueReference: { reference: `Practitioner/${leads[0]}` } }] : []),
      ...trackers.map((tr) => ({ url: EXT.spaceTracker, valueReference: { reference: `Basic/${tr}` } })),
      { url: CAT_EXT_GROUP.partOfEvent, valueReference: { reference: `Group/${eventId}` } }, src(s),
    ],
    identifier: [{ system: SYS_SPACE_KEY, value: key }], type: "practitioner", actual: true, code: spaceKindCode("track"), name,
    member: [...new Set(leads)].map(leadMember),
  };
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
  if (!OVERWRITE && r.resourceType === "Composition" && editedInApp(cur)) { kept.push(`${r.resourceType}/${r.id}`); return cur; }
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
const CAT = "cat44", SIA_TRACK = "smart-imaging-2027-01-track";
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
  const t = page(pageComposition({ id, title: "Track page", space: eventId, type: "wiki-template", sections: trackTemplateSections(templates.trackTemplate, kickoffWindow), author: IMPORTER, date: FORM_DATE }), { ...tplSource, note: "Track page template (headings and hints from templates.json)" });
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
const groups: any[] = [];
groups.push(eventGroup(CAT, "CATXLIV", cat44.name, `${eventJson.dates?.asWritten}, ${eventJson.format}. Track index, key dates and dashboard for the ${tracksJson.tracks.length + 1} tracks.`, eventJson.url, catSrc));
page(homePage(CAT, cat44.name, eventSections(cat44), { author: IMPORTER, date: pageDate() }), catSrc);
const catTemplate = await templateFor(CAT);

const perTrackForms: Questionnaire[] = [];
const responses: QuestionnaireResponse[] = [];
const qrFields = (id: string, authored: string, author = IMPORTER) => ({ id, status: "completed" as const, authored, author: { reference: `Practitioner/${author}` } });
const keys = new Set<string>();
for (const x of tracksJson.tracks) {
  assertNoCredentials(x, `track ${x.confluencePageId}`);
  const [key, s] = trackKey(x);
  if (keys.has(key)) throw new Error(`duplicate space key ${key}`);
  keys.add(key);
  const id = `${CAT}-${s}`;
  const t = trackFromSource(x, templates);
  const src0 = { url: x.url, pageId: x.confluencePageId };
  const leads = t.leads.filter((l) => l.name.trim()).map((l) => practitionerFor(l, trackName(t.title), src0));
  const s0 = { url: x.url, pageId: x.confluencePageId, title: x.title, lastEditedBy: x.lastEditedBy, lastEdited: x.lastEditedAt };
  groups.push(trackGroup(id, key, trackName(t.title), CAT, t, leads, [], x.url, s0));
  const p = page(homePage(id, trackName(t.title), trackSections(t, { confluenceUrl: x.url }), { author: IMPORTER, date: pageDate(x.lastEditedAt), fromTemplate: catTemplate }), s0);
  perTrackForms.push(withSource(participationFromPage(id, { title: p.title, sections: trackSections(t) }), { ...s0, note: "Generated from the track page's roles and scenarios" }));
}

// --- SMART Imaging Access (a Connectathon 44 track; its testing is a separate virtual session) ---
assertNoCredentials(smart, "smart-imaging.json");
const siaSrc = { url: "https://confluence.hl7.org/spaces/FHIRI/pages/513540505", pageId: "513540505", title: smart.name, note: "Drafted from smart-imaging.json (IG proposal 506659034, call notes 504660578-515408544)" };
const siaTrack = smartImagingTrack(smart, eventJson.dates);
const siaPage = page(homePage(SIA_TRACK, siaTrack.title, trackSections(siaTrack), { author: IMPORTER, date: pageDate(), fromTemplate: catTemplate }), siaSrc);
const siaQPart = withSource(participationFromPage(SIA_TRACK, { title: siaPage.title, sections: trackSections(siaTrack) }), { ...siaSrc, note: "Generated from the drafted (proposed) roles and scenarios" });
perTrackForms.push(siaQPart);
const example = (q: Questionnaire, e: { id: string; author: string; authored: string; values: any }) =>
  withSource(responseFrom(q, e.values, { ...qrFields(e.id, e.authored, e.author), subject: { reference: `Group/${SIA_TRACK}` } }), { note: "Example data authored by a demo account (not a real sign-up)" });
for (const e of exampleParticipation()) responses.push(example(siaQPart, e));

// Issues in the SMART Imaging track space: decision items, GitHub issues, Dec 17 proposals.
// Their tracker: key prefix SIA, on the shared Connectathon track workflow (an explicit tracker, separate from the space).
const SIA_TRACKER = "tracker-sia";
const issues: Issue[] = [];
const issue = (n: number, f: Partial<Issue> & { summary: string; description: string; type: string; status: string; source?: string }): Issue => ({
  id: `sia-${n}`, key: `SIA-${n}`, tracker: SIA_TRACKER, space: SIA_TRACK, done: false, priority: "urgent", labels: [], fields: {}, links: [], rank: n,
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
const trackers = [...definitions, trackerToBasic(siaRecord)];
const tasks = issues.map((i) => withSource(issueToTask(i, siaTracker), i.source ? { url: i.source } : { note: "smart-imaging.json decision items" }));
groups.push(trackGroup(SIA_TRACK, "SIA", "SMART Imaging Access", CAT, siaTrack, [], [SIA_TRACKER], undefined, siaSrc));

// Practitioners last-minute: source = first track page they lead; note lists their tracks.
// Page blocks (src/blocks/stamp.ts): each page's properties (typed by its template's declarations),
// action items, references and mentions, exactly as the proxy derives them on a write.
{
  const accounts = [...(await searchAll("Practitioner?_count=1000&_elements=id,name,extension")), ...people.values()];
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
  { id: IMPORTER, name: "Import Bot" }, { id: "u-joshbot", name: "jmandel-bot", login: "jmandel-bot" },
  { id: "u-lloydbot", name: "lloydbot" }, { id: "u-you", name: "Demo User" },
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
  Compositions ${count("Composition")} (1 track page template, 1 event page, ${tracksJson.tracks.length + 1} track pages)
  Questionnaires ${count("Questionnaire")} (${perTrackForms.length} participation)
  QuestionnaireResponses ${count("QuestionnaireResponse")} (${exampleParticipation().length} example sign-ups)
  Tasks ${count("Task")} (${(smart.decisionItems || []).length} decisions, ${gh.length} GitHub issues, ${gh.length} Dec 17 proposals)
  writes: ${tally.created} created, ${tally.updated} updated, ${tally.unchanged} unchanged${DRY ? " (dry run: would be)" : ""}
  ${Object.entries(byType).map(([k, v]) => `${k} ${v.created}/${v.updated}/${v.unchanged}`).join(", ")}  (created/updated/unchanged)${kept.length ? `\n  kept as edited in the app (--overwrite-edits to replace): ${kept.join(", ")}` : ""}`);
process.exit(problems ? 1 : 0);
