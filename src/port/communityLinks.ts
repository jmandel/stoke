// Offline duplicate additions only. Jira records two Link edits and a separate
// duplicate transition. Stoke stores one edge and renders its inverse on read.
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { taskToIssue } from "../model";
import { JIRA, provenanceOf, taskIdOf } from "../workflow/replay";
import { delta, Hold, type SourceRevision } from "./communityRefresh";
import type { Head, Mapping } from "./communityResources";

export type SharedAccount = { key: string; name: string; displayName: string };

function sharedAccounts(policy: SharedAccount[]) {
  if (!Array.isArray(policy)) throw Error("Expected a reviewed Jira shared account list");
  const keys = new Map<string, SharedAccount>();
  const handles = new Set<string>();
  for (const row of policy) {
    if (!row || !same(Object.keys(row).sort(), ["displayName", "key", "name"]) ||
        ![row.key, row.name, row.displayName].every(s => typeof s === "string" && s.trim() && s === s.trim()) ||
        keys.has(row.key) || handles.has(row.name.toLowerCase()))
      throw Error("Invalid or ambiguous Jira shared account");
    keys.set(row.key, row);
    handles.add(row.name.toLowerCase());
  }
  return keys;
}

type End = {
  row: Mapping; head: Head; next: SourceRevision; account: SharedAccount;
  id: string; at: string; to: string; direction: "out" | "in"; decision?: string;
};

const empty = (value: unknown) => value == null || same(value, []);
const unlinked = ({ doc, raw }: SourceRevision) => empty(doc.links) && doc.duplicate_of == null &&
  empty(raw.fields.issuelinks) && raw.fields.customfield_14909 == null;

function endpoint(row: Mapping, head: Head, old: SourceRevision, next: SourceRevision,
  accounts: Map<string, SharedAccount>): End | undefined {
  const { events } = delta(old, next, row);
  const links = events.filter(h => h.items.some(i => i.field === "Link"));
  if (links.length !== 1 || links[0].items.length !== 1 || !unlinked(old) ||
      !empty(next.raw.fields.issuelinks) || head.scope !== "public" || head.version !== 1 ||
      head.key !== row.subject || row.subject !== "Task/" + taskIdOf(row.key) ||
      !/^FHIR-[1-9][0-9]*$/.test(row.key)) return;
  const { id, at, actorKey, items: [item] } = links[0];
  const author = next.raw.changelog.histories.find((h: any) => h.id === id).author;
  const account = accounts.get(actorKey);
  if (!account || account.name !== author.name || account.displayName !== author.displayName) return;
  const to = item.to;
  if (typeof to !== "string" || !/^FHIR-[1-9][0-9]*$/.test(to) || to === row.key) return;
  const direction = next.doc.duplicate_of ? "out" : "in";
  const verb = direction === "out" ? "duplicates" : "is duplicated by";
  if (!same(item, { field: "Link", fieldtype: "jira", from: null, fromString: null,
      to, toString: "This issue " + verb + " " + to })) return;

  const edits = events.flatMap(h => h.items.filter(i => i.field === "Duplicate Issue").map(i => ({ h, i })));
  const end = { row, head, next, account, id, at, to };
  if (direction === "in")
    return !edits.length && unlinked(next) && next.doc.status !== "Duplicate" ? { ...end, direction } : undefined;
  if (edits.length !== 1 || next.doc.status !== "Duplicate" || next.raw.fields.status?.name !== "Duplicate")
    return;
  const [{ h, i }] = edits;
  const statuses = h.items.filter(s => s.field === "status");
  if (h.at <= at || !same(i, { field: "Duplicate Issue", fieldtype: "custom", from: null, fromString: null,
      to: null, toString: to }) || statuses.length !== 1 || statuses[0].fieldtype !== "jira" ||
      statuses[0].toString !== "Duplicate" || statuses[0].fromString === "Duplicate" ||
      !statuses[0].to || statuses[0].to !== next.raw.fields.status.id)
    return;
  return { ...end, direction, decision: h.at };
}

