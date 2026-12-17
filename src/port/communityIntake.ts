// Create-only, offline FHIR proposals. Existing issues require a separate
// three-way refresh. No fallback person or inferred move.
import { isDeepStrictEqual as same } from "node:util";
import { createHash } from "node:crypto";
import { checkCommunityIssue } from "../engine/validation/community";
import { parseResource, serializeResource, validateResource } from "../engine/wire";
import { EXT, issueToTask, SYS_ISSUE_KEY, SYS_SOURCE, SYS_TRACKER_KEY } from "../model";
import { jiraTemplates } from "../workflow/jira-projects";
import { endDiff, factsOf, type Facts, IMPORTER, isRestricted, JIRA, Planner, planIssue, provenanceOf, simulate, stampDone, stampTask } from "../workflow/replay";
import { checkedRevision, Hold, type SourceRevision } from "./communityRefresh";
import type { Head, Mapping } from "./communityResources";
import { jiraToMarkdown } from "./jira";
import { JiraAccounts } from "./jiraAccounts";
import { CommentCredits, type Credits } from "./sourceCredits";
import { attributionResolver, reviewedJira } from "./reviewedPeople";

function requireFact(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Hold(reason);
}
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

// The Jira snapshot supplies metadata only. Accept one witnessed add that
// agrees with both snapshots. No filename, URL, placeholder Binary or
// synthetic author comment is published. Anything ambiguous stays held.
function attachmentUnavailable({ doc, raw }: SourceRevision, history: any[]) {
  const files = raw.fields.attachment ?? [], listed = doc.attachments ?? [];
  const adds = history.filter(h => h.items.some((i: any) => i.field === "Attachment"));
  requireFact(Array.isArray(files) && Array.isArray(listed), "attachment-review");
  if (!files.length && !listed.length && !adds.length) return false;
  const file = files[0], event = adds[0], item = event?.items[0];
  requireFact(files.length === 1 && listed.length === 1 && adds.length === 1 &&
    event.items.length === 1 && item.fieldtype === "jira" && item.from === null && item.fromString === null &&
    typeof file?.id === "string" && /^[1-9]\d*$/.test(file.id) && item.to === file.id &&
    typeof file.filename === "string" && file.filename.trim() && file.filename.isWellFormed() && item.toString === file.filename &&
    Number.isSafeInteger(file.size) && file.size >= 0 && file.author?.key === event.author?.key &&
    Date.parse(file.created) >= Date.parse(doc.created_at) && Date.parse(file.created) <= Date.parse(event.created) &&
    !file.visibility && !isRestricted(file) && !event.visibility && !isRestricted(event) &&
    file.self === JIRA + "/rest/api/2/attachment/" + file.id &&
    file.content === JIRA + "/secure/attachment/" + file.id + "/" + encodeURIComponent(file.filename) &&
    same(listed[0], { filename: file.filename, size: file.size, url: file.content, created: file.created }),
    "attachment-review");
  return true;
}

