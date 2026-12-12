// One-off for an existing server, for the one-list design (docs/ux-audit.md, Dec 2026): boards,
// backlogs, sprints and ranking are gone, forms are found by space, ported pages are lighter.
//   1. Sprints: every sprint Basic is archived (--archive <dir>) and deleted, and the sprint extension
//      is removed from every Task that has one.
//   2. Rank: the rank extension is inert (nothing reads it, and the next write of an issue drops it).
//      --strip-rank removes it from every Task now; that rewrites each issue (new version, new
//      lastUpdated), so lists sorted by "updated" reorder: leave it off for mirrored trackers.
//   3. Ported pages (import-source on a Composition): the `Port` grade property and the import-source
//      note, editor and title go (the grade stays in the page's opening comment); import-source keeps
//      its url, page id, last-edited date and import date, which the port's re-runs compare.
//   4. $reindex of Questionnaire, for the new `space` SearchParameter (run conformance.ts first).
// Writes go to HAPI directly with a Provenance each, as the other migrations do. --dry-run first.
// Re-running changes nothing.
//   bun scripts/migrate-lists.ts <hapi-base> [--dry-run] [--archive <dir>] [--strip-rank] [--no-reindex]
import { mkdirSync, writeFileSync } from "node:fs";
import { CS_KIND, EXT } from "../src/model";
import { CS_WIKI, compositionToPage, fhirSections, markdownToSections, sectionsToMarkdown, withNarrative } from "../src/wiki/model";
import { CAT_EXT_GROUP } from "../src/connectathon/model";
import { pageStamper } from "../src/blocks/stamp";

const args = process.argv.slice(2);
const HAPI = (args[0] ?? "").replace(/\/$/, "");
const DRY = args.includes("--dry-run");
const ARCHIVE = args.includes("--archive") ? args[args.indexOf("--archive") + 1] : undefined;
const STRIP_RANK = args.includes("--strip-rank");
if (!HAPI || HAPI.startsWith("--")) { console.error("usage: bun scripts/migrate-lists.ts <hapi-base> [--dry-run] [--archive <dir>] [--strip-rank] [--no-reindex]"); process.exit(2); }
if (/\.exe\.xyz/.test(HAPI)) throw new Error("Give HAPI itself (e.g. http://localhost:8080/fhir), not the public proxy");

