// Extend a verified historical import. Preserve prior dependents and identity
// references. Never re-author old content by resolving its display names again.
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { parseResource, serializeResource } from "../engine/wire";
import { checkCommunityIssue } from "../engine/validation/community";
import { issueToTask, taskToIssue } from "../model";
import { jiraTemplates } from "../workflow/jira-projects";
import { endDiff, factsOf, IMPORTER, JIRA, Planner, planIssue, provenanceOf,
  simulate, stampDone, stampTask } from "../workflow/replay";
import { voteChanges } from "./communityVotes";
import { bindNativeVersions } from "./communityIntake";
import { delta, Hold, type PriorPlacement, type SourceRevision } from "./communityRefresh";
import type { Head, Mapping } from "./communityResources";
import { jiraToMarkdown } from "./jira";
import { JiraAccounts } from "./jiraAccounts";
import { suffixFacts } from "./jiraRefresh";
import { CommentCredits, type Credits } from "./sourceCredits";
import { attributionResolver, reviewedJira } from "./reviewedPeople";

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Hold(reason);
}
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

// This importer can represent these changes. A newly changed raw field outside
// this projection must be reviewed before advancing the source watermark.
function snapshot({ doc, raw }: SourceRevision, row: Mapping, duplicate = false) {
  const f = raw.fields;
  const modeled: Record<string, any> = {
    summary: f.summary, description: f.description, status: f.status?.name,
    resolution: f.resolution?.name, resolved_at: f.resolutiondate,
    change_category: f.customfield_10512?.value, change_impact: f.customfield_10511?.value,
    resolution_description: f.customfield_10618, related_artifacts: f.customfield_11300,
    related_pages: f.customfield_11301, work_group: f.customfield_11400, grouping: f.customfield_11402,
  };
  check(doc.project === "FHIR" && doc.url === JIRA + "/browse/" + row.key &&
    doc.updated_at === row.updated && same(doc.work_group ?? [], row.values) &&
    Object.entries(modeled).every(([k,v]) => same(doc[k] ?? null, v ?? null)) &&
    (!f.assignee ? !doc.assignee : f.assignee.key && f.assignee.name &&
      doc.assignee?.username === f.assignee.name && doc.assignee.name === f.assignee.displayName),
    "source-mismatch");
  const omit = (obj: any, keys: string[]) =>
    Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));
  return [
    omit(doc, [...Object.keys(modeled), ...(duplicate ? ["links", "duplicate_of"] : []), "assignee", "comments", "changelog", "status_category",
      "status_category_name", "updated_at"]),
    omit(raw, ["fields", "changelog"]),
    omit(f, [...(duplicate ? ["customfield_14909"] : []), "summary", "description", "status", "resolution", "resolutiondate", "assignee", "comment",
      "updated", "watches", "customfield_10512", "customfield_10511", "customfield_10618",
      "customfield_11300", "customfield_11301", "customfield_11400", "customfield_11402"]),
  ];
}

