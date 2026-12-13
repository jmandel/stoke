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

export function searchConcurrency(limit = availableParallelism()) {
  const waiting: (() => void)[] = [];
  let active = 0;
  return async function run<T>(path: string, search: () => Promise<T>): Promise<T> {
    if (!competes(path)) return search();
    if (active < limit) active++;
    else await new Promise<void>((resume) => waiting.push(resume));
    try {
      return await search();
    } finally {
      // Transfer the slot directly to the next waiter, even on upstream failure.
      const resume = waiting.shift();
      if (resume) resume();
      else active--;
    }
  };
}
