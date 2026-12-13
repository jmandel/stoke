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

// Use the rendered sentence under a tap. Keep ranges inside a single block,
// including across emphasis, and let the normal quote index reject widgets.
export function sentenceAt(root: HTMLElement, x: number, y: number, version: string) {
  const doc = document as Document & { caretRangeFromPoint?: (x:number,y:number)=>Range|null };
  const caret = doc.caretPositionFromPoint?.(x,y);
  const range = caret ? null : doc.caretRangeFromPoint?.(x,y);
  const node = caret?.offsetNode ?? range?.startContainer;
  if (!(node instanceof Text) || !root.contains(node)) return;
  const block = node.parentElement?.closest(".cm-line,p,li,h1,h2,h3,h4,h5,h6,td,th,pre,blockquote");
  if (!block || !root.contains(block)) return;
  const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const nodes: {node: Text; start:number}[] = [];
  let text = "", offset = -1;
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    if (n === node) offset = text.length + (caret?.offset ?? range!.startOffset);
    nodes.push({node:n as Text, start:text.length});
    text += n.textContent;
  }
  if (offset < 0 || !text.trim()) return;
  const part = new Intl.Segmenter("en", {granularity:"sentence"}).segment(text).containing(Math.min(text.length-1,offset));
  if (!part || !part.segment.trim()) return;
  const from = part.index + part.segment.length - part.segment.trimStart().length;
  const end = part.index + part.segment.trimEnd().length;
  const first = nodes.find(t => t.start+t.node.length > from)!;
  const last = nodes.find(t => t.start+t.node.length >= end)!;
  const selected = new Range();
  selected.setStart(first.node,from-first.start);
  selected.setEnd(last.node,end-last.start);
  if (![...selected.getClientRects()].some(r=>x>=r.left-4 && x<=r.right+4 && y>=r.top-5 && y<=r.bottom+5)) return;
  return textIndex(root).capture(selected,version);
}
