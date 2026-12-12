import { Database } from "bun:sqlite";
import { demoBase } from "./demo-target";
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
if (opt.length > 1 || !["--apply", "--check", undefined].includes(opt[0]))
  throw Error("Usage: bun scripts/import-ballot-links.ts [--apply|--check]");
const db = new Database(
  (process.env.STOKE_EXPORTS || process.env.HOME + "/hobby/fhir-community-search/exports") + "/jira/jira.db",
  { readonly: true },
);
const events = new Map<string, BallotLink>();
const restricted = new Set(
  db
    .query<{ key: string }, []>("select key from restricted")
    .all()
    .map((r) => r.key),
);
const feedback = new Set<string>();
for (const row of db
  .query<{ key: string; data: string }, []>("select key,data from issues where key like 'FHIR-%'")
  .iterate()) {
  const issue = JSON.parse(row.data);
  if (issue.key !== row.key || isRestricted(issue)) continue;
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
    body: body && JSON.stringify(body),
  });
  if (!res.ok) throw Error("Local HAPI returned " + res.status);
  return res.json();
}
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
if (opt[0] === "--check" && events.size) process.exitCode = 1;
if (opt[0] === "--apply") {
  const pending = [...events.values()];
  for (let i = 0; i < pending.length; i += 200) {
    const entry = pending.slice(i, i + 200).map((link) => {
      const resource = linkProvenance(link);
      return { resource, request: { method: "PUT", url: "Provenance/" + resource.id, ifNoneMatch: "*" } };
    });
    const result = await fhir("", { resourceType: "Bundle", type: "transaction", entry });
    if (result.entry?.length !== entry.length || result.entry.some((e: any) => !e.response?.status?.startsWith("2")))
      throw Error("Incomplete local link transaction");
    if ((i + entry.length) % 5000 === 0 || i + entry.length === pending.length)
      console.log("Imported", i + entry.length);
  }
}
