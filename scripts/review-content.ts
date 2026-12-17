// Private, read-only operator report. Keep identifiers out of public manifests.
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { content, contentDecisions } from "../src/port/contentPolicy";
import { approvedJiraComment, jiraSelection } from "../src/port/jiraExport";
import { isRestricted } from "../src/workflow/replay";
import { releasePages } from "./demo-release";
import { approvedSpace, candidateSpaces } from "./public-spaces";

function minus(a: string[], b: string[]) {
  const known = new Set(b);
  return a.filter(value => !known.has(value));
}

export function reviewContent(file: string, previous?: Record<string, string[]>) {
  const review = contentDecisions();
  const pages = releasePages(file);
  const db = new Database(file, { readonly: true });
  try {
    const spaces = candidateSpaces(db);
    const approvedComments: string[] = [], unapprovedComments: string[] = [];
    const selection = jiraSelection({
      observe(raw) {
        for (const c of raw.fields.comment?.comments ?? []) {
          if (!c.visibility || isRestricted(c)) continue;
          (approvedJiraComment(raw.key, c) ? approvedComments : unapprovedComments).push(raw.key + "/" + c.id);
        }
      },
    }, "placement", "required");
    selection.include(db);
    const issues = [...selection.byKey.keys()].sort();
    const projects = [...new Set(issues.map(key => key.split("-")[0]))].sort();
    const inventory = {
      spaces: spaces.filter(approvedSpace),
      unapprovedSpaces: spaces.filter(key => !approvedSpace(key)),
      pages: pages.map(page => String(page.id)).sort(),
      issues,
      unconfiguredProjects: minus(projects, content.jira.projects),
      excludedIssues: [...selection.excluded].sort(),
      approvedComments: approvedComments.sort(),
      unapprovedComments: unapprovedComments.sort(),
      blockedCommunications: [...selection.restrictedComments].sort(),
    };
    const entries = Object.entries(inventory);
    const page = db.query("select 1 from pages where id=? and is_deleted=0");
    return {
      inventory,
      counts: Object.fromEntries(entries.map(([key, list]) => [key, list.length])),
      missing: {
        pageRoots: [...review.withheldPageRoots].filter(id => !page.get(id)),
        withheldIssues: minus([...review.withheldIssues], inventory.excludedIssues),
        approvedComments: minus(review.approvedRoleComments.map(row => row.issue + "/" + row.comment), approvedComments),
      },
      changes: previous && Object.fromEntries(entries.map(([key, now]) => {
        const before = previous[key];
        if (!Array.isArray(before)) throw Error("Missing previous inventory for " + key);
        return [key, { added: minus(now, before), removed: minus(before, now) }];
      })),
    };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const [file, baseline, ...extra] = process.argv.slice(2);
  if (!file || extra.length) throw Error("Usage: bun scripts/review-content.ts community.db [previous.json]");
  const previous = baseline && JSON.parse(readFileSync(baseline, "utf8")).inventory;
  if (baseline && !previous) throw Error("Missing previous content inventory");
  const report = reviewContent(file, previous);
  console.error(report.counts);
  process.stdout.write(JSON.stringify(report) + "\n");
}
