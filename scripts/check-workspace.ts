import { content, contentDecisions, excludedSpace } from "../src/port/contentPolicy";
import {withheldPages} from "./public-spaces";
import { recordCheck } from "./seed-report";
import { eventPageOf } from "../src/connectathon/model";
import { demoBase, demoSpaces } from "./demo-target";
// Compare the disposable workspace with source keys and structural facts.
// Keep content, names and titles out of diagnostic output.
import { Database } from "bun:sqlite";
import { scanPages } from "../src/scan";
import { slug, taskIdOf, isRestricted } from "../src/workflow/replay";
import { taskToIssue } from "../src/model";
import { EXT_PAGE } from "../src/wiki/model";
const base = demoBase + "/";
const data =
  process.env.STOKE_EXPORTS ||
  process.env.HOME + "/hobby/fhir-community-search/exports";
const jira = new Database(data + "/community.db", { readonly: true });
const cf = new Database(data + "/community.db", { readonly: true });
async function read(path: string) {
  const r = await fetch(base + path, {
    headers: { accept: "application/fhir+json", "cache-control": "no-cache" },
    redirect: "error",
  });
  if (!r.ok) throw Error("HAPI " + r.status);
  return r.json();
}
const errors = new Map<string, string[]>();
function report(why: string, id: string) {
  const ids = errors.get(why) ?? [];
  ids.push(id);
  errors.set(why, ids);
}
const rows = (db: Database, sql: string) =>
  db.query(sql).iterate() as Iterable<any>;
const excluded = new Set(contentDecisions().withheldIssues);
for (const { key } of rows(jira, "select key from restricted"))
  excluded.add(key);
const expected = new Map<string, { status: string; resolution?: string }>();
const projects = Object.fromEntries(content.jira.projects.map(key => [key, 0]));
for (const { key, data } of rows(jira, "select key,data from issues")) {
  const d = JSON.parse(data);
  if (isRestricted(d)) {
    excluded.add(key);
    continue;
  }
  if (!Object.hasOwn(projects, d.project) || excluded.has(key))
    continue;
  projects[d.project as keyof typeof projects]++;
  expected.set(key, {
    status: slug(d.status ?? "none"),
    resolution: d.resolution ? slug(d.resolution) : undefined,
  });
}
jira.close();
if (process.env.STOKE_SPACES==="public" && Object.values(projects).some(n=>!n)) throw Error("Empty public Jira tracker");
const total = expected.size;
let localEdits = 0,
  parents = 0;
for await (const tasks of scanPages(
  "Task?_count=1000&_elements=identifier,businessStatus,statusReason,partOf,meta",
  read
)) {
  for (const r of tasks) {
    const i = taskToIssue(r);
    if (excluded.has(i.key))
      throw Error("A restricted issue key was found in the demo");
    const target = expected.get(i.key);
    if (!target) {
      if (r.id.startsWith("jira-")) report("Unexpected imported Task", r.id);
      continue;
    }
    expected.delete(i.key);
    if (taskIdOf(i.key) !== r.id) report("Wrong Task ID", i.key);
    if (
      i.key.startsWith("PSS-") &&
      r.partOf?.some((p: any) => p.reference?.startsWith("Task/jira-pss-"))
    )
      parents++;
    const matches = (x: typeof i) =>
      x.status === target.status && x.resolution === target.resolution;
    if (matches(i)) continue;
    if (
      Number(r.meta.versionId) > 1 &&
      matches(taskToIssue(await read("Task/" + r.id + "/_history/1")))
    ) {
      localEdits++;
      continue;
    }
    report("Disposition or status differs from source", i.key);
  }
}
for (const key of expected.keys()) report("Missing Task", key);
const pages = new Map<
  string,
  { space_key: string; parent_id: number | null }
>();
const unavailable = new Set<string>();
for (const { id } of rows(
  cf,
  "select id from excluded_pages"
))
  unavailable.add("cf-" + id);
for (const p of rows(cf, "select id,space_key from pages"))
  if (excludedSpace(p.space_key)) unavailable.add("cf-" + p.id);
for (const p of rows(
  cf,
  "select id,space_key,parent_id from pages where is_deleted=0 and status='current'"
)) {
  if (!demoSpaces.includes(p.space_key) || (process.env.STOKE_SPACES === "public" && withheldPages.has(String(p.id)))) {
    if (process.env.STOKE_SPACES === "public") unavailable.add("cf-" + p.id);
    continue;
  }
  if (!unavailable.has("cf-" + p.id)) pages.set("cf-" + p.id, p);
}
if (process.env.STOKE_SPACES === "public") {
  for (const t of rows(cf, "select id,space_key from templates"))
    if (!demoSpaces.includes(t.space_key)) unavailable.add("cf-tpl-" + t.id);
  const remaining = new Set(demoSpaces.map(k => "cf-" + k.toLowerCase()));
  for await (const groups of scanPages("Group?_count=500&_elements=id",read)) {
    for (const g of groups)
      if (g.id.startsWith("cf-") && !remaining.delete(g.id))
        throw Error("Unexpected Confluence space in public snapshot");
  }
  if (remaining.size) throw Error("Missing public Confluence spaces: " + remaining.size);
  console.log("Verified public Confluence space set", demoSpaces.length);
}
cf.close();
const seen = new Set<string>();
let tracks = 0;
for await (const resources of scanPages(
  "Composition?_count=500&_elements=subject,extension,status",
  read
)) {
  for (const r of resources) {
    if (unavailable.has(r.id.replace(/-draft$/, "")))
      throw Error("A private source page ID was found in the demo");
    const p = pages.get(r.id);
    if (!p) continue;
    seen.add(r.id);
    if (!["final", "amended"].includes(r.status))
      report("Unpublished source page", r.id);
    if (r.subject?.reference !== "Group/cf-" + p.space_key.toLowerCase())
      report("Wrong page space", r.id);
    const parent = r.extension?.find((e: any) => e.url === EXT_PAGE.parent)
      ?.valueReference?.reference;
    if (
      p.parent_id &&
      pages.has("cf-" + p.parent_id) &&
      parent !== "Composition/cf-" + p.parent_id
    )
      report("Parent differs from source", r.id);
    if (p.parent_id === 498537691) {
      tracks++;
      if (eventPageOf(r) !== "Composition/cf-498537691")
        report("Missing track event", r.id);
    }
  }
}
for (const id of pages.keys())
  if (!seen.has(id)) report("Missing Composition", id);
const counts = {
  expectedTasks: total,
  foundTasks: total - expected.size,
  excludedKeys: excluded.size,
  localEdits,
  pssSubtasks: parents,
  expectedPages: pages.size,
  foundPages: seen.size,
  tracks,
};
console.log({ projects, ...counts });
for (const [reason, ids] of errors)
  console.log(reason, ids.length, ids.slice(0, 8));
if (errors.size || !total || !tracks || !parents) process.exitCode = 1;
else {
  await recordCheck("projects", projects);
  await recordCheck("workspace", counts);
}
