import { account } from "./importIdentity";
import { fieldChangeRecords } from "../workflow/source-field";
import { sourceMoveRecord } from "../workflow/source-move";
import { jiraTemplates } from "../workflow/jira-projects";
import { factsOf, Planner, planIssue, fhirTime, slug } from "../workflow/replay";
import type { JiraEventCoverage } from "./jiraEventCoverage";
import type { jiraEventActors } from "./jiraEventActors";

// Both the offline Community rehearsal and the importer must select the same
// field changes and status moves, including the same raw author checks.
export function supplementalJira(review?: {
  coverage: JiraEventCoverage;
  actors: ReturnType<typeof jiraEventActors>;
}) {
  const { coverage, actors } = review ?? {};
  const fieldChanges = new Map<string, any>();
  const originals = new Map<string, ReturnType<typeof sourceMoveRecord>>();
  const planners = new Map(
    Object.entries(jiraTemplates).map(([key, t]) => [
      key,
      new Planner(t, "tracker-" + key.toLowerCase(), key),
    ]),
  );
  // Only compare the planned state and timestamp. Author and markup conversion
  // are irrelevant to this comparison and must never write a second Task.
  function originalMoves(d: any, planner: Planner) {
    const histories = d.changelog?.histories || [];
    const changes = histories.flatMap((h: any) =>
      (h.items || [])
        .filter((i: any) => i.field === "status" && i.fromString !== i.toString)
        .map((i: any) => ({ h, i })),
    );
    if (!changes.length) return;
    const facts = factsOf(
      d,
      { id: () => undefined, handle: (s) => s, fallback: "jira-unknown" },
      (s) => s || "",
    );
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
      coverage?.record(d.key, h, "move", r.id);
      actors?.attribute("move", r, h.author);
      if (originals.has(r.id)) throw Error("Duplicate source move identifier");
      originals.set(r.id, r);
    }
  }
  function collect(issue: any) {
    const planner = planners.get(issue.project);
    if (!planner) return false;
    originalMoves(issue, planner);
    for (const h of issue.changelog?.histories || []) {
      for (const r of fieldChangeRecords("Task/jira-" + issue.key.toLowerCase(), h, fhirTime(h.created)!)) {
        coverage?.record(issue.key, h, "field", r.id);
        if (actors) actors.attribute("field", r, h.author);
        else r.agent[0].who.display = account.label(r.agent[0].who.display);
        if (fieldChanges.has(r.id)) throw Error("Duplicate Jira field change identifier");
        fieldChanges.set(r.id, r);
      }
    }

    return true;
  }
  function diagnostic() {
    if (!actors || !coverage) throw Error("Missing review data");
    const report = coverage.report();
    const missing = report.accounts.reduce((n, r) => n + r.missing, 0);
    const conflict = report.accounts.reduce((n, r) => n + r.conflict, report.dropped ?? 0);
    const rawEvidence = missing || conflict ? { missing, conflict } : undefined;

    return { summary: { ...actors.report(), rawEvidence }, report };
  }
  return { collect, fieldChanges, originals, diagnostic };
}