// Jira permits filling a missing classification after resolution. Preserve
// the original form answers. Only a witnessed, final assignment can reach
// the Task via snapshot reconciliation without another workflow action.
function classificationEdit({ doc, raw }: SourceRevision, planner: Planner, facts: Facts) {
  const { fields, changelog: { histories } } = raw;
  const move = histories.at(-2), edit = histories.at(-1);
  const priorEntry = facts.history?.at(-2), entry = facts.history?.at(-1);
  if (doc.project !== "FHIR" || facts.end.status !== "resolved-change-required" ||
      !move || !edit || !priorEntry || !entry?.who || priorEntry.sourceId !== move.id ||
      entry.sourceId !== edit.id || priorEntry.time >= entry.time) return;
  const one = (event: any, field: string) => {
    const items = event.items.filter((i: any) => i.field === field);
    return items.length === 1 ? items[0] : undefined;
  };
  const status = one(edit, "status"), prior = one(move, "status"), resolution = one(move, "resolution");
  const option = one(edit, "Change Impact") ?? one(edit, "Change Category");
  if (!option || !status || !prior || !resolution) return;
  const [key, value, choice] = option.field === "Change Impact"
    ? ["changeimpact", doc.change_impact, fields.customfield_10511]
    : ["changecategory", doc.change_category, fields.customfield_10512];
  const emptyScheduling = (i: any) => i.field === "Scheduling" && i.fieldtype === "custom" &&
    i.from === null && i.fromString === null && i.to === null && i.toString === "" &&
    !fields.customfield_11401?.length && !doc.scheduling?.length;
  if (edit.items.some((i: any) => i !== status && i !== option && !emptyScheduling(i)) ||
      histories.slice(0, -1).some((h: any) => h.items.some((i: any) => i.field === option.field)) ||
      status.fieldtype !== "jira" || prior.fieldtype !== "jira" || resolution.fieldtype !== "jira" ||
      !fields.status.id || !prior.from || prior.from === prior.to || prior.to !== fields.status.id ||
      prior.toString !== doc.status || status.from !== prior.to || status.to !== prior.to ||
      status.fromString !== doc.status || status.toString !== doc.status ||
      !fields.resolution?.id || resolution.to !== fields.resolution.id ||
      resolution.toString !== doc.resolution || fields.resolution.name !== doc.resolution ||
      option.fieldtype !== "custom" || option.from !== null || option.fromString !== null ||
      !choice?.id || option.to !== choice.id || option.toString !== value || choice.value !== value ||
      !planner.tracker.fields.find(f => f.key === key)?.options?.includes(value)) return;
  return { entry, priorEntry, label: option.field as string };
}

