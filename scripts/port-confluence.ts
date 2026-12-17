import { checkBlocks, readApproved } from "./confiforms/package";
import { confluenceAccounts } from "../src/port/confluenceAuthors";
import { revisionDocuments } from "./source-revisions";
import { pageDownload } from "../src/port/pageDownload";
import { imageResolver } from "../src/port/pageImage";
import { CommentCredits } from "../src/port/sourceCredits";
import {reviewedPeople} from "../src/port/reviewedPeople";
import { reviewedJql, reviewedMentions } from "../src/port/reviewedConfluence";
import { account } from "../src/port/importIdentity";
import {publicReplacer} from "./public-text";
// Port a Confluence export (HL7 confluence.hl7.org, REST JSON with storage-format bodies) into Stoke
// (docs/confluence-port.md), straight to HAPI with the same stamping as the proxy, like
// scripts/import-connectathon.ts.
//
//   bun scripts/port-confluence.ts <fhir-base> --export <dir> [--dry-run] [--report <file.json>] [--yield-key KEY=NEWKEY] [--jira-filters <file.json>]
//        [--overwrite-edits] [--imported YYYY-MM-DD] [--yes]
//
// <dir> holds what the export step fetched: pages/<id>.json (content with body.storage, version,
// ancestors, metadata.labels, space, children.attachment, history), templates/<SPACE>.json,
// users/<userKey>.json, comments/<pageId>.json, binaries/index.json (+ the cached files), spaces.json,
// and, when the export fetched them, shortcuts/<SPACE>.json (the sidebar's space shortcuts) and
// avatars/index.json (profile pictures, + the cached files).
//
// Writes, with stable ids and PUT:
//   Group/cf-<space>            one space per Confluence space (key = the Confluence key; --yield-key moves a Stoke space that has it),
//                               with its sidebar shortcuts (space-shortcut) when the export has them
//   Practitioner/cf-<username>  page authors, editors, commenters and mentioned people (an existing
//                               account with the same Confluence key is reused instead), marked as imported;
//                               photo = their Confluence profile picture (Binary/cf-avatar-<id>) when exported
//   Composition/cf-<pageId>     each page: the converted Markdown, its place in the tree, the
//                               space home page as home; authors = creator and last editor, date = last edit,
//                               attester = the last editor at the last edit (what "Published by" and
//                               lists' `updated` / `updated by` show)
//   Composition/cf-tpl-<id>     each space template, as a wiki template
//   Binary/cf-att-<id>          images the pages show (png, jpeg, gif, webp; at most 5 MB)
//   Communication/cf-c-<id>     page comments, replies and available inline selections
// Every resource carries import-source (Confluence URL, page id, last editor and date, the port grade
// and notes). A resource is written only if it differs from what the server has, in transactions with
// a Provenance by u-importer, so a second run writes nothing. A page published in Stoke since (its
// attester is not the importer) or with an open draft is left alone unless --overwrite-edits.
import { archiveRoot } from "../src/wiki/archive";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { EXT, SYS_ISSUE_KEY, SYS_SPACE_KEY, TRACKERS_QUERY, joinTrackers, shortcutExt } from "../src/model";
import { jqlColumns, translateJql } from "../src/port/jql";
import { canonicalContent as canon, importedSpaceKey, sameImportedContent } from "../src/port/confluenceRefresh";
import { eventPageOf, withWikiPlacement, importSourceExt, importSourceOf, CAT_EXT_GROUP } from "../src/connectathon/model";
import { embedsOf, splitAsides, MAX_EMBEDS } from "../src/blocks/model";
import { Database } from "bun:sqlite";
import { markerContexts } from "../src/port/commentMarkers";
import { quoteExtensions } from "../src/wiki/threads";
import { CS_WIKI, withNarrative, fhirSections, pageComposition, markdownToSections, draftIdOf, sectionsToMarkdown, compositionToPage } from "../src/wiki/model";
import { referencesOf, stampPage, isTemplate } from "../src/blocks/stamp";
import { upgradeRoll } from "../src/port/attendance";
import { refreshActionReports } from "../src/port/actionRefresh";
import { archivedQuarters } from "../src/port/quarterPattern";
import { archivedPoll } from "../src/port/polls";
import { convertStorage, templateProperties, pageLevelGrade, portedPageMarkdown, summarizeNotes, votesFromView, shortcutsFromExport, GRADES, type Grade, type PortNote, type ConvertContext, type VoteResult } from "../src/port/confluence";
import { sniffImage } from "../src/binary/model";

// ---------- arguments ----------
const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const BASE = (args.find((a, i) => !a.startsWith("--") && !["--raw-db", "--export", "--report", "--imported", "--dump", "--yield-key", "--jira-filters"].includes(args[i - 1])) ?? "").replace(/\/$/, "");
const refreshRolls = args.includes("--refresh-attendance");
const refreshActions = args.includes("--refresh-action-reports");
const refreshLinks = args.includes("--refresh-template-links");
const historyOnly = args.includes("--history-only");
if (process.env.STOKE_HISTORY_DB && process.env.STOKE_SPACES !== "public") throw Error("Source history requires the reviewed STOKE_SPACES=public port");
if (historyOnly && !process.env.STOKE_HISTORY_DB) throw Error("Set STOKE_HISTORY_DB for --history-only");
const scoped = historyOnly || refreshActions || refreshRolls || refreshLinks;
if (scoped && (args.includes("--overwrite-edits") || [historyOnly,refreshActions,refreshRolls,refreshLinks].filter(Boolean).length > 1 || args.includes("--polls-only") || args.includes("--comments-only"))) throw Error("Run one scoped refresh at a time without --overwrite-edits");
const POLLS_ONLY = args.includes("--polls-only");
const QUARTERS_ONLY = args.includes("--quarters-only");
const FORMS_ONLY = POLLS_ONLY || QUARTERS_ONLY;
const COMMENTS_ONLY = args.includes("--comments-only");
if (QUARTERS_ONLY && (POLLS_ONLY || COMMENTS_ONLY || scoped || args.includes("--overwrite-edits"))) throw Error("Run --quarters-only on its own");
const DRY = args.includes("--dry-run"), OVERWRITE = args.includes("--overwrite-edits");
const EXPORT = opt("--export") ? resolve(opt("--export")!) : "";
const REPORT = opt("--report");
/** Write each page's Markdown to <dir>/<page id>.md (for review). */
const DUMP = opt("--dump") ? resolve(opt("--dump")!) : undefined;
if (DUMP) mkdirSync(DUMP, { recursive: true });
if (!BASE || !EXPORT) { console.error("usage: bun scripts/port-confluence.ts <fhir-base> --export <dir> [--dry-run] [--report <file>] [--overwrite-edits] [--imported YYYY-MM-DD] [--yes]"); process.exit(2); }
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE) && !args.includes("--yes")) { console.error(`${BASE} is not on localhost; pass --yes to write to it.`); process.exit(2); }
const meta = existsSync(join(EXPORT, "meta.json")) ? JSON.parse(readFileSync(join(EXPORT, "meta.json"), "utf8")) : {};
const IMPORTED: string = opt("--imported") ?? meta.exportedAt ?? new Date().toISOString().slice(0, 10);
const IMPORTER = "u-importer";
const CONFLUENCE = "https://confluence.hl7.org";

