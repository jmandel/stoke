// One-off for a server that already holds a Confluence port (stoke-port), when the port itself cannot
// re-run: scripts/port-confluence.ts refuses an export without read-restriction data (docs/confluence-port.md
// §7 item 8), and the Dec 12 export has none. This re-converts ONLY the pages already on the server,
// from the cached export, with the current converter, and updates them in place (same ids):
//   - the Markdown: two-column layouts (`::: main` / `::: aside`), recently-updated as a pages list of the last 30 days, 10 at a time,
//     with who and when, profile macros as mentions, links in deeper headings, and every other converter
//     change since the port;
//   - who and when: date = the last edit at the source, attester = the last editor at that time (what
//     "Published by" and the `updated` / `updated by` columns of pages lists show; the port wrote
//     the importer at the import date).
// It writes nothing else: no new pages, accounts, comments or spaces (images a page now shows that the
// server lacks are written, as the port would). A page the export marks read-restricted (its own
// restriction or an ancestor's) is skipped, never updated; with no restriction data at all, nothing is
// marked, and only pages already on the server are touched, so it exposes nothing new. A page
// published in Stoke since the port, or with an open draft, is kept (--overwrite-edits replaces it).
// Writes go to HAPI directly, 50 to a transaction, each PUT guarded by its version (If-Match), with a
// Provenance per transaction, as the other migrations do. Restart the app afterwards (its read cache
// and page outlines did not see the writes). --dry-run first. Re-running changes nothing.
//
//   bun scripts/migrate-ported-pages.ts <hapi-base> --export <dir> [--dry-run] [--dump <dir>] [--overwrite-edits] [--only <page id,…>]
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { EXT, SYS_ISSUE_KEY, SYS_SPACE_KEY, TRACKERS_QUERY, joinTrackers } from "../src/model";
import { CS_WIKI, draftIdOf, fhirSections, markdownToSections, withNarrative } from "../src/wiki/model";
import { CAT_EXT_GROUP, importSourceOf } from "../src/connectathon/model";
import { isTemplate, referencesOf, stampPage } from "../src/blocks/stamp";
import { convertStorage, portedPageMarkdown, votesFromView, type ConvertContext, type VoteResult } from "../src/port/confluence";
import { jqlColumns, translateJql } from "../src/port/jql";
import { MAX_IMAGE_BYTES, sniffImage } from "../src/binary/model";
import { loadServerLinks, serverResolver } from "../src/port/serverLinks";
import { LinkTally, rewriteMarkdownLinks } from "../src/port/links";

const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const HAPI = (args[0] ?? "").replace(/\/$/, "");
const DRY = args.includes("--dry-run"), OVERWRITE = args.includes("--overwrite-edits");
const EXPORT = opt("--export") ? resolve(opt("--export")!) : "";
const DUMP = opt("--dump") ? resolve(opt("--dump")!) : undefined;
const ONLY = opt("--only") ? new Set(opt("--only")!.split(",").map((s) => s.trim().replace(/^cf-/, ""))) : undefined;
if (!HAPI || HAPI.startsWith("--") || !EXPORT) { console.error("usage: bun scripts/migrate-ported-pages.ts <hapi-base> --export <dir> [--dry-run] [--dump <dir>] [--overwrite-edits] [--only <page id,…>]"); process.exit(2); }
if (/\.exe\.xyz/.test(HAPI)) throw new Error("Give HAPI itself (e.g. http://localhost:18081/fhir through an SSH tunnel), not the public proxy");
if (DUMP) mkdirSync(DUMP, { recursive: true });
const IMPORTER = "u-importer";
const CONFLUENCE = "https://confluence.hl7.org";

