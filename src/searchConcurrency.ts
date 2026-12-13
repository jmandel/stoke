import { availableParallelism } from "node:os";

// When a burst of cold, sorted issue lists and substring searches reaches HAPI
// at once, unrelated calls can wait seconds. Queue only these misses
// after cache coalescing so point reads, writes and live roll updates can pass.
function competes(path: string) {
  const split = path.indexOf("?");
  if (split < 0) return false;
  const type = path.slice(0, split);
  if (type !== "Task" && type !== "Composition" && type !== "Questionnaire") return false;
  const params = new URLSearchParams(path.slice(split + 1));
  if (type === "Task" && params.has("_sort")) return true;
  return Array.from(params.keys()).some((key) => key.endsWith(":contains"));
}

// A slow search may be waiting on I/O. Allow a second per core. Never keep
// disconnected waiters or hold a live request indefinitely behind stalled work.
export function searchConcurrency(limit = 2 * availableParallelism(), waitMs = 4000) {
  const waiting = new Set<() => void>();
  let active = 0;
  return async function run<T>(path: string, search: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> {
    if (!competes(path)) return search();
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
