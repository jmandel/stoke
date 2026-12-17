import { availableParallelism } from "node:os";

// When a burst of cold, sorted issue lists and substring searches reaches HAPI
// at once, unrelated calls can wait seconds. Queue only these misses
// after cache coalescing so point reads, writes and live roll updates can pass.
function searchClass(path: string) {
  const split = path.indexOf("?");
  if (split < 0) return false;
  const type = path.slice(0, split);
  if (type !== "Task" && type !== "Composition" && type !== "Questionnaire") return false;
  const params = new URLSearchParams(path.slice(split + 1));
  // Match the small first-page projections used by the palette. A sorted
  // issue list with a text predicate still belongs in the ordinary queue.
  const count = params.get("_count");
  if (count && /^[1-9]\d?$/.test(count) && Number(count) <= 24 &&
      params.has("_elements") && params.has(type === "Task" ? "summary:contains" : "title:contains") &&
      !["_offset", "_total", "_include", "_revinclude", "_text", "_content"].some(key => params.has(key))) {
    return "suggestion";
  }
  if (type === "Task" && params.has("_sort")) return "ordinary";
  return Array.from(params.keys()).some((key) => key.endsWith(":contains")) ? "ordinary" : false;
}

export function queuedSearch(path: string) {
  return !!searchClass(path);
}

// The 2-vCPU mixed attendance runs in docs/load-host.md favored one search per core.
// Drop disconnected waiters and bound how long a search may wait to start.
export function searchConcurrency(limit = availableParallelism(), waitMs = 4000, now = () => performance.now()) {
  const schedule = searchQueue(limit, waitMs, now);
  return <T>(path: string, search: () => Promise<T>, signal?: AbortSignal) =>
    schedule(searchClass(path), search, signal);
}

export function searchQueue(limit: number, waitMs = 4000, now = () => performance.now()) {
  type Waiter = { resume: () => void; at: number };
  const ordinary = new Set<Waiter>();
  const suggestions = new Set<Waiter>();
  // One palette action starts three requests (issue, page and form). With
  // both queues occupied, let at most two such bursts pass before a list.
  // Both slots stay usable by either class. Never preempt an upstream read.
  let passed = 0;
  function release() {
    const first = ordinary.values().next().value;
    const small = suggestions.values().next().value;
    // Once either queue has spent a quarter of its wait budget, serve
    // the oldest request across both until the backlog clears.
    const older = first && small && Math.min(first.at, small.at) <= now() - waitMs / 4;
    const prefer = small && (!first || (older ? small.at < first.at : passed < 6));
    const next = prefer ? small : first;
    passed = prefer && first ? passed + 1 : 0;
    if (next) next.resume();
    else active--;
  }
  let active = 0;
  return async function run<T>(kind: "suggestion" | "ordinary" | false, search: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    if (signal?.aborted) return;
    if (!kind) return search();
    const waiting = kind === "suggestion" ? suggestions : ordinary;
    if (active < limit) active++;
    else {
      const admitted = await new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timeout);
          waiting.delete(waiter);
          signal?.removeEventListener("abort", drop);
          resolve(ok);
        };
        const waiter = {resume: () => finish(true), at: now()};
        const drop = () => finish(false);
        const timeout = setTimeout(drop, waitMs);
        signal?.addEventListener("abort", drop, { once: true });
        waiting.add(waiter);
      });
      if (!admitted) return;
    }
    try {
      if (!signal?.aborted) return await search();
    } finally {
      release();
    }
  };
}
