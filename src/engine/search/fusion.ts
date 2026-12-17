// Fuse ranked *documents*, not chunks. A long page gets at most one vote
// from each retriever. Keep the higher-ranked passage as evidence.
export function fuse<T extends { key: string }>(lexical: T[], semantic: T[]) {
  const scores = new Map<string, { hit: T; score: number; best: number }>();
  for (const list of [lexical, semantic]) {
    const seen = new Set<string>();
    for (const hit of list) {
      if (seen.has(hit.key)) continue;
      seen.add(hit.key);
      const rank = seen.size;
      const previous = scores.get(hit.key);
      scores.set(hit.key, {
        hit: previous && previous.best <= rank ? previous.hit : hit,
        score: (previous?.score ?? 0) + 1 / (20 + rank),
        best: Math.min(previous?.best ?? Infinity, rank),
      });
    }
  }
  return Array.from(scores.values())
    .sort((a, b) => b.score - a.score || a.best - b.best)
    .map((x) => x.hit);
}
