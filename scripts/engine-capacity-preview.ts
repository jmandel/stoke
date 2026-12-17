import type { GlobalResult } from "../client/discovery";

// Trace when actionable page/issue links reach the palette callback. A quick
// empty group or a local space shortcut is not a primary search result.
// Never log the query, matched paths or their contents.
export function previewTrace(at: number, now = () => performance.now()) {
  let lead: string | undefined, first: number | undefined, stable: number | undefined;
  let changes = 0;
  function observe(result: GlobalResult) {
    const next = result.groups.find(g => (g.kind === "pages" || g.kind === "issues") && g.hits.length)?.hits[0].to;
    if (next === lead) return;
    if (lead) changes++;
    lead = next;
    stable = lead ? now() - at : undefined;
    first ??= stable;
  }
  return {
    observe,
    finish(result: GlobalResult) {
      observe(result);
      return { first, stable, changes };
    },
  };
}
