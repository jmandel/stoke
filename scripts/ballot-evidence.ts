import { excludedSpace } from "../src/port/contentPolicy";
// Local, read-only evidence audit. Only keys, dates, counts and source identifiers
// leave the script. Do not materialize these observations as current votes.
import { Database } from "bun:sqlite";
import { gunzipSync } from "node:zlib";
import { isRestricted } from "../src/workflow/replay";

const root = process.env.STOKE_EXPORTS || process.env.HOME + "/hobby/fhir-community-search/exports";
function open(path: string) {
  const db = new Database(root + "/" + path, { readonly: true });
  db.exec("pragma query_only=on; pragma temp_store=memory");
  return db;
}
const jira = open("community.db");
const rows = (db: Database, query: string) => db.query(query).iterate() as Iterable<any>;
const restricted = new Set([...rows(jira, "select key from restricted")].map((r) => r.key));
const decode = (body: Uint8Array) => JSON.parse(gunzipSync(body).toString());
const metadata = (path: string) =>
  decode(
    jira.query<{ body: Uint8Array }, [string]>("select body from raw where kind='meta' and key=?").get(path)!.body
  ) as any[];
const types = metadata("/issuetype")
  .filter((x) => /^Ballot (Definition|Submission|Vote)$/.test(x.name))
  .map(({ id, name, subtask }) => ({ id, name, subtask }));
const knownFields = new Set([
  "10519",
  "10521",
  "10702",
  "10900",
  "10901",
  "10902",
  "11603",
  "11604",
  "11606",
  "11607",
  "11608",
  "11609",
  "11701",
  "11704",
  "11706",
  "11707",
  "14907",
]);
const fields = metadata("/field")
  .filter((x) => knownFields.has(x.id.replace(/^customfield_/, "")))
  .map((x) => ({ id: x.id, name: x.name, type: x.schema?.type, populated: 0 }));
const expected = new Set(
  [...rows(jira, "select key from issues where key glob 'FHIR-[0-9]*' except select key from restricted")].map((x) => x.key)
);
const historySelections = new Set<string>(),
  seen = new Set<string>();
const selected = new Map<string, number>(),
  links = new Map<string, Set<string>>();
const citedDefinitions = new Set<string>();
let linked = 0,
  multi = 0,
  lackingSelection = 0,
  onlySelection = 0,
  added = 0,
  removed = 0;
let multipleSelections = 0,
  addedAndRemoved = 0,
  truncated = 0,
  directLinkField = 0;
const snapshots: Record<string, number> = {};
const key = process.argv[2];
if (key && !/^FHIR-\d+$/.test(key)) throw Error("Usage: bun scripts/ballot-evidence.ts [FHIR-<number>]");
type Change = { history: string; at: string; op: "add" | "remove"; target: string };
let detail: { key: string; selected: string[]; observedLinkChanges: Change[] } | undefined;
const matchVote = /^This issue is voted on by (BALLOT-\d+)$/;
const allowed = (id: string) => /^BALLOT-\d+$/.test(id) && !restricted.has(id);
for (const { body } of rows(jira, "select body from raw where kind='search' and key like 'FHIR:%'")) {
  for (const issue of decode(body).issues) {
    if (!expected.has(issue.key) || isRestricted(issue)) continue;
    if (seen.has(issue.key)) throw Error("Duplicate issue in Jira search pages");
    seen.add(issue.key);
    const f = issue.fields;
    if ("issuelinks" in f) directLinkField++;
    for (const metric of fields) {
      const value = f[metric.id];
      if (value != null && value !== "" && (!Array.isArray(value) || value.length)) metric.populated++;
    }
    const selection: string[] = (f.customfield_10902 || []).filter(allowed);
    for (const k of selection) selected.set(k, (selected.get(k) || 0) + 1);
    if (selection.length > 1) multipleSelections++;
    const category = f.customfield_10702?.value;
    if (category) {
      const code = ["STU", "Normative", "Informative", "Withdrawn"].includes(category) ? category : "other";
      snapshots[code] = (snapshots[code] || 0) + 1;
    }
    const local = new Set<string>(),
      additions = new Set<string>(),
      removals = new Set<string>();
    const changes: Change[] = [];
    const histories = issue.changelog?.histories || [];
    if ((issue.changelog?.total || 0) > histories.length) truncated++;
    for (const h of histories) {
      for (const item of h.items) {
        for (const side of ["fromString", "toString", "from", "to"]) {
          const value = item[side];
          if (typeof value !== "string") continue;
          if (item.field === "Selected Ballot") {
            for (const k of value.match(/\bBALLOT-\d+\b/g) || []) if (allowed(k)) historySelections.add(k);
          }
          if (item.field !== "Link" || !side.endsWith("String")) continue;
          const target = value.match(matchVote)?.[1];
          if (!target || !allowed(target)) continue;
          const op = side === "toString" ? "add" : "remove";
          if (op === "add") {
            added++;
            additions.add(target);
          } else {
            removed++;
            removals.add(target);
          }
          local.add(target);

          if (!links.has(target)) links.set(target, new Set());
          links.get(target)!.add(issue.key);
          if (key === issue.key) changes.push({ history: h.id, at: h.created, op, target });
        }
      }
    }
    if (key === issue.key) detail = { key, selected: selection, observedLinkChanges: changes };
    if (local.size) linked++;
    if (local.size > 1) multi++;
    if (local.size && !selection.length) lackingSelection++;
    if (selection.length && !local.size) onlySelection++;
    if ([...removals].some((v) => additions.has(v))) addedAndRemoved++;
  }
}
const missing = [...expected].filter((id) => !seen.has(id));
if (missing.length || truncated)
  throw Error(`Incomplete snapshot: ${missing.length} missing issues, ${truncated} truncated histories`);
