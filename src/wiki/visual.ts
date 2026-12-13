import { parseCreation } from "./creation";
import { parseQuarterBlock } from "./quarters";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AttendanceRead } from "./AttendanceRead";
import { parseMotion } from "./motion";
import { parseAttendance,type Attendance } from "./attendance";
// Visual editing is a projection. Keep the CodeMirror ranges, Y.Text, undo and
// agent-facing source identical when changing modes. Nothing is parsed to HTML
// and serialized back. Anything we don't recognize remains visible and editable.
import { StateField, type EditorState, type Range } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { Decoration, EditorView, WidgetType } from "@codemirror/view";
import { splitBlocks } from "../blocks/model";
import { GridWidget } from "./gridWidget";
import { gridOf } from "./table";

export type Picker = "creation" | "motion" | "attendance" | "link" | "image" | "list" | "page" | "include" | "date" | "mention" | "table" | "issue" | "outline" | "file" | "action" | "properties";
export interface Pick { kind: Picker | "callout" | "warning" | "code" | "rule"; source?: string; from?: number; url?: string }
export type OpenPicker = (pick: Pick) => void;

class Label extends WidgetType {
  constructor(readonly text: string, readonly cls: string) { super(); }
  override eq(o: Label) { return this.text === o.text && this.cls === o.cls; }
  override toDOM() {
    const el = document.createElement("span");
    el.className = "wr-mark " + this.cls;
    el.textContent = this.text;
    return el;
  }
  override ignoreEvent() { return false; }
}

class Tick extends WidgetType {
  constructor(readonly pos: number, readonly checked: boolean) { super(); }
  override eq(o: Tick) { return this.pos === o.pos && this.checked === o.checked; }
  override toDOM(v: EditorView) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = this.checked;
    input.setAttribute("aria-label", "Toggle checklist item in draft");
    input.onchange = () => {
      if (!/^\[[ xX]\]$/.test(v.state.sliceDoc(this.pos, this.pos + 3))) return;
      v.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: input.checked ? "x" : " " }, userEvent: "input.check" });
    };
    return input;
  }
}

const rollRoots = new WeakMap<HTMLElement, Root>();
class RollWidget extends WidgetType {
  constructor(readonly pick: Pick, readonly open: OpenPicker, readonly value: Attendance) { super(); }
  override eq(o: RollWidget) { return this.pick.from === o.pick.from && this.pick.source === o.pick.source; }
  override toDOM(view: EditorView) {
    const host = document.createElement("div");
    rollRoots.set(host, createRoot(host));
    this.updateDOM(host, view);
    return host;
  }
  override updateDOM(host: HTMLElement, view: EditorView) {
    const root = rollRoots.get(host);
    if (!root) return false;
    root.render(createElement(AttendanceRead, {
      value: this.value, edit: () => this.open(this.pick),
      mark: (i, status) => {
        const { from, source } = this.pick;
        if (from == null || !source || view.state.readOnly || view.state.sliceDoc(from, from + source.length) !== source) return;
        // Replace just this cell, leaving concurrent edits and source formatting intact.
        const line = view.state.doc.line(view.state.doc.lineAt(from).number + 2 + i);
        const cell = /^(?:(?:\\.|[^|\\])*\|){2}\s*/.exec(line.text);
        if (!cell) return;
        const start = line.from + cell[0].length;
        const end = start + this.value.people[i].mark.length;
        view.dispatch({ changes: { from: start, to: end, insert: status }, userEvent: "input.attendance" });
      },
    }));
    requestAnimationFrame(() => { if (host.isConnected) view.requestMeasure(); });
    return true;
  }
  override destroy(host: HTMLElement) {
    const root = rollRoots.get(host);
    rollRoots.delete(host);
    queueMicrotask(() => root?.unmount());
  }
}

