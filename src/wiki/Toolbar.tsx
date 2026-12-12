import React, { useEffect, useState } from "react";
import { EditorView } from "@codemirror/view";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { Bold, Code, Image, IndentDecrease, IndentIncrease, Italic, Link2, List, ListChecks, ListOrdered, ListTree, PanelRight, Quote, Redo2, SquareCheck, Strikethrough, Table2, Undo2 } from "lucide-react";
import { lineStyle, toggleInline } from "./format";
import type { OpenPicker, Picker } from "./visual";

export function Toolbar({ view, open, aside }: { view: EditorView; open: OpenPicker; aside: () => void }) {
  const [heading, setHeading] = useState("");
  useEffect(() => {
    const update = () => {
      const line = view.state.doc.lineAt(view.state.selection.main.head);
      setHeading(/^#{1,6} /.exec(line.text)?.[0] ?? "");
    };
    update();
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [view]);
  const tool = (label: string, node: React.ReactNode, fn: () => void, picker = false) => (
    <button type="button" aria-label={label} title={label} onMouseDown={(e) => e.preventDefault()}
      onClick={() => { fn(); if (!picker) view.focus(); }}>{node}</button>
  );
  const format = (mark: string) => () => view.dispatch(toggleInline(view.state, mark));
  const line = (s: string) => () => view.dispatch(lineStyle(view.state, s));
  const pick = (kind: Picker) => () => open({ kind });
  const undo = (redo: boolean) => () => yUndoManagerKeymap.find((k) => k.key === (redo ? "Mod-y" : "Mod-z"))?.run?.(view);

  return (
    <div className="wr-tools" role="group" aria-label="Page formatting">
      {tool("Undo (Ctrl+Z)", <Undo2 />, undo(false))}
      {tool("Redo (Ctrl+Shift+Z)", <Redo2 />, undo(true))}
      <i className="wr-sep" />
      <select aria-label="Text style" value={heading} onChange={(e) => { line(e.target.value)(); setHeading(e.target.value); view.focus(); }}>
        <option value="">Normal text</option>
        {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={"#".repeat(n) + " "}>Heading {n}</option>)}
      </select>
      {tool("Bold (Ctrl+B)", <Bold />, format("**"))}
      {tool("Italic (Ctrl+I)", <Italic />, format("*"))}
      {tool("Strikethrough", <Strikethrough />, format("~~"))}
      {tool("Inline code", <Code />, format("`"))}
      <i className="wr-sep" />
      {tool("Bulleted list", <List />, line("- "))}
      {tool("Numbered list", <ListOrdered />, line("1. "))}
      {tool("Checklist", <SquareCheck />, line("- [ ] "))}
      {tool("Indent", <IndentIncrease />, line("indent"))}
      {tool("Outdent", <IndentDecrease />, line("outdent"))}
      {tool("Quote", <Quote />, line("> "))}
      <i className="wr-sep" />
      {tool("Insert link (Ctrl+K)", <Link2 />, pick("link"), true)}
      {tool("Insert table", <Table2 />, pick("table"), true)}
      {tool("Insert image", <Image />, pick("image"), true)}
      {tool("Insert a live list", <ListChecks />, pick("list"), true)}
      <select aria-label="Insert content" value="" onChange={(e) => open({ kind: e.target.value as Picker })}>
        <option value="" disabled>+ Insert</option>
        <optgroup label="Work">
          <option value="issue">Issue reference</option><option value="list">Live list</option><option value="action">Action item</option><option value="mention">Mention</option><option value="date">Date</option>
        </optgroup>
        <optgroup label="Pages">
          <option value="page">Page link</option><option value="include">Live section</option><option value="properties">Properties</option><option value="file">File link</option>
        </optgroup>
        <optgroup label="Formatting">
          <option value="callout">Callout</option><option value="warning">Warning</option><option value="code">Code block</option><option value="rule">Divider</option>
        </optgroup>
      </select>
      <i className="wr-sep" />
      {tool("Toggle side column (Ctrl+Alt+A)", <PanelRight />, aside)}
      {tool("Document outline", <ListTree />, pick("outline"), true)}
    </div>
  );
}