// ---------- HTTP ----------
async function req(method: string, path: string, body?: any) {
  const r = await fetch(`${BASE}/${path}`, { method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}) }, body: body ? JSON.stringify(body, publicReplacer) : undefined });
  const text = await r.text();
  const json = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  return { status: r.status, ok: r.ok, json };
}
import {scanAll} from "../src/scan";
const searchAll=(path:string)=>scanAll(path,async p=>(await req("GET",p)).json);
// ---------- the export ----------
const readDir = (d: string) => (existsSync(join(EXPORT, d)) ? readdirSync(join(EXPORT, d)).filter((f) => f.endsWith(".json")) : []);
const load = (p: string) => JSON.parse(readFileSync(join(EXPORT, p), "utf8"));
const exportedPages: any[] = readDir("pages").map((f) => load(`pages/${f}`)).sort((a, b) => (a.ancestors?.length ?? 0) - (b.ancestors?.length ?? 0) || a.id.localeCompare(b.id));
// Read-restricted pages are never ported (Josh's rule: an export made with a session that sees
// restricted content, an HL7 Board member's, must leave nothing restricted in Stoke). A page is
// restricted when it or any ancestor has a read restriction (users or groups). The export must say:
// each page needs `restrictions.read` and its ancestors theirs (expand
// restrictions.read.restrictions.user,restrictions.read.restrictions.group and the same under
// ancestors.). Without that the port refuses to run. Only the excluded page ids and their count are
// recorded (restricted-pages.json next to the report), never their content.
import {readRestricted as sourceRestricted} from "../src/port/restrictions";
import { excludedSpace } from "../src/port/contentPolicy";
import {withheldPages} from "./public-spaces";
const readRestricted = (p:any) => (process.env.STOKE_SPACES === "public" && withheldPages.has(String(p?.id))) || sourceRestricted(p);
const exportedById = new Map(exportedPages.map((p) => [p.id, p]));
const unknown = exportedPages.filter((p) => readRestricted(p) === undefined || (p.ancestors ?? []).some((a: any) => readRestricted(a) === undefined && readRestricted(exportedById.get(a.id)) === undefined));
if (unknown.length && (process.env.STOKE_HISTORY_DB || !args.includes("--dry-run"))) {
  console.error(`${unknown.length} of ${exportedPages.length} pages (or their ancestors) carry no read-restriction information; re-export with restrictions.read expanded (pages and ancestors). Nothing written.`);
  process.exit(2);
}
if (exportedPages.some(p => excludedSpace(p.space?.key))) throw Error("Board exports cannot be ported");
const restricted = exportedPages.filter((p) => readRestricted(p) || (p.ancestors ?? []).some((a: any) => readRestricted(a) || readRestricted(exportedById.get(a.id))));
const restrictedIds = new Set(restricted.map((p) => p.id));
const cPages: any[] = exportedPages.filter((p) => !restrictedIds.has(p.id));
// Do not pass current form placements through contextFor: historical versions,
// templates and comments can share the page ID without sharing its source.
const formsPath = process.env.STOKE_CONFIFORMS;
if (!!formsPath !== !!process.env.STOKE_CONFIFORMS_SHA) throw Error("Set both STOKE_CONFIFORMS and STOKE_CONFIFORMS_SHA");
if (formsPath && process.env.STOKE_DEMO === "1") throw Error("Keep historical ConfiForms out of public demos");
const formPages = new Map(formsPath && !scoped && !FORMS_ONLY && !COMMENTS_ONLY
  ? readApproved(formsPath, process.env.STOKE_CONFIFORMS_SHA).pages.map(page => [String(page.page), page] as const) : []);
for (const page of formPages.keys()) if (!exportedById.has(page) || restrictedIds.has(page)) throw Error("Approved form page is absent from this port: " + page);

console.log(`excluded ${restricted.length} read-restricted page${restricted.length === 1 ? "" : "s"} (own or inherited restrictions)${unknown.length ? `; ${unknown.length} pages have no restriction information (dry run only)` : ""}`);
if (restricted.length) writeFileSync(resolve(REPORT ? join(REPORT, "..", "restricted-pages.json") : "restricted-pages.json"), JSON.stringify({ count: restricted.length, ids: [...restrictedIds] }, null, 1));
const cSpaces: Record<string, any> = existsSync(join(EXPORT, "spaces.json")) ? load("spaces.json") : {};
const cUsers = new Map<string, any>(readDir("users").map((f) => { const u = load(`users/${f}`); return [u.userKey ?? f.replace(/\.json$/, ""), u]; }));
const cComments = new Map<string, any[]>(readDir("comments").filter((f) => !restrictedIds.has(f.replace(/\.json$/, ""))).map((f) => [f.replace(/\.json$/, ""), load(`comments/${f}`)]));
const cTemplates: { space: string; t: any }[] = readDir("templates").flatMap((f) => (load(`templates/${f}`) as any[]).map((t) => ({ space: f.replace(/\.json$/, ""), t })));
let sourceVersions = 0;
const downloads = new Map<string, {entry:any; attachment:any; url:string}>();
if (process.env.STOKE_DOWNLOAD_INDEX) {
  const owners = new Map(cPages.map(page => [String(page.id), page]));
  for (const entry of JSON.parse(readFileSync(process.env.STOKE_DOWNLOAD_INDEX, "utf8"))) {
    const owner = owners.get(entry.page);
    if (!owner) continue;
    const matches = (owner.children?.attachment?.results ?? []).filter((a:any) => a.title === entry.name);
    const key = entry.page + "|" + entry.name;
    const file = matches.length === 1 && pageDownload(entry.page, matches[0], entry);
    if (!file || downloads.has(key))
      throw Error("Invalid or ambiguous reviewed file for page " + entry.page);
    downloads.set(key, {entry, attachment:matches[0], url:file.link.url});
  }
}
const fileLink = (owner:any, a:any) => {
  const file = downloads.get(owner.id + "|" + a.title);
  return file?.url ?? downloadUrl(a);
};
const reviewedIndex = process.env.STOKE_IMAGE_INDEX;
const imageFiles = imageResolver(
  reviewedIndex ? JSON.parse(readFileSync(reviewedIndex, "utf8"))
    : process.env.STOKE_SPACES !== "public" && existsSync(join(EXPORT, "binaries/index.json"))
      ? load("binaries/index.json") : [],
  !!reviewedIndex
);
const votes = new Map<string, Map<string, VoteResult>>(
  (existsSync(join(EXPORT, "views")) ? readdirSync(join(EXPORT, "views")).filter((f) => f.endsWith(".html")) : [])
    .map((f) => [f.replace(/\.html$/, ""), votesFromView(readFileSync(join(EXPORT, "views", f), "utf8"))]));

// ---------- restricted pages already on the server: removed (an earlier port did not check) ----------
{
  const gone: string[] = [];
  for (const id of COMMENTS_ONLY || FORMS_ONLY || scoped ? [] : restrictedIds) {
    const ref = `Composition/cf-${id}`;
    if (!(await req("GET", ref)).ok) continue;
    gone.push(id);
    if (DRY) continue;
    const comments = await searchAll(`Communication?part-of=${ref}&_elements=id`);
    const rolls = (await Promise.all([ref,ref+"-draft"].map(subject=>searchAll("QuestionnaireResponse?subject="+subject+"&_elements=id"))))
      .flat().filter((r:any)=>/^roll-[a-f0-9-]{36}$/.test(r.id)).map((r:any)=>"QuestionnaireResponse/"+r.id);
    const poll = "Questionnaire/cf-poll-" + id;
    const layout = "Questionnaire/cf-quarters-" + id;
    const definitions: string[] = [];
    for (const path of [poll, layout]) if ((await req("GET", path)).ok) definitions.push(path);
    const provs = await searchAll(`Provenance?target=${ref},${ref}-draft${rolls.map(r=>","+r).join("")}${definitions.map(path => "," + path).join("")}${comments.length ? "," + comments.map((c: any) => `Communication/${c.id}`).join(",") : ""}&_elements=id`);
    const r = await req("POST", "", { resourceType: "Bundle", type: "transaction", entry: [
      ...provs.map((x: any) => ({ request: { method: "DELETE", url: `Provenance/${x.id}` } })),
      ...rolls.map(url=>({request:{method:"DELETE",url}})),
      ...definitions.map(url=>({request:{method:"DELETE",url}})),
      ...comments.map((c: any) => ({ request: { method: "DELETE", url: `Communication/${c.id}` } })),
      { request: { method: "DELETE", url: `${ref}-draft` } }, { request: { method: "DELETE", url: ref } },
    ] });
    if (!r.ok) console.warn(`could not delete restricted page cf-${id}: ${JSON.stringify(r.json).slice(0, 200)}`);
  }
  if (gone.length) console.log(`${DRY ? "would delete" : "deleted"} ${gone.length} restricted page${gone.length === 1 ? "" : "s"} an earlier port wrote (ids in restricted-pages.json)`);
}

