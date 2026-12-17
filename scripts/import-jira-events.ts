import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { JiraEventCoverage } from "../src/port/jiraEventCoverage";
import { jiraSelection } from "../src/port/jiraExport";
import { reviewedPeople } from "../src/port/reviewedPeople";
import { jiraEventActors, sameEventActor } from "../src/port/jiraEventActors";
import { supplementalJira } from "../src/port/supplementalJira";
import {publicReplacer} from "./public-text";
import { recordCheck } from "./seed-report";
import { Database } from "bun:sqlite";
import { demoBase } from "./demo-target";
import { readFieldChange, sourceFieldTag } from "../src/workflow/source-field";
import { sourceMoveTag, readSourceMove } from "../src/workflow/source-move";
import { isRestricted } from "../src/workflow/replay";
import {
  ballotLinks,
  ballotLinkTag,
  linkProvenance,
  readBallotLink,
  type BallotLink,
} from "../src/workflow/ballot-links";
import { scanPages } from "../src/scan";

const opt = process.argv.slice(2);
const diagnostic = opt[0] === "--diagnose-people";
if (
  diagnostic
    ? opt.length < 2 || opt.length > 3 || opt.slice(1).some(value => !value || value.startsWith("--"))
    : opt.length > 1 || !["--apply", "--check", undefined].includes(opt[0])
)
  throw Error(
    "Usage: bun scripts/import-jira-events.ts [--apply|--check|--diagnose-people people.json [private-coverage.json]]",
  );
