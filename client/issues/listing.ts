import { taskToIssue, type Issue } from "../../src/model";

// Covers every workbench column, ballot scope check and revision export.
// Keep extension intact for tracker identity, labels, space and custom fields.
// In particular, Task.description is the summary. The body lives in note.
const elements = [
  "id",
  "meta",
  "identifier",
  "status",
  "intent",
  "description",
  "businessStatus",
  "statusReason",
  "owner",
  "priority",
  "lastModified",
  "authoredOn",
  "executionPeriod",
  "restriction",
  "code",
  "requester",
  "extension",
];

export function listingPath(path: string, native: boolean) {
  // Keep the HAPI proxy's existing requests, including its union fallback.
  return native ? path + "&_elements=" + elements.join(",") : path;
}

export function isProjection(i: Issue) {
  return !!i.raw?.meta?.tag?.some(
    (t: { code?: string }) => t.code === "SUBSETTED",
  );
}

// A PUT or transition must never be built from a projected Task. Batch by
// logical ID, then reconstruct the frozen selection order. Fail closed on
// concurrent changes, missing permissions, or a second partial response.
// The subsequent write still has its own version precondition.
export async function completeSelection(
  items: Issue[],
  load: (path: string) => Promise<{ entry?: { resource: unknown }[] }>,
) {
  const result: Issue[] = [];
  for (let start = 0; start < items.length; start += 50) {
    const batch = items.slice(start, start + 50);
    const query = new URLSearchParams({
      _id: batch.map((i) => i.id).join(","),
      _count: String(batch.length),
    });
    const bundle = await load("Task?" + query);
    const byId = new Map<string, Issue>();
    for (const { resource } of bundle.entry ?? []) {
      const issue = taskToIssue(resource);
      if (
        issue.raw.resourceType !== "Task" ||
        isProjection(issue) ||
        byId.has(issue.id)
      )
        throw Error(
          "Could not load complete issues. Refresh the results and try again.",
        );
      byId.set(issue.id, issue);
    }
    for (const row of batch) {
      const issue = byId.get(row.id);
      if (
        !issue ||
        !row.versionId ||
        issue.versionId !== row.versionId ||
        issue.key !== row.key
      )
        throw Error(
          row.key +
            " changed or is unavailable. Refresh the results and select it again.",
        );
      result.push(issue);
    }
  }
  return result;
}

// Check complete Tasks only. Projected rows can omit the assignment.
export function bulkEditWarning(issues: Issue[]) {
  if (issues.some(i => i.placement))
    return "Bulk editing is unavailable for issues with group routing. Open each issue to review its available actions, or remove it from the selection.";
}