export function intakePlanner(
  bindings: Parameters<typeof attributionResolver>[0],
  people: { id: string; name: string }[],
  asOf: string, forms?: Map<string, any>, credits?: Credits,
) {
  const names = new Map(people.map(p => [p.id, p.name]));
  if (names.size !== people.length || names.get(IMPORTER.id) !== IMPORTER.name ||
      new Date(asOf).toISOString() !== asOf) throw Error("Expected unique accounts, importer and ISO import time");
  const resolve = attributionResolver(bindings, people.map(p => ({ id: p.id, name: [{ text: p.name }] })), credits);
  const planners = new Map<string, Planner>();

  function prepare(row: Mapping, source: SourceRevision) {
    const { doc, raw } = source;
    const { fields, history, flat, comments } = checkedRevision(source, row);
    requireFact(["FHIR", "CDA"].includes(doc.project) && doc.url === JIRA + "/browse/" + row.key &&
      doc.updated_at === row.updated && doc.created_at === fields.created &&
      doc.summary === fields.summary && doc.description === fields.description &&
      doc.status === fields.status?.name && doc.issue_type === fields.issuetype?.name &&
      same(doc.work_group ?? [], row.values), "source-mismatch");
    requireFact((row.status === "assigned" && row.responsibility && row.values.length === 1) ||
      (row.status === "unassigned" && !row.responsibility && !row.values.length), "assignment-review");
    const omittedFile = attachmentUnavailable(source, history);
    requireFact(!doc.links?.length && !fields.issuelinks?.length && !doc.duplicate_of &&
      !fields.parent && !fields.subtasks?.length, "link-review");

    const accounts = new JiraAccounts();
    const actor = (user: any, flatUser: any) => {
      requireFact(typeof user?.key === "string" && user.key.trim() && user.name && user.displayName &&
        flatUser?.username === user.name && flatUser.name === user.displayName, "actor-mismatch");
    };
    actor(fields.reporter ?? fields.creator, doc.reporter ?? doc.creator);
    if (fields.assignee || doc.assignee) actor(fields.assignee, doc.assignee);
    history.forEach((h, i) => actor(h.author, flat[i].author));
    comments.forEach((c, i) => actor(c.author, doc.comments[i].author));
    accounts.observe(raw);
    const reviewed = reviewedJira(resolve, "", accounts);
    const bylines = new CommentCredits();
    const facts = (() => {
      try {
        const result = factsOf(doc, reviewed, text => jiraToMarkdown(text, { user: reviewed.handle }));
        if (credits?.size) comments.forEach((c, i) => {
          const { id, who } = result.comments[i];
          bylines.record(id, who, reviewed.comment(doc.comments[i].author, c.author.key));
        });
        return result;
      } catch (error) {
        if (error instanceof Error && /^(Unreviewed |Ambiguous Jira username|Source account changed|Missing or changed Practitioner)/.test(error.message))
          throw new Hold("attribution-review");
        throw error;
      }
    })();
    const upper = facts.updated.replace(/\.000Z$/, ".999Z");
    requireFact(facts.created <= facts.updated && facts.updated <= asOf &&
      [...(facts.history ?? []), ...facts.comments].every(e =>
        e.time >= facts.created && e.time <= upper && e.time <= asOf), "source-time");
    let planner = planners.get(doc.project);
    if (!planner) {
      const template = jiraTemplates[doc.project];
      requireFact(!forms || template.workflow.transitions.every(t => forms.has(t.form)), "missing-form");
      planner = new Planner(template, "tracker-" + doc.project.toLowerCase(), doc.project, forms);
      planners.set(doc.project, planner);
    }
    // A complete zero-length raw changelog proves there were no moves.
    // A missing changelog would instead trigger the legacy synthetic path.
    if (!history.length) {
      requireFact(planner.create(facts.type).to === facts.end.status && !facts.end.resolution, "workflow-review");
      facts.history = [];
    }
    const edit = classificationEdit(source, planner, facts);
    const plan = planIssue(planner, facts, {
      acceptFieldEdit: (entry, state) => entry === edit?.entry && state === facts.end.status,
    });
    requireFact(!plan.problems.length && !plan.steps.some(s => s.synthesised || s.bridged), "workflow-review");
    if (edit) {
      // The bulk planner can adjust coincident times. This exception needs
      // the original, distinct resolution event and no second transition.
      const move = plan.steps.filter(s => s.kind === "transition").at(-1);
      requireFact(move?.transition === "resolve-change" && move.time === edit.priorEntry.time &&
        move.who === edit.priorEntry.who, "workflow-review");
    }
    // The final snapshot reconciliation belongs to the importer. The legacy
    // bulk planner otherwise attributes it to the reporter or assignee and
    // sometimes invents a timestamp a second after the last transition.
    for (const step of plan.steps) if (step.kind === "edit") {
      step.who = IMPORTER.id;
      step.time = asOf;
    }
    const sim = simulate(planner, plan, {
      trackerId: planner.tracker.id, spaceId: "jira-other",
      issueIdOf: () => undefined, names: id => names.get(id)!,
    }, asOf.slice(0, 10));
    const issue = sim.result;
    requireFact(issue && !sim.problems.length && !endDiff(issue, facts).length &&
      stampDone(sim.task, facts) && issue.key === row.key && "Task/" + issue.id === row.subject &&
      issue.summary === facts.summary && issue.description === facts.description &&
      issue.priority === facts.priority && issue.type === facts.type && issue.reporter === facts.reporter &&
      issue.assignee === facts.assignee && same(issue.labels, facts.labels) && issue.created === facts.created &&
      !issue.links.length, "content-mismatch");

    const { workgroup, ...rest } = issue.fields;
    const unit = row.responsibility?.valueReference.reference;
    requireFact(!!workgroup?.length === !!unit, "assignment-review");
    const task = issueToTask({
      ...issue, space: "", fields: rest, placement: unit ? { responsibleUnit: unit.split("/")[1] } : {},
    }, planner.tracker);
    // Keep source recency independent of when the offline build ran.
    let last = facts.updated;
    if (edit) {
      const { time, who, sourceId } = edit.entry;
      if (time > last) last = time;
      const proof = provenanceOf([row.subject], time, who, { activity: "UPDATE" });
      sim.resources.push({ ...proof, activity: { ...proof.activity, text: "Jira updated " + edit.label },
        entity: [{ role: "source", what: { identifier: { system: JIRA + "/changelog", value: sourceId } } }] });
    }
    if (omittedFile) task.extension.push({ url: EXT.sourceAttachmentUnavailable, valueBoolean: true });
    stampTask(task, IMPORTER.id, last, false);
    bylines.apply(sim.resources);
    const resources = JSON.parse(JSON.stringify([task, ...sim.resources])) as any[];
    const placement = checkCommunityIssue(resources[0]);
    requireFact(placement.tracker === row.tracker.valueReference.reference &&
      placement.responsibleUnit === unit && [SYS_ISSUE_KEY, SYS_SOURCE].every(system =>
        same(task.identifier.filter((i:any) => i.system === system).map((i:any) => i.value),
          [system === SYS_ISSUE_KEY ? row.key : doc.url])), "placement-mismatch");
    bindNativeVersions(row, resources, 1);
    return resources;
  }

  return (row: Mapping, source?: SourceRevision, reason?: string) => {
    const base = { subject: row.subject, jiraId: row.jiraId, source: source && hash(source) };
    try {
      requireFact(!reason, reason ?? "route-review");
      requireFact(source, "source-review");
      return { ...base, resources: prepare(row, source) };
    } catch (error) {
      if (!(error instanceof Hold)) throw error;
      return { ...base, hold: error.message };
    }
  };
}

