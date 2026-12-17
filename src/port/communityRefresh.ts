// Offline three-way review. Pinned source history is private evidence only.
// A Task candidate retains its old version as a precondition. Never issue a
// replacement of its earlier revision, its dependents or the actor's account.
import { approvedJiraComment } from "./jiraCommentPolicy";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { CAT_EXT_GROUP, importSourceExt, importSourceOf } from "../connectathon/model";
import { checkCommunityIssue } from "../engine/validation/community";
import { parseResource, serializeResource } from "../engine/wire";
import { COMMUNITY, EXT, SYS_ISSUE_KEY, SYS_SOURCE, fieldExtension, fieldKey, fieldSystem, fieldToken } from "../model";
import { WORK_GROUPS } from "../workgroups";
import { fhirTime, IMPORTER, isRestricted, JIRA, MIRROR_VERSION } from "../workflow/replay";
import type { EarlierPlacements, Head, Mapping } from "./communityResources";

export type SourceRevision = { doc: any; raw: any };
export type PriorPlacement = {
  historical: Parameters<EarlierPlacements["candidate"]>[0];
  prior: Mapping;
  current: Mapping;
};

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const id = (s: unknown) => typeof s === "string" && /^[1-9][0-9]*$/.test(s);
const without = (o: any, keys: string[]) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const only = (o: any, keys: string[]) => o && typeof o === "object" && !Array.isArray(o) &&
  Object.keys(o).every(k => keys.includes(k));
export class Hold extends Error {}
function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Hold(reason);
}
function time(value: string) {
  requireFact(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?(Z|[+-]\d\d:?\d\d)$/.test(value)
    && Number.isFinite(Date.parse(value)) &&
    new Date(value.slice(0, 10)).toISOString().startsWith(value.slice(0, 10)), "invalid-time");
  return fhirTime(value)!;
}
// Some Jira issue stamps truncate milliseconds even when changelog entries retain them.
const through = (iso: string) => iso.replace(/\.000Z$/, ".999Z");

export function checkedRevision({ doc, raw }: SourceRevision, mapping: Mapping) {
  requireFact(doc && raw && !isRestricted(doc) && !isRestricted(raw) &&
    doc.key === mapping.key && doc.key === raw.key && id(raw.id) && raw.id === mapping.jiraId &&
    doc.project === doc.key.split("-")[0] && doc.project === raw.fields?.project?.key &&
    doc.updated_at === raw.fields.updated, "source-identity");
  const history = raw.changelog;
  const flat = doc.changelog?.histories ?? [];
  const comments = raw.fields.comment;
  const notes = doc.comments ?? [];
  requireFact(history?.startAt === 0 && Array.isArray(history.histories) && Array.isArray(flat) &&
    history.total === history.histories.length && flat.length === history.total &&
    new Set(history.histories.map((h: any) => h?.id)).size === history.total &&
    history.histories.every((h: any, n: number) => id(h?.id) && flat[n]?.id === h.id &&
      h.created === flat[n].created && Array.isArray(h.items) && h.items.every((i: any) => i) &&
      same(h.items.map((i: any) => without(i, ["fieldtype"])), flat[n].items)) &&
    comments?.startAt === 0 && Array.isArray(comments.comments) &&
    comments.total === comments.comments.length && Array.isArray(notes) && comments.total === notes.length &&
    new Set(comments.comments.map((c: any) => c?.id)).size === comments.total,
    "incomplete-history");
  requireFact(comments.comments.every((c: any, n: number) =>
    id(c?.id) && !isRestricted(c) && (!c.visibility || approvedJiraComment(doc.key, c)) && typeof c.body === "string" && c.body === notes[n]?.body &&
    c.created === notes[n].created_at && c.author?.name === notes[n].author?.username &&
    c.author?.displayName === notes[n].author?.name), "comment-review");
  return { fields: raw.fields, history: history.histories as any[], flat, comments: comments.comments as any[] };
}