// ---------- spaces ----------
const existingGroups = await searchAll("Group?_count=500&_elements=id,identifier");
const takenKeys = new Map<string, string>();
for (const g of existingGroups) for (const i of g.identifier || []) if (i.system === SYS_SPACE_KEY) takenKeys.set(i.value, g.id);
const spaceKeys = [...new Set([...cPages.map((p) => p.space.key), ...cTemplates.map((t) => t.space)])].filter((k) => cPages.some((p) => p.space.key === k));
const stokeKey = new Map<string, string>();
const homeIdsEarly = new Set(Object.values(cSpaces).map((s: any) => s?.homepage?.id).filter(Boolean));
const groupId = (k: string) => `cf-${k.toLowerCase()}`;
// A ported space keeps its Confluence key: space keys and issue key prefixes are separate (issue keys
// belong to trackers), so space FHIR and the mirrored Jira project FHIR do not collide. A key another
// Stoke space already has must be given up by it, explicitly: --yield-key FHIRI=FHIRITEST renames that
// space's key (written with the port; its id, pages and issues stay).
const yields = new Map(args.flatMap((a, i) => (args[i - 1] === "--yield-key" ? [a.split("=") as [string, string]] : [])));
const keyChanges: any[] = [];
for (const k of spaceKeys) {
  const key = importedSpaceKey(k);
  const holder = takenKeys.get(key);
  if (holder && holder !== groupId(k)) {
    const to = yields.get(key);
    if (!to) { console.error(`Space key ${key} belongs to Group/${holder}; pass --yield-key ${key}=<new key> to move that space to another key`); process.exit(2); }
    if (takenKeys.has(to)) { console.error(`--yield-key ${key}=${to}: ${to} is taken too`); process.exit(2); }
    const g = (await req("GET", `Group/${holder}`)).json;
    keyChanges.push({ ...g, identifier: (g.identifier || []).map((i: any) => (i.system === SYS_SPACE_KEY ? { ...i, value: to } : i)) });
    takenKeys.set(to, holder);
    console.log(`space key ${key}: Group/${holder} moves to ${to}`);
  }
  stokeKey.set(k, key);
}
const src = (s: Parameters<typeof importSourceExt>[0]) => importSourceExt(s);
// A page keeps only where it came from and when (url, page id, last edit, import date): titles, editors and port notes made every page heavy to list.
const withSource = (r: any, s: Omit<Parameters<typeof importSourceExt>[0], "imported">) => ({ ...r, extension: [...(r.extension || []).filter((e: any) => e.url !== CAT_EXT_GROUP.importSource), src({ imported: IMPORTED, ...(r.resourceType === "Composition" ? { url: s.url, pageId: s.pageId, lastEdited: s.lastEdited } : s) })] });
const groups = spaceKeys.map((k) => {
  const s = cSpaces[k] ?? cPages.find((p) => p.space.key === k)?.space ?? { key: k, name: k };
  const desc = (s.description?.plain?.value ?? "").trim();
  return withSource({
    resourceType: "Group", id: groupId(k),
    extension: [
      { url: EXT.projectDesc, valueMarkdown: `${desc ? desc + "\n\n" : ""}Ported from the Confluence space [${s.name}](${CONFLUENCE}/display/${k}) on ${IMPORTED}.` },
      { url: EXT.projectColor, valueString: "#5E6C84" }, { url: EXT.projectSource, valueUrl: `${CONFLUENCE}/display/${k}` },
    ],
    identifier: [{ system: SYS_SPACE_KEY, value: stokeKey.get(k)! }], type: "practitioner", actual: true, name: s.name ?? k, member: [],
  }, { url: `${CONFLUENCE}/display/${k}`, title: s.name, note: "Confluence space" });
});
// Space shortcuts: from shortcuts/<SPACE>.json when the export fetched them (pinned pages become
// links to the ported page). Without that file the space keeps whatever shortcuts it has.
const shortcutsOf = new Map<string, { title: string; url: string }[]>();
for (const k of spaceKeys) {
  const f = join(EXPORT, "shortcuts", `${k}.json`);
  if (!existsSync(f)) continue;
  shortcutsOf.set(k, shortcutsFromExport(JSON.parse(readFileSync(f, "utf8")), {
    page: (id, title) => { const p = id ? cPages.find((x) => x.id === id) : cPages.find((x) => x.space.key === k && x.title === title); return p ? (homeIdsEarly.has(p.id) ? `/s/${stokeKey.get(p.space.key)}` : `/pages/cf-${p.id}`) : undefined; },
    space: (key) => stokeKey.get(key),
  }));
}
for (const g of groups) {
  const k = spaceKeys.find((x) => groupId(x) === g.id)!;
  const list = shortcutsOf.get(k);
  if (list) g.extension.push(...list.map(shortcutExt));
}
console.log(`space shortcuts: ${spaceKeys.map((k) => `${k} ${shortcutsOf.has(k) ? shortcutsOf.get(k)!.length : "not exported"}`).join(", ")}`);

// ---------- people ----------
// Profile pictures (avatars/index.json, when the export fetched them): an imported account's photo is
// Binary/cf-avatar-<account id>; an existing account keeps its own.
const avatarIndex: any[] = existsSync(join(EXPORT, "avatars", "index.json")) ? load("avatars/index.json") : [];
const avatarOf = new Map<string, any>(avatarIndex.filter((a) => a.file && existsSync(a.file)).map((a) => [a.userKey, a]));
const avatarBins: any[] = [];
const slug = (s: string, max = 50) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
const existingPeople = await searchAll("Practitioner?_count=1000&_elements=id,name,identifier,extension");
const reviewed = reviewedPeople(existingPeople);
const mentions = reviewed && reviewedMentions();
const byKey = confluenceAccounts(existingPeople);
const existingIds = new Set(existingPeople.map(p => p.id));
const people = new Map<string, any>();
// Keep every exact match to detect ambiguous handles, preserving source order.
const usersByName = new Map<string, any[]>();
for (const u of cUsers.values()) {
  if (!u.username) continue;
  if (!usersByName.has(u.username)) usersByName.set(u.username, []);
  usersByName.get(u.username)!.push(u);
}
const personIdByKey = new Map<string, { id: string; handle: string; name: string }>();
function person(u: any, authorship = false): { id: string; handle: string; name: string } | undefined {
  if (!u?.userKey && (!u?.username || authorship)) return undefined;
  const sameHandle = u.userKey ? [] : usersByName.get(u.username) ?? [];
  if (reviewed && sameHandle.length > 1) throw Error("Ambiguous Confluence username. Review source user keys.");
  const known = u.userKey ? cUsers.get(u.userKey) : sameHandle[0];
  const key = known?.userKey ?? u.userKey ?? (reviewed ? undefined : u.username);
  if (!key && reviewed) throw Error("Missing stable Confluence identity for attribution");
  // Only an explicit source key on this contribution can redirect credit.
  // Never cache the repaired ID as the target of ordinary mentions.
  const cacheKey = reviewed?.hasRepairs ? JSON.stringify([!!(authorship && u.userKey), key]) : key;
  const hit = personIdByKey.get(cacheKey);
  if (hit) return hit;
  const full = known ?? u;
  const name = account.label((full.displayName ?? full.username ?? "Unknown").trim());
  if (full.missing) return undefined;
  const reuse = reviewed
    ? (authorship && u.userKey ? reviewed.author : reviewed)("confluence.hl7.org",key,full.displayName,full.username)
    : byKey.get(account.label(key));
  if (reuse === null) throw Error("Ambiguous Confluence user key. Review source identities.");
  if (reuse) {
    const login = (reuse.extension || []).find((e: any) => e.url === EXT.githubLogin)?.valueString;
    const r = { id: reuse.id, handle: reviewed ? reuse.id : login ?? reuse.id, name };
    personIdByKey.set(cacheKey, r);
    return r;
  }
  const safeKey = account.label(key);
  const username = account.masked(full.username) ? undefined : full.username;
  let id = `cf-${slug(account.label(full.username ?? name)) || slug(safeKey)}`;
  const occupied = (id: string) => existingIds.has(id) || (people.has(id) && people.get(id).identifier[0].value !== safeKey);
  if (occupied(id)) id = `${id}-${slug(safeKey).slice(-6)}`;
  if (occupied(id)) throw Error("Conflicting imported Confluence account ID");
  const av = avatarOf.get(key);
  const avType = av ? (() => { try { return sniffImage(new Uint8Array(readFileSync(av.file).subarray(0, 32))); } catch { return undefined; } })() : undefined;
  const photoId = `cf-avatar-${id}`.slice(0, 64);
  if (!people.has(id)) {
    people.set(id, withSource({
      resourceType: "Practitioner", id, active: false, name: [{ text: name }],
      identifier: [{ system: `${CONFLUENCE}/user-key`, value: safeKey }, ...(username ? [{ system: `${CONFLUENCE}/username`, value: username }] : [])],
      ...(avType ? { photo: [{ contentType: avType, url: `/fhir/Binary/${photoId}` }] } : {}),
    }, { url: account.masked(full.username ?? key) ? CONFLUENCE : `${CONFLUENCE}/display/~${encodeURIComponent(full.username ?? key)}`, note: "Imported Confluence account (no sign-in; mentions and authorship only)" }));
    if (avType) avatarBins.push({ resourceType: "Binary", id: photoId, contentType: avType, securityContext: { reference: `Practitioner/${id}` }, data: readFileSync(av.file).toString("base64") });
  }
  const r = { id, handle: id, name };
  personIdByKey.set(cacheKey, r);
  return r;
}

