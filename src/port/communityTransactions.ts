// Group linked proposals into one guarded FHIR write. Importers must still
// check the source pins, all historical IDs and the destination under a fence.
import { createHash } from "node:crypto";
import { taskToIssue } from "../model";

type Proposal = { subject: string; resources: any[]; before?: { version: number } };

export function intakeTransactions<T extends Proposal>(rows: readonly T[]) {
  const byKey = new Map(rows.map(row => [row.subject, row]));
  if (byKey.size !== rows.length) throw Error("Repeated intake Task");
  const neighbors = new Map(rows.map(row => [row, new Set<T>()]));
  const ids = new Set<string>();
  for (const row of rows) {
    const [task] = row.resources;
    if (task?.resourceType !== "Task" || row.subject !== "Task/" + task.id)
      throw Error("Missing intake Task");
    for (const resource of row.resources) {
      const key = resource.resourceType + "/" + resource.id;
      if (ids.has(key)) throw Error("Repeated intake resource");
      ids.add(key);
    }
    for (const link of taskToIssue(task).links) {
      const peer = byKey.get("Task/" + link.target);
      if (!peer || peer === row) throw Error("Incomplete intake link");
      neighbors.get(row)!.add(peer);
      neighbors.get(peer)!.add(row);
    }
  }

  const seen = new Set<T>();
  const transactions = [];
  for (const row of rows) {
    if (seen.has(row)) continue;
    const group = [row];
    seen.add(row);
    for (const current of group) for (const peer of neighbors.get(current)!) {
      if (seen.has(peer)) continue;
      seen.add(peer);
      group.push(peer);
    }
    group.sort((a, b) => a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0);
    const entry = group.flatMap(({ before, resources }) => resources.map((resource, i) => ({
      request: {
        method: "PUT", url: resource.resourceType + "/" + resource.id,
        ...(i === 0 && before ? { ifMatch: 'W/"' + before.version + '"' } : { ifNoneMatch: "*" }),
      },
      resource,
    })));
    transactions.push({ rows: group, bundle: { resourceType: "Bundle", type: "transaction", entry } });
  }
  return transactions;
}

// Keep evidence small. The report commits to every precondition, every
// dependent and the group boundary without duplicating the resource bodies.
export function intakeReceipts(rows: readonly Proposal[]) {
  return intakeTransactions(rows).map(({ rows, bundle }) => ({
    subjects: rows.map(row => row.subject),
    sha256: createHash("sha256").update(JSON.stringify(bundle)).digest("hex"),
  }));
}
