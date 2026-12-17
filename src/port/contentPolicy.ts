import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ingestion from "../../deploy/ingestion.json";

export const content = ingestion.content;
const denied = new Set(content.confluence.excludedSpaces.map(key => key.toUpperCase()));
export const excludedSpace = (key?: string) => !!key && denied.has(key.toUpperCase());

function keys(field: string, values: unknown, pattern: RegExp): ReadonlySet<string> {
  if (!Array.isArray(values) || values.some(v => typeof v !== "string" || !pattern.test(v)) ||
      new Set(values).size !== values.length) throw Error("Invalid or duplicate " + field);
  return new Set(values);
}

const spaces = Object.values(content.confluence.spaces).flat();
keys("Confluence space", spaces.map(s => s.toUpperCase()), /^[A-Z0-9-]+$/);
keys("Jira project", content.jira.projects, /^[A-Z][A-Z0-9_]*$/);
if (!spaces.length || !content.jira.projects.length ||
    [...spaces, ...content.confluence.demoSpaces].some(excludedSpace) ||
    content.jira.mirrorDefaults.some(key => !content.jira.projects.includes(key)))
  throw Error("Conflicting content configuration in deploy/ingestion.json");

type Approval = Readonly<{ issue: string; comment: string; role: string }>;
export function parseContentDecisions(data: any) {
  const id = /^[1-9]\d*$/;
  const issue = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/;
  if (data?.version !== 1 || Object.keys(data).length !== 4 || !Array.isArray(data.approvedRoleComments))
    throw Error("Expected content decisions version 1 with all three decision lists");
  const withheldPageRoots = keys("withheldPageRoots", data.withheldPageRoots, id);
  const withheldIssues = keys("withheldIssues", data.withheldIssues, issue);
  const approvedRoleComments: readonly Approval[] = Object.freeze(data.approvedRoleComments.map((row: Approval) => {
    if (typeof row?.issue !== "string" || !issue.test(row.issue) || withheldIssues.has(row.issue) ||
        !content.jira.roleCommentExceptions.includes(row.role) || Object.keys(row).length !== 3)
      throw Error("Invalid or conflicting Jira role comment decision");
    return Object.freeze(row);
  }));
  keys("approvedRoleComments", approvedRoleComments.map(row => row.comment), id);
  return { withheldPageRoots, withheldIssues, approvedRoleComments };
}

// Only import jobs need the private overlay. Resolve it when selecting content,
// never as a side effect of loading shared source modules.
let cached: { path: string; value: ReturnType<typeof parseContentDecisions> } | undefined;
export function contentDecisions() {
  const path = process.env.STOKE_CONTENT_DECISIONS || resolve(import.meta.dir, "../..", content.decisions);
  if (cached?.path !== path) {
    try {
      cached = { path, value: parseContentDecisions(JSON.parse(readFileSync(path, "utf8"))) };
    } catch (cause) {
      throw Error("Cannot load reviewed content decisions at " + path + ". See docs/ingest-content.md", { cause });
    }
  }
  return cached.value;
}