// ---------- pages: titles, tree, attachments ----------
import {createLegacyWikiResolver} from "../src/port/legacyWiki";
const legacyWiki = createLegacyWikiResolver(cPages);
const pagesById = new Map(cPages.map(p => [p.id, p]));
const byTitle = new Map<string, any>(); // `${space}|${title}` -> page
const duplicateTitles = new Set<string>();
for (const p of cPages) {
  const key = `${p.space.key}|${p.title}`;
  if (byTitle.has(key)) duplicateTitles.add(key);
  byTitle.set(key, p);
}
const titleCount = new Map<string, number>();
for (const p of cPages) titleCount.set(p.title, (titleCount.get(p.title) ?? 0) + 1);
/** Does [[Title]] written on page `from` reach page `to`? (Titles resolve in the page's own space first, then anywhere.) */
const reaches = (to: any, from: any) => (to.space.key === from.space.key ? !duplicateTitles.has(`${to.space.key}|${to.title}`) : titleCount.get(to.title) === 1);
const homeIds = new Set(Object.values(cSpaces).map((s: any) => s?.homepage?.id).filter(Boolean));
const attachmentsOf = (p: any): any[] => p.children?.attachment?.results ?? [];
const downloadUrl = (a: any) => `${CONFLUENCE}${(a._links?.download ?? "").replace(/\?.*$/, "")}`;

// ---------- Jira: mirrored trackers (scripts/mirror-jira.ts) ----------
// A Jira key in a page is a live reference when its issue is mirrored; a JQL table is an issues list
// when it translates against the mirrored trackers (src/port/jql.ts). Saved filters (filter = N) need
// their JQL: --jira-filters <file.json> maps filter id -> JQL (fetched from Jira with the export).
const trackers = joinTrackers(await searchAll(TRACKERS_QUERY)).trackers;
const mirroredKeys = new Set<string>();
for (const t of FORMS_ONLY || (scoped && !refreshLinks && !historyOnly) ? [] : trackers.filter((x) => x.source)) {
  for (const task of await searchAll(`Task?tracker=Basic/${t.id}&_count=1000&_elements=identifier`)) {
    const k = task.identifier?.find((i: any) => i.system === SYS_ISSUE_KEY)?.value;
    if (k) mirroredKeys.add(k);
  }
}
const jiraFilters: Record<string, string> = opt("--jira-filters") ? JSON.parse(readFileSync(resolve(opt("--jira-filters")!), "utf8")) : {};
const mirroredPeople = new Set((await searchAll("Practitioner?_count=1000&_elements=id")).map((x: any) => x.id).filter((id: string) => id.startsWith("jira-")));
const jqlCtx = { trackers, filter: (id: string) => jiraFilters[id], user: (u: string) => { const id = `jira-${slug(account.label(u))}`; return mirroredPeople.has(id) ? id : undefined; } };
console.log(`trackers ${trackers.map((t) => `${t.key}${t.source ? " (mirror)" : ""}`).join(", ") || "none"}; ${mirroredKeys.size} mirrored issue keys; ${Object.keys(jiraFilters).length} saved Jira filters`);

const templateIds = new Map(spaceKeys.map(space => [space, new Set(cTemplates.filter(t => t.space===space).map(({t})=>String(t.templateId)))]));
function contextFor(p: any, template = false): ConvertContext {
  return {
    issueKey: (k) => mirroredKeys.has(k),
    tracker: key => trackers.some(t => t.key === key),
    jql: (q, columns) => {
      const query = q.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&gt;/g, ">").replace(/&lt;/g, "<");
      const t = reviewed ? reviewedJql(query, jqlCtx, reviewed.jiraMention) : translateJql(query, jqlCtx);
      if ("error" in t) return t;
      const cols = jqlColumns(columns, trackers);
      return { query: t.query, order: t.order, show: cols.show, dropped: [...t.dropped, ...cols.dropped.map((c) => `column ${c}`)] };
    },
    templateIds: templateIds.get(p.space?.key),
    pageId: p.id, spaceKey: p.space?.key, title: p.title, template,
    // [[Title]] when that reaches the page (its own space, or a title no other ported page has), else a plain link (pagePath).
    page: (r) => { const hit = byTitle.get(`${r.spaceKey ?? p.space.key}|${r.title}`); return hit && reaches(hit, p) ? hit.title : undefined; },
    legacyWiki,
    pageById: (id) => { const hit = pagesById.get(id); return hit && reaches(hit, p) ? hit.title : undefined; },
    pagePath: (r) => { const hit = "id" in r ? (pagesById.has(r.id) ? { id: r.id } : undefined) : byTitle.get(`${r.spaceKey ?? p.space.key}|${r.title}`); return hit ? `/pages/cf-${hit.id}` : undefined; },
    // A bare username nobody exported (a voter) is shown as written, without making an account.
    user: (u) => {
      if (!u.userKey && u.username && !usersByName.has(u.username))
        return { name: account.label(u.username) };
      const actor = person(u);
      return mentions && actor ? { name: actor.name, handle: mentions.handle(actor.id) } : actor;
    },
    vote: (title) => votes.get(p.id)?.get(title),
    attachment: (a) => {
      const owner = a.page ? byTitle.get(`${a.page.spaceKey ?? p.space.key}|${a.page.title}`) : p;
      if (!owner) return undefined;
      const att = attachmentsOf(owner).find((x) => x.title === a.filename);
      const image = imageFiles.resolve(String(owner.id), att);
      if (image) return image;
      if (att) return { url: fileLink(owner,att), image: false, size: att.extensions?.fileSize };
      return undefined;
    },
    attachments: () => attachmentsOf(p).map((a) => ({ filename: a.title, url: fileLink(p,a), size: a.extensions?.fileSize })),
    space: (k) => stokeKey.get(k),
  };
}

