import { all, read } from "../api";
import { SYS_ISSUE_KEY } from "../../src/model";

export async function issueCount(who: string, followed: string[], signal: AbortSignal, search: (path: string, signal: AbortSignal) => Promise<any[]> = all) {
  const path = "Task?owner=" + who + "&status:not=completed,cancelled,rejected";
  if (!followed.length) return (await read<{ total?: number }>(path + "&_summary=count", signal)).total;
  // A followed issue can also appear in the assigned section.
  const [assigned, resolved] = await Promise.all([
    search(path + "&_elements=id,identifier", signal),
    search("Task?identifier=" + encodeURIComponent(followed.join(",").toUpperCase()) + "&_elements=id,identifier", signal),
  ]);
  const keys = new Set<string>();
  for (const task of [...assigned, ...resolved]) {
    keys.add(task.identifier?.find((i: { system: string }) => i.system === SYS_ISSUE_KEY)?.value ?? task.id);
  }
  return keys.size;
}