export function delta(a: SourceRevision, b: SourceRevision, mapping: Mapping) {
  const old = checkedRevision(a, mapping), next = checkedRevision(b, mapping);
  const start = time(a.doc.updated_at), end = time(b.doc.updated_at);
  requireFact(start < end && b.doc.updated_at === mapping.updated &&
    same(old.history, next.history.slice(0, old.history.length)) &&
    same(old.flat, next.flat.slice(0, old.flat.length)) &&
    same(old.comments, next.comments.slice(0, old.comments.length)) &&
    same(a.doc.comments ?? [], (b.doc.comments ?? []).slice(0, old.comments.length)),
    "history-diverged");
  const previous = old.history.length ? time(old.history.at(-1).created) : start;
  requireFact(previous <= through(start), "history-diverged");
  let last = previous > start ? previous : start;
  const events = next.history.slice(old.history.length).map((h, n) => {
    const f = next.flat[old.history.length + n];
    const at = time(h.created);
    requireFact(at > last && at <= through(end) && h.items.length &&
      typeof h.author?.key === "string" && h.author.key.trim() &&
      typeof h.author.name === "string" && h.author.name.trim() &&
      same(f.author, { username: h.author.name, name: h.author.displayName }), "event-mismatch");
    last = at;
    return { id: h.id, at, actorKey: h.author.key, items: h.items as any[] };
  });
  const comments = next.comments.slice(old.comments.length).map(c => {
    requireFact(typeof c.author?.key === "string" && c.author.key.trim(), "comment-review");
    return { id: c.id, at: time(c.created), actorKey: c.author.key, sha256: hash(JSON.stringify(c)) };
  });
  return { events, comments };
}

// Jira grouping is a set of labels, rendered as space-separated tokens
// in the history. Reject ambiguous labels and colliding search tokens.
function labels(values: unknown): string[] {
  requireFact(Array.isArray(values) && values.every((s) =>
    typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s)) &&
    new Set(values.map(fieldToken)).size === values.length, "grouping-format");
  return values;
}
const groupFields = (list: string[]) => list.map(s => fieldExtension({ key: "grouping", type: "choice" }, s));
const parts = (text: unknown) => labels(text === null || text === "" ? [] :
  typeof text === "string" ? text.split(" ") : undefined);
const equivalent = (a: string[], b: string[]) => same([...a].sort(), [...b].sort());

function grouping(a: SourceRevision, b: SourceRevision, history: ReturnType<typeof delta>) {
  const old = a.raw.fields, next = b.raw.fields;
  const omit = (r: SourceRevision) => [
    without(r.doc, ["grouping", "changelog", "updated_at"]),
    without(r.raw, ["changelog", "fields"]),
    without(r.raw.fields, ["customfield_11402", "updated"]),
  ];
  const eventKeys = ["id", "created", "author", "items"];
  requireFact(!history.comments.length && history.events.length && same(omit(a), omit(b)) &&
    [a,b].every(r => only(r.doc.changelog ?? {}, ["histories"]) &&
      only(r.raw.changelog, ["startAt", "maxResults", "total", "histories"])) &&
    [b.raw, b.doc].every(r => r.changelog.histories.slice(-history.events.length).every(
      (h: any) => only(h, eventKeys))), "other-source-edits");
  const before = labels(a.doc.grouping ?? []), after = labels(b.doc.grouping ?? []);
  requireFact(Object.hasOwn(old, "customfield_11402") && Object.hasOwn(next, "customfield_11402") &&
    same(before, old.customfield_11402 ?? []) && same(after, next.customfield_11402 ?? []),
    "grouping-mismatch");
  let values = before;
  for (const e of history.events) {
    requireFact(e.items.every(i =>
      only(i, ["field", "fieldtype", "from", "to", "fromString", "toString"])), "grouping-history");
    const items = e.items.filter(i => !(i.field === "status" && i.fieldtype === "jira" &&
      i.from && i.from === i.to && i.from === old.status?.id &&
      i.fromString && i.fromString === i.toString && i.fromString === old.status.name &&
      i.fromString === a.doc.status));
    const item = items[0];
    requireFact(items.length === 1 && item.field === "Grouping" && item.fieldtype === "custom" &&
      item.from === null && item.to === null && equivalent(values, parts(item.fromString)),
      "grouping-history");
    values = parts(item.toString);
  }
  requireFact(equivalent(values, after) && history.events.at(-1)!.at >=
    time(b.doc.updated_at), "grouping-history");
  return { before, after };
}