// ---------- convert ----------
function convert(source: string, context: ConvertContext) {
  const out = convertStorage(source, context);
  if (mentions) for (const n of out.notes) if (n.detail) n.detail = mentions.text(n.detail);
  return out;
}
interface PageReport { id: string; title: string; space: string; url: string; grade: Grade; notes: PortNote[]; bytes: number; mdBytes: number; labels: string[]; attachments: number; comments: number }
const reports: PageReport[] = [];
// Translation alone does not guarantee the reading view sees a live block.
// Check the serialized Composition with the same parser and limit as Document.
const issueBlocks = { expected: 0, parsed: 0, withinLimit: 0, shortfalls: [] as string[] };
const compositions: any[] = [];
const summarize = summarizeNotes;
const pageOrder = (p: any) => {
  const pos = p.extensions?.position;
  return typeof pos === "number" ? pos : Number.isFinite(Number(pos)) && pos !== "none" ? Number(pos) : undefined;
};
// For this scoped upgrade re-render the source both ways so unrelated changes
// to stored content never get folded into a template-link refresh.
const priorSections = new Map<string, any[]>();
for (const p of FORMS_ONLY || refreshRolls || historyOnly ? [] : cPages) {
  if (refreshLinks && !p.body?.storage?.value?.includes("create-from-template")) continue;
  if (refreshActions && !p.body?.storage?.value?.includes("tasks-report-macro")) continue;
  const archivedForms = formPages.get(String(p.id));
  const out = convert(p.body?.storage?.value ?? "", {
    ...contextFor(p), sourceVersion: p.version?.number, archivedForms,
  });
  // The conversion hint in the page Markdown includes the last editor.
  if (account.masked(p.version?.by?.displayName)) p.version.by.displayName = account.label(p.version.by.displayName);
  const { markdown, grade, notes, labels, url } = portedPageMarkdown(p, out);
  const md = mentions ? mentions.markdown("cf-" + p.id, markdown) : markdown;
  if (refreshLinks) {
    if (!notes.some(n=>n.what==="macro:create-from-template" && n.grade==="exact" && !n.detail)) continue;
    const old = convert(p.body.storage.value, {...contextFor(p),templateIds:undefined});
    const before = portedPageMarkdown(p,old).markdown;
    priorSections.set("cf-"+p.id, fhirSections(markdownToSections(mentions ? mentions.text(before) : before)));
  }
  const editor = person(p.version?.by, true), creator = person(p.history?.createdBy, true);
  const lastEdited = p.version?.when;
  // Tree: the nearest ancestor that is imported (Confluence lists ancestors root first).
  const parent = [...(p.ancestors ?? [])].reverse().find((a: any) => pagesById.has(a.id))?.id;
  const authors = [...new Set([creator?.id, editor?.id].filter(Boolean))] as string[];
  const c = pageComposition({
    id: `cf-${p.id}`, title: p.title, space: groupId(p.space.key), home: homeIds.has(p.id), sections: markdownToSections(md),
    parent: parent ? `cf-${parent}` : undefined, order: pageOrder(p), author: IMPORTER, date: lastEdited ?? `${IMPORTED}T00:00:00Z`,
  });
  if (archivedForms) checkBlocks(sectionsToMarkdown(compositionToPage(c).sections), archivedForms);
  const translated = notes.filter(n => n.what === "macro:jira-query" && (n.grade === "exact" || n.grade === "approximate")).length;
  if (translated) {
    const parts = splitAsides(sectionsToMarkdown(compositionToPage(c).sections));
    const blocks = [...embedsOf(parts.main), ...embedsOf(parts.aside)];
    const lists = blocks.filter(e => e.kind === "issues").length;
    const visible = blocks.slice(0, MAX_EMBEDS).filter(e => e.kind === "issues").length;
    issueBlocks.expected += translated;
    issueBlocks.parsed += Math.min(lists, translated);
    issueBlocks.withinLimit += Math.min(visible, translated);
    if (visible < translated) issueBlocks.shortfalls.push(p.id);
  }
  c.author = [...authors.map((id) => ({ reference: `Practitioner/${id}` })), { reference: `Practitioner/${IMPORTER}` }];
  // Who last edited it at the source, and when: the page's "Published by" and the `updated` and
  // `updated by` of pages lists. (editedInApp below tells this from a publish in Stoke.)
  c.attester = [{ mode: "official", time: lastEdited ?? `${IMPORTED}T00:00:00Z`, party: { reference: `Practitioner/${editor?.id ?? IMPORTER}` } }];
  // The grade and its notes are in the opening comment and the port report, not on the page (the outline stays light).
  compositions.push(withSource(c, { url, pageId: p.id, lastEdited }));
  if (DUMP) writeFileSync(join(DUMP, `${p.id}.md`), `# ${p.title}\n\n${md}`);
  reports.push({ id: p.id, title: p.title, space: p.space.key, url, grade, notes, bytes: (p.body?.storage?.value ?? "").length, mdBytes: md.length, labels, attachments: attachmentsOf(p).length, comments: (cComments.get(p.id) ?? []).length });
}

// ---------- templates ----------
const templateReports: { id: string; name: string; space: string; grade: Grade; notes: PortNote[] }[] = [];
for (const { space, t } of cTemplates) {
  if (!spaceKeys.includes(space)) continue;
  const body = t.body?.storage?.value ?? "";
  const ctx = contextFor({ id: `tpl-${t.templateId}`, title: t.name, space: { key: space } }, true);
  const out = convert(body, ctx);
  const props = templateProperties(out.properties, t.labels ?? []);
  const render = (props: typeof out.properties) => [`<!-- Ported from the Confluence template "${t.name.replace(/--/g, "–")}" (${t.templateId}) in ${space}${t.originalTemplate?.moduleKey ? `, from the blueprint ${t.originalTemplate.moduleKey}` : ""}. -->`, out.markdown.trim(), props.length ? "## Properties" : "", props.map((x) => `- ${x.key}: ${x.value}`).join("\n")].filter(Boolean).join("\n\n") + "\n";
  const markdown = render(props);
  const md = mentions ? mentions.markdown("cf-tpl-" + t.templateId, markdown) : markdown;
  if (refreshLinks) {
    const previous = render(out.properties);
    const old = mentions ? mentions.text(previous) : previous;
    if (old===md) continue;
    priorSections.set("cf-tpl-"+t.templateId,fhirSections(markdownToSections(old)));
  }
  const grade = pageLevelGrade(out.notes);
  templateReports.push({ id: t.templateId, name: t.name, space, grade, notes: out.notes });
  compositions.push(withSource(pageComposition({ id: `cf-tpl-${t.templateId}`, title: t.name, space: groupId(space), type: "wiki-template", sections: markdownToSections(md), author: IMPORTER, date: `${IMPORTED}T00:00:00Z` }), { url: `${CONFLUENCE}/display/${space}`, title: t.name, note: `Confluence template ${t.templateId}; port ${grade}` }));
}