const reviewed = !!process.env.STOKE_REVIEWED_PEOPLE;
if (diagnostic && !reviewed) throw Error("Set STOKE_REVIEWED_PEOPLE to private bindings for the diagnostic");
if (reviewed && process.env.STOKE_SPACES === "public") throw Error("Private event attribution cannot run on a public seed");
const coverage = reviewed ? new JiraEventCoverage(diagnostic ? "diagnostic" : "strict") : undefined;
if (diagnostic && opt[2]) {
  const root = realpathSync(dirname(opt[2]));
  const repo = realpathSync(join(import.meta.dir, ".."));
  const stat = statSync(root);
  if (root === repo || root.startsWith(repo + sep) || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw Error("Use a private coverage directory outside the repository");
}
async function loadActors() {
  if (!coverage) return;
  const people: any[] = [];
  if (diagnostic) {
    const targets: { id: string; name: string }[] = JSON.parse(readFileSync(opt[1],"utf8"));
    for (const t of targets) people.push({ id:t.id, name:[{ text:t.name }] });
  } else {
    for await (const rows of scanPages("Practitioner?_count=1000&_elements=id,name", fhir)) people.push(...rows);
  }
  if (new Set(people.map(p=>p.id)).size !== people.length) throw Error("Duplicate Practitioner");
  const resolve = reviewedPeople(people);
  if (!resolve) throw Error("Missing private bindings");
  return jiraEventActors(resolve,coverage,diagnostic ? "diagnostic" : "strict");
}
const actors = await loadActors();
const db = new Database(
  (process.env.STOKE_EXPORTS || process.env.HOME + "/hobby/fhir-community-search/exports") + "/community.db",
  { readonly: true },
);
const events = new Map<string, BallotLink>();
const supplemental = supplementalJira(actors && coverage ? {actors, coverage} : undefined);
const { fieldChanges, originals } = supplemental;
// Match the primary importer's vetoes and raw account-key evidence on
// the same export. Keep the legacy path streaming when no review is supplied.
const selection = coverage ? jiraSelection(coverage) : undefined;
if (selection) db.transaction(() => selection.include(db))();
const restricted = selection?.excluded ?? new Set(
  db.query<{ key:string },[]>("select key from restricted").all().map(r=>r.key)
);
function* legacyIssues() {
  for (const row of db.query<{ key:string;data:string },[]>("select key,data from issues").iterate()) {
    const issue = JSON.parse(row.data);
    if (issue.key === row.key && !restricted.has(row.key) && !isRestricted(issue)) yield issue;
  }
}
const feedback = new Set<string>();
for (const issue of selection?.byKey.values() ?? legacyIssues()) {
  if (!supplemental.collect(issue)) continue;
  if (diagnostic) continue;
  for (const link of ballotLinks(issue, restricted)) {
    const id = linkProvenance(link).id;
    if (events.has(id) || id.length > 64) throw Error("Invalid or duplicate Jira link event identifier");
    events.set(id, link);
    feedback.add(link.issue);
  }
}
db.close();
if (diagnostic) {
  const { report, summary } = supplemental.diagnostic();
  if (opt[2]) writeFileSync(opt[2], JSON.stringify(report, null, 2), {mode:0o600,flag:"wx"});
  console.log(JSON.stringify(summary, null, 2));
  process.exit(0);
}
if (!events.size) throw Error("No source link history found");
async function fhir(path: string, body?: any) {
  const res = await fetch(demoBase + "/" + path, {
    method: body ? "POST" : "GET",
    redirect: "error",
    headers: { accept: "application/fhir+json", "content-type": "application/fhir+json", "cache-control": "no-cache" },
    body: body && JSON.stringify(body, publicReplacer),
  });
  if (!res.ok) throw Error("Local HAPI returned " + res.status);
  return res.json();
}
const fieldCount = fieldChanges.size;
const fieldTag = encodeURIComponent(sourceFieldTag.system + "|" + sourceFieldTag.code);
for await (const rows of scanPages("Provenance?_tag=" + fieldTag + "&_count=1000", fhir)) {
  for (const r of rows) {
    const expected = fieldChanges.get(r.id);
    if (!expected || (actors && !sameEventActor(r,expected)) || JSON.stringify(readFieldChange(r)) !== JSON.stringify(readFieldChange(expected)))
      throw Error("Stored Jira field change differs from the export");
    fieldChanges.delete(r.id);
  }
}
console.log({ fieldCount, missingFieldChanges: fieldChanges.size });
const moveCount = originals.size;
const moveTag = encodeURIComponent(sourceMoveTag.system + "|" + sourceMoveTag.code);
for await (const rows of scanPages("Provenance?_tag=" + moveTag + "&_count=1000", fhir)) {
  for (const r of rows) {
    const original = originals.get(r.id);
    if (!original || (actors && !sameEventActor(r,original)) || JSON.stringify(readSourceMove(r)) !== JSON.stringify(readSourceMove(original)))
      throw Error("Stored source move differs from the export");
    originals.delete(r.id);
  }
}
console.log({ sourceMoves: moveCount, missingMoves: originals.size });
const total = events.size;
const tag = encodeURIComponent(ballotLinkTag.system + "|" + ballotLinkTag.code);
for await (const rows of scanPages("Provenance?_tag=" + tag + "&_count=1000", fhir)) {
  for (const r of rows) {
    const link = readBallotLink(r);
    if (!link || linkProvenance(link).id !== r.id || events.get(r.id)?.at !== link.at)
      throw Error("Stored link event differs from this snapshot. Check the source before refreshing.");
    events.delete(r.id);
  }
}
console.log({ source: total, feedback: feedback.size, retained: total - events.size, missing: events.size });
if (opt[0] === "--check") {
  if (events.size || originals.size || fieldChanges.size) process.exitCode = 1;
  else await recordCheck("jiraEvents", {
    meetingFieldChanges: fieldCount,
    supplementalStatusMoves: moveCount,
    ballotLinkEvents: total,
    issuesWithBallotLinks: feedback.size,
  });
}
if (opt[0] === "--apply") {
  const pending = [...fieldChanges.values(), ...originals.values(), ...Array.from(events.values(), linkProvenance)];
  for (let i = 0; i < pending.length; i += 200) {
    const entry = pending.slice(i, i + 200).map((resource) => {
      return { resource, request: { method: "PUT", url: "Provenance/" + resource.id, ifNoneMatch: "*" } };
    });
    const result = await fhir("", { resourceType: "Bundle", type: "transaction", entry });
    if (result.entry?.length !== entry.length || result.entry.some((e: any) => !e.response?.status?.startsWith("2")))
      throw Error("Incomplete local link transaction");
    if ((i + entry.length) % 5000 === 0 || i + entry.length === pending.length)
      console.log("Imported", i + entry.length);
  }
}
