// Action items: checklist lines that name a person (docs/page-blocks.md, "Action items"). Pure:
// the proxy indexes them on every page and draft write, the renderer ties each box to its item,
// the Inbox and the `actions` list read the index.
//
//   - [ ] @anne Draft the new FMG charter by 2027-01-07
//   - [x] @anne Book the room
//
// The line in the page's Markdown is the only source of truth: an action item is not an issue
// (no key, no workflow, no board). The first @handle that names an account is the owner; "by
// <date>" (ISO, or "Jan 7, 2027") is the due date; the box is done or not. Plain "- [ ]" lines
// without a person stay plain checkboxes unless prefixed with “Unassigned:”. Lines inside code fences are text.
//
// Stored by the proxy as an `action-item` extension per item on the Composition (id, text, owner,
// due, done, and index: a Coding system = <NS>/Practitioner/<owner>, code = done, which the
// action-owner-done SearchParameter indexes so owner and state match within one item). The id is stable across edits: each write matches the items to the ones stored on
// the version before it (same line, else same owner and text, else same text), and only a new
// item gets a new id.
import { cellLines, cells } from "../wiki/table";
import { NS } from "../model";
import { parseWhen } from "./properties";

export const EXT_ACTION = `${NS}/StructureDefinition/action-item`;
/** The index token's system for an owner: the Practitioner's absolute URL (Coding.system is an absolute URI). */
export const ownerSystem = (practitioner: string) => `${NS}/Practitioner/${practitioner}`;

export interface ChecklistItem {
  /** 0-based line in the Markdown, and the line as written. */
  line: number; raw: string;
  /** UTF-16 position of a cell checkbox in this row. */
  column?: number;
  done: boolean;
  /** The first @handle that names an account (Practitioner id). */
  owner?: string;
  /** Due day (YYYY-MM-DD) from "by <date>". */
  due?: string;
  /** The line without the box (as written, handles and date included). */
  text: string;
}

const ITEM = /^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*)$/;
const BY = /\s+(?:by|due)\s+((?:\d{4}-\d{2}-\d{2})|(?:[A-Z][a-z]{2,8}\.? \d{1,2},? \d{4}))\.?\s*$/i;