type RenderWeek=(form:string,session:string)=>React.ReactNode;
class QuarterWidget extends WidgetType{
 constructor(readonly pick:Pick,readonly open:OpenPicker,readonly week:{form:string;session:string},readonly render:RenderWeek){super()}
 override eq(o:QuarterWidget){return this.pick.from===o.pick.from&&this.pick.source===o.pick.source}
 override toDOM(view:EditorView){
 const host=document.createElement("div");
 const root=createRoot(host);
 rollRoots.set(host,root);
 root.render(createElement("div",null,this.render(this.week.form,this.week.session),
 createElement("button",{type:"button",title:"Edit Working group attendance",className:"button",onClick:()=>this.open(this.pick)},"Change attendance view")));
 const observer=new ResizeObserver(()=>view.requestMeasure());
 observer.observe(host);
 this.cleanup=()=>observer.disconnect();
 return host
 }
 cleanup?:()=>void;
 override destroy(host:HTMLElement){
 this.cleanup?.();
 const root=rollRoots.get(host);rollRoots.delete(host);queueMicrotask(()=>root?.unmount());
 }
}
class EditBlock extends WidgetType {
  constructor(readonly pick: Pick, readonly open: OpenPicker, readonly title: string, readonly detail: string, readonly image?: string) { super(); }
  override eq(o: EditBlock) { return this.pick.from === o.pick.from && this.pick.source === o.pick.source; }
  override toDOM() {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "wr-block" + (this.image ? " wr-image" : "");
    el.title = "Edit " + this.title;
    if (this.image) {
      const img = el.appendChild(document.createElement("img"));
      img.loading = "lazy";
      img.alt = this.detail;
      img.src = this.image;
    } else {
      el.appendChild(document.createElement("strong")).textContent = this.title;
      el.appendChild(document.createElement("span")).textContent = this.detail;
    }
    el.appendChild(document.createElement("small")).textContent = this.image ? "Describe image" : "Edit";
    el.onclick = () => this.open(this.pick);
    return el;
  }
}

