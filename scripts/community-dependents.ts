// bun --no-env-file scripts/community-dependents.ts RUN MANIFEST_SHA256
// Private offline inspection of held *existing* issues only. Produce counts,
// never resources to import. The ordinary mirror's step IDs depend on source
// keys and times. No identity or permission is inferred from a display name.
import { suffixFacts } from "../src/port/jiraRefresh";
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { readFileSync, realpathSync, existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { importSourceOf } from "../src/connectathon/model";
import { SYS_ISSUE_KEY, taskToIssue } from "../src/model";
import { jiraToMarkdown } from "../src/port/jira";
import { sourceKey } from "../src/port/reconciliation";
import { readFieldChange } from "../src/workflow/source-field";
import { readSourceMove } from "../src/workflow/source-move";
import { jiraAccountSystem } from "../src/port/jiraAccounts";
import { supplementalJira } from "../src/port/supplementalJira";
import { reviewRevision } from "../src/port/communityRefresh";
import { jiraTemplates } from "../src/workflow/jira-projects";
import {
  currentMirrorMapping,
  endDiff,
  factsOf,
  FIELD_PROPS,
  fhirTime,
  Planner,
  planIssue,
  simulate,
  taskIdOf,
} from "../src/workflow/replay";
import { ballotLinks, linkProvenance } from "../src/workflow/ballot-links";
import { readRevisions } from "./community-refresh";
import { digest, records } from "./community-resources";

const json = (path: string, pin: string) => {
  assert(pin && digest(path) === pin, "Changed input");
  return JSON.parse(readFileSync(path, "utf8"));
};
const keyOf = (resource: any) => resource.resourceType + "/" + resource.id;
const head = (ref: string) => ref.replace(/\/_history\/\d+$/, "");
const actorKey = (key: string) => sourceKey(jiraAccountSystem, key);

function source(file: string, pin: string, wanted: Parameters<typeof readRevisions>[1]) {
  const path = realpathSync(file);
  const sealed = () =>
    assert(
      digest(path) === pin && !["-wal", "-shm", "-journal"].some((x) => existsSync(path + x)),
      "Unsealed source"
    );
  sealed();
  const db = new Database(path, { readonly: true });
  try {
    return readRevisions(db, wanted);
  } finally {
    db.close();
    sealed();
  }
}

// Pinned public history uses the same files and credential corrections as
// audit-public-history.py. Only parse the resource columns we need.
export function bundleReader(directory: string, pin: string) {
  const manifest = join(directory, "bundles.sha256");
  assert(digest(manifest) === pin);
  const lines = readFileSync(manifest, "utf8").trim().split("\n");
  const fixes = new Map<string, string>();
  return async function scan(
    name: string,
    include: (key: string, body: string) => boolean,
    visit: (r: any) => void
  ) {
    const path = join(directory, name + ".zst");
    const check = () => assert(lines.includes(digest(path) + "  " + name + ".zst"), "Changed export bundle");
    check();
    const proc = Bun.spawn(["zstd", "-dc", "--", path], { stdout: "pipe", stderr: "ignore" });
    const decode = new TextDecoder("utf-8", { fatal: true });
    let pending = "";
    try {
      for await (const bytes of proc.stdout) {
        const rows = (pending + decode.decode(bytes, { stream: true })).split("\n");
        pending = rows.pop()!;
        for (const line of rows) {
          const [key, v, at, raw] = line.split("\x1f");
          const id = key + "@" + v;
          if (name === "credential-fixes") {
            assert(!fixes.has(id));
            fixes.set(id, raw);
            continue;
          }
          const body = fixes.get(id) ?? raw;
          if (!include(key, body)) continue;
          const r = JSON.parse(body);
          assert(
            key === keyOf(r) &&
              r.meta.versionId === v &&
              r.meta.lastUpdated === at &&
              !r.meta.security &&
              !r.securityLabel
          );
          visit(r);
        }
      }
      assert(!pending && !decode.decode() && (await proc.exited) === 0, "Truncated bundle");
    } finally {
      if (proc.exitCode === null) proc.kill();
    }
    check();
  };
}

// endDiff compares fields only after projection. A changed UP voter
// property outside that mapping must remain visible to the reviewer.
export function omittedVotes(before: any, after: any) {
  return (
    after.project === "UP" &&
    [
      "positive_votes",
      "positive_voters",
      "total_votes_cast",
      "vote_casters",
      "osg_voter_family_requirement_met",
      "osg_voter_fhir_requirement_met",
      "osg_voter_requirement_met",
    ].some((key) => !FIELD_PROPS.some(([property]) => property === key) && !same(before[key], after[key]))
  );
}

export function matchDependents(planned: any[], existing: Map<string, any>, previous: Set<string>) {
  const counts = {
    newComments: 0,
    oldComments: 0,
    newRecords: 0,
    oldRecords: 0,
    proofs: 0,
    otherOwner: 0,
    missingPrevious: 0,
    duplicateIds: 0,
  };
  const seen = new Set<string>();
  for (const resource of planned) {
    const type = resource.resourceType;
    if (type === "Provenance") {
      counts.proofs++;
      continue;
    }
    assert(type === "Communication" || type === "QuestionnaireResponse");
    const key = keyOf(resource),
      prior = existing.get(key);
    if (seen.has(key)) counts.duplicateIds++;
    seen.add(key);
    const comment = type === "Communication";
    const owner = (r: any) => (comment ? r.partOf?.[0]?.reference : r.subject?.reference);
    if (!prior && previous.has(key)) counts.missingPrevious++;
    if (prior && (!owner(prior) || owner(prior) !== owner(resource))) counts.otherOwner++;
    if (comment) counts[prior ? "oldComments" : "newComments"]++;
    else counts[prior ? "oldRecords" : "newRecords"]++;
  }
  return counts;
}

export function localEdit(r: any, targets: Map<string, string>) {
  return (
    r.resourceType === "Provenance" &&
    r.target?.some((t: any) => {
      const since = targets.get(head(t.reference ?? ""));
      return since && Date.parse(r.recorded) > Date.parse(since);
    }) &&
    r.agent?.some(
      (a: any) =>
        a.who?.reference?.startsWith("Practitioner/") &&
        !a.extension?.some((e: any) => e.valueCoding?.code === "import")
    )
  );
}

export async function inspectDependents(run: string, pin: string) {
  const input = join(run, "../../inputs"),
    m = json(join(run, "manifest.json"), pin);
  assert(m.options?.reconcile && m.options.recover && !m.options.refresh && m.recovery?.audit);
  const report = json(join(run, "recovery/reconciliation.json"), m.reconciliation.evidence);
  assert(
    report.earlier === m.inputs["recovery/earlier.db"] &&
      report.current === m.inputs["community.db"] &&
      report.combined === m.recovery.combined
  );
  const held = new Map<string, any>();
  for (const row of report.results)
    if (row.hold) {
      assert(!held.has(row.key) && !row.candidate && row.evidence && /^Task\/jira-[a-z]+-\d+$/.test(row.key));
      held.set(row.key, row);
    }
  assert(held.size && held.size === m.reconciliation.reviewed - m.reconciliation.proposed);
  const units = join(input, "units/issues.ndjson");
  assert(digest(units) === m.inputs["units/issues.ndjson"]);
  const mappings = [];
  for (const row of records(units)) if (held.has(row.subject)) mappings.push(row);
  assert(mappings.length === held.size && new Set(mappings.map((x) => x.subject)).size === held.size);
  const issues = join(run, "recovery/issue-heads.ndjson");
  assert(digest(issues) === report.combined);
  const tasks = new Map(),
    keys = new Set<string>();
  for (const row of records(issues))
    if (row.key.startsWith("Task/jira-")) {
      keys.add(row.key);
      if (held.has(row.key)) {
        assert(row.scope === "public" && !tasks.has(row.key));
        tasks.set(row.key, row);
      }
    }
  const earlier = source(join(input, "recovery/earlier.db"), report.earlier, mappings);
  const latest = source(join(input, "community.db"), report.current, mappings);
  const bindings = new Set(json(join(run, "review/bindings.json"), m.bindings).map((r: any) => r.key));
  const scan = bundleReader(join(input, "recovery/bundles"), m.recovery.manifest);
  await scan(
    "credential-fixes",
    () => false,
    () => {}
  );
  const forms = new Map<string, any>();
  await scan(
    "core.public",
    (k) => k.startsWith("Questionnaire/"),
    (r) => {
      if (
        r.status === "active" &&
        (!forms.has(r.url) || parseInt(forms.get(r.url).version) < parseInt(r.version))
      )
        forms.set(r.url, r);
    }
  );

  const targets = new Map<string, string>(),
    previous = new Set<string>(),
    actors = new Set<string>();
  const planned: any[] = [],
    suffix: any[] = [],
    changes: Record<string, number> = { localEdits: 0 },
    supplemental = supplementalJira();
  const newHistory = new Set<string>();
  const count = (key: string, n = 1) => {
    changes[key] = (changes[key] ?? 0) + n;
  };
  const changed = (before: any, after: any, key: string) => !same(before[key], after[key]);
  const addedProofs = new Set<string>();
  for (const mapping of mappings) {
    const key = mapping.subject,
      row = held.get(key),
      h = tasks.get(key),
      task = JSON.parse(h.body);
    const old = earlier.get(key)!,
      next = latest.get(key)!;
    assert(
      old && next && same(reviewRevision(h, mapping, old, next).evidence, row.evidence),
      "Changed source evidence"
    );
    const stamp = importSourceOf(task)!,
      doc = next.doc,
      since = stamp.lastEdited!;
    assert(
      keyOf(task) === key &&
        task.identifier.some((x: any) => x.system === SYS_ISSUE_KEY && x.value === doc.key)
    );
    assert(
      currentMirrorMapping(stamp.note, doc) &&
        since === fhirTime(old.doc.updated_at) &&
        since < fhirTime(doc.updated_at)!,
      "Not an incremental refresh"
    );
    targets.set(key, since);
    const before = taskToIssue(task);
    // Placeholder references are local to this dry simulation. Keep existing
    // assignee identity when the source is unchanged. No names are resolved.
    const people = {
      fallback: "jira-unknown",
      handle: () => "unresolved",
      id: (u: any) =>
        !u?.username
          ? undefined
          : (u.username === old.doc.assignee?.username && before.assignee) || "unresolved",
    };
    const facts = factsOf(doc, people, jiraToMarkdown),
      prior = factsOf(old.doc, people, jiraToMarkdown);
    const exists = (value: string) => keys.has("Task/" + taskIdOf(value));
    if (facts.duplicateOf && !exists(facts.duplicateOf)) {
      count("droppedDuplicate");
      facts.duplicateOf = undefined;
    }
    count("droppedLinks", facts.links.filter((x) => !exists(x.key)).length);
    const template = jiraTemplates[doc.project];
    assert(
      template.workflow.transitions.every((t) => forms.has(t.form)),
      "Missing form"
    );
    const planner = new Planner(template, "tracker-" + doc.project.toLowerCase(), doc.project, forms);
    const plan = planIssue(planner, facts, { from: before, since });
    const runPlan = (steps: typeof plan) =>
      simulate(
        planner,
        steps,
        {
          spaceId: before.space!,
          trackerId: planner.tracker.id,
          names: (id) => id,
          issueIdOf: (k) => (exists(k) ? taskIdOf(k) : undefined),
        },
        stamp.imported!,
        task
      );
    const sim = runPlan(plan);
    const delta = runPlan(planIssue(planner, suffixFacts(prior, facts, since), { from: before }));
    count("prefixPlanProblems", delta.problems.length);
    count("prefixTaskDifferences", Number(!same(sim.task, delta.task)));
    count(
      "prefixFormDifferences",
      Number(
        !same(
          sim.resources.filter((r) => r.resourceType === "QuestionnaireResponse"),
          delta.resources.filter((r) => r.resourceType === "QuestionnaireResponse")
        )
      )
    );
    suffix.push(...delta.resources);
    count("problems", sim.problems.length);
    count("endDiff", endDiff(sim.result, facts).length);
    for (const step of plan.steps) {
      if (step.kind === "transition") count("transition-" + step.transition);
      if (step.synthesised || step.bridged) count("inferred");
    }
    assert(sim.task && sim.result);
    for (const prop of [
      "status",
      "resolution",
      "work_group",
      "assignee",
      "summary",
      "description",
      "links",
      "comments",
    ])
      if (changed(old.doc, doc, prop)) count("source-" + prop);
    for (const prop of ["summary", "description"] as const)
      if (changed(old.doc, doc, prop) && sim.result[prop] !== facts[prop]) count("omitted-" + prop);
    if (changed(old.doc, doc, "work_group") && sim.result.space === before.space) count("oldSpace");
    if (omittedVotes(old.doc, doc)) count("tasksWithUnmappedVoteChanges");
    const events = [...row.evidence.comments, ...row.evidence.events];
    if (events.some((e) => !bindings.has(actorKey(e.actorKey)))) count("tasksWithUnboundActors");
    for (const event of row.evidence.events) newHistory.add(event.id);
    for (const kind of ["comments", "events"]) {
      count(kind, row.evidence[kind].length);
      for (const item of row.evidence[kind]) actors.add(item.actorKey);
    }
    count("priorHistoryAfterStamp", prior.history?.filter((x) => x.time > since).length ?? 0);
    count("priorCommentsAfterStamp", prior.comments.filter((x) => x.time > since).length);
    if (prior.comments.some((x) => x.time > since)) count("parentsWithRepeatedComments");
    for (const c of prior.comments) previous.add("Communication/" + c.id);
    planned.push(...sim.resources);
    const additions = {
      ...doc,
      changelog: { histories: doc.changelog.histories.slice(old.doc.changelog?.histories?.length ?? 0) },
    };
    supplemental.collect(doc);
    for (const link of ballotLinks(additions, new Set()))
      addedProofs.add("Provenance/" + linkProvenance(link).id);
  }
  count("actors", actors.size);
  count("actorsWithBinding", [...actors].filter((id) => bindings.has(actorKey(id))).length);
  count("ballotLinks", addedProofs.size);
  const childIds = new Set(planned.filter((r) => r.id).map(keyOf));
  const children = new Map<string, any>();
  const pattern = (set: Set<string>) =>
    new RegExp(
      "(?:^|[^A-Za-z0-9.-])(?:" +
        [...set].map((key) => key.replaceAll(".", "\\.")).join("|") +
        ")(?:$|[^A-Za-z0-9.-])"
    );
  const owners = pattern(new Set(held.keys()));
  for (const part of ["actions", "hfix"])
    await scan(
      part,
      (k, b) => childIds.has(k) || owners.test(b),
      (r) => {
        const ref = r.subject?.reference ?? r.partOf?.[0]?.reference;
        if (!held.has(ref) && !childIds.has(keyOf(r))) return;
        assert(!children.has(keyOf(r)));
        children.set(keyOf(r), r);
        count("retained-" + r.resourceType);
      }
    );
  const proofIds = new Set<string>(
    [...supplemental.fieldChanges.keys(), ...supplemental.originals.keys()].map((id) => "Provenance/" + id)
  );
  const watched = pattern(new Set([...held.keys(), ...children.keys()]));
  for (const part of ["provenance", "provenance-extra"])
    await scan(
      part,
      (k, b) => proofIds.has(k) || addedProofs.has(k) || watched.test(b),
      (r) => {
        if (localEdit(r, targets)) count("localEdits");
        if (
          r.target?.some(
            (t: any) => held.has(head(t.reference ?? "")) || children.has(head(t.reference ?? ""))
          )
        )
          count("retained-Provenance");
        const field = supplemental.fieldChanges.get(r.id),
          move = supplemental.originals.get(r.id);
        if (field) {
          const expected = readFieldChange(field);
          if (newHistory.has(expected?.history)) count("newFieldEvidenceAlreadyPresent");
          count("fieldConflicts", Number(!expected || !same(expected, readFieldChange(r))));
        }
        if (move) count("moveConflicts", Number(!same(readSourceMove(move), readSourceMove(r))));
        proofIds.delete(keyOf(r));
        addedProofs.delete(keyOf(r));
      }
    );
  return {
    held: held.size,
    changes,
    dependentWrites: matchDependents(planned, children, previous),
    verifiedPrefixControl: matchDependents(suffix, children, previous),
    supplemental: {
      fields: supplemental.fieldChanges.size,
      moves: supplemental.originals.size,
      missingFields: [...supplemental.fieldChanges.keys()].filter((id) => proofIds.has("Provenance/" + id))
        .length,
      missingMoves: [...supplemental.originals.keys()].filter((id) => proofIds.has("Provenance/" + id))
        .length,
      missingBallotLinks: addedProofs.size,
    },
  };
}

if (import.meta.main) {
  const [, , run, pin, ...extra] = process.argv;
  try {
    assert(run && pin && !extra.length);
    console.log(JSON.stringify(await inspectDependents(run, pin)));
  } catch {
    console.error(
      "Dependent review failed. Check frozen inputs, restored build, source revisions and bundle integrity."
    );
    process.exitCode = 1;
  }
}