/** Checklist lines of a page, with or without a person. `person` resolves a handle to a Practitioner id. */
export function checklistItems(md: string, person: (handle: string) => string | undefined): ChecklistItem[] {
  const out: ChecklistItem[] = [];
  let fence: string | undefined;
  md.split("\n").forEach((line, i) => {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) { fence = fence ? (line.trim().startsWith(fence) ? undefined : fence) : f[1]; return; }
    if (fence) return;
    const add = (text: string, done: boolean, column?: number) => {
      const by = BY.exec(text);
      const due = by ? parseWhen(by[1])?.day : undefined;
      const owner = explicitlyUnassigned(text) ? undefined : [...text.matchAll(/(?:^|[^\w`/])@([A-Za-z0-9][\w-]{0,38})/g)].map((x) => person(x[1])).find(Boolean);
      out.push({ line: i, raw: line, done, text, ...(column != null ? {column} : {}), ...(owner ? { owner } : {}), ...(due ? { due } : {}) });
    };
    const m = ITEM.exec(line);
    if (m) add(m[4].trim(), m[2] !== " ");
    else if (/^ {0,3}\|.*(?:[☐☑]|\[[ xX]\])/.test(line)) {
      for (const cell of cells(line, 0) ?? []) {
        for (const part of cellLines(cell.value)) if (part.mark) add(part.text.trim(),part.checked,cell.from + part.at);
      }
    }
  });
  return out;
}

const explicitlyUnassigned = (text: string) => /^unassigned:\s+\S/i.test(text);
export const isAction = (x: ChecklistItem) => Boolean(x.owner) || explicitlyUnassigned(x.text);

/** A roster checkbox should not appear as an assignment in somebody’s Inbox,
 * even when the author names a person with a handle. */
export function actionItems(md: string, person: (handle: string) => string | undefined) {
  const roster = new Set<number>();
  let level = 0, fence = "";
  md.split("\n").forEach((line, i) => {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (mark) fence = fence ? (mark[1].startsWith(fence) ? "" : fence) : mark[1];
    if (fence) return;
    const heading = /^ {0,3}(#{1,6})\s+(.+)/.exec(line);
    if (heading && (!level || heading[1].length <= level)) {
      level = /^(attendance|attendees|roll call|apologies|regrets)\b/i.test(heading[2]) ? heading[1].length : 0;
    }
    if (level) roster.add(i);
  });
  return checklistItems(md, person).filter((x) => !roster.has(x.line) && isAction(x));
}

/** The line with its box set. */
export const setDone = (line: string, done: boolean) => line.replace(ITEM, (_m, a, _b, c, d) => `${a}${done ? "x" : " "}${c}${d}`);

// ---------- the stored index ----------
export interface StoredItem { id: string; text: string; owner?: string; due?: string; done: boolean }

export function actionExtension(x: StoredItem): any {
  return {
    url: EXT_ACTION,
    extension: [
      { url: "id", valueString: x.id },
      { url: "text", valueString: x.text },
      ...(x.owner ? [{ url: "owner", valueReference: { reference: `Practitioner/${x.owner}` } }] : []),
      ...(x.due ? [{ url: "due", valueDate: x.due }] : []),
      { url: "done", valueBoolean: x.done },
      // Owner and state together, for action-owner-done=<NS>/Practitioner/<id>|false.
      ...(x.owner ? [{ url: "index", valueCoding: { system: ownerSystem(x.owner), code: String(x.done) } }] : []),
    ],
  };
}
export function actionsOf(c: any): StoredItem[] {
  return (c?.extension || []).filter((e: any) => e.url === EXT_ACTION).map((e: any) => {
    const part = (u: string) => e.extension?.find((x: any) => x.url === u);
    return {
      id: part("id")?.valueString ?? "", text: part("text")?.valueString ?? "",
      owner: part("owner")?.valueReference?.reference?.replace(/^Practitioner\//, ""), due: part("due")?.valueDate,
      done: part("done")?.valueBoolean === true,
    };
  });
}

/** Text without the box state, handles kept: the line's identity for matching across versions. */
const ident = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Give each item an id: the id of the matching item stored on the previous version (same text,
 * else same owner and nearly the same text, else the same position among the items), or a new one.
 */
export function assignIds(items: ChecklistItem[], prev: StoredItem[], newId: (item: ChecklistItem) => string = () => Math.random().toString(36).slice(2, 10)): StoredItem[] {
  const free = new Map(prev.map((p) => [p.id, p]));
  const take = (p?: StoredItem) => { if (p) free.delete(p.id); return p?.id; };
  const ids: (string | undefined)[] = items.map((it) => take([...free.values()].find((p) => ident(p.text) === ident(it.text))));
  items.forEach((it, k) => {
    if (ids[k]) return;
    const words = (s: string) => new Set(ident(s).split(" "));
    const w = words(it.text);
    const close = [...free.values()].find((p) => p.owner === it.owner && (() => { const pw = words(p.text); const both = [...w].filter((x) => pw.has(x)).length; return both / Math.max(w.size, pw.size) >= 0.6; })());
    ids[k] = take(close);
  });
  return items.map((it, k) => ({ id: ids[k] ?? newId(it), text: it.text, ...(it.owner ? { owner: it.owner } : {}), ...(it.due ? { due: it.due } : {}), done: it.done }));
}

/** Set the box of one item (by its text, as stored) in a page's Markdown; undefined when no line has that text. */
export function tickInMarkdown(md: string, text: string, done: boolean): string | undefined {
  const lines = md.split("\n");
  const hits = checklistItems(md, () => undefined).filter(item => item.text === text);
  if (hits.length !== 1) return;
  const {line, column} = hits[0];
  const row = lines[line];
  if (column == null) lines[line] = setDone(row, done);
  else if (row[column] === "[") lines[line] = row.slice(0,column+1) + (done ? "x" : " ") + row.slice(column+2);
  else lines[line] = row.slice(0,column) + (done ? "☑" : "☐") + row.slice(column+1);
  return lines.join("\n");
}
