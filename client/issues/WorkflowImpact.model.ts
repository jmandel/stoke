import { CS_STATE, type Tracker, type Workflow } from "../../src/model";
import { atom, compile, viewPath } from "./query";

export type Count = { tracker: string; count: number; url?: string };
export type ImpactRow = { code: string; name: string; counts: Count[]; total: number };
export type Impact = { rows: ImpactRow[]; total: number; trackers: string[]; workflow: Workflow };

// Query the exact same tracker reference and business-status token as the
// $update-workflow check. Labels can be ambiguous across workflows.
export async function loadImpact(
  workflow: Workflow,
  trackers: Tracker[],
  read: (path: string) => Promise<any>,
  signal: AbortSignal,
): Promise<Impact> {
  const bound = trackers.filter((t) => t.workflow === workflow.id).sort((a, b) => a.key.localeCompare(b.key));
  if (!bound.length || !workflow.states.length) throw Error("This workflow has no active tracker or states.");
  const rows: ImpactRow[] = workflow.states.map(({ code, name }) => ({ code, name, total: 0, counts: [] }));
  const jobs = bound.flatMap((t) => [...rows, undefined].map((row) => ({ t, row })));
  const totals = new Map<string, number>();
  let cursor = 0;
  async function worker() {
    while (cursor < jobs.length) {
      signal.throwIfAborted();
      const { t, row } = jobs[cursor++];
      const query = new URLSearchParams({ tracker: "Basic/" + t.id });
      if (row) query.set("business-status", CS_STATE + "|" + row.code);
      query.set("_summary", "count");
      const result = await read("Task?" + query);
      const n = result?.total;
      if (result?.resourceType !== "Bundle" || result?.type !== "searchset" || !Number.isSafeInteger(n) || n < 0)
        throw Error("The issue count for " + t.key + " was unavailable. Refresh to try again.");
      if (row) {
        row.counts.push({ tracker: t.key, count: n, url: issueLink(trackers, t, row.code) });
        row.total += n;
      } else totals.set(t.key, n);
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(3, jobs.length) }, worker));
  } catch (e) {
    cursor = jobs.length;
    throw e;
  }
  signal.throwIfAborted();
  for (const row of rows) row.counts.sort((a, b) => a.tracker.localeCompare(b.tracker));
  for (const [i, t] of bound.entries()) {
    if (totals.get(t.key) !== rows.reduce((n, row) => n + row.counts[i].count, 0))
      throw Error("The state counts do not add up to the " + t.key + " total. Refresh before planning a change.");
  }
  return { workflow, trackers: bound.map((t) => t.key), rows, total: rows.reduce((n, row) => n + row.total, 0) };
}

// Only offer a link if the navigator would actually reproduce this exact count.
function issueLink(trackers: Tracker[], t: Tracker, code: string) {
  const q = "tracker = " + atom(t.key) + " AND status = " + atom(code);
  try {
    const { query } = compile(q, { trackers, users: new Map(), spaces: [], me: "" });
    const p = new URLSearchParams(query.slice(5));
    if (p.get("tracker") === "Basic/" + t.id && p.get("business-status") === CS_STATE + "|" + code) return viewPath(q);
  } catch {
    /* Keep the exact FHIR count visible for unqueryable custom codes. */
  }
}

export function previewRemoval(impact: Impact, selected: Set<string>) {
  const removed = impact.rows.filter((row) => selected.has(row.code));
  const moves = removed.reduce((sum, row) => sum + row.total, 0);
  const transitions = impact.workflow.transitions.filter(
    (t) => selected.has(t.to) || t.from.some((s) => selected.has(s)),
  );
  return {
    moves,
    transitions,
    mappings: removed.filter((row) => row.total > 0).length,
    all: removed.length === impact.rows.length,
    overLimit: moves > 2000,
  };
}