// ---------- comments ----------
const comms: any[] = [];
const bylines = new CommentCredits();
// Read only marker IDs for already-included comments on the same allowed page.
const rawPath=opt("--raw-db");
const markerDB=rawPath?new Database(rawPath,{readonly:true}):undefined;
const markerQuery=markerDB?.query("SELECT data FROM raw_items WHERE kind='comment' AND id=? AND page_id=?");
function markerFor(cm:any,pageId:string){
  const key=cm.extensions?.inlineProperties?.markerRef;
  if(key)return key;
  const row=markerQuery?.get(cm.id,pageId) as {data:Uint8Array}|undefined;
  if(!row)return;
  const source=JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(row.data)));
  return source.extensions?.inlineProperties?.markerRef;
}
let markers=0;
for (const [pageId, list] of cComments) {
  const p = pagesById.get(pageId);
  if (!p) continue;
  const context=list.some(c=>c.extensions?.inlineProperties)?markerContexts(p.body?.storage?.value??""):undefined;
  for (const cm of list) {
    const who = person(cm.version?.by);
    if (reviewed?.hasRepairs && cm.version?.by?.userKey)
      bylines.record("cf-c-" + cm.id, who?.id, person(cm.version.by, true)?.id);
    const out = convert(cm.body?.storage?.value ?? "", contextFor(p));
    const parentC = (cm.ancestors ?? []).filter((a: any) => a.type === "comment").pop();
    const parent = parentC && list.some(x=>x.id===parentC.id) ? parentC.id : undefined;
    const body = (mentions ? mentions.text(out.markdown) : out.markdown).trim() || "(empty)";
    const exact = cm.extensions?.inlineProperties?.originalSelection;
    const state = cm.extensions?.resolution;
    const anchor=exact && state!=="dangling" ? context?.(markerFor(cm,pageId)) : undefined;
    if(anchor)markers++;
    const source = CONFLUENCE + "/pages/viewpage.action?pageId=" + pageId + "&focusedCommentId=" + cm.id;
    const category = state==="resolved" ? "thread-resolved" : state==="dangling" ? "thread-unplaced" : undefined;
    // import-source is not allowed on Communication (scripts/conformance.ts); the comment id says where it came from.
    comms.push({
      resourceType: "Communication", id: `cf-c-${cm.id}`, status: "completed",
      ...(parent ? {inResponseTo:[{reference:"Communication/cf-c-"+parent}]} : {}),
      ...(exact && !parent ? {extension:quoteExtensions({version:source,exact,prefix:"",suffix:"",...anchor,marker:anchor?.marker!==exact?anchor?.marker:undefined})} : {}),
      ...(category ? {category:[{coding:[{system:CS_WIKI,code:category}]}]} : {}),
      identifier: [{ system: `${CONFLUENCE}/comment-id`, value: cm.id }],
      partOf: [{ reference: `Composition/cf-${pageId}` }], sent: cm.version?.when ?? cm.history?.createdDate,
      ...(who ? { sender: { reference: `Practitioner/${who.id}` } } : {}),
      payload: [{ contentString: body }],
    });
  }
}

markerDB?.close();
// ---------- images ----------
const usedBinary = new Set(compositions.flatMap((c) => [...JSON.stringify(c).matchAll(/\/fhir\/Binary\/(cf-att-(?:att)?\d+(?:-v\d+)?)/g)].map((m) => m[1])));
let imageCount = 0;

// ---------- stamping (as the proxy would) ----------
bylines.apply(comms);
const accounts = [...existingPeople, ...people.values()];
const handleMap = new Map<string, string>();
for (const a of reviewed ? [] : accounts) {
  handleMap.set(a.id.toLowerCase(), a.id);
  const login = (a.extension || []).find((e: any) => e.url === EXT.githubLogin)?.valueString;
  if (login) handleMap.set(login.toLowerCase(), a.id);
  const n = a.name?.[0]?.text?.trim();
  if (n && !/\s/.test(n)) handleMap.set(n.toLowerCase(), a.id);
}
const handle = (h: string) => handleMap.get(h.trim().replace(/^@/, "").toLowerCase());
const serverPages = await searchAll("Composition?_count=1000&_elements=id,title,subject,type,extension");
const eventRefs = new Set(serverPages.map(eventPageOf).filter(Boolean));
const incomingById = new Map(compositions.map(c => [c.id, c]));
const pagesByTitle = new Map<string, any[]>();
const templatesByTitle = new Map<string, any[]>();
for (const page of [...compositions, ...serverPages.filter(s => !incomingById.has(s.id))]) {
  if (page.extension?.some((e: any) => e.url.endsWith("/draft-of"))) continue;
  const template = isTemplate(page);
  const index = template ? templatesByTitle : pagesByTitle;
  const key = template ? page.title : (page.title ?? "").toLowerCase();
  if (!index.has(key)) index.set(key, []);
  index.get(key)!.push(page);
}
function linksFor(c: any, known?: Set<string>) {
  return referencesOf(c).flatMap((r) => {
    const cands = (r.kind === "template" ? templatesByTitle.get(r.text) : r.page && pagesByTitle.get(r.page.toLowerCase())) || [];
    const hit = cands.find((x) => x.subject?.reference === c.subject?.reference) ?? cands[0];
    if (!hit || (known && !known.has(hit.id))) return [];
    return [{ type: r.type, target: `Composition/${hit.id}`, text: r.text }];
  });
}
const newId = (it: { text: string }) => new Bun.CryptoHasher("sha256").update(it.text).digest("hex").slice(0, 8);
const stamp = (c: any, known?: Set<string>) => {
  const options = { links: linksFor(c, known), newId };
  return mentions ? mentions.stamp(c, options) : stampPage(c, { person: handle, ...options });
};

// ---------- writing ----------
function clean(v: any): any {
  if (Array.isArray(v)) { const a = v.map(clean).filter((x) => x !== undefined); return a.length ? a : undefined; }
  if (v && typeof v === "object") { const o: any = {}; for (const [k, x] of Object.entries(v)) { const w = clean(x); if (w !== undefined) o[k] = w; } return Object.keys(o).length ? o : undefined; }
  return v === "" || v === null ? undefined : v;
}
/**
 * Published in Stoke since the port: its attester is someone other than the importer, at a time other
 * than the source's last edit (a ported page's attester is its last editor at that time; earlier ports
 * wrote the importer).
 */
const editedInApp = (c: any) => {
  const lastEdited = importSourceOf(c)?.lastEdited;
  return (c?.attester || []).some((a: any) => a.party?.reference && a.party.reference !== `Practitioner/${IMPORTER}` && !(lastEdited && a.time && Date.parse(a.time) === Date.parse(lastEdited)));
};
const AUTO_VERSION = "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path";
const provenance = (target: string, activity: "CREATE" | "UPDATE") => ({
  resourceType: "Provenance", meta: { extension: [{ url: AUTO_VERSION, valueString: "target" }] },
  target: [{ reference: target }], recorded: new Date().toISOString(),
  activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: activity, display: activity === "CREATE" ? "create" : "revise" }] },
  agent: [{ type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/provenance-participant-type", code: "author", display: "Author" }] }, who: { reference: `Practitioner/${IMPORTER}` } }],
  reason: [{ text: "Confluence port (scripts/port-confluence.ts)" }],
});
const tally: Record<string, { created: number; updated: number; unchanged: number; kept: number }> = {};
const kept: string[] = [];
const t0 = Date.now();

