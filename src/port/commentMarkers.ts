import { parseDocument } from "htmlparser2";
import { decodeHTML } from "entities";
import type { ChildNode } from "domhandler";

// Source markers sometimes span several inline elements. Read only visible
// text on an already-permitted page. Never use macro parameters or attributes
// as surrounding text, or merge disjoint islands of text across other prose.
export function markerContexts(storage: string) {
  const doc = parseDocument(storage, { xmlMode: true, decodeEntities: false });
  let text = "";
  const spans = new Map<string, { start: number; end: number; split: boolean }>();
  function visit(node: ChildNode) {
    if (node.type === "text") {
      text += decodeHTML(node.data);
      return;
    }
    if (
      !("attribs" in node) ||
      /^(script|style|ri:|ac:(?:parameter|placeholder|plain-text-body|structured-macro|macro|image))/.test(node.name)
    )
      return;
    const start = text.length;
    for (const child of node.children) visit(child);
    const key = node.name === "ac:inline-comment-marker" && node.attribs["ac:ref"];
    if (!key || start === text.length) return;
    const prior = spans.get(key);
    spans.set(key, {
      start: prior?.start ?? start,
      end: text.length,
      split: !!prior && (prior.split || !!text.slice(prior.end, start).trim()),
    });
  }
  for (const child of doc.children) visit(child);
  return (id: string) => {
    const hit = spans.get(id);
    if (!hit || hit.split) return;
    const { start, end } = hit;
    const marker = text.slice(start, end).trim();
    if (!marker) return;
    return { marker, prefix: text.slice(Math.max(0, start - 48), start), suffix: text.slice(end, end + 48) };
  };
}
