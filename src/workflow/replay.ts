// Replaying another tracker's history as Stoke transitions (HL7 Jira: scripts/mirror-jira.ts).
//
// One Jira issue document becomes a plan: the Create transition (reporter, created time, summary,
// description, fields as they were), then each status change as the workflow's matching transition,
// with the answers the issue had at that point, authored by the person who made it at the time they
// made it, then an edit for whatever no transition sets (labels, links, fields no form has), with the
// comments interleaved at their own times. With a Jira changelog (`changelog.histories`) the plan
// follows it; without one (the June 2026 snapshot has none) it is synthesised: the shortest path the
// workflow allows from Create to the issue's current state, preferring Triage first, at plausible
// times (the vote date for the resolving step, resolved_at for entering a done state, updated_at
// last), every step marked as synthesised in its note and its Provenance.
//
// The same plan runs two ways (mirror-jira.ts --mode replay | bulk):
//  - replay: through the proxy's $create / $transition / PUT with the import credential;
//  - bulk: `simulate` below runs the same engine (applyTransition) and writes what the proxy would
//    have written (Task, records, comments, Provenance) straight to HAPI. Only the Task's own version
//    history differs: bulk writes its final version once.

import { createHash } from "crypto";
import {
  CS_TRANSITION, EXT, createTransitions, fieldExtension, fieldToken, issueToTask, joinTracker, stateOf, taskToIssue, type Issue, type IssueLink, type Priority, type Tracker, type Transition,
} from "../model";
import { canonicalOf, findItem, responseFrom, type PrefillValues, type QItem, type Questionnaire, type QuestionnaireResponse } from "../forms/model";
import { ballotFields } from "./jira-ballots";
import { applyTransition, allowedFrom, definitionItems, normalizedItems, transitionSummary, type TransitionResult } from "./engine";
import { WORK_GROUPS } from "./hl7";
import type { Template } from "./templates";
import { importSourceExt } from "../connectathon/model";
import { authMethodExtension, setVia } from "../agent/model";
import { stampNarrative } from "../narrative";

export const JIRA = "https://jira.hl7.org";
/** Bump when the mapping changes: every issue is planned again once. */
export const MIRROR_VERSION = "mirror-jira v4";
/** Field history is imported independently as Provenance. Only Tasks with
 * current values need rebuilding when moving from v3 to v4. */
export function currentMirrorMapping(note: string | undefined, doc: any): boolean {
  return note === MIRROR_VERSION ||
    (note === "mirror-jira v3" && !doc.scheduling?.length && !doc.in_person_requested_by?.length);
}
export const SNAPSHOT_NOTE = "Synthesised from the HL7 Jira snapshot: Jira's change history was not exported, so this step is the shortest path the workflow allows to the issue's state, at a plausible time.";
export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "none";
export const taskIdOf = (key: string) => `jira-${key.toLowerCase()}`;
const hash = (s: string) => createHash("sha1").update(s).digest("hex");