async function current(type: string, id: string) {
  const cur = await req("GET", type + "/" + id);
  if (cur.status === 404 || cur.status === 410) return;
  if (!cur.ok || cur.json?.resourceType !== type || !cur.json.meta?.versionId) {
    throw Error("Cannot verify " + type + "/" + id + " (HTTP " + cur.status + ")");
  }
  return cur.json;
}
type Pending = { snapshot?:any; r: any; activity: "CREATE" | "UPDATE"; ifMatch?: string };
/** Read a few resources concurrently, retaining export order in the transaction. */
async function plan(rs: any[]) {
  const out: Pending[] = [];
  for (let start = 0; start < rs.length; start += 5) {
    const batch = await Promise.all(rs.slice(start, start + 5).map(async r => {
      const cur = await current(r.resourceType, r.id);
      const draft = cur && r.resourceType === "Composition" && !OVERWRITE &&
        await current("Composition", draftIdOf(r.id));
      return { incoming: clean(r), cur, draft };
    }));
    for (const {incoming, cur, draft} of batch) {
      let r = incoming;
      const t = (tally[r.resourceType] ??= { created: 0, updated: 0, unchanged: 0, kept: 0 });
      // A refresh may run without the private author evidence used for an
      // earlier backfill. Never erase or redirect an established byline.
      if (cur && r.resourceType === "DocumentReference" && /^cf-rev-/.test(r.id) &&
          cur.author?.some((a: any) => a.reference)) {
        r = { ...r, author: cur.author };
      }
      if (cur && r.resourceType === "Composition" && !OVERWRITE && (cur.subject?.reference !== r.subject?.reference || archiveRoot(cur) || editedInApp(cur) || draft)) {
        t.kept++;
        kept.push(`${r.resourceType}/${r.id}${draft ? " (open draft)" : ""}`);
        continue;
      }
      if (cur && r.resourceType === "Composition" && (eventPageOf(cur) || eventRefs.has("Composition/" + r.id))) {
        r = withWikiPlacement(cur, r);
      }
      if (refreshActions) {
        if (!cur) throw Error("Cannot refresh a missing page "+r.id);
        const count=reports.find(p=>"cf-"+p.id===r.id)?.notes.filter(n=>n.what==="macro:tasks-report-macro").length??0;
        r=refreshActionReports(cur,r,count);
      }
      if (refreshLinks) {
        const body = (sections:any[]) => JSON.stringify(canon(sections)).replace(/<!-- Ported from Confluence .*? -->/, "");
        if (!cur || !priorSections.has(r.id)) throw Error("Missing source page "+r.id);
        if (body(cur.section)===body(r.section)) { t.unchanged++; continue; }
        if (body(cur.section)!==body(priorSections.get(r.id)!)) {
          t.kept++;
          kept.push(r.id+" (source body differs)");
          continue;
        }
        r=withNarrative({...cur,section:r.section});
        delete r.meta;
      }
      const converted = !refreshLinks && !refreshActions && r.resourceType==="Composition" ? upgradeRoll(refreshRolls ? cur : r, IMPORTER) : undefined;
      if (converted) r=converted.page;
      else if(refreshRolls){t.unchanged++;continue;}
      // The wiki export has no authority over separately linked accounts.
      if (cur && r.resourceType === "Practitioner" &&
          r.identifier?.some((id:any)=>id.system===CONFLUENCE+"/user-key" &&
            cur.identifier?.some((old:any)=>old.system===id.system && old.value===id.value))) {
        const linked = cur.extension?.filter((e:any)=>e.url===EXT.githubLogin) ?? [];
        if (linked.length) r.extension = [...(r.extension ?? []), ...linked];
        if (cur.photo?.length && (!r.photo?.length || linked.length)) r.photo=cur.photo;
      }
      if (cur && r.resourceType === "Binary") { t.unchanged++; continue; } // images are immutable
      // A space keeps what others gave it: the trackers it uses (a Jira mirror adds its tracker) and its members.
      if (cur && r.resourceType === "Group" && r.id.startsWith("cf-")) {
        r.extension = [...(r.extension || []).filter((e: any) => e.url !== EXT.spaceTracker), ...(cur.extension || []).filter((e: any) => e.url === EXT.spaceTracker)];
        // Shortcuts come from the export; when it has none for this space, the space keeps its own.
        if (!r.extension.some((e: any) => e.url === EXT.spaceShortcut)) r.extension.push(...(cur.extension || []).filter((e: any) => e.url === EXT.spaceShortcut));
        if (cur.member?.length) r.member = cur.member;
      }
      if (cur && sameImportedContent(cur, r)) { t.unchanged++; continue; }
      if (cur) t.updated++; else t.created++;
      out.push({ r, snapshot:converted?.response, activity: cur ? "UPDATE" : "CREATE", ifMatch: cur ? `W/"${cur.meta.versionId}"` : undefined });
    }
  }
  return out;
}
async function write(pending: Pending[], size = 50) {
  if (DRY) return;
  for (let i = 0; i < pending.length; i += size) {
    const chunk = pending.slice(i, i + size);
    const res = await req("POST", "", {
      resourceType: "Bundle", type: "transaction",
      entry: chunk.flatMap(({ r, activity, ifMatch, snapshot }) => [
        ...(snapshot ? [
          {resource:snapshot, request:{method:"PUT",url:"QuestionnaireResponse/"+snapshot.id}},
          {resource:provenance("QuestionnaireResponse/"+snapshot.id,"CREATE"), request:{method:"POST",url:"Provenance"}},
        ] : []),
        { resource: r, request: { method: "PUT", url: `${r.resourceType}/${r.id}`, ifMatch } },
        { resource: provenance(`${r.resourceType}/${r.id}`, activity), request: { method: "POST", url: "Provenance" } },
      ]),
    });
    if (!res.ok) throw new Error(`transaction failed (HTTP ${res.status}): ${JSON.stringify(res.json?.issue ?? res.json).slice(0, 1500)}`);
  }
}

// People and spaces first; then pages parents-first (links to pages not written yet are added in a
// second pass); then images, comments.
async function writeRevisions(pages: any[]) {
  if (!process.env.STOKE_HISTORY_DB) return;
  const revisions = [];
  // History-only refreshes can use only already-installed accounts.
  const accounts = confluenceAccounts(historyOnly ? existingPeople : [...existingPeople, ...people.values()]);
  for (const version of revisionDocuments(process.env.STOKE_HISTORY_DB, pages, contextFor,
      key => accounts.get(account.label(key))?.id)) {
    sourceVersions++;
    revisions.push(version);
    if (revisions.length === 20) await write(await plan(revisions.splice(0)));
  }
  await write(await plan(revisions));
}
if (historyOnly) {
  const live = new Map(serverPages.map(c => [c.id, c]));
  const eligible = cPages.filter(p => {
    const c = live.get("cf-" + p.id);
    return c?.subject?.reference === "Group/" + groupId(p.space.key) &&
      importSourceOf(c)?.pageId === String(p.id) && !archiveRoot(c);
  });
  await writeRevisions(eligible);
  console.log("Source versions", sourceVersions, tally.DocumentReference);
  process.exit(0);
}
if(refreshRolls){
  const ids=new Set(cPages.filter(p=>p.space.key==="FMG"&&/quorum/i.test(p.body?.storage?.value??"")).map(p=>"cf-"+p.id));
  const pages=serverPages.filter(c=>ids.has(c.id)&&c.subject?.reference==="Group/cf-fmg"&&importSourceOf(c)?.pageId===c.id.slice(3));
  const pending=await plan(pages);
  console.log("Refresh attendance",pages.length,JSON.stringify(tally.Composition), "kept",kept);
  if(REPORT)writeFileSync(REPORT,JSON.stringify({ids:pages.map(p=>p.id),changes:pending.map(p=>p.r.id),kept}));
  await write(pending);
  process.exit(0);
}
if (refreshLinks || refreshActions) {
  const existing = new Set(serverPages.map(p=>p.id));
  const selected = refreshLinks ? new Set(priorSections.keys()) : new Set(reports.filter(p=>p.notes.some(n=>n.what==="macro:tasks-report-macro")).map(p=>"cf-"+p.id));
  const pages = compositions.filter(c=>existing.has(c.id)&&selected.has(c.id));
  const pending = await plan(pages);
  console.log(refreshLinks ? "Refresh template links" : "Refresh action reports", pages.length, "pages",JSON.stringify(tally.Composition), "kept",kept);
  if (REPORT) writeFileSync(REPORT,JSON.stringify({ids:pages.map(c=>c.id),changes:pending.map(p=>p.r.id),kept}));
  await write(pending);
  process.exit(0);
}
const layouts = COMMENTS_ONLY || POLLS_ONLY ? [] : cPages.flatMap(p => archivedQuarters(p) ?? []);
if (QUARTERS_ONLY) {
  await write(await plan(layouts));
  console.log("Quarter layouts", layouts.length, JSON.stringify(tally.Questionnaire));
  process.exit(0);
}
const polls=COMMENTS_ONLY ? [] : cPages.flatMap(p=>archivedPoll(p)??[]);
if(POLLS_ONLY) {
  await write(await plan(polls));
  console.log("Poll definitions", JSON.stringify(tally.Questionnaire),polls.reduce((n,q)=>n+q.item.length,0),"items");
  process.exit(0);
}
if (!COMMENTS_ONLY) {
await write(await plan([...people.values()]));
await write(await plan(polls));
await write(await plan([...keyChanges, ...groups]));
await write(await plan(layouts));
const existing = new Set(serverPages.map((p) => p.id));
const depthOf = (c: any) => { let d = 0, x = c; while (x) { const pid = (x.extension || []).find((e: any) => e.url.endsWith("/parent-page"))?.valueReference?.reference?.replace("Composition/", ""); x = pid ? incomingById.get(pid) : undefined; d++; if (d > 50) break; } return d; };
const ordered = compositions.map(page => ({ page, depth: depthOf(page) }))
  .sort((a, b) => Number(isTemplate(b.page)) - Number(isTemplate(a.page)) || a.depth - b.depth)
  .map(row => row.page);
const deferred: any[] = [];
for (let i = 0; i < ordered.length; i += 50) {
  const chunk = ordered.slice(i, i + 50);
  const known = new Set([...existing, ...chunk.map((c) => c.id)]);
  const stamped = chunk.map((c) => { const full = stamp(c); const now = stamp(c, known); if (JSON.stringify(full) !== JSON.stringify(now)) deferred.push(full); return DRY ? full : now; });
  const pend = await plan(stamped);
  await write(pend);
  for (const c of chunk) existing.add(c.id);
  const progress = i + chunk.length;
  if (progress % 500 === 0 || progress === ordered.length) console.log(`Pages and templates processed ${progress}/${ordered.length}`);
}
if (!DRY && deferred.length) {
  // Second pass: every page now exists, so the full links can be stored.
  await write(await plan(deferred));
}
// Hold at most one small image transaction in memory, even for multi-GB exports.
const batchImages: any[] = [];
for (const image of imageFiles.resources(usedBinary)) {
  imageCount++;
  batchImages.push(image);
  if (batchImages.length === 5) await write(await plan(batchImages.splice(0)));
}
await write(await plan(batchImages));
for (const {entry,attachment} of downloads.values()) {
  const file = pageDownload(entry.page,attachment,entry);
  if (!file) throw Error("File changed during import");
  await write(await plan([file.binary,file.document]));
}
await writeRevisions(cPages);
await write(await plan(avatarBins), 10);
}
// Parents precede replies even when a transaction boundary splits a discussion.
await write(await plan(comms.filter(c=>!c.inResponseTo)));
await write(await plan(comms.filter(c=>c.inResponseTo)));

