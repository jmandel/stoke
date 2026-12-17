import { CS_STATE, NS } from "../../src/model";
import { literal, splitOrder, statusBase, withOrder } from "../../src/views/issueQuery";
import { compile, requestPath, type Directory } from "./query";

const facetUrl = NS + "/StructureDefinition/task-facet";
export type StatusRow = { name: string; query: string; n: number };

export function statusOptions(q: string, directory: Directory, tracker?: string) {
  const t = directory.trackers.find((t) => t.id === tracker);
  const [where, order] = splitOrder(q);
  const base = statusBase(where);
  const choices = t
    ? t.states.map(({ name, code }) => ({ name, code, clause: "status = " + literal(name) }))
    : [
        { name: "Open", code: "open", clause: "done = false" },
        { name: "Done", code: "done", clause: "done = true" },
      ];
  const rows = choices.map(({ name, code, clause }) => ({ name, code, query: withOrder([base, clause], order) }));

  return { rows, base, t };
}

export async function statusCounts(
  q: string,
  directory: Directory,
  tracker: string | undefined,
  facets: boolean,
  load: (path: string) => Promise<any>,
): Promise<StatusRow[]> {
  const { rows, base, t } = statusOptions(q, directory, tracker);
  if (!facets) {
    return Promise.all(
      rows.map(async ({ name, query }) => {
        const compiled = compile(query, directory);
        const b = await load(compiled.branches ? requestPath(compiled, 0, 1) : compiled.query.replace(/_sort=.*/, "_summary=count"));
        return { name, query, n: b.total ?? -1 };
      }),
    );
  }

  // Apply the facet once to the full, deduplicated match set, including OR searches.
  const field = t ? "business-status" : "status";
  const [endpoint, search] = requestPath(compile(base, directory)).split("?");
  const params = new URLSearchParams(search);
  for (const key of ["_sort", "_count", "_offset", "_total"]) params.delete(key);
  params.set("_summary", "count");
  params.set("_facet", field);
  const bundle = await load(endpoint + "?" + params);
  const counts = new Map<string, number>();
  let found = false;
  for (const ext of bundle.meta?.extension ?? []) {
    if (ext.url !== facetUrl) continue;
    const part = (url: string) => ext.extension.find((e: any) => e.url === url);
    if (part("field")?.valueCode !== field) continue;
    found = true;
    const coding = part("value")?.valueCoding;
    if (!coding || (t && coding.system !== CS_STATE)) continue;
    const count = part("count")?.valueInteger;
    if (!Number.isSafeInteger(count) || count < 0) throw Error("Invalid status count");
    counts.set(coding.code, count);
  }
  if (!found && bundle.total !== 0) throw Error("Status counts are unavailable");
  if (!t) {
    // Task.status is single-valued. Match the query compiler's done = true exactly.
    const done = (counts.get("completed") ?? 0) + (counts.get("cancelled") ?? 0);
    if (!Number.isSafeInteger(bundle.total) || done > bundle.total) throw Error("Invalid issue total");
    counts.set("done", done);
    counts.set("open", bundle.total - done);
  }
  return rows.map(({ name, query, code }) => ({ name, query, n: counts.get(code) ?? 0 }));
}
