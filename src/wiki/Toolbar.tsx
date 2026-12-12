import React, { useEffect, useState } from "react";
import { EditorView } from "@codemirror/view";
import { yUndoManagerKeymap } from "y-codemirror.next";
import { Icon } from "../ui";
import { lineStyle, toggleInline } from "./format";
import type { OpenPicker, Picker } from "./visual";

export function Toolbar({ view, open }: { view: EditorView; open: OpenPicker }) {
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
  const svg = (d: string) => <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={d} /></svg>;
  return (
    <div className="wr-tools" role="group" aria-label="Page formatting">
      {tool("Undo (Ctrl+Z)", svg("M5 2 2 5l3 3M2 5h7a4 4 0 0 1 0 8H6"), undo(false))}
      {tool("Redo (Ctrl+Shift+Z)", svg("m11 2 3 3-3 3m3-3H7a4 4 0 0 0 0 8h3"), undo(true))}
      <i className="wr-sep" />
      <select aria-label="Text style" value={heading} onChange={(e) => { line(e.target.value)(); setHeading(e.target.value); view.focus(); }}>
        <option value="">Normal text</option>
        {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={"#".repeat(n) + " "}>Heading {n}</option>)}
      </select>
      {tool("Bold (Ctrl+B)", <b>B</b>, format("**"))}
      {tool("Italic (Ctrl+I)", <i>I</i>, format("*"))}
      {tool("Strikethrough", <s>S</s>, format("~~"))}
      {tool("Inline code", svg("M5 4 1 8l4 4m6-8 4 4-4 4M9 2 7 14"), format("`"))}
      <i className="wr-sep" />
      {tool("Bulleted list", <Icon name="list" />, line("- "))}
      {tool("Numbered list", svg("M6 3h8M6 8h8M6 13h8M1 3l1-1v4M1 10c.5-1 2-1 2 0L1 13h2"), line("1. "))}
      {tool("Checklist", svg("M2 2h12v12H2zM5 8l2 2 4-5"), line("- [ ] "))}
      {tool("Indent", svg("M2 2h12M2 14h12M9 6h5M9 10h5M2 5l3 3-3 3"), line("indent"))}
      {tool("Outdent", svg("M2 2h12M2 14h12M9 6h5M9 10h5M5 5 2 8l3 3"), line("outdent"))}
      {tool("Quote", "❝", line("> "))}
      <i className="wr-sep" />
      {tool("Insert link (Ctrl+K)", <Icon name="link" />, pick("link"), true)}
      {tool("Insert table", svg("M1 2h14v12H1zM1 6h14M1 10h14M6 6v8"), pick("table"), true)}
      {tool("Insert image", svg("M1 2h14v12H1zM1 12l5-5 7 7M10 6h1v1h-1z"), pick("image"), true)}
      {tool("Insert a live list", <Icon name="live" />, pick("list"), true)}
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
      <div className="grow" />
      {tool("Document outline", <Icon name="menu" />, pick("outline"), true)}
    </div>
  );
}
