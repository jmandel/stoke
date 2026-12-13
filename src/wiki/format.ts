// Commands used by both the visual toolbar and keyboard shortcuts. These are
// ordinary text transactions, so another tab can edit the same draft in source.
import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { ySyncFacet } from "y-codemirror.next";
import { attendanceChanges } from "./attendance";
import { jiraTarget } from "../port/links";
import type { Pick, Picker } from "./visual";

export function toggleInline(state: EditorState, mark: string): TransactionSpec {
  let { from, to } = state.selection.main;
  const text = state.sliceDoc(from, to);
  if (text.trim()) {
    from += text.length - text.trimStart().length;
    to -= text.length - text.trimEnd().length;
  }
  const n = mark.length;
  const around = from >= n && state.sliceDoc(from - n, from) === mark && state.sliceDoc(to, to + n) === mark;
  if (!around && to - from > n * 2 && text.trim().startsWith(mark) && text.trim().endsWith(mark)) {
    from += n;
    to -= n;
  } else if (!around) {
    const placeholder = from === to ? "text" : "";
    return {
      changes: [{ from, insert: mark + placeholder }, { from: to, insert: mark }],
      selection: { anchor: from + n, head: to + n + placeholder.length },
      userEvent: "input.format",
    };
  }
  return {
    changes: [{ from: from - n, to: from }, { from: to, to: to + n }],
    selection: { anchor: from - n, head: to - n }, userEvent: "input.format",
  };
}

export function lineStyle(state: EditorState, prefix: string): TransactionSpec {
  const { doc, selection: { main: { from, to } } } = state;
  const start = doc.lineAt(from).number, end = doc.lineAt(to > from ? to - 1 : to).number;
  const changes = [];
  for (let i = start; i <= end; i++) {
    const line = doc.line(i);
    const indent = /^\s*/.exec(line.text)![0];
    const at = line.from + indent.length;
    if (prefix === "indent" || prefix === "outdent") {
      if (prefix === "indent") changes.push({ from: line.from, insert: "  " });
      else changes.push({ from: line.from, to: line.from + Math.min(2, indent.length) });
      continue;
    }
    const before = /^(?:#{1,6} |(?:[-*+]|\d+\.) (?:\[[ xX]\] )?|> )/.exec(line.text.slice(indent.length))?.[0] ?? "";
    const value = prefix === "1. " ? (i - start + 1) + ". " : prefix;
    changes.push({ from: at, to: at + before.length, insert: value });
  }
  const spec = state.changes(changes);
  return {
    changes: spec, selection: { anchor: spec.mapPos(from, 1), head: spec.mapPos(to, 1) },
    userEvent: "input.format",
  };
}

export function insertBlock(markdown: string, before: string, after: string) {
  const lead = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const tail = after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
  return lead + markdown + tail;
}

/** Same link rules for Insert and HTML paste. Keep Markdown and table delimiters out of destinations. */
export function linkDestination(url: string) {
  if (!/^(https?:\/\/|mailto:|\/(?!\/))[^\s\x00-\x1f<>\\]+$/i.test(url)) return;
  return url.replaceAll("(", "%28").replaceAll(")", "%29").replaceAll("|", "%7C");
}

export function issueKey(url: string) {
  const jira = jiraTarget(url);
  if (jira && "key" in jira) return jira.key;
  return /^(?:https?:\/\/[^\s/]+)?\/browse\/([A-Z][A-Z0-9_]+-\d+)\b/.exec(url)?.[1];
}

/** A dialog may stay open while other people edit. Follow positions using Yjs.
 * Never overwrite a concurrent edit. A roll can update independent rows. */
export function insertionPoint(view: EditorView, pick: Pick) {
  const { state } = view;
  const from = pick.from ?? state.selection.main.from;
  const to = pick.from == null ? state.selection.main.to : from + (pick.source?.length ?? 0);
  const selected = state.sliceDoc(from, to);
  const sync = state.facet(ySyncFacet);
  const anchor = sync.toYPos(from, 1);
  const head = to === from ? anchor : sync.toYPos(to, -1);
  return {
    ...pick, kind: pick.kind as Picker, selected,
    apply(text: string, block = false) {
      let a = sync.fromYPos(anchor).pos, b = sync.fromYPos(head).pos;
      const s = view.state;
      if (b < a || s.readOnly) return false;
      const current = s.sliceDoc(a, b);
      if (pick.kind === "attendance" && pick.source && pick.source === selected) {
        const edits = attendanceChanges(selected, current, text);
        if (edits) {
          if (edits.length) view.dispatch({
            changes: edits.map(({ from, to, insert }) => ({ from: a + from, to: a + to, insert })),
            userEvent: "input.attendance",
          });
          return true;
        }
      }
      if (current !== selected) return false;
      // Block insertions belong after the current paragraph. Never replace a
      // selection with an unrelated live list, table, image or divider.
      if (block && pick.from == null && !["callout", "warning", "code"].includes(pick.kind) && (a !== b || s.doc.lineAt(b).text.trim())) {
        a = b = s.doc.lineAt(b).to;
      }
      const insert = block && pick.from == null
        ? insertBlock(text, s.sliceDoc(Math.max(0, a - 2), a), s.sliceDoc(b, b + 2))
        : text;
      view.dispatch({ changes: { from: a, to: b, insert }, selection: { anchor: a + insert.length }, scrollIntoView: true, userEvent: "input.insert" });
      return true;
    },
  };
}
export type InsertionPoint = ReturnType<typeof insertionPoint>;

// JSON.parse validates the syntax only. Re-serializing the parsed result would
// change FHIR decimal precision, large numbers, escape sequences and key order.
export function jsonDocument(text: string) {
  if (!/^\s*[{\[]/.test(text)) return false;
  try { JSON.parse(text); return true; } catch { return false; }
}

export function indentJson(input: string) {
  JSON.parse(input);
  const tokens = input.match(/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g)!;
  let depth = 0, output = "";
  const indent = () => "\n" + "  ".repeat(depth);
  for (const [i, token] of tokens.entries()) {
    if (token === "{" || token === "[") {
      if (++depth > 100) throw Error("Too deeply nested to format. Insert without formatting.");
      output += token;
      if (!/^[}\]]$/.test(tokens[i+1])) output += indent();
    } else if (token === "}" || token === "]") {
      depth--;
      if (!/^[{\[]$/.test(tokens[i-1])) output += indent();
      output += token;
    } else if (token === ",") output += "," + indent();
    else output += token === ":" ? ": " : token;
    if (output.length > 2_000_000) throw Error("Too large to format. Insert without formatting.");
  }
  return output;
}

export function codeBlock(text: string, language = "") {
  let length = 3;
  for (const run of text.matchAll(/^[ \t]*(`{3,})/gm)) length = Math.max(length, run[1].length+1);
  const fence = "`".repeat(length);
  return fence + language + "\n" + text + (text.endsWith("\n") ? "" : "\n") + fence;
}

// Do not reinterpret a sentence, a bare issue key or a single bullet.
export function markdownBlock(text: string) {
  return /^ {0,3}(?:#{1,6}[ \t]+\S|(?:`{3,}|~{3,})[^\n]*\n|>\s+\S|[-*+] \[[ xX]\] )/.test(text) ||
    /^ {0,3}(?:[-*+]|\d+\.)[ \t]+.+\n {0,3}(?:[-*+]|\d+\.)[ \t]+/.test(text) ||
    /^\|.*\|[ \t]*\n\|[ :|-]*-[ :|-]*\|/.test(text);
}
