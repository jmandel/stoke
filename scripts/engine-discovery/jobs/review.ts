// Produce private, per-attempt shuffled packets without scores or arm names.
// Usage: bun review.ts NEW_DIRECTORY BASELINE.jsonl [OTHER.jsonl ...]
import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { load, people } from "./deck";

type Hit = {
  title: string;
  context: string;
  to: string;
  date?: string;
  excerpt?: string;
};
type Row = {
  id: string;
  groups: { kind: string; hits: Hit[]; more: boolean }[];
  total?: number;
  failed: string[];
  invalid?: string;
  error?: string;
};
function read(path: string) {
  const [manifest, ...rows] = readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  return { manifest, rows: rows as Row[], path };
}
export function packets(paths: string[]) {
  const runs = paths.map(read);
  const { split, digest, now, counts, state } = runs[0].manifest;
  assert(split === "development" || split === "validation");
  const deck = load(split);
  assert.equal(digest, deck.digest);
  for (const run of runs) {
    const m = run.manifest;
    assert.deepEqual(
      [m.split, m.digest, m.now, m.counts, m.state],
      [split, digest, now, counts, state],
      "Different input, clock or snapshot"
    );
    assert.deepEqual(
      run.rows.map((r) => r.id),
      deck.inputs.map((i) => i.id),
      "Incomplete or reordered run"
    );
  }
  const key: Record<string, string[]> = {};
  const packet = deck.inputs.map(({ id, surface, query }, i) => {
    const task = deck.tasks[Math.floor(i / 2)];
    const shuffled = runs.slice();
    for (let j = shuffled.length - 1; j > 0; j--) {
      const n = randomInt(j + 1);
      [shuffled[n], shuffled[j]] = [shuffled[j], shuffled[n]];
    }
    key[id] = shuffled.map((r) => r.path);
    return {
      id,
      surface,
      query,
      role: people.find((p) => p.id === task.persona)!.role,
      situation: task.situation,
      evidence: task.evidence,
      arms: shuffled.map(({ rows }, j) => {
        const row = rows[i];
        return {
          arm: j + 1,
          total: row.total,
          failed: row.failed,
          invalid: !!row.invalid,
          error: !!row.error,
          groups: row.groups.map((g) => ({
            kind: g.kind,
            more: g.more,
            hits: g.hits.map(({ title, context, to, date, excerpt }, rank) => ({
              rank: rank + 1,
              title,
              context,
              to,
              date,
              excerpt,
            })),
          })),
          rating: {
            score: null,
            firstActionableRank: null,
            effort: null,
            evidence: [],
            coverage: "",
            misleading: "",
            duplicates: "",
            constraintFailures: [],
            missingContent: "",
          },
        };
      }),
    };
  });
  return { key, packet };
}
if (import.meta.main) {
  const [dir, ...paths] = process.argv.slice(2);
  assert(dir && paths.length);
  const { key, packet } = packets(paths);
  mkdirSync(dir, { mode: 0o700 });
  for (const [name, data] of Object.entries({ key, packet })) {
    writeFileSync(
      dir + "/" + name + ".json",
      JSON.stringify(data, null, 2) + "\n",
      { mode: 0o600, flag: "wx" }
    );
  }
}