function project(state: EditorState, open: OpenPicker, renderWeek?:RenderWeek) {
  const { doc } = state;
  const parts: Range<Decoration>[] = [], hidden: Range<Decoration>[] = [];
  const hide = (from: number, to: number, widget?: WidgetType, block = false) => {
    if (to <= from) return;
    const d = Decoration.replace({ widget, block, inclusive: false }).range(from, to);
    parts.push(d);
    hidden.push(d);
  };
  const line = (at: number, cls: string) => parts.push(Decoration.line({ class: cls }).range(doc.lineAt(at).from));
  const mark = (from: number, to: number, cls: string, title?: string) => {
    if (from < to) parts.push(Decoration.mark({ class: cls, attributes: title ? { title } : {} }).range(from, to));
  };
  const source = doc.toString();
  const covered: { from: number; to: number }[] = [];
  for (const b of splitBlocks(source)) {
    if (b.type === "md") continue;
    const { from, to: end } = b.type === "embed" ? b.embed : b.t;
    const to = source[end - 1] === "\n" ? end - 1 : end;
    const raw = source.slice(from, to);
    if (b.type === "embed") {
      // Don't conceal a half-written fence or any text that follows it.
      if (!/\n[ \t]*(?:`{3,}|~{3,})\s*$/.test(raw)) continue;
      hide(from, to, new EditBlock({ kind: "list", from, source: raw }, open,
        "Live " + b.embed.kind, b.embed.query || "All " + b.embed.kind), true);
    } else {
      hide(from, to, new EditBlock({ kind: "include", from, source: raw }, open, "From page", b.t.ref), true);
    }
    covered.push({ from, to });
  }
  let index = 0;
  syntaxTree(state).iterate({ enter(n) {
    const { from, to, name } = n;
    while (covered[index]?.to <= from) index++;
    if (covered[index] && covered[index].from <= from && to <= covered[index].to) return false;
    switch (name) {
      case "Table": {
        const grid = gridOf(source.slice(from, to));
        if (grid && doc.lineAt(from).from === from && grid.rows.length * grid.rule.length <= 1200) {
          hide(from, to, new GridWidget(from, grid), true);
        } else {
          line(from, "wr-preserved");
        }
        return false;
      }
      case "HTMLBlock": case "CommentBlock": case "HTMLTag":
        mark(from, to, "wr-literal", "Original source preserved. Use Markdown to edit the markup.");
        return false;
      case "FencedCode": case "CodeBlock": {
        const raw=source.slice(from,to);
        const motion=parseMotion(raw);
        if(motion && doc.lineAt(from).from===from){
          hide(from,to,new EditBlock({kind:"motion",from,source:raw},open,"Motion",motion.outcome+" · "+motion.question),true);
          return false;
        }
        const week=parseQuarterBlock(raw);
        if(week&&doc.lineAt(from).from===from){
          hide(from,to,renderWeek?new QuarterWidget({kind:"attendance",from,source:raw},open,week,renderWeek):new EditBlock({kind:"attendance",from,source:raw},open,"Working group attendance",week.session||"Whole meeting"),true);
          return false;
        }
        const roll=parseAttendance(raw);
        if(roll && doc.lineAt(from).from===from){
          hide(from,to,new RollWidget({kind:"attendance",from,source:raw},open,roll),true);
          return false;
        }
        for (let i = doc.lineAt(from).number; i <= doc.lineAt(to).number; i++) line(doc.line(i).from, "wr-code");
        return false;
      }
      case "HorizontalRule": hide(from, to, new Label("", "wr-rule")); return false;
      case "ATXHeading1": case "ATXHeading2": case "ATXHeading3": case "ATXHeading4": case "ATXHeading5": case "ATXHeading6":
        line(from, "wr-heading wr-h" + name.at(-1));
        break;
      case "HeaderMark": hide(from, source[to] === " " ? to + 1 : to); break;
      case "QuoteMark": {
        line(from, "wr-quote");
        const end = source[to] === " " ? to + 1 : to;
        const alert = /^\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]/i.exec(source.slice(end, end + 14));
        if (alert) hide(from, end + alert[0].length, new Label(alert[1].toUpperCase(), "wr-alert"));
        else hide(from, end);
        break;
      }
      case "ListMark": {
        const task = /^\s+\[[ xX]\]\s/.test(source.slice(to, to + 7));
        if (task) hide(from, to + 1);
        else if (!/\d/.test(source[from])) hide(from, to, new Label("•", "wr-bullet"));
        break;
      }
      case "TaskMarker": hide(from, to, new Tick(from, source[from + 1] !== " ")); break;
      case "InlineCode":
        mark(from, to, "wr-inline-code");
        break;
      case "StrongEmphasis": mark(from, to, "wr-bold"); break;
      case "Emphasis": mark(from, to, "wr-italic"); break;
      case "Strikethrough": mark(from, to, "wr-strike"); break;
      case "EmphasisMark": case "StrikethroughMark": case "CodeMark": hide(from, to); break;
      case "Link": {
        if (doc.lineAt(from).from === from && doc.lineAt(to).to === to) {
          const raw = source.slice(from, to);
          const creation = parseCreation(raw);
          if (creation) {
            hide(from, to, new EditBlock({ kind: "creation", from, source:raw }, open, "Template link", creation.label), true);
            return false;
          }
        }
        const url = n.node.getChild("URL");
        if (url) {
          const stop = source.lastIndexOf("](", url.from);
          if (stop > from && stop < to) {
            mark(from, to, "wr-link", source.slice(url.from, url.to));
            hide(from, from + 1); hide(stop, to);
            return false;
          }
        }
        if (source[from - 1] === "[" && source[to] === "]") {
          hide(from - 1, from + 1); hide(to - 1, to + 1);
          mark(from + 1, to - 1, "wr-link");
          return false;
        }
        break;
      }
      case "Image": {
        // Only fetch local Stoke binaries here. Unrecognized image URLs remain source.
        const raw = source.slice(from, to);
        const m = /^!\[([^\]\n]*)\]\((\/fhir\/Binary\/[A-Za-z0-9.-]+)\)$/.exec(raw);
        if (m) hide(from, to, new EditBlock({ kind: "image", source: raw, from, url: m[2] }, open, "Image", m[1], m[2]));
        return false;
      }
    }
  } });
  return { visible: Decoration.set(parts, true), atomic: Decoration.set(hidden, true) };
}

export function visualProjection(open: OpenPicker, renderWeek?:RenderWeek) {
  return StateField.define({
    create: (s) => project(s, open,renderWeek),
    update: (prev, tr) => tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state) ? project(tr.state, open,renderWeek) : prev,
    provide: (field) => [
      EditorView.decorations.from(field, (p) => p.visible),
      EditorView.atomicRanges.of((v) => v.state.field(field).atomic),
    ],
  });
}
