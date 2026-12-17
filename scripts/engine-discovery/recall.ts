// Count the same document AND supporting passage. Document-only recall
// would hide changes to what a reader sees in a result snippet.
import { join } from "node:path";
import assert from "node:assert/strict";

type Hit = { key: string; pos: number; excerpt: string };
type Batch = Record<string, Record<"lexical" | "semantic" | "combined", Hit[]>>;
const [exact, alternative] = process.argv.slice(2);
assert(exact && alternative, "Supply exact and alternative result directories");
const read = (dir: string): Promise<Batch> => Bun.file(join(dir, "passages.json")).json();
const expected = await read(exact);
for (const [label, dir] of [["standard", alternative], ["wide", join(alternative, "wide")]]) {
  const actual = await read(dir);
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
  for (const mode of ["semantic", "combined"] as const) {
    let found = 0;
    let total = 0;
    const counts: number[] = [];
    for (const [q, methods] of Object.entries(expected)) {
      // Lexical ordering serves as a control for the input and access policy.
      assert.deepEqual(actual[q].lexical, methods.lexical);
      const top = methods[mode].slice(0, 10);
      const candidates = actual[q][mode].slice(0, 10);
      const overlap = top.filter((a) =>
        candidates.some((b) => b.key === a.key && b.pos === a.pos && b.excerpt === a.excerpt)
      ).length;
      counts.push(overlap);
      found += overlap;
      total += top.length;
    }
    console.log({ label, mode, found, total, counts });
  }
}
