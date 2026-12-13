import { account } from "../src/port/importIdentity";
import {publicReplacer} from "./public-text";
import { recordCheck } from "./seed-report";
import { Database } from "bun:sqlite";
import { demoBase } from "./demo-target";
import { fieldChangeRecords, readFieldChange, sourceFieldTag } from "../src/workflow/source-field";
import { sourceMoveTag, sourceMoveRecord, readSourceMove } from "../src/workflow/source-move";
import { FHIR_FEEDBACK, HTA, PSS, UTG } from "../src/workflow/hl7";
import { isRestricted, factsOf, Planner, planIssue, fhirTime, slug } from "../src/workflow/replay";
import {
  ballotLinks,
  ballotLinkTag,
  linkProvenance,
  readBallotLink,
  type BallotLink,
} from "../src/workflow/ballot-links";
import { scanPages } from "../src/scan";

const opt = process.argv.slice(2);
if (opt.length > 1 || !["--apply", "--check", undefined].includes(opt[0]))
  throw Error("Usage: bun scripts/import-jira-events.ts [--apply|--check]");
const db = new Database(
  (process.env.STOKE_EXPORTS || process.env.HOME + "/hobby/fhir-community-search/exports") + "/jira/jira.db",
  { readonly: true },
);
const events = new Map<string, BallotLink>();
const fieldChanges = new Map<string, any>();
const originals = new Map<string, ReturnType<typeof sourceMoveRecord>>();
const planners = new Map(
  Object.entries({ FHIR: FHIR_FEEDBACK, HTA, PSS, UP: UTG }).map(([key, t]) => [
    key,
    new Planner(t, "tracker-" + key.toLowerCase(), key),
  ]),
);
// Only compare the planned state and timestamp. Author and markup conversion
// are irrelevant to this comparison and must never write a second Task.
function originalMoves(d: any, planner: Planner) {
  const histories = d.changelog?.histories || [];
  const changes = histories.flatMap((h: any) =>
    (h.items || []).filter((i: any) => i.field === "status" && i.fromString !== i.toString).map((i: any) => ({ h, i })),
  );
  if (!changes.length) return;
  const facts = factsOf(d, { id: () => undefined, handle: (s) => s, fallback: "jira-unknown" }, (s) => s || "");
  const plan = planIssue(planner, facts);
  for (const { h, i } of changes) {
    const at = fhirTime(h.created)!;
    if (
      plan.steps.some(
        (s) =>
          s.kind === "transition" &&
          s.time === at &&
          planner.tracker.transitions.find((t) => t.code === s.transition)?.to === slug(i.toString),
      )
    )
      continue;
    const r = sourceMoveRecord({
      target: "Task/" + facts.taskId,
      at,
      history: String(h.id),
      from: i.fromString,
      to: i.toString,
    });
    if (originals.has(r.id)) throw Error("Duplicate source move identifier");
    originals.set(r.id, r);
  }
}
const restricted = new Set(
  db
    .query<{ key: string }, []>("select key from restricted")
    .all()
    .map((r) => r.key),
);
const feedback = new Set<string>();
for (const row of db.query<{ key: string; data: string }, []>("select key,data from issues").iterate()) {
  const issue = JSON.parse(row.data);
  if (issue.key !== row.key || restricted.has(row.key) || isRestricted(issue)) continue;
  const planner = planners.get(issue.project);
  if (!planner) continue;
  originalMoves(issue, planner);
  for (const h of issue.changelog?.histories || []) {
    for (const r of fieldChangeRecords("Task/jira-" + issue.key.toLowerCase(), h, fhirTime(h.created)!)) {
      const who = r.agent[0].who;
      who.display = account.label(who.display);
      if (fieldChanges.has(r.id)) throw Error("Duplicate Jira field change identifier");
      fieldChanges.set(r.id, r);
    }
  }
  for (const link of ballotLinks(issue, restricted)) {
    const id = linkProvenance(link).id;
    if (events.has(id) || id.length > 64) throw Error("Invalid or duplicate Jira link event identifier");
    events.set(id, link);
    feedback.add(link.issue);
  }
}
db.close();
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
    if (!expected || JSON.stringify(readFieldChange(r)) !== JSON.stringify(readFieldChange(expected)))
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
    if (!original || JSON.stringify(readSourceMove(r)) !== JSON.stringify(readSourceMove(original)))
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
