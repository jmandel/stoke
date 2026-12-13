import { validViewId } from "../views";
// The page editor's help with the building blocks (docs/page-blocks.md): it checks the Markdown as
// you type (underlining unknown kinds, fields, columns, properties, forms, templates and pages,
// with "did you mean") and completes inside live lists (the query bar's typeahead), in the
// Properties section (declared keys and their values), and after [[ (page titles, then #sections).
// Pure CodeMirror extensions over a vocabulary the page loads once (useEditorVocab).
import { linter, type Diagnostic } from "@codemirror/lint";
import { autocompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import type { Extension } from "@codemirror/state";
import { parseQuery } from "../query";
import { dateValues, suggest, FIELDS as ISSUE_FIELDS, type Suggestion, type Vocab } from "../querySuggest";
import { EMBED_KINDS, countSpec, isEmbedKind, splitBlocks, splitTop, pageLinksOf, type Embed, type EmbedKind } from "./model";
import { LIST_KINDS, planCount } from "./resolve";
import { PROP_TYPES, didYouMean, propKey, propLines, propSchema, typeProp, type PropDef } from "./properties";
import type { Tracker } from "../model";

/** What the editor knows about the workspace (loaded once per editor; src/blocks/useEditorVocab). */
export interface EditorVocab {
  spaces: { key: string; name: string }[];
  /** Trackers: keys, workflow names and fields for `issues` lists. */
  trackers: Tracker[];
  users: { login?: string; name: string; id: string }[];
  /** Templates by title, with the properties each declares. */
  templates: { id: string; title: string; schema: PropDef[] }[];
  forms: { title: string; questions: string[] }[];
  /** Published pages: title and section titles. */
  pages: { id: string; title: string; sections: string[] }[];
  /** The template this page was made from (its declarations check the Properties section). */
  ownTemplate?: string;
  /** Where the help lives (the in-app help page). */
  helpHref: string;
}

const HELP = { lists: "#lists", counts: "#lists-counts", properties: "#properties", reuse: "#reuse", actions: "#actions", prose: "#prose", aside: "#prose-aside" };

// ---------- the side column: `## Title {aside}` ----------
const H2_HEAD = /^[ \t]{0,3}##(?!#)[ \t]+\S/;
const ASIDE_END = /[ \t]*\{aside\}[ \t]*$/i;
/**
 * The edit that moves the section at `pos` into the side column or back: `{aside}` added to or taken
 * off its `##` heading (the nearest one at or above `pos`, outside code). Undefined before the first heading.
 */
export function toggleAsideAt(md: string, pos: number): { from: number; to: number; insert: string } | undefined {
  let at = 0, fence: string | undefined, head: { from: number; text: string } | undefined;
  for (const line of md.split("\n")) {
    if (at > pos) break;
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) fence = fence ? (line.trim().startsWith(fence) ? undefined : fence) : f[1].slice(0, 3);
    else if (!fence && H2_HEAD.test(line)) head = { from: at, text: line };
    at += line.length + 1;
  }
  if (!head) return undefined;
  const m = ASIDE_END.exec(head.text);
  if (m) return { from: head.from + m.index, to: head.from + head.text.length, insert: "" };
  const end = head.text.replace(/[ \t]+$/, "").length;
  return { from: head.from + end, to: head.from + head.text.length, insert: " {aside}" };
}

// ---------- finding things in the text ----------
/** The Properties section's lines in the whole page text: [from, to) of the section body. */
function propertiesRange(md: string): { from: number; to: number } | undefined {
  const m = /^##[ \t]+Properties[ \t]*$/im.exec(md);
  if (!m) return undefined;
  const from = m.index + m[0].length + 1;
  const next = /^##(?!#)[ \t]+/m.exec(md.slice(from));
  return { from, to: next ? from + next.index : md.length };
}

/** Field tokens of one query line, with offsets (a word or "quoted" before an operator, IN, IS or NOT). */
function fieldTokens(line: string): { name: string; from: number; to: number }[] {
  const out: { name: string; from: number; to: number }[] = [];
  const re = /"([^"]+)"|'([^']+)'|([A-Za-z][\w.-]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) {
    const rest = line.slice(m.index + m[0].length);
    const name = m[1] ?? m[2] ?? m[3];
    const before = line.slice(0, m.index).trimEnd();
    // A field starts a clause: at the start, or after AND / OR / NOT / "(".
    const starts = !before || /(?:^|\s|\()(?:AND|OR|NOT)$/i.test(before) || before.endsWith("(");
    if (starts && /^\s*(?:!=|>=|<=|=|~|>|<|\bin\b|\bnot\s+in\b|\bis\b)/i.test(rest)) out.push({ name, from: m.index, to: m.index + m[0].length });
  }
  return out;
}

