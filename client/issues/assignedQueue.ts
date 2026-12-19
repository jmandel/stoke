import { taskToIssue, type Issue } from "../../src/model";
import { isSearchMatch } from "../../src/scan";

export function supportsAssignments(metadata: any): boolean {
  if (metadata?.resourceType !== "CapabilityStatement" || !Array.isArray(metadata.rest)) return false;
  return metadata.rest.some((rest: any) => {
    const supports = (type: string, name: string) =>
      rest.resource?.some((r: any) => r.type === type &&
        r.searchParam?.some((p: any) => p.name === name && p.type === "reference"));
    return rest.mode === "server" && supports("Group", "home-unit") && supports("Task", "responsible-unit");
  });
}

type AssignmentOptions = { includeClosed?: boolean };

export function assignedPath(unit: string, { includeClosed = false }: AssignmentOptions = {}) {
  if (!/^[a-zA-Z0-9.-]{1,64}$/.test(unit)) throw Error("Invalid home unit");
  const status = includeClosed ? "" : "&status:not=completed,cancelled";
  return "Task?responsible-unit=Organization/" + unit + status + "&_sort=-modified&_count=5";
}

// A server ignoring the new predicate must never populate the queue with
// unrelated issues. Only full Tasks establish placement.
export function assignedPage(bundle: any, unit: string, { includeClosed = false }: AssignmentOptions = {}) {
  if (bundle?.resourceType !== "Bundle" || bundle.type !== "searchset") throw Error("Expected issue search");
  const issues: Issue[] = [];
  for (const entry of bundle.entry ?? []) {
    if (!isSearchMatch(entry)) continue;
    const issue = taskToIssue(entry.resource);
    if (entry.resource.resourceType !== "Task" || issue.placement?.responsibleUnit !== unit)
      throw Error("Unexpected issue assignment");
    if (!includeClosed && (issue.done || !entry.resource.status))
      throw Error("Expected an open issue");
    issues.push(issue);
  }
  const link = bundle.link?.find((l: any) => l.relation === "next");
  let next: string | undefined;
  if (link) {
    // Space home can supply an all-status first page. Even if its rows happen
    // to be open, its cursor would continue the wrong search.
    const self = bundle.link.find((l: any) => l.relation === "self");
    if (!includeClosed && self) {
      const params = new URL(self.url, "https://workspace.invalid/fhir/").searchParams;
      if (!params.has("_cursor") && params.get("status:not") !== "completed,cancelled")
        throw Error("Expected an open issue search");
    }
    // Replay the opaque cursor only against the workspace's own Task endpoint.
    const url = new URL(link.url, "https://workspace.invalid/fhir/");
    if (!issues.length || !url.pathname.endsWith("/Task") ||
        url.searchParams.size !== 1 || !url.searchParams.get("_cursor"))
      throw Error("Invalid issue cursor");
    next = "Task" + url.search;
  }
  return { issues, next };
}
