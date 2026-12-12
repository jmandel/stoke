// Source lines for rendered Markdown, so the page editor's Write and Preview panes can scroll
// together (src/wiki/scrollSync.ts). The preview's top-level blocks carry data-source-line (the
// 0-based line of the page's Markdown they start on); a scroll position maps between the panes by
// line, interpolated between the two neighbouring tagged blocks. Pure: no DOM.
import type { Marked } from "marked";

/** A tagged block: the source line it starts on and its offset from the top of the scrolled content. */
export interface Anchor { line: number; top: number }

/**
 * Markdown without <!-- hints --> (as the page shows it), and the source line of each of its lines
 * (a hint over several lines removes lines).
 */
export function stripComments(text: string): { text: string; lineOf: (line: number) => number } {
  const cuts: { at: number; removed: number }[] = []; // from stripped line `at` on, `removed` more lines were taken out
  let out = "", last = 0, removed = 0;
  for (const m of text.matchAll(/<!--[\s\S]*?-->/g)) {
    out += text.slice(last, m.index);
    last = m.index! + m[0].length;
    const n = m[0].split("\n").length - 1;
    if (n) { removed += n; cuts.push({ at: out.split("\n").length - 1, removed }); }
  }
  out += text.slice(last);
  return {
    text: out,
    lineOf: (line) => {
      let r = 0;
      for (const c of cuts) { if (c.at < line) r = c.removed; else break; }
      return line + r;
    },
  };
}

/**
 * Render Markdown one top-level block at a time, the first element of each tagged with
 * data-source-line="<lineOf(its line in text)>". Reference definitions apply page-wide as usual.
 */
export function renderWithSourceLines(m: Marked, text: string, lineOf: (line: number) => number): string {
  const tokens = m.lexer(text);
  let cursor = 0, line = 0, html = "";
  for (const tok of tokens) {
    const at = text.indexOf(tok.raw, cursor);
    if (at >= 0) { line += countLines(text, cursor, at); cursor = at; }
    const out = m.parser(Object.assign([tok], { links: tokens.links }) as any) as string;
    html += out.replace(/^(\s*<[a-zA-Z][\w-]*)/, `$1 data-source-line="${lineOf(line)}"`);
    if (at >= 0) { line += countLines(text, at, at + tok.raw.length); cursor = at + tok.raw.length; }
  }
  return html;
}

function countLines(s: string, from: number, to: number) {
  let n = 0;
  for (let i = s.indexOf("\n", from); i >= 0 && i < to; i = s.indexOf("\n", i + 1)) n++;
  return n;
}

/** Anchors in line order with offsets that never go back (blocks out of flow or hidden are dropped). */
export function monotonic(anchors: Anchor[]): Anchor[] {
  const out: Anchor[] = [];
  for (const a of [...anchors].sort((x, y) => x.line - y.line || x.top - y.top)) {
    const prev = out[out.length - 1];
    if (prev && (a.top < prev.top || a.line === prev.line)) continue;
    out.push(a);
  }
  return out;
}

/** The offset where a (fractional) source line sits: linear between the neighbouring anchors. */
export function offsetForLine(anchors: Anchor[], line: number): number {
  if (!anchors.length) return 0;
  if (line <= anchors[0].line) return anchors[0].top;
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1], b = anchors[i];
    if (line < b.line) return a.top + ((line - a.line) / (b.line - a.line)) * (b.top - a.top);
  }
  return anchors[anchors.length - 1].top;
}

/** The (fractional) source line at an offset: the inverse of offsetForLine. */
export function lineForOffset(anchors: Anchor[], top: number): number {
  if (!anchors.length) return 0;
  if (top <= anchors[0].top) return anchors[0].line;
  for (let i = 1; i < anchors.length; i++) {
    const a = anchors[i - 1], b = anchors[i];
    if (top < b.top) return a.line + ((top - a.top) / (b.top - a.top)) * (b.line - a.line);
  }
  return anchors[anchors.length - 1].line;
}