const templateOf = (e: Embed, v: EditorVocab) => {
  const m = /\bfrom\s+template\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(e.query);
  const name = m && (m[1] ?? m[2] ?? m[3]);
  return name ? v.templates.find((t) => t.title.toLowerCase() === name.toLowerCase()) : undefined;
};

/** Every problem in the page text, for the linter (and tests). Offsets are in `md`. */
export function checkPage(md: string, v: EditorVocab): Diagnostic[] {
  const out: Diagnostic[] = [];
  const add = (from: number, to: number, message: string, severity: "error" | "warning" = "warning") => out.push({ from, to: Math.max(to, from + 1), message, severity });
  // Fences whose kind is unknown but close to one.
  for (const m of md.matchAll(/^(\s{0,3})(`{3,}|~{3,})\s*([A-Za-z][\w-]*)\s*$/gm)) {
    const kind = m[3].toLowerCase();
    const near = !isEmbedKind(kind) && didYouMean(kind, [...EMBED_KINDS]);
    if (near && near !== kind) { const from = m.index! + m[1].length + m[2].length; add(from, from + m[3].length + 1, `“${m[3]}” is not a list kind; did you mean ${near}? (lists: ${EMBED_KINDS.join(", ")})`); }
  }
  for (const b of splitBlocks(md)) {
    if (b.type === "transclude") {
      const p = v.pages.find((x) => x.title.toLowerCase() === b.t.page.toLowerCase());
      if (!p) add(b.t.from, b.t.to, `Missing: no page “${b.t.page}”${didYouMean(b.t.page, v.pages.map((x) => x.title)) ? `; did you mean ${didYouMean(b.t.page, v.pages.map((x) => x.title))}?` : ""}`, "error");
      else if (b.t.section && !p.sections.some((s) => s.toLowerCase() === b.t.section!.toLowerCase())) add(b.t.from, b.t.to, `Missing: ${p.title} has no section “${b.t.section}” (it has ${p.sections.join(", ") || "none"})`, "error");
      continue;
    }
    if (b.type !== "embed") continue;
    const e = b.embed;
    const def = LIST_KINDS[e.kind];
    if (e.follow !== undefined && (e.kind !== "issues" || !validViewId(e.follow)))
      add(e.bodyFrom, e.bodyTo, "Use one follow Basic/<id> line in an issues list.", "error");
    try { parseQuery([e.query, e.order].filter(Boolean).join(" ")); } catch (err: any) { add(e.bodyFrom, e.bodyTo, `${err.message}`, "error"); }
    const tpl = templateOf(e, v);
    const fieldNames = e.kind === "issues" ? ISSUE_FIELDS.map((f) => f.name) : def.fields.map((f) => f.name);
    let at = e.bodyFrom;
    for (const line of e.body.split("\n")) {
      if (!/^\s*(show\b|order\s+by\b|limit\s+\d+\s*$)/i.test(line)) {
        for (const f of fieldTokens(line)) {
          const name = f.name.toLowerCase();
          if (fieldNames.includes(name) || ["under", "from", "in"].includes(name)) continue;
          if (def.free === "property" && tpl) {
            if (!tpl.schema.some((d) => d.key === propKey(f.name))) add(at + f.from, at + f.to, `“${f.name}” is not a property of ${tpl.title}${didYouMean(f.name, tpl.schema.map((d) => d.label)) ? `; did you mean ${didYouMean(f.name, tpl.schema.map((d) => d.label))}?` : ""}`);
          } else if (!def.free) add(at + f.from, at + f.to, `Unknown field “${f.name}” for ${def.plural}${didYouMean(f.name, fieldNames) ? `; did you mean ${didYouMean(f.name, fieldNames)}?` : `; try ${fieldNames.slice(0, 8).join(", ")}`}`, "error");
        }
        for (const m of line.matchAll(/\bform\s*(?:=|!=)\s*(?:"([^"]+)"|'([^']+)')/gi)) {
          const n = m[1] ?? m[2];
          if (!v.forms.some((x) => x.title.toLowerCase() === n.toLowerCase())) add(at + m.index!, at + m.index! + m[0].length, `No form “${n}”${didYouMean(n, v.forms.map((x) => x.title)) ? `; did you mean ${didYouMean(n, v.forms.map((x) => x.title))}?` : ""}`, "error");
        }
        for (const m of line.matchAll(/\bfrom\s+template\s+(?:"([^"]+)"|'([^']+)'|(\S+))/gi)) {
          const n = m[1] ?? m[2] ?? m[3];
          if (!v.templates.some((x) => x.title.toLowerCase() === n.toLowerCase())) add(at + m.index!, at + m.index! + m[0].length, `No template “${n}”${didYouMean(n, v.templates.map((x) => x.title)) ? `; did you mean ${didYouMean(n, v.templates.map((x) => x.title))}?` : ""}`, "error");
        }
        for (const m of line.matchAll(/\b(?:space|project)\s*(?:=|!=)\s*([A-Za-z0-9_-]+)/gi)) {
          if (m[1].toLowerCase() !== "this" && !v.spaces.some((s) => s.key.toLowerCase() === m[1].toLowerCase())) add(at + m.index!, at + m.index! + m[0].length, `No space “${m[1]}”`, "error");
        }
      }
      at += line.length + 1;
    }
    for (const s of e.showSpans ?? []) {
      const n = s.name.toLowerCase();
      const count = countSpec(s.name);
      if (count) {
        try { planCount(e.kind, count); } catch (err: any) { add(s.from, s.to, String(err?.message ?? err), "error"); }
        continue;
      }
      if (def.columns.some((c) => c.id === n || c.label.toLowerCase() === n)) continue;
      if (def.free === "property") {
        if (tpl && !tpl.schema.some((d) => d.key === propKey(s.name))) add(s.from, s.to, `“${s.name}” is not a property of ${tpl.title}${didYouMean(s.name, tpl.schema.map((d) => d.label)) ? `; did you mean ${didYouMean(s.name, tpl.schema.map((d) => d.label))}?` : ""} (columns are ${def.columns.map((c) => c.id).join(", ")} or a property)`);
        continue;
      }
      if (def.free === "answer") continue;
      add(s.from, s.to, `Unknown column “${s.name}”${didYouMean(s.name, def.columns.map((c) => c.id)) ? `; did you mean ${didYouMean(s.name, def.columns.map((c) => c.id))}?` : `; try ${def.columns.map((c) => c.id).join(", ")}`}`, "error");
    }
  }
  // [[links]]
  for (const m of md.matchAll(/(^|[^!])\[\[([^\]\n]+)\]\]/g)) {
    const page = m[2].split("#")[0].trim();
    if (!v.pages.some((x) => x.title.toLowerCase() === page.toLowerCase())) { const from = m.index! + m[1].length; add(from, from + m[0].length - m[1].length, `Missing: no page “${page}”`, "error"); }
  }
  // The Properties section against the template's declarations.
  const own = v.templates.find((t) => t.id === v.ownTemplate);
  const range = propertiesRange(md);
  if (own?.schema.length && range) {
    for (const l of propLines(md.slice(range.from, range.to))) {
      const def = own.schema.find((d) => d.key === propKey(l.label));
      if (!def) { const near = didYouMean(l.label, own.schema.map((d) => d.label)); add(range.from + l.labelFrom, range.from + l.labelTo, `“${l.label}” is not a property of ${own.title}${near ? `; did you mean ${near}?` : ` (it declares ${own.schema.map((d) => d.label).join(", ")})`}`); continue; }
      const t = typeProp(def, l.value, { person: (h) => v.users.find((u) => u.login?.toLowerCase() === h.toLowerCase() || u.name.toLowerCase() === h.toLowerCase() || u.id === h)?.id });
      if (t.problem) add(range.from + l.valueFrom, range.from + Math.max(l.valueTo, l.valueFrom + 1), t.problem, t.ok ? "warning" : "error");
    }
  }
  return out;
}

// ---------- completion ----------
const quote = (s: string) => (/^[\w.@()-]+$/.test(s) ? s : `"${s.replace(/"/g, '\\"')}"`);
function vocabFor(v: EditorVocab): Vocab {
  return { spaces: v.spaces, trackers: v.trackers, users: v.users.map((u) => ({ login: u.login ?? u.id, name: u.name })), labels: [], epics: [] };
}
function helpInfo(v: EditorVocab, anchor: string, text?: string) {
  return () => {
    const d = document.createElement("div");
    d.className = "cm-help-info";
    if (text) { const p = document.createElement("div"); p.textContent = text; d.appendChild(p); }
    const a = document.createElement("a");
    a.href = `${v.helpHref}${anchor}`; a.target = "_blank"; a.textContent = "Syntax help";
    d.appendChild(a);
    return d;
  };
}

function listCompletion(e: Embed, ctx: CompletionContext, v: EditorVocab): CompletionResult | null {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);
  const def = LIST_KINDS[e.kind];
  const tpl = templateOf(e, v);
  const info = helpInfo(v, HELP.lists);
  // The show line: columns (kind columns, then the template's properties).
  const sm = /^\s*show\b\s*(.*)$/i.exec(before);
  if (sm) {
    const word = splitTop(sm[1]).at(-1)!.trimStart();
    // Inside count(…): kinds, then `where`, then the counted kind's fields and values, `row` among them.
    if (/^count\s*\(/i.test(word)) return countCompletion(e, word, ctx, v);
    const cols: Completion[] = [
      { label: "count(", detail: "how many point at each row", type: "function", info: helpInfo(v, HELP.counts), apply: "count(" },
      ...def.columns.map((c) => ({ label: c.id, detail: c.hint, type: "property", info })),
      ...(def.free === "property" ? (tpl ? tpl.schema : uniqueProps(v)).map((d) => ({ label: d.label, detail: `property (${d.type})`, type: "variable", info })) : []),
      ...(def.free === "answer" ? v.forms.flatMap((f) => f.questions).map((q) => ({ label: q, detail: "question", type: "variable", info })) : []),
    ];
    return { from: ctx.pos - word.length, options: cols, validFor: /^[^,]*$/ };
  }
  const fields = e.kind === "issues" ? undefined : [...def.fields, ...(def.free === "property" ? (tpl ? tpl.schema : uniqueProps(v)).map((d) => ({ name: d.label, hint: `property (${d.type})`, ops: ["=", "!=", "~", "in", ">=", "<=", "is EMPTY", "is not EMPTY"] })) : [])];
  const values = (f: string): Suggestion[] | undefined => {
    const s = (label: string, hint?: string): Suggestion => ({ label, insert: quote(label), hint, kind: "value" });
    if (f === "space") return [{ label: "this space", insert: "this space", hint: "the page's space", kind: "function" }, ...v.spaces.map((x) => s(x.key, x.name))];
    if (f === "form") return v.forms.map((x) => s(x.title));
    if (f === "template") return v.templates.map((x) => s(x.title));
    if (["owner", "author", "assignee", "reporter"].includes(f)) return [{ label: "me", insert: "me", hint: "you", kind: "function" }, ...v.users.map((u) => s(u.login ?? u.id, u.name))];
    if (f === "done") return [s("false", "open"), s("true", "done")];
    if (def.fields.find((x) => x.name === f)?.ops.includes(">=")) return dateValues(); // updated, due, submitted: windows (-30d) and a date
    const d = (tpl ? tpl.schema : uniqueProps(v)).find((x) => x.key === propKey(f));
    if (d?.type === "date" || d?.type === "date-time") return dateValues();
    if (d?.options) return d.options.map((o) => s(o));
    if (d?.type === "people") return v.users.map((u) => s(`@${u.login ?? u.id}`, u.name));
    return e.kind === "issues" ? undefined : [];
  };
  const scopes: Suggestion[] = e.kind === "issues" ? [{ label: "in this space", insert: "in this space", hint: "the page's space", kind: "keyword" }]
    : ["pages", "actions"].includes(e.kind) ? [
      { label: "under this page", insert: "under this page", hint: "child pages", kind: "keyword" },
      { label: "in this space", insert: "in this space", hint: "the page's space", kind: "keyword" },
      ...v.templates.map((t) => ({ label: `from template "${t.title}"`, insert: `from template "${t.title}"`, hint: "pages made from it", kind: "keyword" as const })),
    ] : [{ label: "in this space", insert: "in this space", hint: "the page's space", kind: "keyword" }];
  const r = suggest(before, before.length, vocabFor(v), { fields, values, scopes, orderFields: e.kind === "issues" ? undefined : def.columns.map((c) => c.id) });
  if (!r.items.length) return null;
  return { from: line.from + r.from, to: line.from + Math.max(r.to, before.length), options: r.items.map((i) => ({ label: i.label, apply: i.insert, detail: i.hint, type: i.kind === "field" ? "property" : i.kind === "keyword" ? "keyword" : "constant", info })) };
}
/** Inside `count(` on a show line: the kinds, `where`, then the counted kind's query with `row` and `row.<field>` as values. */
function countCompletion(e: Embed, word: string, ctx: CompletionContext, v: EditorVocab): CompletionResult | null {
  const info = helpInfo(v, HELP.counts);
  const inner = word.replace(/^count\s*\(\s*/i, "");
  const km = /^(\w*)$/.exec(inner);
  if (km) return { from: ctx.pos - km[1].length, options: EMBED_KINDS.map((k) => ({ label: k, apply: `${k} where `, detail: `count ${LIST_KINDS[k].plural}`, type: "keyword", info })) };
  const wm = /^(\w+)\s+(\w*)$/.exec(inner);
  if (wm) return { from: ctx.pos - wm[2].length, options: [{ label: "where", apply: "where ", type: "keyword", info }] };
  const spec = countSpec(word);
  if (spec && !spec.problem?.includes("not closed")) {
    const after = /\)\s*(\w*)$/.exec(word);
    return after ? { from: ctx.pos - after[1].length, options: [{ label: "as", apply: "as ", detail: "name the column", type: "keyword", info }] } : null;
  }
  const qm = /^(\w+)\s+where\s+([\s\S]*)$/i.exec(inner);
  if (!qm || !isEmbedKind(qm[1].toLowerCase())) return null;
  const kind = qm[1].toLowerCase() as EmbedKind, q = qm[2];
  const def = LIST_KINDS[kind], outer = LIST_KINDS[e.kind];
  const tpl = templateOf(e, v);
  // What the row names, by type (a people property of the listed pages' template is a person too).
  const rowRefs: { label: string; type: string; hint: string }[] = [
    { label: "row", type: outer.row.self, hint: `the ${outer.noun} itself` },
    ...outer.row.refs.filter((r) => !r.name.startsWith("<")).map((r) => ({ label: `row.${r.name}`, type: r.type, hint: r.hint })),
    ...(e.kind === "pages" && tpl ? tpl.schema.filter((d) => d.type === "people" && !/\s/.test(d.label)).map((d) => ({ label: `row.${d.label}`, type: "person", hint: "people property" })) : []),
  ];
  const accepts = (f: string) => (kind === "issues" ? ({ space: "space", project: "space", assignee: "person", reporter: "person" } as Record<string, string>)[f]
    : ({ space: "space", person: "person", page: "page", template: "page", form: "form" } as Record<string, string>)[def.fields.find((x) => x.name === f)?.resolve ?? ""]);
  const values = (f: string): Suggestion[] | undefined => {
    const rows = rowRefs.filter((r) => r.type === accepts(f)).map((r) => ({ label: r.label, insert: r.label, hint: r.hint, kind: "function" as const }));
    if (f === "space") return [...rows, ...v.spaces.map((x) => ({ label: x.key, insert: x.key, hint: x.name, kind: "value" as const }))];
    if (["owner", "author", "assignee", "reporter"].includes(f)) return [...rows, ...v.users.map((u) => ({ label: u.login ?? u.id, insert: u.login ?? u.id, hint: u.name, kind: "value" as const }))];
    if (f === "form") return [...rows, ...v.forms.map((x) => ({ label: x.title, insert: quote(x.title), kind: "value" as const }))];
    if (f === "done") return [{ label: "false", insert: "false", hint: "open", kind: "value" }, { label: "true", insert: "true", hint: "done", kind: "value" }];
    return rows.length ? rows : kind === "issues" ? undefined : [];
  };
  const r = suggest(q, q.length, vocabFor(v), { fields: kind === "issues" ? undefined : def.fields, values, scopes: [], orderFields: [] });
  if (!r.items.length) return null;
  return { from: ctx.pos - (q.length - r.from), options: r.items.map((i) => ({ label: i.label, apply: i.insert, detail: i.hint, type: i.kind === "field" ? "property" : i.kind === "function" ? "variable" : "constant", info })) };
}

function uniqueProps(v: EditorVocab): PropDef[] {
  const seen = new Map<string, PropDef>();
  for (const t of v.templates) for (const d of t.schema) if (!seen.has(d.key)) seen.set(d.key, d);
  return [...seen.values()];
}

export function pageCompletion(v: () => EditorVocab) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const vocab = v();
    const md = ctx.state.doc.toString();
    const pos = ctx.pos;
    const line = ctx.state.doc.lineAt(pos);
    const before = line.text.slice(0, pos - line.from);
    // The info string of a fence: list kinds.
    const fence = /^(\s{0,3})(`{3,}|~{3,})([\w-]*)$/.exec(before);
    if (fence) return { from: pos - fence[3].length, options: EMBED_KINDS.map((k) => ({ label: k, detail: `a live list of ${LIST_KINDS[k].plural}`, type: "keyword", info: helpInfo(vocab, HELP.lists) })) };
    // Inside a live list.
    const e = splitBlocks(md).flatMap((b) => (b.type === "embed" ? [b.embed] : [])).find((x) => pos >= x.bodyFrom && pos <= x.bodyTo);
    if (e) return listCompletion(e, ctx, vocab);
    // [[Page, then #Section.
    const link = /!?\[\[([^\]\n#]*)(#([^\]\n]*))?$/.exec(before);
    if (link) {
      if (link[2] != null) {
        const p = vocab.pages.find((x) => x.title.toLowerCase() === link[1].trim().toLowerCase());
        return p ? { from: pos - (link[3] ?? "").length, options: p.sections.map((s) => ({ label: s, apply: `${s}]]`, detail: "section", type: "text", info: helpInfo(vocab, HELP.reuse) })) } : null;
      }
      return { from: pos - link[1].length, options: vocab.pages.map((p) => ({ label: p.title, apply: p.title, detail: "page", type: "text", info: helpInfo(vocab, HELP.reuse) })), validFor: /^[^\]#\n]*$/ };
    }
    // After a `##` heading: `{aside}` puts the section in the side column.
    if (H2_HEAD.test(before) && pos === line.to && !ASIDE_END.test(line.text)) {
      const typed = /[ \t](\{[a-z]*)$/i.exec(before);
      if (typed || ctx.explicit) return { from: typed ? pos - typed[1].length : pos, options: [{ label: "{aside}", apply: typed ? "{aside}" : " {aside}", detail: "show this section in the side column", type: "keyword", info: helpInfo(vocab, HELP.aside) }] };
    }
    // The Properties section: declared keys, then their values.
    const range = propertiesRange(md);
    const own = vocab.templates.find((t) => t.id === vocab.ownTemplate);
    if (range && pos >= range.from && pos <= range.to) {
      const decls = own?.schema.length ? own.schema : uniqueProps(vocab);
      const key = /^\s*[-*+]\s+([^:]*)$/.exec(before);
      if (key) return { from: pos - key[1].length, options: decls.map((d) => ({ label: d.label, apply: `${d.label}: `, detail: d.type, type: "property", info: helpInfo(vocab, HELP.properties, d.hint) })) };
      const val = /^\s*[-*+]\s+([^:]+):\s*([^,]*)$/.exec(before);
      const d = val && decls.find((x) => x.key === propKey(val[1]));
      if (d && val) {
        const opts: Completion[] = d.options ? d.options.map((o) => ({ label: o, type: "constant" }))
          : d.type === "people" ? vocab.users.map((u) => ({ label: u.login ? `@${u.login}` : u.name, detail: u.name, type: "constant" }))
          : d.type === "date" || d.type === "date-time" ? [{ label: new Date().toISOString().slice(0, 10), detail: d.within ? `within ${d.within.start} – ${d.within.end}` : "a date", type: "constant" }]
          : [];
        return opts.length ? { from: pos - val[2].length, options: opts.map((o) => ({ ...o, info: helpInfo(vocab, HELP.properties) })) } : null;
      }
    }
    return null;
  };
}

/** The extensions for the page editor: checks as you type, and completion. `vocab` is read on each run. */
export function pageAssist(vocab: () => EditorVocab | undefined): Extension[] {
  return [
    linter((view) => { const v = vocab(); return v ? checkPage(view.state.doc.toString(), v) : []; }, { delay: 400 }),
    autocompletion({ override: [(ctx) => { const v = vocab(); return v ? pageCompletion(() => v)(ctx) : null; }], activateOnTyping: true, icons: false }),
  ];
}

/** Templates' declarations, from their Properties sections (for building the vocabulary). */
export const schemaFromMarkdown = (md?: string) => propSchema(md);
export { PROP_TYPES, pageLinksOf };
