import { locate, type Quote } from "../../src/wiki/threads";

// CSS highlights leave the Markdown DOM (and React checkbox portals) intact.
// Index rendered prose, never mutable results in an embedded query.
export function textIndex(root: HTMLElement) {
  const nodes: { node: Text; start: number }[] = [];
  let text = "";
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const node = n as Text;
    if (
      !node.length ||
      !node.parentElement?.closest(".markdown, .cm-line") ||
      node.parentElement.closest(".folio-list, .cm-widgetBuffer, .cm-ySelectionInfo, [contenteditable=false]")
    )
      continue;
    nodes.push({ node, start: text.length });
    text += node.data;
  }
  function capture(range: Range, version: string): Quote | undefined {
    if (range.collapsed || !root.contains(range.commonAncestorContainer)) return;
    const first = nodes.find((x) => x.node === range.startContainer);
    const last = nodes.find((x) => x.node === range.endContainer);
    if (!first || !last) return;
    const start = first.start + range.startOffset,
      end = last.start + range.endOffset;
    const exact = text.slice(start, end);
    if (!exact.trim() || exact !== range.toString()) return;
    return { version, exact, prefix: text.slice(Math.max(0, start - 48), start), suffix: text.slice(end, end + 48) };
  }
  let compact: { text: string; offsets: number[] } | undefined;
  // HTML layout folds runs of spaces and line breaks. Keep a reverse offset
  // map for normalized matches, so the highlight still uses actual DOM nodes.
  const normalize = (s: string) => s.replace(/\s+/g, " ");
  function find(q: Quote) {
    const passage = q.marker ?? q.exact;
    let start = locate(text, { ...q, exact: passage });
    let end: number;
    if (start === undefined) {
      if (!compact) {
        const offsets: number[] = [];
        for (let i = 0; i < text.length; i++) {
          if (i && /\s/.test(text[i]) && /\s/.test(text[i - 1])) continue;
          offsets.push(i);
        }
        offsets.push(text.length);
        compact = { text: normalize(text), offsets };
      }
      const exact = normalize(passage);
      const hit = locate(compact.text, {
        exact,
        version: q.version,
        prefix: normalize(q.prefix),
        suffix: normalize(q.suffix),
      });
      if (hit === undefined) return;
      start = compact.offsets[hit];
      end = compact.offsets[hit + exact.length];
    } else end = start + passage.length;
    const from = start;
    const first = nodes.find((x) => x.start + x.node.length > from);
    const last = nodes.find((x) => x.start + x.node.length >= end);
    if (!first || !last) return;
    const range = new Range();
    range.setStart(first.node, start - first.start);
    range.setEnd(last.node, end - last.start);
    return range;
  }
  return { capture, find };
}
