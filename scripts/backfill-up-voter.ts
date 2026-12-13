// For demos seeded before the UP voter field was mirrored. Fresh Jira imports
// already include it. Dry run by default. A single version-checked transaction
// adds the definition and populated values together, preserving local edits.
import { Database } from "bun:sqlite";
import { demoBase } from "./demo-target";
import { basicToFieldSet, fieldSetToBasic, fieldExtension, taskToIssue, EXT } from "../src/model";
import { HL7_FIELDS } from "../src/workflow/hl7";
import { JIRA, fieldValuesOf, isRestricted, taskIdOf } from "../src/workflow/replay";

const args = process.argv.slice(2);
if (args.length > 1 || args.some(x => x !== "--apply"))
  throw Error("Usage: bun scripts/backfill-up-voter.ts [--apply]");
const apply = args.includes("--apply");
const def = HL7_FIELDS.fields.find(f => f.key === "osgvoterrequirementmet")!;
const dbPath = (process.env.STOKE_EXPORTS || process.env.HOME + "/hobby/fhir-community-search/exports") + "/community.db";
const db = new Database(dbPath, { readonly: true });
const source = new Map<string, string>();
try {
  const rows = db.query<{ key: string; data: string }, []>(
    "SELECT key, data FROM issues WHERE key LIKE 'UP-%' AND key NOT IN (SELECT key FROM restricted)"
  );
  for (const { key, data } of rows.iterate()) {
    const d = JSON.parse(data);
    if (isRestricted(d)) continue;
    const values = fieldValuesOf(d, "osg_voter_requirement_met", s => s);
    if (!values.length) continue;
    if (d.key !== key || !/^UP-\d+$/.test(key) || values.length !== 1 || !def.options!.includes(values[0]))
      throw Error("Unexpected UP voter data");
    source.set(key, values[0]);
  }
} finally {
  db.close();
}
if (!source.size) throw Error("No UP voter data in this export");

async function fhir(path: string, body?: any) {
  const r = await fetch(demoBase + path, {
    method: body ? "POST" : "GET", redirect: "error",
    headers: { accept: "application/fhir+json", "content-type": "application/fhir+json", "cache-control": "no-cache" },
    body: body && JSON.stringify(body),
  });
  if (!r.ok) throw Error("Local HAPI returned " + r.status);
  return r.json();
}
const changes: any[] = [];
function append(resource: any, extension: any) {
  if (!resource.meta?.versionId) throw Error("Cannot update an unversioned resource");
  changes.push({
    resource: { ...resource, extension: [...(resource.extension || []), extension] },
    request: { method: "PUT", url: resource.resourceType + "/" + resource.id, ifMatch: 'W/"' + resource.meta.versionId + '"' },
  });
}
const basic = await fhir("/Basic/" + HL7_FIELDS.id);
const existing = basicToFieldSet(basic);
if (basic.resourceType !== "Basic" || existing.id !== HL7_FIELDS.id || existing.key !== HL7_FIELDS.key || existing.source !== JIRA)
  throw Error("Expected the shared HL7 Jira field set");
const declared = existing.fields.find(f => f.key === def.key);
if (declared && (declared.type !== def.type || declared.multiple || !def.options!.every(o => declared.options?.includes(o))))
  throw Error("Conflicting UP voter field definition");
if (!declared)
  append(basic, fieldSetToBasic({ ...HL7_FIELDS, fields: [def] }).extension.find((e: any) => e.url === EXT.fieldSetField));

const keys = [...source.keys()];
let retained = 0;
for (let i = 0; i < keys.length; i += 70) {
  const ids = new Set(keys.slice(i, i + 70).map(taskIdOf));
  const bundle = await fhir("/Task?_id=" + [...ids].join(",") + "&_count=100");
  for (const { resource } of bundle.entry || []) {
    const issue = taskToIssue(resource);
    if (resource.resourceType !== "Task" || !ids.delete(issue.id) || issue.tracker !== "tracker-up" ||
        issue.id !== taskIdOf(issue.key) || issue.source !== JIRA + "/browse/" + issue.key)
      throw Error("Unexpected local UP task");
    const value = source.get(issue.key)!;
    if (issue.fields[def.key]) {
      if (issue.fields[def.key].join() !== value) throw Error("Conflicting UP voter value on " + issue.key);
      retained++;
    } else {
      append(resource, fieldExtension(def, value));
    }
  }
  if (ids.size) throw Error("Missing local UP tasks");
}
if (apply && changes.length) {
  const provenance = {
    resourceType: "Provenance", recorded: new Date().toISOString(),
    meta: { extension: [{ url: "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path", valueString: "target" }] },
    target: changes.map(c => ({ reference: c.request.url })),
    reason: [{ text: "Import OSGVoter Requirement Met from the UP Jira export" }],
    agent: [{ who: { display: "HL7 Jira mirror" } }],
  };
  const entry = [...changes, { resource: provenance, request: { method: "POST", url: "Provenance" } }];
  const result = await fhir("", { resourceType: "Bundle", type: "transaction", entry });
  if (result.type !== "transaction-response" || result.entry?.length !== entry.length ||
      result.entry.some((e: any) => !e.response?.status.startsWith("2")))
    throw Error("Local UP transaction failed");
}
console.log({ apply, populated: source.size, retained, changes: changes.length });
