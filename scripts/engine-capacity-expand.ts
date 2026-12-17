import assert from "node:assert/strict";
import { appendResults, hasMore, type GlobalResult } from "../client/discovery";
import { parseScope } from "../client/search/scope";
import { pageRoute } from "../src/wiki/urls";

type Args = Parameters<typeof appendResults>;

// Exercise a real group's Show more control until two server rounds, even if
// the first clicks can be satisfied from overflow. Keep private data out of logs.
export async function expandSearch(
  raw: string,
  result: GlobalResult,
  choice: number,
  signal: AbortSignal,
  context: Args[3],
  fetchPage: NonNullable<Args[4]>,
  now = () => performance.now(),
) {
  const groups = result.groups.filter((g) => ["issues", "pages", "comments"].includes(g.kind) && hasMore(g));
  if (!groups.length) return;
  let group = groups[choice % groups.length];
  const { text, selected } = parseScope(raw, context.spaces);
  const search = { q: text, mode: "all" as const, space: selected.map((s) => s.key).join(",") || undefined };
  const rounds: { ms: number; added: number; sources: number }[] = [];
  let buffered = 0;
  const seen = new Set(group.hits.map((h) => pageRoute(h.to)));
  while (hasMore(group) && rounds.length < 2) {
    const local = group.overflow?.length ?? 0;
    let sources = 0;
    const start = now();
    const next = await appendResults(group, search, signal, context, (...args) => {
      sources++;
      return fetchPage(...args);
    });
    const ms = now() - start;
    assert(
      group.hits.every((hit, i) => hit.to === next.hits[i]?.to),
      "Append changed an earlier destination",
    );
    const added = next.hits.length - group.hits.length;
    for (const hit of next.hits.slice(group.hits.length)) {
      const key = pageRoute(hit.to);
      assert(!seen.has(key), "Duplicate search destination");
      seen.add(key);
    }
    if (sources) {
      assert(
        !local && (next.next !== group.next || next.titleNext !== group.titleNext),
        "Search continuation did not advance",
      );
      rounds.push({ ms, added, sources });
    } else {
      assert(local && (next.overflow?.length ?? 0) < local, "Buffered results did not advance");
      buffered += added;
    }
    group = next;
  }
  return { kind: group.kind, buffered, rounds };
}