const byProject = [
  ...rows(
    jira,
    "select substr(key,1,instr(key,'-')-1) as project,count(*) as count from issues where key not in (select key from restricted) group by 1 order by 1"
  ),
];
jira.close();

const cf = open("community.db");
const visible =
  "from pages p join spaces s on p.space_key=s.space_key where p.status='current' and p.is_deleted=0 and s.excluded_reason is null and p.id not in (select id from excluded_pages)";
const pages = new Set<number>();
for (const r of rows(
  cf,
  "select p.id,p.space_key,p.plain_text " + visible + " and p.id in (select rowid from pages_fts where pages_fts match 'BALDEF')"
)) {
  if (excludedSpace(r.space_key)) continue;
  for (const match of r.plain_text.match(/\bBALDEF-\d+\b/g) || []) {
    if (restricted.has(match)) continue;
    pages.add(r.id);
    citedDefinitions.add(match);
  }
}
const matrices = [];
for (const r of rows(
  cf,
  "select p.id,p.space_key,p.plain_text " + visible + " and p.id in (97454842,97471307,104569209,104571239,104574648) order by p.id"
)) {
  if (excludedSpace(r.space_key)) continue;
  const cases = r.plain_text.match(/\bTC-\d+\b/g) || [];
  matrices.push({ id: r.id, caseMentions: cases.length, distinctLabels: new Set(cases).size });
}
cf.close();
console.log(
  JSON.stringify(
    {
      byProject,
      types,
      fields,
      feedback: {
        issues: seen.size,
        directLinkField,
        selected: {
          current: [...selected.values()].reduce((a, b) => a + b, 0),
          keys: selected.size,
          multipleSelections,
          maxIssuesPerKey: Math.max(0, ...selected.values()),
          historyKeys: historySelections.size,
          onlySelection,
        },
        votedOnBy: {
          linked,
          multi,
          lackingSelection,
          added,
          removed,
          addedAndRemoved,
          keys: links.size,
          keysOnMultipleIssues: [...links.values()].filter((s) => s.size > 1).length,
          overlapCurrentSelection: [...selected.keys()].filter((k) => links.has(k)).length,
          overlapSelectionHistory: [...historySelections].filter((k) => links.has(k)).length,
        },
        outstandingNegatives: snapshots,
      },
      confluence: { pagesCitingDefinition: pages.size, definitionKeysCited: citedDefinitions.size, matrices },
      ...(key ? { detail: detail ?? null } : {}),
    },
    null,
    2
  )
);