function refresh(head: Head, placement: PriorPlacement, before: string[], after: string[], at: string) {
  const { prior, current, historical } = placement;
  requireFact(head.scope === "public" && head.version === 1 && head.key === current.subject &&
    head.key === "Task/jira-" + current.key.toLowerCase() && historical.contract === COMMUNITY.version &&
    historical.jiraId === current.jiraId && historical.scope === undefined &&
    historical.key === head.key && same(historical.before, {
      key: head.key, version: head.version, scope: head.scope, sha256: hash(head.body),
    }), "head-changed");
  const t = parseResource(historical.body);
  const baseline = parseResource(head.body);
  const code = current.values[0];
  requireFact(current.responsibility
    ? current.status === "assigned" && current.values.length === 1 && code !== "director" &&
      Object.hasOwn(WORK_GROUPS, code)
    : current.status === "unassigned" && !current.values.length, "assignment-review");
  // Reconstruct the exact removable fields. Even a digest-matched source may
  // contain additional local metadata which the placement would discard.
  const spaces = baseline.extension.filter((e: any) => e.url === EXT.issueSpace);
  const space = spaces[0]?.valueReference?.reference;
  const groups = baseline.extension.filter((e: any) => e.url === EXT.issueField &&
    e.extension.some((p: any) => p.url === "key" && p.valueCode === "workgroup"));
  const legacy = [...spaces, ...groups];
  requireFact(/^Group\/[A-Za-z0-9.-]{1,64}$/.test(space) &&
    same(spaces, [{ url: EXT.issueSpace, valueReference: { reference: space } }]) &&
    same(groups, current.responsibility
      ? [fieldExtension({ key: "workgroup", type: "choice" }, WORK_GROUPS[code])] : []) &&
    same(historical.removed, legacy), "placement-changed");
  const kept = baseline.extension.filter((e: any) => !legacy.includes(e));
  if (current.responsibility) kept.push(current.responsibility);
  baseline.extension = kept;
  requireFact(serializeResource(baseline) === serializeResource(t), "placement-changed");
  const original = checkCommunityIssue(t);
  const identifiers = (system: string) =>
    t.identifier.filter((i: any) => i.system === system).map((i: any) => i.value);
  requireFact("Task/" + t.id === head.key && t.meta?.versionId === "1" &&
    !t.meta.tag?.some((tag: any) => tag.code === "SUBSETTED") &&
    !t.meta.security && !t.implicitRules && !t._implicitRules && !t._lastModified &&
    same(identifiers(SYS_ISSUE_KEY), [current.key]) &&
    same(identifiers(SYS_SOURCE), [JIRA + "/browse/" + current.key]) &&
    original.tracker === "Basic/tracker-" + current.key.split("-")[0].toLowerCase() &&
    original.tracker === current.tracker.valueReference.reference &&
    original.responsibleUnit === current.responsibility?.valueReference.reference &&
    time(t.lastModified) < at, "head-changed");
  const stamp = importSourceOf(t);
  const source = { url: JIRA + "/browse/" + current.key, title: current.key,
    imported: stamp?.imported, note: MIRROR_VERSION };
  requireFact(source.imported && same(t.extension.filter((e: any) => e.url === CAT_EXT_GROUP.importSource),
    [importSourceExt({ ...source, imported: source.imported, lastEdited: time(prior.updated!) })]),
    "stamp-changed");
  const isGroup = (e: any) => e.url === EXT.issueField &&
    e.extension.some((p: any) => (p.url === "key" && fieldKey(p.valueCode) === "grouping") ||
      (p.url === "index" && p.valueCoding?.system === fieldSystem("grouping")));
  requireFact(same(t.extension.filter(isGroup), groupFields(before)), "local-grouping");
  const modified = t.extension.filter((e: any) => e.url === EXT.modifiedBy);
  const ref = modified[0]?.valueReference?.reference;
  requireFact(/^Practitioner\/[A-Za-z0-9.-]{1,64}$/.test(ref) &&
    same(modified, [{ url: EXT.modifiedBy, valueReference: { reference: ref } }]), "modified-by");
  // Retain all existing values outside the changed field and import stamps.
  // The importer performs the write. The actual source author remains in
  // the private event evidence without any name-based Practitioner guess.
  t.extension = t.extension.filter((e: any) =>
    !isGroup(e) && e.url !== CAT_EXT_GROUP.importSource && e.url !== EXT.modifiedBy);
  t.extension.push(...groupFields(after),
    importSourceExt({ ...source, imported: source.imported, lastEdited: time(current.updated!) }),
    { url: EXT.modifiedBy, valueReference: { reference: "Practitioner/" + IMPORTER.id } });
  t.lastModified = at;
  requireFact(same(checkCommunityIssue(t), original), "placement-changed");
  return { before: historical.before, body: serializeResource(t) };
}

export function reviewRevision(head: Head, mapping: Mapping, earlier?: SourceRevision,
  latest?: SourceRevision, placement?: PriorPlacement) {
  let evidence: ReturnType<typeof delta> | undefined;
  try {
    requireFact(earlier && latest, "source-unverified");
    evidence = delta(earlier, latest, mapping);
    requireFact(placement && same(placement.current, mapping) &&
      same(placement.prior, { ...mapping, updated: earlier.doc.updated_at }) &&
      same(earlier.doc.work_group ?? [], mapping.values) && same(latest.doc.work_group ?? [], mapping.values),
      "assignment-review");
    const { before, after } = grouping(earlier, latest, evidence);
    const candidate = refresh(head, placement, before, after, evidence.events.at(-1)!.at);
    return { key: head.key, evidence, candidate };
  } catch (error) {
    if (!(error instanceof Hold)) throw error;
    return { key: head.key, evidence, hold: error.message };
  }
}
