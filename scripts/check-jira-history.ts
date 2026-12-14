import { jiraTemplates } from "../src/workflow/jira-projects";
import { readSourceMove, sourceMoveTag } from "../src/workflow/source-move";
// Independent of the replay planner. Compare source event times and destinations
// with persisted records, including repeated events at the same instant.
// Extra local comments, edits, and intermediate workflow steps are allowed.
import { Database } from "bun:sqlite";
import { EXT } from "../src/model";
import { scanPages } from "../src/scan";
import { isRestricted, slug, taskIdOf } from "../src/workflow/replay";
import { demoBase } from "./demo-target";

const db = new Database(
  (process.env.STOKE_EXPORTS || process.env.HOME + "/hobby/fhir-community-search/exports") + "/community.db",
  { readonly: true },
);
const comments = new Map<string, number>(),
  moves = new Map<string, number>();
const created = new Set<string>();
const sourceFrom = new Map<string, string>();
const sourceIds = new Map<string, string>();
function add(counts: Map<string, number>, key: string) {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
function match(counts: Map<string, number>, key: string) {
  const n = counts.get(key);
  if (n === 1) counts.delete(key);
  else if (n) counts.set(key, n - 1);
}
function ms(value: string) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw Error("Invalid event timestamp");
  return time;
}
for (const { key, data } of db
  .query<{ key: string; data: string }, []>("SELECT key,data FROM issues WHERE key NOT IN (SELECT key FROM restricted)")
  .iterate()) {
  const d = JSON.parse(data);
  if (isRestricted(d) || !Object.hasOwn(jiraTemplates,d.project)) continue;
  const ref = "Task/" + taskIdOf(key);
  const start = ms(d.created_at);
  created.add(ref + "|" + start);
  for (const c of d.comments ?? []) add(comments, ref + "|" + Math.max(start, ms(c.created_at)));
  for (const h of d.changelog?.histories ?? []) {
    for (const item of h.items ?? []) {
      if (item.field !== "status" || item.fromString === item.toString) continue;
      const event = ref + "|" + ms(h.created) + "|" + slug(item.toString ?? "");
      add(moves, event);
      sourceFrom.set(event, slug(item.fromString ?? ""));
      sourceIds.set(event, String(h.id));
    }
  }
}
db.close();
const count = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
console.log({ issues: created.size, comments: count(comments), statusChanges: count(moves) });
async function read(path: string) {
  const r = await fetch(demoBase + "/" + path, {
    redirect: "error",
    headers: { accept: "application/fhir+json", "cache-control": "no-cache" },
  });
  if (!r.ok) throw Error("Local history scan HTTP " + r.status);
  return r.json();
}
for await (const rows of scanPages("Communication?_count=1000&_elements=sent,sender,partOf,status", read)) {
  for (const r of rows) {
    if (!r.id.startsWith("jira-c-") || r.status !== "completed" || !r.sender?.reference) continue;
    match(comments, r.partOf?.[0]?.reference + "|" + ms(r.sent));
  }
}
console.log({ missingComments: count(comments) });
for await (const rows of scanPages(
  "QuestionnaireResponse?_count=1000&_elements=subject,authored,author,status,extension",
  read,
)) {
  for (const r of rows) {
    if (!r.id.startsWith("jr-") || r.status !== "completed" || !r.author?.reference) continue;
    const fields = r.extension?.find((e: any) => e.url === EXT.transitionRecord)?.extension;
    const to = fields?.find((e: any) => e.url === "to")?.valueCode;
    if (!to) continue;
    const key = r.subject?.reference + "|" + ms(r.authored);
    if (!fields.some((e: any) => e.url === "from")) created.delete(key);
    else {
      match(moves, key + "|" + to);
    }
  }
}
// Compare source moves at their original time. Extra steps used to replay a
// nonstandard transition never stand in for the source event.
const missingBefore = count(moves);
const tag = encodeURIComponent(sourceMoveTag.system + "|" + sourceMoveTag.code);
for await (const rows of scanPages("Provenance?_tag=" + tag + "&_count=1000", read)) {
  for (const row of rows) {
    const move = readSourceMove(row);
    if (!move) throw Error("Malformed source move");
    const key = move.target + "|" + ms(move.at) + "|" + slug(move.to);
    if (sourceIds.get(key) !== move.history || sourceFrom.get(key) !== slug(move.from))
      throw Error("Source move does not match Jira change " + move.history);
    match(moves, key);
  }
}
console.log({ matchedBySourceMove: missingBefore - count(moves), missingStatusChanges: count(moves) });
for (const [name, keys] of [
  ["creation", created],
  ["comment", comments],
  ["status", moves],
] as const) {
  if (!keys.size) continue;
  console.error("Unmatched", name, keys.size, "event keys", Array.from(keys.keys()).slice(0, 40));
  process.exitCode = 1;
}
if (!process.exitCode) console.log("Every imported issue creation, comment time and status destination matched.");