// ---------- report ----------
const byWhat = new Map<string, { what: string; grade: Grade; count: number; pages: Set<string>; details: Map<string, number> }>();
for (const r of reports) for (const n of r.notes) {
  const k = `${n.what}|${n.grade}`;
  const x = byWhat.get(k) ?? { what: n.what, grade: n.grade, count: 0, pages: new Set(), details: new Map() };
  x.count++; x.pages.add(r.id);
  if (n.detail) x.details.set(n.detail, (x.details.get(n.detail) ?? 0) + 1);
  byWhat.set(k, x);
}
const gradeShare = Object.fromEntries(GRADES.map((g) => [g, reports.filter((r) => r.grade === g).length]));
const report = {
  imported: IMPORTED, base: BASE, dryRun: DRY, commentsOnly:COMMENTS_ONLY, markers, seconds: Math.round((Date.now() - t0) / 1000),
  pages: reports.length, templates: templateReports.length, comments: comms.length, images: imageCount, downloads: downloads.size, sourceVersions, people: people.size,
  reusedPeople: [...personIdByKey.values()].filter((p) => !p.id.startsWith("cf-")).map((p) => p.id),
  spaces: Object.fromEntries([...stokeKey]),
  pageGrades: gradeShare,
  elements: [...byWhat.values()].sort((a, b) => b.pages.size - a.pages.size).map((x) => ({ what: x.what, grade: x.grade, count: x.count, pages: x.pages.size, details: [...x.details].sort((a, b) => b[1] - a[1]).slice(0, 8) })),
  writes: tally, kept,
  worst: [...reports].sort((a, b) => b.notes.filter((n) => n.grade === "lossy" || n.grade === "dropped").length - a.notes.filter((n) => n.grade === "lossy" || n.grade === "dropped").length).slice(0, 25).map((r) => ({ id: r.id, title: r.title, space: r.space, grade: r.grade, losses: summarize(r.notes.filter((n) => n.grade === "lossy" || n.grade === "dropped")) })),
  templateGrades: templateReports.map((t) => ({ id: t.id, name: t.name, space: t.space, grade: t.grade, losses: summarize(t.notes) })),
  perPage: reports.map((r) => ({ id: r.id, title: r.title, space: r.space, grade: r.grade, bytes: r.bytes, mdBytes: r.mdBytes, labels: r.labels, attachments: r.attachments, comments: r.comments, notes: summarize(r.notes) })),
  // Jira: keys that became live references, JQL tables that became issues lists, and the JQL that did not translate.
  jira: (() => {
    const all = reports.flatMap((r) => r.notes.map((n) => ({ r, n })));
    const keys = all.filter((x) => x.n.what === "macro:jira");
    const jql = all.filter((x) => x.n.what === "macro:jira-query");
    const untranslated = new Map<string, { count: number; pages: Set<string> }>();
    for (const x of jql.filter((x) => x.n.grade === "lossy")) { const u = untranslated.get(x.n.detail ?? "") ?? { count: 0, pages: new Set() }; u.count++; u.pages.add(x.r.id); untranslated.set(x.n.detail ?? "", u); }
    return {
      keys: { total: keys.length, live: keys.filter((x) => x.n.grade === "exact").length, link: keys.filter((x) => x.n.grade !== "exact").length },
      issueBlocks,
      jqlTables: { total: jql.length, exact: jql.filter((x) => x.n.grade === "exact").length, approximate: jql.filter((x) => x.n.grade === "approximate").length, untranslated: jql.filter((x) => x.n.grade === "lossy").length },
      untranslated: [...untranslated].sort((a, b) => b[1].count - a[1].count).map(([jql, u]) => ({ jql, tables: u.count, pages: u.pages.size })),
    };
  })(),
};
if (REPORT) writeFileSync(REPORT, JSON.stringify(report, null, 1));
console.log(`Confluence port (${DRY ? "dry run, nothing written" : "written"}) into ${BASE}, import date ${IMPORTED}:
  spaces ${groups.length} (${[...stokeKey].map(([a, b]) => (a === b ? a : `${a}->${b}`)).join(", ")}), people ${people.size} new + ${report.reusedPeople.length} existing reused
  pages ${reports.length} (exact ${gradeShare.exact}, approximate ${gradeShare.approximate}, lossy ${gradeShare.lossy}), templates ${templateReports.length}, images ${imageCount}, comments ${comms.length}
  writes (created/updated/unchanged/kept): ${Object.entries(tally).map(([k, v]) => `${k} ${v.created}/${v.updated}/${v.unchanged}/${v.kept}`).join(", ")}
  ${kept.length ? `kept as edited in Stoke (--overwrite-edits to replace): ${kept.join(", ")}` : "nothing edited in Stoke since the last port"}
  live issue blocks: ${issueBlocks.parsed}/${issueBlocks.expected} parsed, ${issueBlocks.withinLimit} within the per-page display limit
  jira: ${report.jira.keys.live} of ${report.jira.keys.total} issue keys live, JQL tables ${report.jira.jqlTables.exact} exact + ${report.jira.jqlTables.approximate} approximate of ${report.jira.jqlTables.total} (${report.jira.jqlTables.untranslated} not translated)
  ${Math.round((Date.now() - t0) / 1000)} s${REPORT ? `; report: ${REPORT}` : ""}`);
