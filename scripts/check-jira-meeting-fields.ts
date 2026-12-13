// Exact snapshot check on the disposable rehearsal. Compare HAPI token
// searches to the original Jira response, independently of the mirror mapping.
// Run before local edits to Scheduling or Request in-person.
import { Database } from "bun:sqlite";
import { gunzipSync } from "node:zlib";
import { taskToIssue, fieldSystem } from "../src/model";
import { scanPages } from "../src/scan";
import { isRestricted } from "../src/workflow/replay";
import { demoBase, rehearsal } from "./demo-target";

if (!rehearsal) throw Error("Run with STOKE_REHEARSAL=1");
const db = new Database(
  (process.env.STOKE_EXPORTS || process.env.HOME + "/hobby/fhir-community-search/exports") + "/community.db",
  { readonly: true },
);
const data = { scheduling: new Map<string, string[]>(), requestinperson: new Map<string, string[]>() };
const revisions = new Map<string, string>();
for (const row of db
  .query<{ key: string; data: string }, []>(
    "select key,data from issues where key like 'FHIR-%' and key not in (select key from restricted)",
  )
  .iterate()) {
  const issue = JSON.parse(row.data);
  if (!isRestricted(issue)) revisions.set(row.key, issue.updated_at);
}
for (const { body } of db
  .query<{ body: Uint8Array }, []>("select body from raw where kind='search' and key like 'FHIR:%'")
  .iterate()) {
  for (const issue of JSON.parse(gunzipSync(body).toString()).issues) {
    const { key, fields } = issue;
    if (isRestricted(issue) || !revisions.has(key) || fields.updated !== revisions.get(key)) continue;
    if (fields.customfield_11401?.length) data.scheduling.set(key, fields.customfield_11401.slice().sort());
    if (fields.customfield_11000?.length)
      data.requestinperson.set(key, fields.customfield_11000.map((x: any) => x.displayName.trim()).sort());
  }
}
db.close();
async function get(path: string) {
  const r = await fetch(demoBase + "/" + path, { redirect: "error", headers: { "cache-control": "no-cache" } });
  if (!r.ok) throw Error("HAPI returned " + r.status);
  return r.json();
}
for (const [field, expected] of Object.entries(data)) {
  const total = expected.size;
  let found = 0,
    mismatched = 0;
  const query =
    "Task?tracker=Basic/tracker-fhir&_count=500&_elements=identifier,extension&field=" +
    encodeURIComponent(fieldSystem(field) + "|");
  for await (const rows of scanPages(query, get)) {
    for (const r of rows) {
      const i = taskToIssue(r);
      found++;
      if (JSON.stringify(i.fields[field]?.sort()) !== JSON.stringify(expected.get(i.key))) mismatched++;
      expected.delete(i.key);
    }
  }
  console.log(field, { total, found, mismatched, missing: expected.size });
  if (expected.size || mismatched || !total) process.exitCode = 1;
}
