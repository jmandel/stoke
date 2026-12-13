// Only recognize standalone, complete blocks. Leave examples inside other fences alone.
export function fencedBlocks<T>(text: string, kind: string, parse: (raw: string) => T | undefined) {
  const blocks: { from: number; to: number; value: T }[] = [];
  if (!text.includes("```" + kind)) return blocks;
  let fence = "",
    start = 0;
  for (const m of text.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
    if (!fence) {
      fence = m[1];
      start = m.index;
      continue;
    }
    if (!m[1].startsWith(fence) || m[2].trim()) continue;
    fence = "";
    const to = m.index + m[0].length;
    const value = parse(text.slice(start, to));
    if (value) blocks.push({ from: start, to, value });
  }
  return blocks;
}