function paired(source: End, target: End) {
  if (target.direction !== "in" || target.to !== source.row.key || target.id === source.id ||
      target.account !== source.account || target.at > source.decision! ||
      target.row.jiraId === source.row.jiraId || !same(target.row.tracker, source.row.tracker)) return false;
  const { doc, raw } = source.next;
  const peer = target.next.raw;
  const { summary, status, priority, issuetype } = peer.fields;
  const key = target.row.key;
  return typeof summary === "string" && target.next.doc.summary === summary &&
    same(doc.duplicate_of, { key, summary }) &&
    same(doc.links, [{ source: "duplicate_of", relation: "duplicate", direction: "out", label: "duplicates",
      inward_label: "is duplicated by", outward_label: "duplicates", key, summary }]) &&
    same(raw.fields.customfield_14909, { key, id: peer.id, self: peer.self,
      fields: { summary, status, priority, issuetype } });
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function review(end: End, other: End) {
  const { row, head, id, at, direction } = end;
  return {
    id, at, direction, jiraId: row.jiraId, peer: other.row.subject, peerKey: other.row.key,
    input: hash(JSON.stringify(end.next)), before: hash(head.body),
    provenance() {
      const proof = provenanceOf([row.subject], at, "", { activity: "UPDATE" });
      // Never invent a user, assign the transition author, or publish a Jira
      // login. The private policy and source events retain the exact account.
      return {
        ...proof,
        agent: [{ ...proof.agent[0], who: { display: "Shared Jira account" } }],
        entity: [id, other.id].map((value, n) => ({ role: "source", what: {
          identifier: { system: JIRA + "/changelog", value },
          display: n ? "Reciprocal Jira link" : "Jira link",
        } })),
      };
    },
  };
}

export type ReviewedLink = ReturnType<typeof review>;

export function reviewedLinks(
  held: ReadonlyMap<string, Mapping>, heads: ReadonlyMap<string, Head>,
  earlier: ReadonlyMap<string, SourceRevision>, revisions: ReadonlyMap<string, SourceRevision>,
  policy: SharedAccount[],
) {
  const accounts = sharedAccounts(policy);
  const endpoints = new Map<string, End>();
  const links = new Map<string, ReviewedLink>();
  if (!accounts.size) return links;
  for (const [key, row] of held) {
    const head = heads.get(key), old = earlier.get(key), next = revisions.get(key);
    if (key !== row.subject || !head || !old || !next) continue;
    try {
      const end = endpoint(row, head, old, next, accounts);
      if (end) endpoints.set(row.key, end);
    } catch (e) {
      if (!(e instanceof Hold)) throw e;
      // The ordinary update review will report the per-issue failure.
    }
  }
  for (const source of endpoints.values()) {
    if (source.direction !== "out") continue;
    const target = endpoints.get(source.to);
    if (!target || !paired(source, target)) continue;
    links.set(source.row.subject, review(source, target));
    links.set(target.row.subject, review(target, source));
  }
  return links;
}

type Replacement = {
  subject: string; jiraId?: string; source?: string; before?: { version: number; sha256: string };
  resources?: any[]; hold?: string;
};

function complete(row: Replacement | undefined, link: ReviewedLink) {
  if (!row?.resources || row.hold || row.jiraId !== link.jiraId || row.source !== link.input ||
      row.before?.version !== 1 || row.before.sha256 !== link.before) return false;
  const [task, ...children] = row.resources;
  if (task?.resourceType !== "Task" || "Task/" + task.id !== row.subject ||
      !same(taskToIssue(task).links, link.direction === "out" ? [{ type: "duplicates", target: link.peer.slice(5) }] : []))
    return false;
  const { meta, ...proof } = link.provenance();
  const matches = children.filter(r => r.resourceType === "Provenance" && r.recorded === link.at);
  if (matches.length !== 1) return false;
  const { id, ...actual } = matches[0];
  return !!id && same(actual, { ...proof, target: [{ reference: row.subject + "/_history/2" }] });
}

// Settle after both simulations and before collecting any resources, references
// or counts. Keep a specific reason from a failed half and hold its peer too.
export function settleLinks<T extends Replacement>(links: ReadonlyMap<string, ReviewedLink>, rows: readonly T[]) {
  const byKey = new Map(rows.map(r => [r.subject, r]));
  if (byKey.size !== rows.length) throw Error("Repeated issue replacement");
  const incomplete = new Set<string>();
  for (const [key, link] of links) {
    if (links.get(link.peer)?.peer !== key || !complete(byKey.get(key), link)) {
      incomplete.add(key);
      incomplete.add(link.peer);
    }
  }
  return rows.map(row => row.hold || !incomplete.has(row.subject) ? row :
    { subject: row.subject, jiraId: row.jiraId, source: row.source, hold: "link-review" });
}
