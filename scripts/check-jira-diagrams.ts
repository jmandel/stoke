// Compare either the in-memory replay or the persisted local Tasks with a private snapshot.
// Report aggregate counts only. No source titles, comments or voter names.
import { Database } from "bun:sqlite";
import { jiraSelection } from "../src/port/jiraExport";
import { jiraTemplates } from "../src/workflow/jira-projects";
import {
  Planner,
  taskIdOf,
  planIssue,
  simulate,
  factsOf,
  endDiff,
} from "../src/workflow/replay";
import { taskToIssue } from "../src/model";
import type { Issue } from "../src/model";
import { scanPages } from "../src/scan";
const [path, ...projects] = process.argv.slice(2);
if (
  !path ||
  !projects.length ||
  projects.some((p) => !Object.hasOwn(jiraTemplates, p))
)
  throw Error("Supply the collection path and known project keys");
const local = process.env.STOKE_CHECK_FHIR;
if (
  local &&
  !["127.0.0.1", "localhost", "[::1]"].includes(new URL(local).hostname)
)
  throw Error("Use a local FHIR server");
const db = new Database(path, { readonly: true });
const selection = jiraSelection();
const include = new Set(projects);
if (include.has("BALLOT")) include.add("BALDEF");
selection.include(db, include);
console.log("Ballot code matches", selection.connectBallots());
db.close();
for (const p of projects) {
  const trackerId = "tracker-" + p.toLowerCase();
  const planner = new Planner(jiraTemplates[p], trackerId, p);
  let n = 0,
    mismatch = 0,
    observations = 0,
    badParent = 0,
    badDefinition = 0;
  const expected = new Set<string>();
  for (const doc of selection.byKey.values())
    if (doc.project === p) expected.add(doc.key);
  const count = expected.size;
  function compare(key: string, persisted?: Issue) {
    if (!expected.delete(key)) throw Error("Unexpected or duplicate issue");
    const doc = selection.byKey.get(key);
    const facts = factsOf(
      doc,
      { id: () => undefined, handle: () => "", fallback: "unknown" },
      (s) => s ?? ""
    );
    let issue = persisted;
    if (!issue) {
      const plan = planIssue(planner, facts);
      const sim = simulate(
        planner,
        plan,
        { trackerId, spaceId: "space", names: () => "", issueIdOf: taskIdOf },
        new Date().toISOString()
      );
      issue = sim.result;
      observations += sim.problems.length;
    }
    n++;
    // The importer converts resolution markup using the workspace's link index.
    // Test that transformation separately from source status and custom fields.
    if (
      !issue ||
      issue.type !== facts.type ||
      endDiff(issue, facts).some(
        (x) => !persisted || !x.startsWith("resolutiondescription:")
      )
    )
      mismatch++;
    if (
      facts.submissionKey &&
      selection.byKey.has(facts.submissionKey) &&
      issue?.parent !== taskIdOf(facts.submissionKey)
    )
      badParent++;
    if (
      doc.definitionKey &&
      !issue?.links.some(
        (l) =>
          l.type === "ballot definition" &&
          l.target === taskIdOf(doc.definitionKey)
      )
    )
      badDefinition++;
  }
  if (local) {
    for await (const page of scanPages(
      "Task?tracker=Basic/" + trackerId + "&_count=500",
      async (path) => {
        const r = await fetch(local.replace(/\/$/, "") + "/" + path, {
          redirect: "error",
        });
        if (!r.ok) throw Error("Task scan HTTP " + r.status);
        return r.json();
      }
    )) {
      for (const task of page) {
        const issue = taskToIssue(task);
        compare(issue.key, issue);
      }
    }
  } else for (const key of expected) compare(key);
  console.log(p, {
    count,
    n,
    mismatch,
    missing: expected.size,
    badParent,
    badDefinition,
    observations,
  });
  if (!n || expected.size || mismatch || badParent || badDefinition)
    process.exitCode = 1;
}
