import { NS } from "./model";

export const excerptUrl = NS + "/StructureDefinition/search-excerpt";

const width = 190;
const maxSpan = 250;
const word = /[\p{L}\p{N}\p{M}]+/gu;
const fold = (s: string) =>
  /^[a-z0-9]+$/i.test(s) ? s.toLowerCase() : s.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
const tokens = (s: string) => new Set((s.match(word) ?? []).map(fold).filter(Boolean));

// Merge a few native substring scans for long narratives. Only examine word
// boundaries at candidate hits. Use one token scan for longer queries and
// whenever Unicode folding could move the offsets into the original string.
function* occurrences(text: string, terms: Set<string>, lower?: string) {
  if (lower && terms.size <= 8 && text.length === lower.length) {
    const folded = lower.normalize("NFD").replace(/\p{M}/gu, "");
    if (folded.length === text.length && !/\p{M}/u.test(lower)) {
      const cursors = Array.from(terms, (key) => ({ key, start: folded.indexOf(key) }));
      const part = /[\p{L}\p{N}\p{M}]/uy;
      const inside = (i: number) => {
        if (i < 0 || i >= text.length) return false;
        part.lastIndex = /[\uDC00-\uDFFF]/.test(folded[i]) ? i - 1 : i;
        return part.test(folded);
      };
      while (true) {
        let next: typeof cursors[number] | undefined;
        for (const c of cursors) if (c.start >= 0 && (!next || c.start < next.start)) next = c;
        if (!next) return;
        const { key, start } = next;
        const end = start + key.length;
        if (!inside(start - 1) && !inside(end)) yield { key, start, end };
        next.start = folded.indexOf(key, end);
      }
    }
  }
  const pattern = new RegExp(word);
  for (let match; (match = pattern.exec(text)); ) {
    const key = fold(match[0]);
    if (terms.has(key)) yield { key, start: match.index, end: match.index + match[0].length };
  }
}

export function highlightRanges(text: string, query: string) {
  const raw = query.trim();
  if (!raw) return [];
  const start = text.toLowerCase().indexOf(raw.toLowerCase());
  if (start >= 0 && text.slice(start, start + raw.length).toLowerCase() === raw.toLowerCase())
    return [{ start, end: start + raw.length }];
  const terms = tokens(raw);
  return terms.size ? Array.from(occurrences(text, terms)) : [];
}

// For a scattered match, prefer evidence missing from the title. Track the
// latest position of each word in order so repetitions cannot win on frequency.
function passage(text: string, lower: string, title: string, query: string) {
  const terms = tokens(query);
  const known = tokens(title);
  const needed = [...terms].filter((t) => !known.has(t));
  if (!needed.length) return;
  const latest = new Map<string, number>();
  let missing = 0;
  let best: { start: number; end: number; missing: number; count: number; cost: number } | undefined;
  for (const { key, start, end } of occurrences(text, terms, lower)) {
    if (!latest.delete(key) && !known.has(key)) missing++;
    latest.set(key, start);
    while (latest.size) {
      const [first, left] = latest.entries().next().value!;
      const span = end - left;
      if (span > maxSpan) {
        latest.delete(first);
        if (!known.has(first)) missing--;
        continue;
      }
      // A stray number or common word alone is rarely useful evidence.
      if (!missing || (needed.length > 1 && latest.size < 2)) break;
      // Prefer compact passages. For comparable spans favor the original
      // query boundaries, e.g. a subject followed by its disposition.
      const cost = span + (first === needed[0] ? 0 : 25) + (key === needed.at(-1) ? 0 : 25);
      const improvement =
        !best || (missing - best.missing || latest.size - best.count || best.cost - cost) > 0;
      if (improvement) best = { start: left, end, missing, count: latest.size, cost };
      break;
    }
  }
  return best;
}

// Only use text from the search response. No HTML rendering or follow-up reads.
export function snippet(source: string | undefined, title: string, query: string) {
  if (!source || !query.trim()) return;
  const term = query
    .trim()
    .replace(/^"(.+)"$/, "$1")
    .toLowerCase();
  if (title.toLowerCase().includes(term)) return;
  const text = stripTags(source)
    .replace(
      /&(?:lt|gt|amp|quot|apos);/g,
      (s) => ({ "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&apos;": "'" }[s]!)
    )
    // Leave the common single ASCII space alone on large narratives.
    .replace(/\s{2,}|[^\S ]/g, " ")
    .trim();
  const lower = text.toLowerCase();
  const pos = lower.indexOf(term);
  const focus =
    pos >= 0 && term.length <= width && text.slice(pos, pos + term.length).toLowerCase() === term
      ? { start: pos, end: pos + term.length }
      : passage(text, lower, title, term);
  if (!focus) return;
  // Allow a little extra room only when the evidence would otherwise be cut.
  const budget = Math.max(width, focus.end - focus.start);
  let start = Math.max(0, focus.start - 35, focus.end - budget);
  if (start && text[start - 1] !== " ") {
    const boundary = text.indexOf(" ", start);
    if (boundary >= 0 && boundary < focus.start) start = boundary + 1;
    else {
      const previous = text.lastIndexOf(" ", start);
      if (focus.end - previous - 1 <= maxSpan) start = previous + 1;
      else if (/[\uDC00-\uDFFF]/.test(text[start])) start++;
    }
  }
  let stop = Math.min(text.length, start + budget);
  stop = Math.max(stop, focus.end);
  if (stop < text.length) {
    const boundary = text.lastIndexOf(" ", stop);
    if (boundary >= focus.end) stop = boundary;
    else if (/[\uDC00-\uDFFF]/.test(text[stop])) stop--;
  }
  return (start ? "…" : "") + text.slice(start, stop) + (stop < text.length ? "…" : "");
}

// A run of unmatched "<" in Markdown must cost only one scan of the tail.
function stripTags(source: string) {
  let start = 0,
    result = "";
  for (let i = source.indexOf("<"); i >= 0; i = source.indexOf("<", i + 1)) {
    const end = source.indexOf(">", i + 1);
    if (end < 0) break;
    if (end === i + 1) continue;
    result += source.slice(start, i) + " ";
    start = end + 1;
    i = end;
  }
  return result + source.slice(start);
}
