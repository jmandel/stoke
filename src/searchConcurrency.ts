import { availableParallelism } from "node:os";

// When a burst of cold, sorted issue lists and substring searches reaches HAPI
// at once, unrelated calls can wait seconds. Queue only these misses
// after cache coalescing so point reads, writes and live roll updates can pass.
export function queuedSearch(path: string) {
  const split = path.indexOf("?");
  if (split < 0) return false;
  const type = path.slice(0, split);
  if (type !== "Task" && type !== "Composition" && type !== "Questionnaire") return false;
  const params = new URLSearchParams(path.slice(split + 1));
  if (type === "Task" && params.has("_sort")) return true;
  return Array.from(params.keys()).some((key) => key.endsWith(":contains"));
}

// The 2-vCPU mixed attendance runs in docs/load-host.md favored one search per core.
// Drop disconnected waiters and bound how long a search may wait to start.
export function searchConcurrency(limit = availableParallelism(), waitMs = 4000) {
  const waiting = new Set<() => void>();
  let active = 0;
  return async function run<T>(path: string, search: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    if (!queuedSearch(path)) return search();
    if (signal?.aborted) return;
    if (active < limit) active++;
    else {
      const admitted = await new Promise<boolean>((resolve) => {
        const finish = (ok: boolean) => {
          clearTimeout(timeout);
          waiting.delete(resume);
          signal?.removeEventListener("abort", drop);
          resolve(ok);
        };
        const resume = () => finish(true);
        const drop = () => finish(false);
        const timeout = setTimeout(drop, waitMs);
        signal?.addEventListener("abort", drop, { once: true });
        waiting.add(resume);
      });
      if (!admitted) return;
    }
    try {
      if (!signal?.aborted) return await search();
    } finally {
      const next = waiting.values().next().value;
      if (next) next();
      else active--;
    }
  };
}
