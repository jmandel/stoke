// Links in mirrored Jira text, in place (docs/confluence-port.md, "Links"): issue descriptions, Markdown
// field values (resolution descriptions) and comments of every mirrored tracker get the link rules of
// src/port/links.ts: a link to a ported Confluence page or a mirrored issue points inside Stoke, the rest
// stays as written. Ported pages get the same rules from the converter: run
// scripts/migrate-ported-pages.ts for them (it reports the same counts).
//
// Writes go to HAPI directly, 50 to a transaction, each PUT guarded by its version (If-Match), with a
// Provenance per transaction marked as an import (so a later mirror run does not take it for an edit
// made in Stoke). Task.lastModified is left alone: the issue did not change. Restart the app afterwards
// (read cache). --dry-run first. Re-running changes nothing.
//
//   bun scripts/migrate-links.ts <hapi-base> [--dry-run] [--sample N] [--links-out <file.json>]
import { writeFileSync } from "node:fs";
import { EXT } from "../src/model";
import { stampNarrative } from "../src/narrative";
import { provenanceOf } from "../src/workflow/replay";
import { LinkTally, rewriteMarkdownLinks } from "../src/port/links";
import { loadServerLinks, serverResolver } from "../src/port/serverLinks";

const args = process.argv.slice(2);
const HAPI = (args[0] ?? "").replace(/\/$/, "");
const DRY = args.includes("--dry-run");
const SAMPLE = Number(args.includes("--sample") ? args[args.indexOf("--sample") + 1] : 40);
if (!HAPI || HAPI.startsWith("--")) { console.error("usage: bun scripts/migrate-links.ts <hapi-base> [--dry-run] [--sample N] [--links-out <file.json>]"); process.exit(2); }
if (/\.exe\.xyz/.test(HAPI)) throw new Error("Give HAPI itself (e.g. http://localhost:18081/fhir through an SSH tunnel), not the public proxy");

async function fhir(method: string, path: string, body?: any) {
  const r = await fetch(path.startsWith("http") ? path : `${HAPI}/${path}`, {
    method, headers: { accept: "application/fhir+json", "cache-control": "no-cache", ...(body ? { "content-type": "application/fhir+json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`${method} ${path.slice(0, 200)} -> ${r.status} ${t.slice(0, 500)}`);
  return t ? JSON.parse(t) : null;
}
async function all(path: string, count = 1000) {
  const out: any[] = [];
  for (let offset = 0; ; offset += count) {
    const b = await fhir("GET", `${path}${path.includes("?") ? "&" : "?"}_sort=_id&_offset=${offset}&_count=${count}`);
    const rs = (b?.entry || []).map((e: any) => e.resource);
    out.push(...rs);
    if (rs.length < count) return out;
  }
}

const t0 = Date.now();
const server = await loadServerLinks((p) => all(p));
const links = serverResolver(server);
const mirroredTrackers = server.trackers.filter((t) => t.source);
console.log(`server: ${server.pages.size} pages (${[...server.pages.keys()].filter((id) => id.startsWith("cf-")).length} ported), ${server.mirrored.size} mirrored issues in ${mirroredTrackers.map((t) => t.key).join(", ") || "no trackers"}`);
const markdownFields = new Set(mirroredTrackers.flatMap((t) => t.fields.filter((f) => f.type === "markdown").map((f) => f.key)));

const tally = new LinkTally();
const writes: { next: any; cur: any }[] = [];
let tasks = 0, comments = 0;
const quick = /https?:|confluence\.hl7|jira\.hl7/i;
for (const tr of mirroredTrackers) {
  const ts = await all(`Task?tracker=Basic/${tr.id}`, 500);
  const keyOf = new Map(ts.map((t: any) => [t.id, t.identifier?.find((i: any) => i.system?.endsWith("issue-key"))?.value ?? t.id]));
  for (const cur of ts) {
    tasks++;
    const where = keyOf.get(cur.id)!;
    const re = (s: string) => rewriteMarkdownLinks(s, links, tally.hear(where));
    let changed = false;
    const next = structuredClone(cur);
    if (next.note?.[0]?.text && quick.test(next.note[0].text)) { const v = re(next.note[0].text); if (v !== next.note[0].text) { next.note[0].text = v; changed = true; } }
    for (const e of next.extension || []) {
      if (e.url !== EXT.issueField) continue;
      const key = e.extension?.find((x: any) => x.url === "key")?.valueCode;
      const val = e.extension?.find((x: any) => x.url === "value");
      if (!markdownFields.has(key) || !val?.valueMarkdown || !quick.test(val.valueMarkdown)) continue;
      const v = re(val.valueMarkdown);
      if (v !== val.valueMarkdown) { val.valueMarkdown = v; changed = true; }
    }
    if (changed) { const { meta: _m, ...rest } = next; writes.push({ next: stampNarrative(rest), cur }); }
  }
  // Comments: Communication part-of a mirrored Task.
  const cs = await all(`Communication?part-of:Task.tracker=Basic/${tr.id}`, 500);
  for (const cur of cs) {
    comments++;
    const text = cur.payload?.[0]?.contentString;
    if (!text || !quick.test(text)) continue;
    const v = rewriteMarkdownLinks(text, links, tally.hear(`${keyOf.get(cur.partOf?.[0]?.reference?.replace(/^Task\//, "")) ?? "?"} comment ${cur.id}`));
    if (v === text) continue;
    const { meta: _m, ...rest } = cur;
    writes.push({ next: { ...rest, payload: [{ ...cur.payload[0], contentString: v }, ...cur.payload.slice(1)] }, cur });
  }
}
console.log(`read ${tasks} issues and ${comments} comments in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
console.log(tally.summary(SAMPLE));
if (args.includes("--links-out")) writeFileSync(args[args.indexOf("--links-out") + 1], JSON.stringify(tally.unresolved, null, 1)); // every legacy link not rewritten, for checking converter gaps
console.log(`${writes.length} resources ${DRY ? "would be updated" : "to update"} (${writes.filter((w) => w.cur.resourceType === "Task").length} issues, ${writes.filter((w) => w.cur.resourceType === "Communication").length} comments)`);

if (!DRY) {
  for (let i = 0; i < writes.length; i += 50) {
    const chunk = writes.slice(i, i + 50);
    const prov = provenanceOf(chunk.map(({ cur }) => `${cur.resourceType}/${cur.id}`), new Date().toISOString(), "u-importer", { activity: "UPDATE" });
    await fhir("POST", "", { resourceType: "Bundle", type: "transaction", entry: [
      ...chunk.map(({ next, cur }) => ({ resource: next, request: { method: "PUT", url: `${cur.resourceType}/${cur.id}`, ifMatch: `W/"${cur.meta.versionId}"` } })),
      { resource: { ...prov, reason: [{ text: "scripts/migrate-links.ts: links to ported pages and mirrored issues point inside Stoke" }] }, request: { method: "POST", url: "Provenance" } },
    ] });
    if ((i / 50) % 10 === 0) console.log(`  ${Math.min(i + 50, writes.length)} / ${writes.length}`);
  }
  console.log("Done. Restart the app: its read cache did not see these writes.");
}
