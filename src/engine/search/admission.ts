import type { SQL } from "bun";
import { searchQueue } from "../../searchConcurrency";

// Queue before BEGIN so waiting requests hold neither a connection nor a
// stale grant. Readers sharing one pool must share its admission budget.
const pools = new WeakMap<SQL, ReturnType<typeof searchQueue>>();

// Bound the shared request pool independently of the scheduling queue.
// Keep at least one connection beyond the scheduled search budget.
export function requestPoolSize(value?: string) {
  if (value === undefined) return 10;
  const size = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(size) || size < 2)
    throw Error("STOKE_ENGINE_POOL_SIZE must be an integer of at least 2");
  return size;
}

export function searchBudget(ceiling?: string) {
  const limit = ceiling === undefined ? Infinity : Number(ceiling);
  if (ceiling !== undefined && (!/^[1-9]\d*$/.test(ceiling) || !Number.isSafeInteger(limit)))
    throw Error("STOKE_ENGINE_SEARCH_LIMIT must be a positive integer");
  return (connections: number) => Math.min(limit, Math.max(1, Math.floor(connections / 2)));
}

const budget = searchBudget(process.env.STOKE_ENGINE_SEARCH_LIMIT);

export function textSearch(params: URLSearchParams) {
  return params.has("_text") || params.has("issue-discovery") || params.has("_content") || params.has("payload-text") ||
    [...params.keys()].some(key => key.endsWith(":contains"));
}

function priority(kind: string, params: URLSearchParams) {
  if (params.has("_cursor")) return false;
  if (kind === "Resource") return "ordinary";
  // Multi-resource probes can be expensive even on a small result page.
  for (const [key, value] of params)
    if (key === "_lastUpdated" || key.startsWith("_lastUpdated:") || key === "near" || value.includes("$") ||
        key.includes(".") || key.startsWith("_has:") || key.startsWith("_revinclude") || key === "_include:iterate")
      return "ordinary";
  const text = textSearch(params);
  if (text && params.has("_elements") && params.get("_total") === "none" && params.has("_maxresults"))
    return "suggestion";
  if (text || kind === "Task/$or" || params.has("_filter") || params.has("_facet") ||
      params.get("_summary") === "count") return "ordinary";
  if (params.has("_sort") && !(kind === "Communication" && params.has("part-of"))) return "ordinary";
  return false;
}

// A system or type history reads and counts every matching revision. One
// resource's history and later pages read a bounded range.
export function scheduleHistory<T>(
  db: SQL, path: string, params: URLSearchParams, signal: AbortSignal, read: () => Promise<T>
) {
  const broad = !params.has("_cursor") && path.split("/").length < 3;
  return schedule(db, broad ? "ordinary" : false, signal, read);
}

export function scheduleSearch<T>(
  db: SQL, kind: string, params: URLSearchParams, signal: AbortSignal, read: () => Promise<T>
) {
  return schedule(db, priority(kind, params), signal, read);
}

// One connection executes the entries sequentially. Any ordinary query
// puts the whole batch in the ordinary queue before resolving a grant.
export function scheduleBatch<T>(
  db: SQL, entries: {kind: string; params: URLSearchParams}[], signal: AbortSignal, read: () => Promise<T>
) {
  const classes = entries.map(e => priority(e.kind, e.params));
  const lane = classes.includes("ordinary") ? "ordinary" : classes.includes("suggestion") ? "suggestion" : false;
  return schedule(db, lane, signal, read);
}

function schedule<T>(
  db: SQL, lane: ReturnType<typeof priority>, signal: AbortSignal, read: () => Promise<T>
) {
  let run = pools.get(db);
  if (!run) {
    // Leave room for instance reads, issue lookups, edits and live traffic.
    run = searchQueue(budget(db.options.max ?? 1));
    pools.set(db, run);
  }
  return run(lane, read, signal);
}
