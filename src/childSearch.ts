// Private Task/$or branch parameter. Use one child search so all predicates
// match the SAME Task.partOf child. Separate _has clauses cannot express this.
import { fullTextPages, scanPages } from "./scan";

export const childParam = "_has:Task:part-of:stoke-query";
export const childLimit = 1000;
const allowed =
  /^(?:_text|summary:contains|(?:business-status|resolution|tracker|code|status|priority|label|owner|requester|space|field|identifier)(?::not|:missing)?)$/;

// Called at compile time and again on untrusted operation input. Never accept
// arbitrary paths, paging, includes, nested joins or controls from the client.
export function childParams(value: string) {
  const params = new URLSearchParams(value);
  if (
    !params.size ||
    params.size > 16 ||
    value.length > 2048 ||
    [...params].some(([k, v]) => !allowed.test(k) || !v.trim())
  )
    throw Error("Use up to 16 simple issue filters in hasChild");
  return params;
}
export function hasChild(path: string) {
  return new URLSearchParams(path.slice(path.indexOf("?") + 1)).has(childParam);
}

export async function matchingParents(branch: string, get: (path: string) => Promise<any>): Promise<string[]> {
  const params = new URLSearchParams(branch.slice(5));
  const filters = params.getAll(childParam);
  if (filters.length !== 1) throw Error("Use one hasChild filter per branch");
  params.delete(childParam);
  const inner = childParams(filters[0]);
  inner.set("part-of:missing", "false");
  const path = `Task?${inner}&_elements=id,partOf&_count=${childLimit}`;
  const parents = new Set<string>();
  let count = 0;
  function take(rows: any[]) {
    count += rows.length;
    if (count > childLimit) throw Error("Too many matching children. Narrow the hasChild filter.");
    for (const t of rows)
      for (const link of t.partOf ?? []) {
        const id = /^Task\/([A-Za-z0-9.-]{1,64})$/.exec(link.reference)?.[1];
        if (id) parents.add(id);
      }
  }
  if (inner.has("_text")) {
    for await (const page of fullTextPages(path + "&_total=none", get)) take(page.matches);
  } else {
    for await (const rows of scanPages(path, get)) take(rows);
  }
  const ids = [...parents];
  if (ids.length > childLimit) throw Error("Too many matching parents. Narrow the hasChild filter.");
  // Bounded batches keep the actual FHIR GET short. The normal union code
  // applies the other parent predicates, deduplicates, sorts and pages.
  const paths: string[] = [];
  for (let i = 0; i < ids.length; i += 64) {
    const scope = new URLSearchParams(params);
    scope.append("_id", ids.slice(i, i + 64).join(","));
    paths.push("Task?" + scope);
  }
  return paths;
}