export function bindNativeVersions(row: Mapping, resources: any[], version: number) {
  const ids = new Set<string>();
  for (const [index, r] of resources.entries()) {
    if (r.resourceType === "Provenance") {
      // One Task revision per packet. Every dependent is a create.
      requireFact(same(r.meta, { extension: [{
        url: "http://hapifhir.io/fhir/StructureDefinition/auto-version-references-at-path", valueString: "target",
      }] }), "unexpected-provenance");
      delete r.meta;
      r.id = "jr-" + hash([row.jiraId, row.key, index, r.target, ...(version === 1 ? [] : [version])]).slice(0, 40);
      for (const target of r.target) {
        requireFact(ids.has(target.reference), "missing-owner");
        target.reference += "/_history/" + (target.reference === row.subject ? version : 1);
      }
    }
    validateResource(r);
    const key = r.resourceType + "/" + r.id;
    requireFact(r.id && !ids.has(key), "repeated-resource");
    ids.add(key);
  }
}


// While writes are fenced reserve even numbers held for review. A later
// refresh must never collide with a new issue filed through the workspace.
export function reserveIssueNumbers(head: Head, project: string, highest: number) {
  const tracker = parseResource(head.body);
  const counters = tracker.extension?.filter((x: any) => x.url === EXT.trackerCounter);
  const counter = counters?.[0];
  if (serializeResource(tracker) !== JSON.stringify(tracker) || head.scope !== "public" || head.key !== "Basic/tracker-" + project.toLowerCase() ||
      tracker.resourceType + "/" + tracker.id !== head.key || tracker.modifierExtension ||
      tracker.meta?.security || tracker.meta?.versionId !== String(head.version) ||
      !same(tracker.identifier?.filter((i:any) => i.system === SYS_TRACKER_KEY).map((i:any) => i.value), [project]) ||
      counters?.length !== 1 || !Number.isSafeInteger(counter.valueInteger) || counter.valueInteger < 0 ||
      !Number.isSafeInteger(highest) || highest < 1 || highest >= 2147483647)
    throw Error("Invalid tracker reservation");
  const previous = counter.valueInteger;
  if (previous >= highest) return;
  counter.valueInteger = highest;
  validateResource(tracker);
  return { key: head.key, version: head.version, sha256: createHash("sha256").update(head.body).digest("hex"),
    previous, highest, resource: tracker };
}