export function updatePlanner(
  bindings: Parameters<typeof attributionResolver>[0], people: { id: string; name: string }[],
  asOf: string, forms: Map<string, any>,
  links: ReadonlyMap<string, import("./communityLinks").ReviewedLink> = new Map(), credits?: Credits,
) {
  const names = new Map(people.map(p => [p.id, p.name]));
  if (names.size !== people.length || names.get(IMPORTER.id) !== IMPORTER.name ||
      new Date(asOf).toISOString() !== asOf) throw Error("Invalid update context");
  const resolve = attributionResolver(bindings, people.map(p => ({ id: p.id, name: [{ text: p.name }] })), credits);
  const template = jiraTemplates.FHIR;
  check(template.workflow.transitions.every(t => forms.has(t.form)), "missing-form");
  const fhir = new Planner(template, "tracker-fhir", "FHIR", forms);
  const up = new Planner(jiraTemplates.UP, "tracker-up", "UP", forms);

  function prepare(head: Head, mapping: Mapping, a: SourceRevision, b: SourceRevision, placement: PriorPlacement) {
    const { prior, current, historical } = placement;
    const { events, comments } = delta(a, b, mapping);
    check(head.version === 1 && head.scope === "public" && head.key === mapping.subject &&
      same(current, mapping) && prior.subject === current.subject && prior.jiraId === current.jiraId &&
      same(prior.tracker, current.tracker) && historical.jiraId === current.jiraId &&
      historical.key === head.key && same(historical.before,
        { key: head.key, version: 1, scope: head.scope, sha256: hash(head.body) }), "head-changed");
    const link = links.get(head.key);
    const votes = b.doc.project === "UP" ? voteChanges(a, b, prior, current, events) : undefined;
    const planner = votes ? up : fhir;
    if (votes) {
      check(!link, "link-review");
    } else {
      check(b.doc.project === "FHIR", "unsupported-fields");
      check(!events.some(h => h.id !== link?.id && h.items.some(i => i.field === "Link")), "link-review");
      const duplicate = link?.direction === "out";
      check(same(snapshot(a, prior, duplicate), snapshot(b, current, duplicate)), "unsupported-fields");
      check((duplicate || (!b.doc.links?.length && !b.doc.duplicate_of)) && !b.raw.fields.issuelinks?.length,
        "link-review");
    }
    const rawTask = parseResource(head.body);
    check(serializeResource(rawTask) === JSON.stringify(rawTask), "precision-review");
    const before = taskToIssue(rawTask);
    const original = checkCommunityIssue(parseResource(historical.body));
    check(original.tracker === current.tracker.valueReference.reference &&
      original.responsibleUnit === prior.responsibility?.valueReference.reference, "assignment-review");
    const { meta, ...body } = rawTask;
    check(meta.versionId === "1" && Object.keys(meta).every(k => k === "versionId" || k === "lastUpdated") &&
      before.reporter && before.modifiedBy && !before.links.length && before.updated && before.updated < asOf &&
      (!before.done || before.resolved) &&
      same(body, stampTask(issueToTask(before, planner.tracker), before.modifiedBy, before.updated, false)),
      "lossy-roundtrip");

    const accounts = new JiraAccounts();
    accounts.observe(b.raw);
    const reviewed = reviewedJira(resolve, "", accounts);
    const bylines = new CommentCredits();
    const added = new Map<any, string>();
    const bind = (user: any) => {
      const who = reviewed.id(user);
      check(who, "attribution-review");
      added.set(user, who);
    };
    const histories = b.doc.changelog?.histories ?? [];
    for (const h of histories.slice(a.doc.changelog?.histories?.length ?? 0)) if (h.id !== link?.id) bind(h.author);
    for (const c of (b.doc.comments ?? []).slice(a.doc.comments?.length ?? 0)) bind(c.author);
    const ownerChanged = !same(a.raw.fields.assignee, b.raw.fields.assignee);
    if (ownerChanged && b.doc.assignee) bind(b.doc.assignee);

    // Prior actors are used only in the prefix comparison. Every new actor
    // is separately bound by the raw account key verified in delta().
    const project = (doc: any) => factsOf(doc, {
      id: u => added.get(u) ?? (u && u === doc.assignee ? before.assignee : undefined),
      fallback: "", handle: reviewed.handle,
    }, jiraToMarkdown);
    const old = project(a.doc), next = project(b.doc);
    check(before.created === old.created && before.key === old.key && before.type === old.type &&
      before.priority === old.priority && same(before.labels, old.labels) &&
      Boolean(before.assignee) === Boolean(a.doc.assignee) &&
      same(before.fields, old.end.fields) && stampDone(rawTask, old) &&
      !endDiff(before, { ...old, description: a.doc.description === b.doc.description ?
        before.description ?? "" : old.description }).length, "prior-content");
    const facts = suffixFacts(old, next, old.updated);
    facts.history ??= [];
    check(facts.comments.length === comments.length && facts.history.length === events.length, "event-mismatch");
    // Reconcile both Link events separately. The duplicate decision itself
    // still goes through the actor and workflow checks below.
    if (link) {
      check(facts.history.some(h => h.sourceId === link.id && h.time === link.at) &&
        link.at <= asOf && (link.direction !== "out" || facts.duplicateOf === link.peerKey), "link-review");
      facts.history = facts.history.filter(h => h.sourceId !== link.id);
    }
    check(
      facts.updated <= asOf && [...facts.history, ...facts.comments].every(h =>
        h.who && h.time >= facts.created && h.time <= asOf && h.time <= facts.updated.replace(/\.000Z$/, ".999Z")),
      "source-time");
    if (credits?.size) comments.forEach((c, i) => {
      const author = b.doc.comments[i + (a.doc.comments?.length ?? 0)].author;
      bylines.record(facts.comments[i].id, facts.comments[i].who, reviewed.comment(author, c.actorKey));
    });
    const markdown = (s: string) => jiraToMarkdown(s, { user: reviewed.handle });
    for (const [i, c] of facts.comments.entries())
      c.body = markdown(b.doc.comments[i + (a.doc.comments?.length ?? 0)].body) || "(empty)";
    facts.description = a.doc.description === b.doc.description ? before.description ?? "" : markdown(b.doc.description);
    for (const key of ["summary", "description"]) {
      let value = a.doc[key] ?? null;
      for (const event of events) for (const item of event.items) if (item.field === key) {
        check(value === item.fromString, "text-history");
        value = item.toString;
      }
      check(value === (b.doc[key] ?? null), "text-history");
    }
    if (a.doc.resolution_description !== b.doc.resolution_description)
      check(!b.doc.resolution_description?.includes("[~"), "mention-review");
    facts.reporter = before.reporter;
    let code = prior.values[0] ?? null;
    for (const h of events) for (const item of h.items) if (item.field === "Work Group") {
      check(item.from === code, "assignment-history");
      code = item.to;
    }
    check(code === (current.values[0] ?? null), "assignment-history");

    const plan = planIssue(planner, facts, { from: before });
    if (votes) check(plan.steps.every(s => s.kind === "edit" || s.kind === "comment") &&
      facts.history.every((h, i) => h.sourceId === events[i].id && h.time === events[i].at), "vote-history");
    for (const step of plan.steps) {
      check(!step.synthesised && !step.bridged, "workflow-review");
      if (step.kind === "edit") {
        step.who = IMPORTER.id;
        step.time = asOf;
      } else check(step.who && step.time <= asOf, "source-time");
    }
    const sim = simulate(planner, plan, { trackerId: planner.tracker.id, spaceId: before.space!,
      names: id => names.get(id)!, issueIdOf: key => link?.direction === "out" && key === link.peerKey ? link.peer.slice(5) : undefined }, asOf.slice(0, 10), rawTask);
    check(!sim.problems.length && sim.result && stampDone(sim.task, facts), "workflow-review");
    const updated = { ...sim.result, summary: facts.summary, description: facts.description };
    check(!endDiff(updated, facts).length && same(updated.fields, facts.end.fields) &&
      updated.assignee === facts.assignee && updated.reporter === before.reporter &&
      updated.priority === facts.priority && same(updated.labels, facts.labels), "content-mismatch");
    const { workgroup, ...fields } = updated.fields;
    const unit = current.responsibility?.valueReference.reference;
    check(!!workgroup?.length === !!unit, "assignment-review");
    const task = issueToTask({ ...updated, space: "", fields,
      placement: unit ? { responsibleUnit: unit.split("/")[1] } : {} }, planner.tracker);
    stampTask(task, IMPORTER.id, [facts.updated, ...events.map(h => h.at), ...comments.map(c => c.at)].sort().at(-1)!, false);
    const placed = checkCommunityIssue(task);
    check(task.lastModified > before.updated && placed.tracker === original.tracker &&
      placed.responsibleUnit === unit && task.id === rawTask.id && same(task.identifier, rawTask.identifier),
      "placement-mismatch");
    // A text edit, reassignment or grouping change may have no transition form.
    // Keep its actual source author distinct from the importer's final stamp.
    const moves = new Set<string>();
    for (const step of plan.steps) if (step.kind === "transition") {
      check(facts.history.some(h => h.time === step.time && h.who === step.who), "inferred-time");
      moves.add(step.time);
    }
    for (const h of facts.history) if (!moves.has(h.time)) {
      const proof = provenanceOf([head.key], h.time, h.who, { activity: "UPDATE" });
      if (votes) proof.activity.text = votes.get(h.sourceId!);
      sim.resources.push({ ...proof, entity: [{ role: "source",
        what: { identifier: { system: JIRA + "/changelog", value: h.sourceId } } }] });
    }
    if (link) sim.resources.push(link.provenance());
    bylines.apply(sim.resources);
    const resources = JSON.parse(JSON.stringify([task, ...sim.resources]));
    bindNativeVersions(mapping, resources, head.version + 1);
    return { before: historical.before!, resources };
  }

  return (head: Head, mapping: Mapping, a?: SourceRevision, b?: SourceRevision, placement?: PriorPlacement) => {
    const base = { subject: head.key, jiraId: mapping.jiraId, source: b && hash(JSON.stringify(b)) };
    try {
      check(a && b, "source-review");
      check(placement, "assignment-review");
      return { ...base, ...prepare(head, mapping, a, b, placement) };
    } catch (e) {
      if (e instanceof Hold) return { ...base, hold: e.message };
      if (e instanceof Error && /^(Unreviewed |Ambiguous Jira username|Source account changed|Missing or changed Practitioner)/.test(e.message))
        return { ...base, hold: "attribution-review" };
      throw e;
    }
  };
}