/** The HL7 custom fields: Jira document property -> field key (src/workflow/hl7.ts). */
export const FIELD_PROPS: [string, string][] = [
  ["work_group", "workgroup"], ["specification", "specification"], ["raised_in_version", "raisedinversion"], ["applied_for_version", "appliedforversion"],
  ["related_artifacts", "relatedartifacts"], ["related_pages", "relatedpages"], ["related_sections", "relatedsections"], ["related_url", "relatedurl"],
  ["scheduling", "scheduling"], ["in_person_requested_by", "requestinperson"],
  ["pre_applied", "preapplied"], ["outstanding_negatives", "outstandingnegatives"],
  ["selected_ballot", "selectedballot"], ["grouping", "grouping"], ["change_category", "changecategory"], ["change_impact", "changeimpact"],
  ["resolution_description", "resolutiondescription"], ["resolution_vote", "resolutionvote"], ["vote_date", "votedate"], ["proposal_type", "proposaltype"],
  ["osg_voter_requirement_met", "osgvoterrequirementmet"],
];
/** Jira's names for the fields, as a changelog item names them. */
const FIELD_NAMES: Record<string, string> = {
  "work group": "workgroup", specification: "specification", "raised in version": "raisedinversion", "applied for version": "appliedforversion",
  "related artifact(s)": "relatedartifacts", "related page(s)": "relatedpages", "related section(s)": "relatedsections", "related url": "relatedurl",
  scheduling: "scheduling", "request in-person": "requestinperson",
  "pre applied": "preapplied", "outstanding negatives": "outstandingnegatives",
  "selected ballot": "selectedballot", grouping: "grouping", "change category": "changecategory", "change impact": "changeimpact",
  "resolution description": "resolutiondescription", "resolution vote": "resolutionvote", "vote date": "votedate", "proposal type": "proposaltype",
  "osgvoter requirement met": "osgvoterrequirementmet",
};
const PRIORITY: Record<string, Priority> = { highest: "stat", blocker: "stat", critical: "stat", high: "asap", major: "asap", medium: "urgent", low: "routine", lowest: "routine", minor: "routine", trivial: "routine" };
export const fhirTime = (t?: string | null) => (t ? new Date(t.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")).toISOString() : undefined);
const asList = (v: any): string[] => (v == null ? [] : (Array.isArray(v) ? v : [v]).map((x) => (typeof x === "object" ? x?.key ?? x?.name ?? x?.value ?? JSON.stringify(x) : String(x))).filter((x) => x.trim()));

/** "Grahame Grieve/Gino Canessa: 12-0-0" -> mover, seconder, for, against, abstain (99.9% of HL7's votes parse). */
export const VOTE_RE = /^\s*(.+?)\s*\/\s*(.+?)\s*[:\/]?\s*(\d+)\s*[-\/:]\s*(\d+)\s*[-\/:]\s*(\d+)\b(.*)$/s;
export interface Vote { mover: string; seconder: string; for: number; against: number; abstain: number }
export function parseVote(text: string | undefined): Vote | undefined {
  const m = text ? VOTE_RE.exec(text) : null;
  return m ? { mover: m[1].trim(), seconder: m[2].trim(), for: Number(m[3]), against: Number(m[4]), abstain: Number(m[5]) } : undefined;
}
/** How the vote form writes a parsed vote (the calculated Resolution Vote). */
export const voteText = (v: Vote) => `${v.mover} / ${v.seconder}: ${v.for}-${v.against}-${v.abstain}`;
/** The structured vote fields for a Resolution Vote text (none when it does not parse). */
export function voteFields(text: string | undefined): Record<string, string[]> {
  const v = parseVote(text);
  return v ? { votemover: [v.mover], voteseconder: [v.seconder], votefor: [String(v.for)], voteagainst: [String(v.against)], voteabstain: [String(v.abstain)] } : {};
}

// ---------- the facts of one Jira issue ----------
export interface JiraPerson { name?: string; username?: string }
export interface People { id(u: JiraPerson | null | undefined): string | undefined; handle(username: string): string; fallback: string }
export interface Snapshot { status: string; resolution?: string; fields: Record<string, string[]> }
export interface History {
  sourceId?: string;
  time: string; who: string; status?: [string, string];
  /** The resolution after and before this entry (undefined: unchanged here). */
  resolution?: string | null; resolutionBefore?: string | null;
  /** Field values after this entry, and before it (null: empty). */
  fields: Record<string, string[] | null>; before?: Record<string, string[] | null>;
}
export interface Facts {
  submissionKey?: string;
  key: string; project: string; taskId: string; source: string;
  summary: string; description: string; type: string; priority: Priority;
  created: string; updated: string; resolved?: string;
  reporter: string; assignee?: string; labels: string[];
  end: Snapshot;
  comments: { id: string; who?: string; time: string; body: string }[];
  links: { type: IssueLink["type"]; key: string }[];
  duplicateOf?: string;
  /** From Jira's changelog, oldest first (none in the snapshot). */
  history?: History[];
  workGroup?: string;
}

/** A field's values in a Jira document, as Stoke stores them. */
export function fieldValuesOf(d: any, prop: string, toMarkdown: (s: string) => string): string[] {
  const vs = asList(d[prop]);
  if (prop === "work_group") return vs.map((v) => WORK_GROUPS[v] ?? v);
  if (prop === "vote_date") return vs.map((v) => v.slice(0, 10));
  if (prop === "resolution_description") return vs.map(toMarkdown).filter((x) => x.trim());
  return vs.map((v) => v.trim());
}

/**
 * An issue with a Jira security level (visible only to some: HL7 Board, a work group's members) is never
 * mirrored: nothing of it is read past this check. Jira puts it in fields.security {id, name}; a flattened
 * export may call it security or security_level. The June 2026 snapshot has no such field.
 */
export function isRestricted(d: any): boolean {
  return [d?.fields?.security,d?.security,d?.security_level,d?.securityLevel].some(
    v=>v!=null&&v!==""&&!(typeof v==="object"&&!Object.keys(v).length)
  );
}

const LINK: Record<string, IssueLink["type"]> = { duplicate: "duplicates", related: "relates to" };
// Allocate suffixes before removing restricted comments. Never accept a
// caller-supplied ID from export JSON or pass a hidden body to the renderer.
const originalCommentIds = new WeakMap<object, string>();
export function jiraCommentIds(d: any): string[] {
  const used = new Map<string, number>();
  return (d.comments ?? []).map((c: any) => {
    const base = `jira-c-${hash(`${d.key}|${c.created_at}|${c.author?.username ?? ""}`).slice(0, 20)}`;
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    return originalCommentIds.get(c) ?? (n === 1 ? base : `${base}-${n}`);
  });
}

export function omitJiraComments(doc: any, blocked: ReadonlySet<string>) {
  const ids = jiraCommentIds(doc);
  doc.comments = doc.comments.filter((c: any, i: number) => {
    if (blocked.has("Communication/" + ids[i])) return false;
    originalCommentIds.set(c, ids[i]);
    return true;
  });
}

/** The facts of a Jira document: everything the plan needs, people already mapped to accounts. */
export function factsOf(d: any, people: People, toMarkdown: (s: string | null | undefined) => string): Facts {
  if (isRestricted(d)) throw new Error(`${d.key} has a Jira security level; restricted issues are never mirrored`);
  const fields: Record<string, string[]> = {};
  for (const [prop, key] of FIELD_PROPS) { const vs = fieldValuesOf(d, prop, (s) => toMarkdown(s)); if (vs.length) fields[key] = vs; }
  Object.assign(fields, voteFields(fields.resolutionvote?.[0]));
  const links: Facts["links"] = [];
  if (d.project==="BALLOT" && /^BALDEF-\d+$/.test(d.definitionKey)) links.push({type:"ballot definition",key:d.definitionKey});
  if (d.project==="BALLOT" || d.project==="BALDEF") {
    for (const [id,key] of ballotFields) {
      const values=asList(d.unmapped_custom_fields?.["customfield_"+id]);
      if(values.length)fields[key]=values;
    }

  }
  for (const l of d.links || []) {
    if (l.derived || l.direction !== "out" || !l.key || l.key === d.key) continue;
    const type: IssueLink["type"] = l.relation==="Vote" ? "votes on" : LINK[l.relation] ?? (/block/i.test(l.label ?? "") ? (/is blocked/i.test(l.label) ? "is blocked by" : "blocks") : /duplicat/i.test(l.label ?? "") ? "duplicates" : "relates to");
    if (!links.some((x) => x.key === l.key && x.type === type)) links.push({ type, key: l.key });
  }
  const ids = jiraCommentIds(d);
  const comments = (d.comments || []).map((c: any, i: number) => {
    if (c.visibility || isRestricted(c)) throw Error("Restricted Jira comment in replay input");
    return { id: ids[i], who: people.id(c.author) ?? people.fallback, time: fhirTime(c.created_at)!, body: toMarkdown(c.body) || "(empty)" };
  });
  const created = fhirTime(d.created_at)!;
  const dupOf = d.duplicate_of?.key ?? links.find((l) => l.type === "duplicates")?.key;
  return {
    ...(d.issue_type==="Ballot Vote" && /^BALLOT-\d+$/.test(d.submissionKey) && d.submissionKey!==d.key ? {submissionKey:d.submissionKey}:{}),
    key: d.key, project: d.key.split("-")[0], taskId: taskIdOf(d.key), source: d.url ?? `${JIRA}/browse/${d.key}`,
    summary: d.summary ?? d.key, description: toMarkdown(d.description), type: slug(d.issue_type ?? "issue"),
    priority: PRIORITY[(d.priority ?? "medium").toLowerCase()] ?? "urgent",
    created, updated: fhirTime(d.updated_at ?? d.created_at)!, resolved: fhirTime(d.resolved_at),
    reporter: people.id(d.reporter ?? d.creator) ?? people.fallback, assignee: people.id(d.assignee),
    labels: asList(d.labels).map((x) => x.toLowerCase()),
    end: { status: slug(d.status ?? "none"), resolution: d.resolution ? slug(d.resolution) : undefined, fields },
    comments, links: links.filter((l) => !(l.type === "duplicates" && l.key === dupOf)), duplicateOf: dupOf,
    history: historyOf(d, people, toMarkdown),
    workGroup: asList(d.work_group)[0],
  };
}
/** Old spellings of HL7's dispositions in Jira's history -> today's (by slug). */
const RESOLUTION_ALIAS: Record<string, string> = { "persuasive-with-mod": "persuasive-with-modification", "not-persuasive-with-mod": "not-persuasive-with-modification" };
const resolutionCode = (name: string) => RESOLUTION_ALIAS[slug(name)] ?? slug(name);
/**
 * One side of a changelog item as field values: the display string, or the raw value when Jira left
 * the string empty (multi-value fields write "[a, b]" there); "None" and option ids are no value.
 */
function itemValue(it: any, side: "from" | "to", key: string, toMarkdown: (s: string) => string): string[] | null {
  const str = it[`${side}String`];
  const id = it[side];
  let raw: string | null = str != null && str !== "" && str !== "None" ? String(str) : id != null && id !== "" && !/^\d+$/.test(String(id)) ? String(id) : null;
  if (raw == null) return null;
  if (key === "workgroup") return [WORK_GROUPS[String(id ?? "")] ?? WORK_GROUPS[raw] ?? raw.replace(/\s*\[[^\]]+\]\s*$/, "")];
  if (key === "resolutiondescription") { const m = toMarkdown(raw); return m.trim() ? [m] : null; }
  if (key === "votedate") {
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return [raw.slice(0, 10)];
    const t = Date.parse(`${raw} 12:00 UTC`);
    return Number.isFinite(t) ? [new Date(t).toISOString().slice(0, 10)] : null;
  }
  if (key === "resolutionvote" || key === "relatedsections" || key === "relatedurl") return [raw.trim()];
  const list = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const vs = list.split(/,\s*/).map((x) => x.trim()).filter(Boolean);
  return vs.length ? vs : null;
}
/** Jira's changelog: each entry's status move, resolution and field changes (from and to), oldest first. */
function historyOf(d: any, people: People, toMarkdown: (s: string) => string): History[] | undefined {
  const hs = d.changelog?.histories;
  if (!Array.isArray(hs) || !hs.length) return undefined;
  return [...hs].sort((a, b) => String(a.created).localeCompare(String(b.created)) || Number(a.id ?? 0) - Number(b.id ?? 0)).map((h: any) => {
    const out: History = { sourceId: h.id, time: fhirTime(h.created)!, who: people.id(h.author) ?? people.fallback, fields: {}, before: {} };
    for (const it of h.items || []) {
      // The system fields are lower case (status, resolution); "Status" and "Resolution" are old custom fields from before Jira.
      if (it.field === "status") {
        const move: [string,string]=[slug(it.fromString ?? ""),slug(it.toString ?? "")];
        // Closing a submission can emit both In Progress → Balloted and
        // Balloted → Balloted in one Jira event, in either order.
        if (!out.status || move[0]!==move[1]) out.status=move;
      }
      else if (it.field === "resolution") { out.resolution = it.toString ? resolutionCode(it.toString) : null; out.resolutionBefore = it.fromString ? resolutionCode(it.fromString) : null; }
      else {
        const key = FIELD_NAMES[String(it.field ?? "").toLowerCase()] ??
          (d.project==="BALLOT"||d.project==="BALDEF" ? ballotFields.find(([, ,name])=>it.field===name)?.[1] : undefined);
        if (!key || it.field === "Resolution" || it.field === "Status") continue;
        out.fields[key] = itemValue(it, "to", key, toMarkdown);
        if (!(key in out.before!)) out.before![key] = itemValue(it, "from", key, toMarkdown);
      }
    }
    return out;
  });
}

// ---------- planning ----------
export interface Step {
  kind: "create" | "transition" | "edit" | "comment";
  time: string; who: string;
  /** create / transition: the transition's code, the answers by linkId, the record's id. */
  transition?: string; answers?: PrefillValues; recordId?: string;
  /** Not from Jira's history: the shortest allowed path (synthesised), or a step bridging a move the workflow does not allow. */
  synthesised?: boolean; bridged?: string;
  /** edit: what the issue should hold after it (fields no form sets, labels, links, assignee). */
  edit?: Pick<Issue, "labels" | "links" | "assignee" | "priority" | "fields">;
  comment?: Facts["comments"][number];
}
export interface Plan { facts: Facts; steps: Step[]; problems: string[] }

/** Transition preference when several fit (FHIR: Triage first, then the resolving steps). */
const ORDER = [
  "triage", "resolve-change", "will-fix", "auto-approve", "resolve-no-change", "reject-fix",
  "answer-question", "acknowledge-comment", "propose", "apply", "publish", "not-published",
  "defer", "defer-fix", "duplicate", "withdraw", "request-input", "provide-input", "reopen",
];
const rank = (t: Transition) => { const k = ORDER.indexOf(t.code); return k < 0 ? ORDER.length : k; };
/** The resolution item of a form, if it has one: its choices. */
function resolutionChoices(q: Questionnaire): { required: boolean; codes: string[] } | undefined {
  const it = definitionItems(q).find(({ target }) => target.kind === "core" && target.path === "Task.statusReason")?.item;
  return it ? { required: Boolean(it.required), codes: (it.answerOption || []).map((o: any) => o.valueCoding?.code).filter(Boolean) } : undefined;
}
/** Can this transition take the resolution from `before` to `after` (set it, clear it, or leave it)? */
function fitsChange(t: Transition, q: Questionnaire, before: string | undefined, after: string | undefined): boolean {
  if (before === after) return t.resolution ? t.resolution === after : !(after && t.clears?.includes("resolution")) && fits(t, q, after);
  if (t.resolution) return t.resolution === after;
  if (!after) return Boolean(t.clears?.includes("resolution")) || Boolean(resolutionChoices(q));
  return Boolean(resolutionChoices(q)?.codes.includes(after));
}
/** Can this transition leave the issue with this resolution? */
function fits(t: Transition, q: Questionnaire, resolution: string | undefined): boolean {
  if (t.resolution) return t.resolution === resolution;
  const rc = resolutionChoices(q);
  if (!rc) return !t.clears?.includes("resolution") || !resolution;
  // A required resolution left out is waived for the importer, like any required item.
  return resolution ? rc.codes.includes(resolution) : true;
}

export class Planner {
  readonly tracker: Tracker;
  readonly forms: Map<string, Questionnaire>;
  /** `current`: the forms as the server has them now (their latest version), which the responses must answer; else the template's. */
  constructor(readonly template: Template, trackerId: string, trackerKey: string, current?: Map<string, Questionnaire>) {
    this.tracker = joinTracker({ id: trackerId, key: trackerKey, name: trackerKey, counter: 0, workflow: template.workflow.id, fieldSet: template.fieldSet.id }, template.workflow, template.fieldSet);
    // Preserve recorded Jira moves that predate the current workflows or came from
    // mid-lifecycle issue-type changes (e.g. Question -> Change Request, Pro Forma <-> Change Request).
    // Never publish these extra edges or relax live type constraints.
    if (template.workflow.key === "fhir-feedback") {
      const extra: Record<string, string[]> = {
        propose: ["submitted", "waiting-for-input"],
        "resolve-change": ["submitted", "waiting-for-input", "resolved-no-change", "duplicate", "deferred"],
        defer: ["submitted", "waiting-for-input", "resolved-change-required", "applied"],
        duplicate: ["resolved-change-required", "resolved-no-change", "applied", "deferred"],
        apply: ["triaged", "published"],
        unapply: ["published", "resolved-no-change", "deferred", "duplicate"],
        reopen: ["applied", "published"],
      };
      this.tracker.transitions = this.tracker.transitions.map(t => ({
        ...t,
        ...(extra[t.code] ? { from: [...t.from, ...extra[t.code]] } : {}),
        issueTypes: undefined,
        when: undefined,
        resolutions: undefined,
      }));
    } else if (template.workflow.key === "utg-proposal" || template.workflow.key === "hta") {
      this.tracker.transitions = this.tracker.transitions.map(t => ({ ...t, issueTypes: undefined }));
    }
    const allResOpts = template.workflow.resolutions.map(r => ({ valueCoding: { code: r.code, display: r.name } }));
    const deferResOpts = allResOpts.filter(o => ["considered-for-future-use", "not-persuasive", "retracted"].includes(o.valueCoding.code));
    const relaxedRes: Record<string, typeof allResOpts> = {
      defer: deferResOpts, "defer-fix": deferResOpts,
      duplicate: allResOpts, "duplicate-resolution": allResOpts, "published-resolution": allResOpts,
    };
    this.forms = new Map(template.workflow.transitions.map((t) => {
      const base = current?.get(t.form) ?? template.forms.find((q) => q.url === t.form)!;
      const opts = template.workflow.key === "fhir-feedback" ? relaxedRes[t.code] : undefined;
      if (!opts) return [t.code, base];
      return [t.code, {
        ...base,
        item: base.item?.map(i => i.linkId === "resolution" ? { ...i, readOnly: undefined, answerOption: opts } : i),
      }];
    }));
  }
  form(t: Transition) { return this.forms.get(t.code)!; }
  create(type?: string) {
    const t = createTransitions(this.tracker,type)[0];
    if (!t) throw Error("No Create transition for "+type);
    return t;
  }
  /** The shortest path from one state to another, every step able to leave the given resolution (FHIR: Triage first when the target is past it). */
  /**
   * The shortest path from one state to another that leaves the issue with `resolution`: some step on it
   * must set that resolution (its form offers it, or the transition always sets it) unless the issue has
   * it already (`have`); a step that clears it undoes that. FHIR: Triage first when the target is past it.
   */
  path(from: string, to: string, resolution: string | undefined, have?: string, type?: string): Transition[] | undefined {
    const sets = (t: Transition) => (resolution ? t.resolution === resolution || (!t.resolution && Boolean(resolutionChoices(this.form(t))?.codes.includes(resolution))) : false);
    const ok0 = !resolution || have === resolution;
    if (from === to && ok0) return [];
    const ts = this.tracker.transitions.filter((t) => t.from.length).sort((a, b) => rank(a) - rank(b));
    const triage = ts.find((t) => t.code === "triage");
    // Withdrawn issues are retracted straight from where they are; anything else past Submitted was triaged first.
    const direct = ts.find((t) => t.to === to && allowedFrom(t, from, type) && t.resolution && t.resolution === resolution);
    if (direct) return [direct];
    type Node = { state: string; ok: boolean; path: Transition[] };
    const start: Node = triage && allowedFrom(triage, from, type) && to !== triage.to && from !== triage.to ? { state: triage.to, ok: ok0, path: [triage] } : { state: from, ok: ok0, path: [] };
    if (start.state === to && start.ok) return start.path;
    const seen = new Set([`${start.state}|${start.ok}`]);
    let frontier = [start];
    while (frontier.length) {
      const next: Node[] = [];
      for (const n of frontier) {
        for (const t of ts) {
          if (!allowedFrom(t, n.state, type) || !fits(t, this.form(t), resolution)) continue;
          const ok = sets(t) || (n.ok && !(t.clears?.includes("resolution") || (t.resolution && t.resolution !== resolution)));
          const k = `${t.to}|${ok}`;
          if (seen.has(k)) continue;
          const p = [...n.path, t];
          if (t.to === to && ok) return p;
          seen.add(k);
          next.push({ state: t.to, ok, path: p });
        }
      }
      frontier = next;
    }
    return undefined;
  }
  /** The transition for one move in Jira's history (from -> to with this resolution), if the workflow has it. */
  move(from: string, to: string, before: string | undefined, after: string | undefined, changed: boolean, type?: string): Transition | undefined {
    return this.tracker.transitions.filter((t) => t.from.length && t.to === to && allowedFrom(t, from, type) && (from !== to || changed) && fitsChange(t, this.form(t), before, after))
      .sort((a, b) => rank(a) - rank(b))[0];
  }
  /** The Create for an issue that started in this state (PSS: a work group's review starts in Review), else the default. */
  createFor(state: string,type?: string) { return createTransitions(this.tracker,type).find(t => t.to === state) ?? this.create(type); }
}

/** The answers a form takes to leave the issue as `s` says (fields, resolution, summary…), by linkId; sections nested. */
export function answersFor(q: Questionnaire, s: Snapshot, f: Pick<Facts, "summary" | "description" | "type" | "priority" | "duplicateOf">, note?: string): PrefillValues {
  const vote = parseVote(s.fields.resolutionvote?.[0]);
  const valueOf = (item: QItem): any => {
    if (item.readOnly && !item.definition) return undefined;
    if (item.linkId === "note") return note;
    if (item.linkId === "votetext") { const raw = s.fields.resolutionvote?.[0]; return raw && (!vote || voteText(vote) !== raw) ? raw : undefined; }
    const def = item.definition ?? "";
    if (def.endsWith("#Task.statusReason")) return s.resolution;
    if (def.endsWith("#Task.description")) return f.summary;
    if (def.endsWith("#Task.note")) return f.description || undefined;
    if (def.endsWith("#Task.code")) return f.type;
    if (def.endsWith("#Task.priority")) return f.priority;
    if (def.endsWith("#Task.extension:issueLink")) return f.duplicateOf ? { valueReference: { display: f.duplicateOf } } : undefined;
    const key = /\/field\/([a-z0-9]+)$/.exec(def)?.[1];
    if (!key) return undefined;
    const vs = s.fields[key];
    if (!vs?.length) return undefined;
    if (item.type === "integer" || item.type === "decimal") return vs.map(Number);
    // A value that is no web address (Jira kept "N/A" in Related URL) stays out of the form; the import's last edit writes it.
    if (item.type === "url") { const ok = vs.filter((v) => /^[a-z][a-z0-9+.-]*:\S+$/i.test(v)); return ok.length ? (item.repeats ? ok : ok[0]) : undefined; }
    return item.repeats ? vs : vs[0];
  };
  const visit = (items: QItem[] | undefined): PrefillValues => {
    const out: PrefillValues = {};
    for (const i of items || []) {
      if (i.type === "display") continue;
      // A disposition recorded on the issue says nothing about the motion to reopen.
      if (i.linkId === "vote" && !i.item?.some(child => child.definition)) continue;
      if (i.type === "group") { const sub = visit(i.item); if (Object.keys(sub).length) out[i.linkId] = sub; continue; }
      if (i.extension?.some((e: any) => e.url?.endsWith("sdc-questionnaire-calculatedExpression"))) continue;
      const v = valueOf(i);
      if (v !== undefined && v !== null && !(Array.isArray(v) && !v.length)) out[i.linkId] = v as any;
    }
    return out;
  };
  return visit(q.item);
}

/** Which fields any transition sets: the rest reach the issue by an edit. */
const formFields = (pl: Planner) => new Set(pl.template.forms.flatMap((q) => definitionItems(q).map(({ target }) => (target.kind === "field" ? target.key : "")).filter(Boolean)));

/** Plan an issue's history: from nothing (a first import) or from where Stoke has it (a refresh). */
export function planIssue(pl: Planner, f: Facts, opts: {
  from?: Issue; since?: string;
  /** A caller retaining evidence of an out-of-workflow field edit may verify it against the raw source. */
  acceptFieldEdit?: (entry: History, state: string) => boolean;
} = {}): Plan {
  const problems: string[] = [];
  const steps: Step[] = [];
  const tr = pl.tracker;
  const recordId = (code: string, time: string) => `jr-${f.key.toLowerCase()}-${hash(`${code}|${time}`).slice(0, 12)}`;
  const since = opts.since ?? "";
  const create = pl.create(f.type);
  let state = opts.from?.status ?? create.to;
  let snap: Snapshot = opts.from ? { status: opts.from.status, resolution: opts.from.resolution, fields: opts.from.fields } : f.end;
  const lastTime = () => steps.filter((s) => s.kind !== "comment").at(-1)?.time ?? f.created;
  const push = (t: Transition, s: Snapshot, time: string, who: string, extra: Partial<Step>) => {
    const note = extra.synthesised ? SNAPSHOT_NOTE : extra.bridged;
    steps.push({ kind: t.from.length ? "transition" : "create", transition: t.code, answers: answersFor(pl.form(t), s, f, note), time, who, recordId: recordId(t.code, time), ...extra });
  };
  if (f.history) {
    // From Jira's changelog. A state the workflow does not have (an issue moved in from another project
    // with its own statuses) counts as where the workflow starts.
    const known = (code: string) => (tr.states.some((x) => x.code === code) ? code : create.to);
    let hist = f.history.filter((x) => x.time > since);
    // Jira sometimes changed a resolution without a changelog entry: if the history does not end on Jira's
    // resolution, the last move between states sets it (and that is reported).
    const firstRes = f.history.find((h) => h.resolution !== undefined);
    let endRes = opts.from ? opts.from.resolution : firstRes ? firstRes.resolutionBefore ?? undefined : f.end.resolution;
    for (const h of hist) if (h.resolution !== undefined) endRes = h.resolution ?? undefined;
    if (endRes !== f.end.resolution) {
      const k = hist.map((h) => Boolean(h.status && h.status[0] !== h.status[1])).lastIndexOf(true);
      if (k >= 0) {
        hist = hist.map((h, i) => (i === k ? { ...h, resolution: f.end.resolution ?? null } : h));
        problems.push("resolution set in Jira without a changelog entry");
      }
    }
    if (!opts.from) {
      // The fields as they were at creation: each field's value before its first change (else as it is now).
      const start: Snapshot = { status: f.end.status, resolution: f.end.resolution, fields: structuredClone(f.end.fields) };
      const firstStatus = f.history.find((h) => h.status)?.status?.[0];
      if (firstStatus) start.status = firstStatus;
      const firstRes = f.history.find((h) => h.resolution !== undefined);
      if (firstRes) start.resolution = firstRes.resolutionBefore ?? undefined;
      const seen = new Set<string>();
      for (const h of f.history) for (const [k, v] of Object.entries(h.before ?? {})) {
        if (seen.has(k)) continue;
        seen.add(k);
        if (v == null) delete start.fields[k]; else start.fields[k] = v;
      }
      for (const k of ["votemover", "voteseconder", "votefor", "voteagainst", "voteabstain"]) delete start.fields[k];
      Object.assign(start.fields, voteFields(start.fields.resolutionvote?.[0]));
      if (!tr.states.some((x) => x.code === start.status)) problems.push(`created in ${start.status}, which ${tr.workflowName} does not have`);
      start.status = known(start.status);
      const c = pl.createFor(start.status,f.type);
      push(c, start, f.created, f.reporter, {});
      state = c.to;
      if (start.status !== state) {
        // Created in Jira already past the start (issues moved from GForge in 2017-18): the allowed path there, marked.
        const path = pl.path(state, start.status, start.resolution, undefined, f.type);
        problems.push(`created in ${stateOf(tr, start.status)?.name ?? start.status}`);
        for (const [k, t2] of (path ?? []).entries()) push(t2, start, new Date(Date.parse(f.created) + (k + 1)).toISOString(), f.reporter, { bridged: `Jira created this issue in ${stateOf(tr, start.status)?.name ?? start.status}; the steps there are the workflow's.` });
        if (path) state = start.status;
      }
      snap = start;
    }
    for (const [index,h] of hist.entries()) {
      const fields = { ...snap.fields };
      for (const [k, v] of Object.entries(h.fields)) { if (v == null) delete fields[k]; else fields[k] = v; }
      if (h.fields.resolutionvote !== undefined) { for (const k of ["votemover", "voteseconder", "votefor", "voteagainst", "voteabstain"]) delete fields[k]; Object.assign(fields, voteFields(fields.resolutionvote?.[0])); }
      const target = h.status ? known(h.status[1]) : state;
      if (h.status && target !== h.status[1]) problems.push(`moved to ${h.status[1]}, which ${tr.workflowName} does not have`);
      const next: Snapshot = { status: target, resolution: h.resolution === undefined ? snap.resolution : h.resolution ?? undefined, fields };
      // A Jira reopen can omit the resolution delta. Only infer a clear
      // if the workflow clears it AND the next recorded edit starts empty.
      if (h.status && state !== target && h.resolution === undefined && snap.resolution &&
          tr.transitions.some(t => t.to === target && allowedFrom(t,state,f.type) && t.clears?.includes("resolution")) &&
          hist.slice(index+1).find(row => row.resolution !== undefined)?.resolutionBefore === null) {
        next.resolution = undefined;
        problems.push("reopen cleared resolution as evidenced by the next Jira resolution edit");
      }
      const resChanged = next.resolution !== snap.resolution;
      // Field edits alone do not prove which same-state ballot action ran.
      const lockedChanged = f.project!=="BALDEF" && f.project!=="BALLOT" && tr.locked.some((k) => JSON.stringify(fields[k] ?? []) !== JSON.stringify(snap.fields[k] ?? []));
      if(f.project==="BALLOT" && next.status===state){
        // A resolution copied from feedback is not the "Not Related" action.
        // Likewise a vote value by itself cannot distinguish linking from voting.
        snap=next;
        continue;
      }
      if (next.status !== state || resChanged || lockedChanged) {
        const t = pl.move(state, next.status, snap.resolution, next.resolution, resChanged || lockedChanged, f.type);
        if (t) push(t, next, h.time, h.who, {});
        else if (next.status === state && !resChanged) {
          // Fields the workflow sets only in its steps, edited in Jira without one (a resolution description
          // reworded after the vote): no step here; the import's last edit brings the issue to Jira's values.
          if (!opts.acceptFieldEdit?.(h, state))
            problems.push(`edited outside a step in ${stateOf(tr, state)?.name ?? state}`);
        } else {
          const path = pl.path(state, next.status, next.resolution, snap.resolution, f.type);
          const label = `${stateOf(tr, state)?.name ?? state} -> ${stateOf(tr, next.status)?.name ?? next.status}${next.resolution ? ` (${next.resolution})` : ""}`;
          problems.push(`not in the workflow: ${label}`);
          if (!path || (!path.length && resChanged)) { problems.push(`no allowed path: ${label}`); snap = next; continue; }
          for (const t2 of path) push(t2, next, h.time, h.who, { bridged: `Bridging Jira's move ${label}, which this workflow does not have as one step.` });
        }
        state = next.status;
      }
      snap = next;
    }
  } else {
    // No change history: Create with today's values, then the shortest allowed path, at plausible times.
    if (!opts.from) { push(create, f.end, f.created, f.reporter, { synthesised: true }); state = create.to; }
    const path = pl.path(state, f.end.status, f.end.resolution, opts.from?.resolution, f.type);
    // An open issue with a disposition proposed but not voted (Triaged with a resolution): the workflow's step that stays put and sets it (Propose disposition).
    if (path && f.end.resolution && !path.some((t) => t.resolution || resolutionChoices(pl.form(t)))) {
      const stay = pl.tracker.transitions.filter((t) => t.from.length && t.to === f.end.status && allowedFrom(t, f.end.status,f.type) && resolutionChoices(pl.form(t)) && fits(t, pl.form(t), f.end.resolution)).sort((a, b) => rank(a) - rank(b))[0];
      if (stay) path.push(stay); else problems.push(`no step sets resolution ${f.end.resolution} in ${stateOf(tr, f.end.status)?.name ?? f.end.status}`);
    }
    if (!path) problems.push(`no allowed path ${stateOf(tr, state)?.name ?? state} -> ${stateOf(tr, f.end.status)?.name ?? f.end.status}${f.end.resolution ? ` (${f.end.resolution})` : ""}`);
    else {
      const times = timesFor(pl, path, f, lastTime());
      path.forEach((t, k) => push(t, f.end, times[k], f.assignee ?? f.reporter, { synthesised: true }));
    }
    snap = f.end;
  }
  // Then whatever no transition set: labels, links, assignee, priority, and fields Jira set outside its
  // workflow's steps. Made only when the issue still differs (needsEdit), at Jira's last update.
  const wantLinks: IssueLink[] = f.links.map((l) => ({ type: l.type, target: taskIdOf(l.key) }));
  steps.push({ kind: "edit", time: f.updated > lastTime() ? f.updated : new Date(Date.parse(lastTime()) + 1000).toISOString(), who: f.assignee ?? f.reporter, edit: { labels: f.labels, links: wantLinks, assignee: f.assignee, priority: f.priority, fields: f.end.fields } });
  for (const c of f.comments) if (c.time > since) steps.push({ kind: "comment", time: c.time < f.created ? f.created : c.time, who: c.who ?? f.reporter, comment: c });
  // The workflow's steps keep their order (a step timed at or before the one before it goes a millisecond
  // after it); comments go in among them by time; Create first whatever a comment's time says.
  let last = "";
  for (const st of steps) {
    if (st.kind === "comment") continue;
    if (last && st.time <= last) st.time = new Date(Date.parse(last) + 1).toISOString();
    last = st.time;
  }
  const order = (s: Step) => (s.kind === "create" ? 0 : 1);
  steps.sort((a, b) => order(a) - order(b) || a.time.localeCompare(b.time));
  return { facts: f, steps, problems };
}

/** Plausible times for synthesised steps: anchored (vote date for the resolving step, resolved_at for entering done, updated last), the rest spread between, strictly increasing. */
function timesFor(pl: Planner, path: Transition[], f: Facts, after: string): string[] {
  if (!path.length) return [];
  const anchor: (number | undefined)[] = path.map(() => undefined);
  const ms = (t?: string) => (t ? Date.parse(t) : undefined);
  const lo = Date.parse(after), hi = Math.max(lo + path.length * 1000, Date.parse(f.updated));
  const vote = f.end.fields.votedate?.[0];
  path.forEach((t, k) => {
    if (vote && pl.form(t) && definitionItems(pl.form(t)).some(({ target }) => target.kind === "field" && target.key === "votedate")) anchor[k] = ms(`${vote}T12:00:00Z`);
    if (stateOf(pl.tracker, t.to)?.category === "done" && f.resolved && !(k < path.length - 1 && stateOf(pl.tracker, path[k + 1].to)?.category === "done")) anchor[k] = ms(f.resolved);
  });
  if (anchor[path.length - 1] == null) anchor[path.length - 1] = stateOf(pl.tracker, path.at(-1)!.to)?.category === "done" && f.resolved ? ms(f.resolved) : hi;
  const out: number[] = [];
  for (let k = 0; k < path.length; k++) {
    let t = anchor[k];
    if (t == null) {
      const j = anchor.findIndex((a, i) => i > k && a != null);
      const prev = k ? out[k - 1] : lo;
      t = prev + ((anchor[j]! - prev) / (j - k + 1));
    }
    t = Math.min(Math.max(t, (k ? out[k - 1] : lo) + 1000), hi + k * 1000);
    out.push(t);
  }
  return out.map((t) => new Date(Math.round(t / 1000) * 1000).toISOString());
}

// ---------- simulation: what the proxy writes, without the proxy (bulk mode) ----------
const AUTO_VERSION = "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path";
export function provenanceOf(targets: string[], time: string, who: string, a: { transition?: { coding: any; text: string; also: string }; activity?: "CREATE" | "UPDATE" }) {
  return {
    resourceType: "Provenance",
    meta: { extension: [{ url: AUTO_VERSION, valueString: "target" }] },
    target: targets.map((reference) => ({ reference })),
    recorded: time,
    activity: a.transition ? { coding: [a.transition.coding], text: a.transition.text }
      : { coding: [{ system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation", code: a.activity, display: a.activity === "CREATE" ? "create" : "revise" }] },
    ...(a.transition ? { reason: [{ text: a.transition.text }], entity: [{ role: "source", what: { reference: a.transition.also, display: "the transition's form, as answered" } }] } : {}),
    agent: [{
      extension: [authMethodExtension("import")],
      type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/provenance-participant-type", code: "author", display: "Author" }] },
      who: { reference: `Practitioner/${who}` },
    }],
  };
}
/** The Task rule's stamps on an issue write (server.ts RULES.Task, buildTransaction): label/link sets, modified-by, the importer's time, no via, narrative. */
export function stampTask(r: any, who: string, time: string, creating: boolean) {
  const seen = new Set<string>();
  const keyOf = (e: any) => e.url === EXT.label ? `l|${e.valueCoding?.code}`
    : e.url === EXT.link ? `k|${e.extension?.find((x: any) => x.url === "type")?.valueCode}|${e.extension?.find((x: any) => x.url === "target")?.valueReference?.reference}` : undefined;
  r.extension = (r.extension || []).filter((e: any) => {
    const k = e.url !== EXT.modifiedBy && keyOf(e);
    if (!k) return e.url !== EXT.modifiedBy;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  r.extension.push({ url: EXT.modifiedBy, valueReference: { reference: `Practitioner/${who}` } });
  r.lastModified = time;
  if (creating) r.authoredOn = r.executionPeriod.start = time;
  setVia(r, undefined);
  stampNarrative(r);
  return r;
}

export interface Simulated { task: any; resources: any[]; problems: string[]; result?: Issue }
export interface SimContext { spaceId: string; trackerId: string; names: (id: string) => string; issueIdOf: (key: string) => string | undefined }
/** Who writes an edit that only marks the import done (no field changed): the import's own account. */
export const IMPORTER = { id: "jira-import", name: "HL7 Jira import" };

/** The response a step sends, as the replay sends it. */
export function responseOf(pl: Planner, step: Step): QuestionnaireResponse {
  const t = pl.tracker.transitions.find((x) => x.code === step.transition)!;
  return responseFrom(pl.form(t), step.answers ?? {});
}
/** The Task a Create step sends as `issue` (what its form does not fill). */
export function draftTaskOf(f: Facts, _ctx: unknown, today: string): any {
  return {
    resourceType: "Task", status: "draft", intent: "order", priority: f.priority,
    ...(f.submissionKey?{partOf:[{reference:"Task/"+taskIdOf(f.submissionKey)}]}:{}),
    identifier: [{ system: "https://stoke.exe.xyz/fhir/sid/source-url", value: f.source }],
    // Stamped as still replaying until its last step (the edit) stamps it done: a run that stops halfway imports it again.
    extension: [stampExt(f, today, `${MIRROR_VERSION} (replaying)`)],
  };
}
/** The import stamp: Jira's updated time and the mirror version (what a refresh compares). */
export const stampExt = (f: Facts, today: string, note = MIRROR_VERSION) => importSourceExt({ url: f.source, title: f.key, lastEdited: f.updated, imported: today, note });
const stampOf = (task: any) => {
  const e = (task?.extension || []).find((x: any) => x.url === stampExt({ source: "", key: "", updated: "" } as any, "").url);
  const v = (u: string) => e?.extension?.find((x: any) => x.url === u);
  return { lastEdited: v("last-edited")?.valueDateTime, note: v("note")?.valueString };
};
/** Is the issue stamped as fully imported at Jira's current version? */
export const stampDone = (task: any, f: Facts) => { const s = stampOf(task); return s.note === MIRROR_VERSION && s.lastEdited === f.updated; };
/** Add the v4 fields to a synchronized v3 Task without replacing any of
 * its workflow records, links, authorship or historical timestamps. */
export function backfillMeetingFields(task: any, f: Facts, today: string) {
  const stamp = stampOf(task);
  if (stamp.note !== "mirror-jira v3" || stamp.lastEdited !== f.updated || task.id !== f.taskId || !task.meta?.versionId)
    throw Error("Expected a versioned v3 Task from the matching Jira revision");
  const next = withFinalStamp(task, f, today);
  const current = taskToIssue(task);
  for (const key of ["scheduling", "requestinperson"]) {
    if (current.fields[key]?.length) throw Error("Existing meeting fields on " + task.id + " need review");
    for (const value of f.end.fields[key] ?? []) next.extension.push(fieldExtension({ key, type: "choice" }, value));
  }
  stampNarrative(next);
  return next;
}
/** The Task with its import stamp marked done (the last step writes it). */
export function withFinalStamp(task: any, f: Facts, today: string) {
  const x = structuredClone(task);
  const ext = stampExt(f, today);
  const old = (x.extension || []).find((e: any) => e.url === ext.url);
  const imported = old?.extension?.find((p: any) => p.url === "imported")?.valueDate;
  if (imported) ext.extension = ext.extension.map((p: any) => (p.url === "imported" ? { ...p, valueDate: imported } : p));
  x.extension = [...(x.extension || []).filter((e: any) => e.url !== ext.url), ext];
  return x;
}

/**
 * Run a plan through the engine as the proxy would (bulk mode). `from`: the Task as Stoke has it (a
 * refresh). Returns the final Task and every record, comment and Provenance.
 */
export function simulate(pl: Planner, plan: Plan, ctx: SimContext, today: string, from?: any): Simulated {
  const tr = pl.tracker, f = plan.facts;
  const out: any[] = [];
  const problems = [...plan.problems];
  let task: any = from ? structuredClone(from) : undefined;
  for (const step of plan.steps) {
    if (step.kind === "comment") {
      const c = step.comment!;
      const comm = { resourceType: "Communication", id: c.id, status: "completed", partOf: [{ reference: `Task/${f.taskId}` }], sender: { reference: `Practitioner/${step.who}` }, sent: step.time, payload: [{ contentString: c.body }] };
      out.push(comm, provenanceOf([`Communication/${c.id}`], step.time, step.who, { activity: "CREATE" }));
      continue;
    }
    if (!task && step.kind !== "create") { problems.push(`${step.kind} before the issue exists`); break; }
    if (step.kind === "edit") {
      const i = taskToIssue(task);
      const e = { ...step.edit!, links: step.edit!.links.filter((l) => ctx.issueIdOf(l.target.replace(/^jira-/, "").toUpperCase())) };
      const ballotResolution = f.project==="BALLOT" && i.resolution!==f.end.resolution;
      const changes = ballotResolution || needsEdit(i, e);
      if (!changes && stampDone(task, f)) continue;
      const who = changes ? step.who : IMPORTER.id;
      const next = issueToTask({ ...i, ...editedIssue(i, e), ...(ballotResolution?{resolution:f.end.resolution}:{}), raw: withFinalStamp(task, f, today) }, tr);
      task = stampTask(next, who, step.time, false);
      out.push(provenanceOf([`Task/${f.taskId}`], step.time, who, { activity: "UPDATE" }));
      continue;
    }
    const t = tr.transitions.find((x) => x.code === step.transition)!;
    const q = pl.form(t);
    const qr = responseOf(pl, step);
    // As the proxy's resolveRefs: an issue key typed for a link becomes the reference.
    for (const it of qr.item || []) for (const a of it.answer || []) {
      if (a.valueReference && !a.valueReference.reference && a.valueReference.display) {
        const id = ctx.issueIdOf(a.valueReference.display.toUpperCase());
        if (!id) { problems.push(`${t.name}: no issue ${a.valueReference.display}`); }
        else a.valueReference = { reference: `Task/${id}`, display: a.valueReference.display.toUpperCase() };
      }
    }
    let r: TransitionResult;
    let draftTask: any;
    const fromStatus = step.kind === "transition" ? taskToIssue(task).status : undefined;
    if (step.kind === "create") {
      draftTask = draftTaskOf(f, ctx, today);
      const draft = taskToIssue({ ...draftTask, identifier: [] });
      const base: Partial<Issue> = { parent: draft.parent, links: draft.links, labels: draft.labels, assignee: draft.assignee, due: draft.due, points: draft.points, raw: draftTask, source: taskToIssue(draftTask).source, priority: draft.priority, space: ctx.spaceId, created: step.time, updated: step.time, reporter: step.who };
      const draftAsTask = issueToTask({ id: "", key: "", tracker: tr.id, summary: "", description: "", type: tr.types[0]?.code ?? "", status: t.to, done: false, priority: "urgent", labels: [], fields: {}, links: [], ...base } as Issue, tr);
      r = applyTransition({ tracker: tr, transition: t, q, qr, draft: base, ctx: { issue: draftAsTask, user: { resourceType: "Practitioner" } }, who: step.who, now: step.time, waiveRequired: true });
      if (r.errors.length) { problems.push(`${t.name}: ${r.errors.map((e) => e.message).join("; ")}`); break; }
    } else {
      const issue = taskToIssue(task);
      r = applyTransition({ tracker: tr, transition: t, q, qr, issue, ctx: { issue: task, user: { resourceType: "Practitioner" } }, who: step.who, now: step.time, waiveRequired: true });
      if (r.errors.length) { problems.push(`${t.name} from ${issue.status}: ${r.errors.map((e) => e.message).join("; ")}`); break; }
    }
    const qrRef = `QuestionnaireResponse/${step.recordId}`;
    const summary = transitionSummary(tr, t, r, ctx.names(step.who));
    const transition = { coding: { system: CS_TRANSITION, code: t.code, display: t.name }, text: summary, also: qrRef };
    let next: any;
    if (step.kind === "create") {
      next = issueToTask({ ...r.issue, id: "", key: f.key, raw: draftTask }, tr);
      next.id = f.taskId;
      next.identifier = [{ system: "https://stoke.exe.xyz/fhir/sid/issue-key", value: f.key }, ...(next.identifier || []).filter((i: any) => !i.system.endsWith("/issue-key"))];
    } else next = issueToTask({ ...r.issue, raw: task }, tr);
    task = stampTask(next, step.who, step.time, step.kind === "create");
    const rec: QuestionnaireResponse = {
      resourceType: "QuestionnaireResponse", id: step.recordId, questionnaire: canonicalOf(q), status: "completed", subject: { reference: `Task/${f.taskId}` },
      authored: step.time, author: { reference: `Practitioner/${step.who}` },
      extension: [{ url: EXT.transitionRecord, extension: [
        { url: "workflow", valueReference: { reference: `Basic/${tr.workflow}` } }, { url: "code", valueCode: t.code },
        ...(fromStatus ? [{ url: "from", valueCode: fromStatus }] : []),
        { url: "to", valueCode: t.to },
      ] }],
      item: normalizedItems(q, r.state, { issue: step.kind === "create" ? undefined : task }),
    };
    out.push(rec, provenanceOf([`Task/${f.taskId}`, qrRef], step.time, step.who, { transition }));
  }
  // A same-state changelog entry has no action ID. Preserve its source
  // and author without inventing a completed transition questionnaire.
  if (task && (f.project==="BALDEF" || f.project==="BALLOT")) {
    for(const h of f.history??[]){
      if(!h.sourceId || !/^\d+$/.test(h.sourceId)) continue;
      if(h.status && h.status[0]!==h.status[1]) continue;
      const labels=Object.keys(h.fields).map(k=>tr.fields.find(f=>f.key===k)?.name??k);
      if(h.resolution!==undefined)labels.push("Resolution");
      if(!h.status && (!labels.length || f.project!=="BALLOT")) continue;
      const text=labels.length?"Jira updated "+labels.join(", "):"Jira recorded an update in "+(stateOf(tr,h.status![0])?.name??h.status![0]);
      if(from && h.time <= (stampOf(from).lastEdited??""))continue;
      const source=provenanceOf(["Task/"+f.taskId],h.time,h.who,{activity:"UPDATE"});
      out.push({...source,id:"jira-same-"+h.sourceId,activity:{...source.activity,text},
        entity:[{role:"source",what:{identifier:{system:JIRA+"/changelog",value:h.sourceId}}}]});
    }
  }
  return { task, resources: out, problems, result: task ? taskToIssue(task) : undefined };
}

/** An edit step applied to an issue: labels, assignee, priority, the fields no form sets, and its links (a Duplicate transition's link kept). */
export function editedIssue(i: Issue, e: NonNullable<Step["edit"]>): Partial<Issue> {
  const keep = i.links.filter((l) => l.type === "duplicates");
  const links = [...keep, ...e.links.filter((l) => !keep.some((x) => x.type === l.type && x.target === l.target))];
  return { labels: e.labels, links, assignee: e.assignee, priority: e.priority, fields: { ...e.fields } };
}
/** Does an edit step change anything? (The replay and the simulation skip it when not.) */
export function needsEdit(i: Issue, e: NonNullable<Step["edit"]>): boolean {
  const n = editedIssue(i, e);
  const norm = (x: any) => JSON.stringify(Object.keys(x).sort().map((k) => [k, x[k]]));
  return JSON.stringify(i.labels) !== JSON.stringify(n.labels) || JSON.stringify(i.links) !== JSON.stringify(n.links) || i.assignee !== n.assignee || i.priority !== n.priority || norm(i.fields) !== norm(n.fields);
}

/** Does Stoke's issue match Jira's current state? The differences, plainly. */
export function endDiff(issue: Issue | undefined, f: Facts): string[] {
  if (!issue) return ["not created"];
  const out: string[] = [];
  if (issue.summary !== f.summary) out.push("summary: source differs");
  if ((issue.description ?? "") !== f.description) out.push("description: source differs");
  if (issue.status !== f.end.status) out.push(`status ${issue.status} != ${f.end.status}`);
  if ((issue.resolution ?? "") !== (f.end.resolution ?? "")) out.push(`resolution ${issue.resolution ?? "-"} != ${f.end.resolution ?? "-"}`);
  const keys = new Set([...Object.keys(issue.fields), ...Object.keys(f.end.fields)]);
  for (const k of keys) {
    const a = (issue.fields[k] ?? []).map(fieldToken).join("|"), b = (f.end.fields[k] ?? []).map(fieldToken).join("|");
    if (a !== b) out.push(`${k}: ${JSON.stringify(issue.fields[k] ?? [])} != ${JSON.stringify(f.end.fields[k] ?? [])}`);
  }
  return out;
}
