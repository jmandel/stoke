// Compare the same ten-slot issue group across modes. Keep the direct key
// lookup in the combined ranking as an explicit navigation contract.
import { join } from "node:path";
import { fuse } from "../../src/engine/search/fusion";
import protocol from "./queries.json";

const [corpus, ids] = process.argv.slice(2);
const lexical: Record<string, { issues: { id: string }[] }> = await Bun.file(join(corpus, "results.json")).json();
const semantic: Record<string, string[]> = await Bun.file(ids).json();
for (const { id, query } of protocol.queries) {
  const first = lexical[id].issues.map((h) => ({ key: h.id }));
  const second = semantic[id].map((key) => ({ key }));
  const combined = /^[a-z]+-\d+$/i.test(query) ? first : fuse(first, second).slice(0, 10);
  console.log(JSON.stringify({
    id,
    lexical: first.map(h => h.key),
    semantic: semantic[id],
    combined: combined.map(h => h.key),
  }));
}