async function fhir(method: string, path: string, body?: any) {
  const r = await fetch(path.startsWith("http") ? path : `${HAPI}/${path}`, {
    method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path.slice(0, 200)} -> ${r.status} ${t.slice(0, 500)}`);
  return t ? JSON.parse(t) : null;
}
/** Every result, by _offset pages in _id order (HAPI's next links stop after about 3,000 results). */
async function all(path: string, count = 500) {
  const out: any[] = [];
  for (let offset = 0; ; offset += count) {
    const b = await fhir("GET", `${path}${path.includes("?") ? "&" : "?"}_sort=_id&_offset=${offset}&_count=${count}`);
    const rs = (b?.entry || []).map((e: any) => e.resource);
    out.push(...rs);
    if (rs.length < count) return out;
  }
}
const exists = async (path: string) => { try { await fhir("GET", path); return true; } catch { return false; } };

// ---------- the export ----------
const readDir = (d: string) => (existsSync(join(EXPORT, d)) ? readdirSync(join(EXPORT, d)).filter((f) => f.endsWith(".json")) : []);
const load = (p: string) => JSON.parse(readFileSync(join(EXPORT, p), "utf8"));
const exported: any[] = readDir("pages").map((f) => load(`pages/${f}`));
const byId = new Map(exported.map((p) => [p.id, p]));
const cUsers = new Map<string, any>(readDir("users").map((f) => { const u = load(`users/${f}`); return [u.userKey ?? f.replace(/\.json$/, ""), u]; }));
const binIndex: any[] = existsSync(join(EXPORT, "binaries/index.json")) ? load("binaries/index.json") : [];
const binaries = new Map<string, any>(binIndex.filter((b) => b.file).map((b) => [`${b.page}|${b.name}`, b]));
const votes = new Map<string, Map<string, VoteResult>>((existsSync(join(EXPORT, "views")) ? readdirSync(join(EXPORT, "views")).filter((f) => f.endsWith(".html")) : [])
  .map((f) => [f.replace(/\.html$/, ""), votesFromView(readFileSync(join(EXPORT, "views", f), "utf8"))]));
// Read restrictions, as the port reads them: undefined when the export does not say.
const restrictedOwn = (x: any): boolean | undefined => {
  const r = x?.restrictions?.read?.restrictions;
  if (!r) return undefined;
  const n = (v: any) => (Array.isArray(v) ? v.length : v?.results?.length ?? v?.size ?? 0);
  return n(r.user) + n(r.group) > 0;
};
const restricted = (p: any) => Boolean(restrictedOwn(p) || (p.ancestors ?? []).some((a: any) => restrictedOwn(a) || restrictedOwn(byId.get(a.id))));
const unknownRestriction = exported.filter((p) => restrictedOwn(p) === undefined).length;

// ---------- the server ----------
// Every page and template (light), for titles, links and which pages are on the server.
const serverPages = (await all(`Composition?type=${encodeURIComponent(`${CS_WIKI}|wiki-page`)},${encodeURIComponent(`${CS_WIKI}|wiki-template`)}&_elements=id,title,subject,type,extension`))
  .filter((c) => !(c.extension || []).some((e: any) => e.url?.endsWith("/draft-of")));
const onServer = new Set(serverPages.filter((c) => !isTemplate(c)).map((c) => c.id));
const ported = exported.filter((p) => onServer.has(`cf-${p.id}`) && (!ONLY || ONLY.has(p.id)));
const byTitle = new Map<string, any>();
for (const p of exported) if (onServer.has(`cf-${p.id}`)) byTitle.set(`${p.space.key}|${p.title}`, p);
const groups = await all("Group?_elements=id,identifier");
const spaceKeyOf = new Map<string, string>(); // Confluence key -> Stoke key, for ported spaces (Group cf-<key>)
for (const g of groups) { const k = g.identifier?.find((i: any) => i.system === SYS_SPACE_KEY)?.value; if (k && g.id.startsWith("cf-")) spaceKeyOf.set(g.id.slice(3).toUpperCase(), k); }
const people = await all("Practitioner?_elements=id,name,identifier,extension", 1000);
const byUserKey = new Map<string, any>(), byUsername = new Map<string, any>(), byName = new Map<string, any>();
for (const x of people) {
  for (const i of x.identifier || []) { if (i.system === `${CONFLUENCE}/user-key`) byUserKey.set(i.value, x); if (i.system === `${CONFLUENCE}/username`) byUsername.set(i.value, x); }
  const n = x.name?.[0]?.text?.trim();
  if (n && !x.id.startsWith("cf-")) byName.set(n.toLowerCase(), x);
}
const loginOf = (x: any) => (x.extension || []).find((e: any) => e.url === EXT.githubLogin)?.valueString;
/** A Confluence user -> the account the port made or reused (by user key, username, then name), as the port resolves them. */
function account(u: any): { id: string; handle: string; name: string } | undefined {
  if (!u?.userKey && !u?.username) return undefined;
  const known = u.userKey ? cUsers.get(u.userKey) : [...cUsers.values()].find((x) => x.username === u.username);
  const full = known ?? u;
  const name = (full.displayName ?? full.username ?? "").trim();
  const x = byUserKey.get(full.userKey ?? u.userKey) ?? (full.username ? byUsername.get(full.username) : undefined) ?? (name ? byName.get(name.toLowerCase()) : undefined);
  if (!x) return name ? { id: "", handle: "", name } : undefined;
  return { id: x.id, handle: x.id.startsWith("cf-") ? x.id : loginOf(x) ?? x.id, name: x.name?.[0]?.text ?? name };
}
// Jira: as the port, a key of a mirrored issue is a live reference and a JQL table an issues list.
// Links (src/port/links.ts): ported pages, mirrored issues and trackers, with the pages' section titles for anchors.
const serverLinks = await loadServerLinks((path) => all(path, 1000), { sections: true });
const trackers = serverLinks.trackers;
const mirroredKeys = serverLinks.mirrored;
const mirroredPeople = new Set(people.map((x) => x.id).filter((id: string) => id.startsWith("jira-")));
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50).replace(/-+$/, "");
const jqlCtx = { trackers, filter: () => undefined, user: (u: string) => (mirroredPeople.has(`jira-${slug(u)}`) ? `jira-${slug(u)}` : undefined) };
console.log(`export: ${exported.length} pages (${unknownRestriction} without read-restriction data); on the server: ${ported.length} of them${ONLY ? " (--only)" : ""}; ${mirroredKeys.size} mirrored issue keys`);

// Images: a page may show one the server lacks (written like the port does: Binary cf-att-<id>, its page as securityContext).
const attachmentsOf = (p: any): any[] => p.children?.attachment?.results ?? [];
const imageType = (b: any) => { try { return sniffImage(new Uint8Array(readFileSync(b.file).subarray(0, 32))); } catch { return undefined; } };
const neededImages = new Map<string, any>();

function contextFor(p: any): ConvertContext {
  const links = serverResolver(serverLinks, serverLinks.groupOf.get(String(p.space?.key).toUpperCase()));
  const hit = (r: { title: string; spaceKey?: string } | { id: string }) => links.page("id" in r ? { id: r.id } : { title: r.title, space: r.spaceKey ?? p.space.key });
  return {
    pageId: p.id, spaceKey: p.space?.key, title: p.title,
    issueKey: (k) => mirroredKeys.has(k),
    jql: (q, columns) => {
      const t = translateJql(q.replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&gt;/g, ">").replace(/&lt;/g, "<"), jqlCtx);
      if ("error" in t) return t;
      const cols = jqlColumns(columns, trackers);
      return { query: t.query, order: t.order, show: cols.show, dropped: [...t.dropped, ...cols.dropped.map((c) => `column ${c}`)] };
    },
    // Pages on this server: [[Title]] when that reaches the page, else a plain link (pagePath).
    page: (r) => hit(r)?.title,
    pageById: (id) => hit({ id })?.title,
    pagePath: (r) => hit(r)?.path,
    user: (u) => { const a = account(u); return a ? { ...(a.handle ? { handle: a.handle } : {}), name: a.name } : u.username ? { name: u.username } : undefined; },
    vote: (title) => votes.get(p.id)?.get(title),
    attachment: (a) => {
      const owner = a.page ? byTitle.get(`${a.page.spaceKey ?? p.space.key}|${a.page.title}`) : p;
      if (!owner) return undefined;
      const att = attachmentsOf(owner).find((x) => x.title === a.filename);
      const bin = binaries.get(`${owner.id}|${a.filename}`);
      const type = bin && att ? imageType(bin) : undefined;
      if (bin && att && type && bin.size <= MAX_IMAGE_BYTES) { neededImages.set(`cf-att-${att.id}`, { bin, type, page: owner.id }); return { url: `/fhir/Binary/cf-att-${att.id}`, image: true, size: bin.size }; }
      if (att) return { url: `${CONFLUENCE}${(att._links?.download ?? "").replace(/\?.*$/, "")}`, image: false, size: att.extensions?.fileSize };
      return undefined;
    },
    attachments: () => attachmentsOf(p).map((a) => ({ filename: a.title, url: `${CONFLUENCE}${(a._links?.download ?? "").replace(/\?.*$/, "")}`, size: a.extensions?.fileSize })),
    space: (k) => spaceKeyOf.get(k),
  };
}

// ---------- re-convert ----------
// Stamped as the port stamps (every account's id, login and one-word name are handles; references by title, the page's own space first).
const handles = new Map<string, string>();
for (const x of people) {
  handles.set(x.id.toLowerCase(), x.id);
  const login = loginOf(x);
  if (login) handles.set(login.toLowerCase(), x.id);
  const n = x.name?.[0]?.text?.trim();
  if (n && !/\s/.test(n)) handles.set(n.toLowerCase(), x.id);
}
const linksFor = (c: any) => referencesOf(c).flatMap((r) => {
  const cands = serverPages.filter((x) => (r.kind === "template" ? isTemplate(x) && x.title === r.text : r.page ? !isTemplate(x) && (x.title ?? "").toLowerCase() === r.page.toLowerCase() : false));
  const hit = cands.find((x) => x.subject?.reference === c.subject?.reference) ?? cands[0];
  return hit ? [{ type: r.type, target: `Composition/${hit.id}`, text: r.text }] : [];
});
const newId = (it: { text: string }) => new Bun.CryptoHasher("sha256").update(it.text).digest("hex").slice(0, 8);
const stamp = (c: any, prev: any) => stampPage(c, { person: (h) => handles.get(h.trim().replace(/^@/, "").toLowerCase()), links: linksFor(c), newId, prev });
const canon = (v: any): any => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => k !== "meta" && k !== "text" && v[k] !== undefined).map((k) => [k, canon(v[k])])) : v);
const same = (a: any, b: any) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
/** Published in Stoke since the port: an attester other than the importer, at a time other than the source's last edit. */
const editedInApp = (c: any) => {
  const lastEdited = importSourceOf(c)?.lastEdited;
  return (c?.attester || []).some((a: any) => a.party?.reference && a.party.reference !== `Practitioner/${IMPORTER}` && !(lastEdited && a.time && Date.parse(a.time) === Date.parse(lastEdited)));
};
const tally = { updated: 0, unchanged: 0, kept: [] as string[], restricted: 0 };
const linkTally = new LinkTally();
const writes: { next: any; cur: any }[] = [];
for (const p of ported) {
  if (restricted(p)) { tally.restricted++; continue; }
  const cur = await fhir("GET", `Composition/cf-${p.id}`);
  if (!OVERWRITE && (editedInApp(cur) || await exists(`Composition/${draftIdOf(cur.id)}`))) { tally.kept.push(cur.id); continue; }
  const out = convertStorage(p.body?.storage?.value ?? "", contextFor(p));
  const { markdown } = portedPageMarkdown(p, out);
  // The report: links the converter pointed inside Stoke (its notes), and what is still a link out, by host.
  for (const n of out.notes) if (n.what === "link:to-page") linkTally.page++; else if (n.what === "link:to-issue") linkTally.issue++; else if (n.what === "link:to-search") linkTally.search++;
  rewriteMarkdownLinks(markdown, serverResolver(serverLinks, serverLinks.groupOf.get(String(p.space?.key).toUpperCase())), (o) => { if (o.kind === "external") linkTally.hear(`cf-${p.id}`)(o); else linkTally.unresolved.push({ href: o.href, why: `resolvable (${o.kind}) but left as written: a converter gap`, where: `cf-${p.id}` }); });
  if (DUMP) writeFileSync(join(DUMP, `${p.id}.md`), `# ${p.title}\n\n${markdown}`);
  const lastEdited: string | undefined = p.version?.when;
  const editor = account(p.version?.by);
  const { meta: _m, text: _t, ...rest } = cur;
  // import-source keeps what it had; its last-edited is the source's last edit (the attester's time).
  const extension = (rest.extension || []).map((e: any) => (e.url === CAT_EXT_GROUP.importSource && lastEdited
    ? { ...e, extension: [...(e.extension || []).filter((x: any) => x.url !== "last-edited"), { url: "last-edited", valueDateTime: lastEdited }].sort((a: any, b: any) => ["url", "page-id", "title", "last-edited-by", "last-edited", "imported", "note"].indexOf(a.url) - ["url", "page-id", "title", "last-edited-by", "last-edited", "imported", "note"].indexOf(b.url)) }
    : e));
  const next0 = withNarrative({
    ...rest, extension, section: fhirSections(markdownToSections(markdown)),
    ...(lastEdited ? { date: lastEdited } : {}),
    attester: [{ mode: "official", time: lastEdited ?? cur.attester?.[0]?.time ?? cur.date, party: { reference: `Practitioner/${editor?.id || IMPORTER}` } }],
  });
  const next = stamp(next0, cur);
  if (same(next, cur)) { tally.unchanged++; continue; }
  tally.updated++;
  writes.push({ next, cur });
}
const images: any[] = [];
for (const [id, x] of neededImages) if (!(await exists(`Binary/${id}?_elements=id`))) images.push({ resourceType: "Binary", id, contentType: x.type, securityContext: { reference: `Composition/cf-${x.page}` }, data: readFileSync(x.bin.file).toString("base64") });
console.log(linkTally.summary(40));
if (args.includes("--links-out")) writeFileSync(args[args.indexOf("--links-out") + 1], JSON.stringify(linkTally.unresolved, null, 1)); // every legacy link not rewritten, for checking converter gaps
console.log(`pages: ${tally.updated} ${DRY ? "would be updated" : "updated"}, ${tally.unchanged} unchanged, ${tally.kept.length} kept (published in Stoke or an open draft${tally.kept.length ? `: ${tally.kept.slice(0, 20).join(", ")}${tally.kept.length > 20 ? ", …" : ""}` : ""}), ${tally.restricted} skipped as read-restricted; images the server lacks: ${images.length}`);

// ---------- write ----------
const provenance = (refs: string[]) => ({
  resource: {
    resourceType: "Provenance", target: refs.map((reference) => ({ reference })), recorded: new Date().toISOString(),
    meta: { extension: [{ url: "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path", valueString: "target" }] },
    activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: "UPDATE", display: "revise" }] },
    reason: [{ text: "scripts/migrate-ported-pages.ts: ported pages re-converted from the cached export (layouts, recently updated, last editor and edit)" }],
    agent: [{ who: { reference: `Practitioner/${IMPORTER}` } }],
  }, request: { method: "POST", url: "Provenance" },
});
if (!DRY) {
  for (let i = 0; i < images.length; i += 10) await fhir("POST", "", { resourceType: "Bundle", type: "transaction", entry: images.slice(i, i + 10).map((r) => ({ resource: r, request: { method: "PUT", url: `Binary/${r.id}` } })) });
  for (let i = 0; i < writes.length; i += 50) {
    const chunk = writes.slice(i, i + 50);
    await fhir("POST", "", { resourceType: "Bundle", type: "transaction", entry: [
      ...chunk.map(({ next, cur }) => ({ resource: next, request: { method: "PUT", url: `Composition/${cur.id}`, ifMatch: `W/"${cur.meta.versionId}"` } })),
      provenance(chunk.map(({ cur }) => `Composition/${cur.id}`)),
    ] });
    console.log(`  ${Math.min(i + 50, writes.length)} / ${writes.length}`);
  }
  console.log("Done. Restart the app: its read cache and page outlines did not see these writes.");
}
