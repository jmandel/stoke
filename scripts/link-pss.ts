import { recordCheck } from "./seed-report";
import { demoBase } from "./demo-target";
// The normalized Jira documents omit the parent relation. Join the unrestricted
// source records on Jira key and add just Task.partOf after the bulk mirror.
// A missing or conflicting endpoint never turns into a guessed reference.
import { Database } from "bun:sqlite";
import { gunzipSync } from "node:zlib";
import { taskToIssue } from "../src/model";
import { taskIdOf } from "../src/workflow/replay";
const local = demoBase;
const dbPath =
  process.argv[2] ||
  (process.env.STOKE_EXPORTS || process.env.HOME + "/hobby/fhir-community-search/exports") + "/jira/jira.db";
if (!dbPath.endsWith(".db") || process.argv.slice(3).some((a) => a !== "--dry-run"))
  throw Error("Usage: bun scripts/link-pss.ts path/to/jira.db [--dry-run]");
function links() {
  const db = new Database(dbPath, { readonly: true });
  try {
    const allowed = new Set(
      db
        .query<{ key: string }, []>(
          "select key from issues where key like 'PSS-%' except select key from restricted"
        )
        .all()
        .map((r) => r.key)
    );
    const parents = new Map<string, string>();
    for (const { body } of db
      .query<{ body: Uint8Array }, []>("select body from raw where kind='search' and key like 'PSS:%'")
      .all()) {
      const rows = JSON.parse(gunzipSync(body).toString()).issues;
      for (const { key, fields } of rows) {
        const parent = fields?.parent?.key;
        if (!parent || fields.security || !allowed.has(key) || !allowed.has(parent)) continue;
        if (
          !/^PSS-\d+$/.test(key) ||
          !/^PSS-\d+$/.test(parent) ||
          parent === key ||
          (parents.has(key) && parents.get(key) !== parent)
        )
          throw Error("Invalid or conflicting PSS parent");
        parents.set(key, parent);
      }
    }
    return parents;
  } finally {
    db.close();
  }
}
async function fhir(url: string, body?: any) {
  const r = await fetch(local + url, {
    method: body ? "POST" : "GET",
    redirect: "error",
    headers: {
      "cache-control": "no-cache",
      accept: "application/fhir+json",
      "content-type": "application/fhir+json",
    },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw Error("Local HAPI returned " + r.status);
  return r.json();
}
const parents = links();
const keys = [...new Set([...parents.keys(), ...parents.values()])];
const loaded = new Map<string, any>();
for (let pos = 0; pos < keys.length; pos += 70) {
  const ids = keys.slice(pos, pos + 70).map(taskIdOf);
  const bundle = await fhir("/Task?_id=" + ids.join(",") + "&_count=100");
  if (bundle.resourceType !== "Bundle" || bundle.link?.some((l: any) => l.relation === "next"))
    throw Error("Incomplete local Task search");
  for (const { resource: r } of bundle.entry || []) {
    const issue = taskToIssue(r);
    if (
      r.resourceType === "Task" &&
      issue.tracker === "tracker-pss" &&
      issue.id === taskIdOf(issue.key) &&
      issue.source === "https://jira.hl7.org/browse/" + issue.key &&
      issue.versionId
    )
      loaded.set(issue.key, r);
  }
}
const changes = [];
let retained = 0,
  missing = 0,
  conflicts = 0;
for (const [key, parent] of parents) {
  const task = loaded.get(key);
  const owner = loaded.get(parent);
  if (!task || !owner) {
    missing++;
    continue;
  }
  const reference = "Task/" + owner.id;
  if (task.partOf?.length) {
    if (task.partOf.some((x: any) => x.reference === reference)) retained++;
    else conflicts++;
    continue;
  }
  changes.push({
    resource: { ...task, partOf: [{ reference }] },
    request: { method: "PUT", url: "Task/" + task.id, ifMatch: 'W/"' + task.meta.versionId + '"' },
  });
}
const dry = process.argv.includes("--dry-run");
if (!dry)
  for (let pos = 0; pos < changes.length; pos += 50) {
    const entry = changes.slice(pos, pos + 50);
    const bundle = await fhir("", { resourceType: "Bundle", type: "transaction", entry });
    if (
      bundle.type !== "transaction-response" ||
      bundle.entry?.length !== entry.length ||
      bundle.entry.some((e: any) => !e.response?.status.startsWith("2"))
    )
      throw Error("PSS transaction failed");
  }
console.log({
  dry,
  subtasks: parents.size,
  parents: new Set(parents.values()).size,
  retained,
  missing,
  conflicts,
  changes: changes.length,
});
if (missing || conflicts || (dry && changes.length)) process.exitCode = 1;
else if (dry) await recordCheck("pss", { subtasks: retained, parents: new Set(parents.values()).size });
