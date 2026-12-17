import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import { linkDestination } from "./format";

// Resolve the same Markdown span the visual projection renders, even when
// multiple links with identical labels share a line.
export function editorLink(state: EditorState, at: number) {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(at, side);
    while (node && node.name !== "Link") node = node.parent;
    if (!node) continue;
    const { from, to } = node;
    const url = node.getChild("URL");
    if (!url) {
      if (from < 1 || state.sliceDoc(from - 1, from + 1) !== "[[" || state.sliceDoc(to - 1, to + 1) !== "]]")
        continue;
      const label = state.sliceDoc(from + 1, to - 1);
      return { from: from - 1, source: state.sliceDoc(from - 1, to + 1), label, rawLabel: label };
    }
    const stop = node.getChildren("LinkMark")[1]?.from;
    if (!stop || state.sliceDoc(stop, stop + 2) !== "](") continue;
    const rawLabel = state.sliceDoc(from + 1, stop);
    const href = state.sliceDoc(url.from, url.to);
    return {
      from,
      source: state.sliceDoc(from, to),
      rawLabel,
      label: rawLabel.replace(/\\([[\]\\])/g, "$1"),
      href: href.startsWith("<") && href.endsWith(">") ? href.slice(1, -1) : href,
      suffix: state.sliceDoc(url.to, to),
    };
  }
}
export type EditorLink = NonNullable<ReturnType<typeof editorLink>>;
export function updateLink(link: EditorLink, label: string, url: string) {
  const safe = linkDestination(url.trim());
  if (!safe || !label.trim() || /[\r\n]/.test(label)) return;
  const text = link.href && label === link.label ? link.rawLabel : label.replace(/[[\]\\]/g, "\\$&");
  return "[" + text + "](" + safe + (link.suffix ?? ")");
}