async function fhir(method: string, path: string, body?: any, extra: Record<string, string> = {}) {
  const r = await fetch(path.startsWith("http") ? path : `${HAPI}/${path}`, {
    method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}), ...extra },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${t.slice(0, 500)}`);
  return t ? JSON.parse(t) : null;
}
async function all(path: string) {
  const out: any[] = [];
  for (let b = await fhir("GET", path); b;) {
    out.push(...(b.entry || []).map((e: any) => e.resource));
    const next = b.link?.find((l: any) => l.relation === "next")?.url;
    b = next ? await fhir("GET", next) : null;
  }
  return out;
}
const provenance = (refs: string[], why: string) => ({
  resource: {
    resourceType: "Provenance", target: refs.map((reference) => ({ reference })), recorded: new Date().toISOString(),
    meta: { extension: [{ url: "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path", valueString: "target" }] },
    activity: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: "UPDATE", display: "revise" }] },
    reason: [{ text: `scripts/migrate-lists.ts: ${why}` }], agent: [{ who: { display: "scripts/migrate-lists.ts" } }],
  }, request: { method: "POST", url: "Provenance" },
});
/** PUT many resources, 50 to a transaction, each guarded by its version, with one Provenance per transaction. */
async function putAll(rs: { next: any; cur: any }[], why: string) {
  for (let i = 0; i < rs.length; i += 50) {
    const chunk = rs.slice(i, i + 50);
    await fhir("POST", "", { resourceType: "Bundle", type: "transaction", entry: [
      ...chunk.map(({ next, cur }) => ({ resource: next, request: { method: "PUT", url: `${cur.resourceType}/${cur.id}`, ifMatch: `W/"${cur.meta.versionId}"` } })),
      provenance(chunk.map(({ cur }) => `${cur.resourceType}/${cur.id}`), why),
    ] });
    console.log(`  ${Math.min(i + 50, rs.length)} / ${rs.length}`);
  }
}
const withoutExt = (r: any, urls: string[]) => { const { meta: _m, ...rest } = r; return { ...rest, extension: (r.extension || []).filter((e: any) => !urls.includes(e.url)) }; };

// ---------- 1. sprints ----------
const sprints = await all(`Basic?code=${encodeURIComponent(`${CS_KIND}|sprint`)}&_count=500`);
const inSprint = await all(`Task?sprint:missing=false&_count=500`).catch(() => [] as any[]);
console.log(`Sprints: ${sprints.length}; issues in a sprint: ${inSprint.length}`);
if (sprints.length && !DRY && !ARCHIVE) throw new Error("Deleting sprints needs --archive <dir> (they are written there first)");
if (!DRY && inSprint.length) await putAll(inSprint.map((t) => ({ next: withoutExt(t, [EXT.sprint]), cur: t })), "sprints were removed: the sprint extension goes");
if (!DRY && sprints.length) {
  mkdirSync(ARCHIVE!, { recursive: true });
  writeFileSync(`${ARCHIVE}/sprints.json`, JSON.stringify(sprints, null, 1));
  for (let i = 0; i < sprints.length; i += 50) await fhir("POST", "", { resourceType: "Bundle", type: "transaction", entry: sprints.slice(i, i + 50).map((s) => ({ request: { method: "DELETE", url: `Basic/${s.id}` } })) });
  console.log(`  deleted ${sprints.length} sprints (archived in ${ARCHIVE}/sprints.json)`);
}

// ---------- 2. rank ----------
const ranked = (await fhir("GET", `Task?rank:missing=false&_summary=count`).catch(() => ({ total: undefined })))?.total;
console.log(`Issues with a rank: ${ranked ?? "unknown"}${STRIP_RANK ? "" : " (left as they are: inert; --strip-rank removes them)"}`);
if (STRIP_RANK && !DRY && ranked) {
  const ts = await all(`Task?rank:missing=false&_count=500`);
  await putAll(ts.map((t) => ({ next: withoutExt(t, [EXT.rank]), cur: t })), "ranking was removed: the rank extension goes");
}

// ---------- 3. ported pages ----------
const ported = await all(`Composition?type=${encodeURIComponent(`${CS_WIKI}|wiki-page`)},${encodeURIComponent(`${CS_WIKI}|wiki-template`)}&_count=500`)
  .then((cs) => cs.filter((c) => (c.extension || []).some((e: any) => e.url === CAT_EXT_GROUP.importSource)));
const KEEP_SOURCE = new Set(["url", "page-id", "last-edited", "imported"]);
const stamp = pageStamper((p: string) => fhir("GET", p).catch(() => undefined));
const canon = (v: any): any => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canon(v[k])])) : v;
const strip = (c: any) => JSON.stringify(canon({ ...c, meta: undefined, text: undefined }));
const slim: { next: any; cur: any }[] = [];
for (const c of ported) {
  const page = compositionToPage(c);
  const secs = page.sections.map((s) => (s.code === "properties" ? { ...s, markdown: s.markdown.split("\n").filter((l) => !/^\s*-\s*Port\s*:/i.test(l)).join("\n") } : s))
    .filter((s) => s.code !== "properties" || s.markdown.trim());
  const { meta: _m, ...rest } = c;
  const source = (rest.extension || []).map((e: any) => (e.url === CAT_EXT_GROUP.importSource ? { ...e, extension: (e.extension || []).filter((x: any) => KEEP_SOURCE.has(x.url)) } : e));
  const next0 = withNarrative({ ...rest, extension: source, section: fhirSections(markdownToSections(sectionsToMarkdown(secs))) });
  const next = await stamp(next0, c);
  if (strip(next) !== strip(c)) slim.push({ next, cur: c });
}
console.log(`Ported pages: ${ported.length}; ${slim.length} ${DRY ? "would be" : "are"} slimmed (Port property, import-source note)`);
if (!DRY && slim.length) await putAll(slim, "ported pages: the Port grade property and the import-source note go (the grade stays in the page's opening comment)");

// ---------- 4. reindex forms ----------
if (DRY || args.includes("--no-reindex")) process.exit(0);
const job = await fhir("POST", "$reindex", { resourceType: "Parameters", parameter: [{ name: "url", valueString: "Questionnaire?" }] }, { prefer: "respond-async" });
console.log("Questionnaire $reindex started", JSON.stringify(job).match(/_jobId=[\w-]+/)?.[0] ?? "");
