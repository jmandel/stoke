// UP consensus review tallies are source edits. Never treat an event author
// or a voter display string as an authenticated voter or a workflow action.
import { isDeepStrictEqual as same } from "node:util";
import { JIRA } from "../workflow/replay";
import { Hold, type SourceRevision, type delta } from "./communityRefresh";
import type { Mapping } from "./communityResources";

const fields = [
  ["Positive Votes", "positive_votes", "customfield_12303", "count"],
  ["Total Votes Cast", "total_votes_cast", "customfield_12306", "count"],
  ["Positive Voters", "positive_voters", "customfield_13200", "list"],
  ["Vote Casters", "vote_casters", "customfield_12311", "list"],
  ["OSGVoter Family Requirement Met", "osg_voter_family_requirement_met", "customfield_13108", "flag"],
  ["OSGVoter FHIR Requirement Met", "osg_voter_fhir_requirement_met", "customfield_13801", "flag"],
  ["OSGVoter Requirement Met", "osg_voter_requirement_met", "customfield_12600", "flag"],
] as const;
function check(ok: unknown): asserts ok {
  if (!ok) throw new Hold("vote-history");
}
const omit = (obj: any, keys: string[]) =>
  Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));

function snapshot({ doc, raw }: SourceRevision, row: Mapping) {
  const f = raw.fields;
  check(doc.project === "UP" && doc.url === JIRA + "/browse/" + row.key &&
    row.updated === doc.updated_at && row.tracker.valueReference.reference === "Basic/tracker-up" &&
    same(row.values, doc.work_group ?? []) && doc.created_at === f.created &&
    doc.status === "Consensus Review" && f.status?.id && f.status.name === doc.status &&
    doc.issue_type === f.issuetype?.name && f.description === doc.description && f.summary === doc.summary &&
    !doc.links?.length && !doc.duplicate_of && !f.issuelinks?.length);
  const values = new Map<string, { id: string | null; text: string | null }>();
  for (const [label, key, code, kind] of fields) {
    const value = f[code];
    if (kind === "flag") {
      const option = value?.[0];
      check(Array.isArray(value) && value.length === 1 && option?.disabled === false &&
        typeof option.id === "string" && /^\d+$/.test(option.id) && ["Yes", "No"].includes(option.value) &&
        same(doc[key], [option.value]));
      values.set(label, { id: "[" + option.id + "]", text: option.value });
    } else {
      check((value === null || (kind === "count" ? Number.isSafeInteger(value) && value >= 0 :
        typeof value === "string" && value.trim())) && (doc[key] ?? null) === value);
      values.set(label, { id: null, text: value === null ? null : String(value) });
    }
  }
  return { values, rest: [
    omit(doc, ["updated_at", "changelog", "comments", ...fields.map(f => f[1])]),
    omit(raw, ["fields", "changelog"]),
    omit(f, ["updated", "comment", "watches", ...fields.map(f => f[2])]),
  ] };
}

// Replay only append-only positive tallies. Jira may record voter strings
// before the counts in a separate event. Compare the exact opaque suffixes
// privately. Only the fact of a list change can enter public Provenance.
export function voteChanges(a: SourceRevision, b: SourceRevision, prior: Mapping, current: Mapping,
  events: ReturnType<typeof delta>["events"]) {
  const start = snapshot(a, prior), end = snapshot(b, current);
  if (!same(start.rest, end.rest)) throw new Hold("unsupported-fields");
  const values = start.values, evidence = new Map<string, string>();
  let pending = false, increments = 0;
  for (const event of events) {
    const seen = new Set<string>(), notes: string[] = [], additions: string[] = [];
    for (const item of event.items) {
      const { field, fieldtype, from, fromString, to, toString } = item;
      check(!seen.has(field) && same(Object.keys(item).sort(),
        ["field", "fieldtype", "from", "fromString", "to", "toString"]));
      seen.add(field);
      if (field === "status") {
        check(fieldtype === "jira" && from === a.raw.fields.status.id && from === to &&
          fromString === a.doc.status && fromString === toString);
        continue;
      }
      const kind = fields.find(f => f[0] === field)?.[3];
      const before = values.get(field);
      check(kind && before && fieldtype === "custom" && from === before.id &&
        fromString === before.text && typeof toString === "string");
      if (kind === "list") {
        check(to === null);
        // Jira sometimes first records a null-to-empty initialization.
        if (fromString === null && toString === "") {
          notes.push(field + " recorded empty");
          continue;
        }
        const prefix = fromString === null ? "" : fromString + ", ";
        const suffix = toString.slice(prefix.length);
        check(toString.startsWith(prefix) && suffix.trim() && !suffix.includes(", "));
        additions.push(suffix);
        notes.push(field + " list changed");
      } else {
        if (kind === "count") {
          check(to === null && toString === String(Number(fromString) + 1));
        } else {
          check(fromString === "No" && toString === "Yes" && from !== to && to === end.values.get(field)?.id);
        }
        notes.push(field + " " + (fromString ?? "unset") + " → " + toString);
      }
      values.set(field, { id: to, text: toString });
    }
    if (additions.length) {
      check(!pending && additions.length === 2 && additions[0] === additions[1]);
      pending = true;
    }
    check(seen.has("Positive Votes") === seen.has("Total Votes Cast") && notes.length);
    if (seen.has("Positive Votes")) {
      check(pending);
      pending = false;
      increments++;
    }
    evidence.set(event.id, "Jira consensus review. " + notes.join(". "));
  }
  check(!pending && increments && same(values, end.values));
  return evidence;
}
