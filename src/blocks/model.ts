// Page building blocks (docs/page-blocks.md): the Markdown syntax for live lists, transclusions
// and checklist action items, parsed out of a page's text. Pure: the browser, the proxy and the
// scripts share it. The Markdown stays the only source: nothing here writes anything.
//
//   ```issues                       a live list: the info string is a kind (issues, pages,
//   space = SIA AND status != Done   responses, forms, people, actions); the body is a query, one clause
//   show key, summary, assignee      per line or joined with AND, an optional ORDER BY line and
//   ```                              an optional `show` line of columns
//
//   ![[Page]]  ![[Page#Section]]    transclusion: on a line of its own
//   [[Page]]   [[Page#Section]]     a link to a page (inline)
//   - [ ] @anne Draft it by 2027-01-07
//                                   a checklist line naming a person: an action item, indexed on
//                                   the page by the proxy (src/blocks/checklist.ts); the line stays
//                                   the only source of truth
//
//   ## Co-chairs {aside}            a section in the page's side column (beside the main column on
//                                   wide screens, after it on phones); see splitAsides
import { NS } from "../model";

export const EMBED_KINDS = ["issues", "pages", "responses", "forms", "people", "actions"] as const;
export type EmbedKind = (typeof EMBED_KINDS)[number];
export const isEmbedKind = (s: string): s is EmbedKind => (EMBED_KINDS as readonly string[]).includes(s);

/** Most live lists one page renders (the rest show a note): bounds what one page view can cost. */
export const MAX_EMBEDS = 12;
/** Most rows one live list fetches (the pager shows them a page at a time). */
export const MAX_ROWS = 200;
/** Rows a list shows before "Show N more" (`limit N` sets it). */
export const PAGE_SIZE = 10;
/** Most transclusions one page resolves (they do not nest). */
export const MAX_TRANSCLUSIONS = 20;

/**
 * On a page (published or draft), stamped by the proxy: each [[…]], ![[…]], and each template or
 * form named in a live list, resolved to the resource it names. The issue-link extension, the same
 * one issues use (type, target), with `text` = the reference as written ("Antitrust statement#Scope",
 * a template's or form's name), so a renamed page or form still resolves by id.
 */
export const LINK_TYPES_PAGE = { transcludes: "transcludes", links: "links to", names: "names" } as const;
export const EXT_MENTION = `${NS}/StructureDefinition/page-mention`;

export interface Embed {
  /** A saved issue view. Empty means a malformed or repeated reference. */
  follow?: string;
  kind: EmbedKind;
  /** The query (the body's lines other than `show` and ORDER BY, each ANDed). */
  query: string;
  /** "ORDER BY …", if any. */
  order?: string;
  /** Column names from the `show` line. */
  show?: string[];
  /** The body as written. */
  body: string;
  /** Offsets in the page's Markdown: the whole fence, and the body. */
  from: number; to: number; bodyFrom: number; bodyTo: number;
  /** 0-based line of the opening fence. */
  line: number;
  /** Offsets of the show line's names, for the editor. */
  showSpans?: { name: string; from: number; to: number }[];
  /** From a `limit N` line: the page size (rows shown before "Show N more"; default PAGE_SIZE). */
  limit?: number;
}

export interface Transclusion {
  /** As written between the brackets: "Page" or "Page#Section". */
  ref: string; page: string; section?: string;
  from: number; to: number; line: number;
}

export type Block = { type: "md"; text: string; from: number } | { type: "embed"; embed: Embed } | { type: "transclude"; t: Transclusion };

const FENCE_OPEN = /^(\s{0,3})(`{3,}|~{3,})\s*([^\s`]*)\s*$/;
const TRANSCLUDE = /^\s{0,3}!\[\[([^\]\n]+)\]\]\s*$/;

/** Split a page reference "Page#Section" (the section is optional). */
export function splitRef(ref: string): { page: string; section?: string } {
  const i = ref.indexOf("#");
  const page = (i < 0 ? ref : ref.slice(0, i)).trim();
  const section = i < 0 ? undefined : ref.slice(i + 1).trim() || undefined;
  return { page, ...(section ? { section } : {}) };
}

/** Split on commas outside parentheses and quotes (a show line: `title, count(issues where status in (A, B))`). */
export function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0, quote = "", cur = "";
  for (const ch of s) {
    if (quote) { if (ch === quote) quote = ""; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * A count column on a `show` line: `count(<kind> where <query>)`, optionally `as <Label>`. The
 * query names the row it counts for as `row` (the row itself) or `row.<field>`.
 */
export interface CountSpec {
  kind: string; where: string; label?: string;
  /** What is wrong with how it is written (no closing parenthesis, text after it that is not `as …`). */
  problem?: string;
}
/** Most count columns in one list (each is one more search). */
export const MAX_COUNTS = 4;
/** Most items one count column reads; past it the counts stop, with a note. */
export const MAX_COUNTED = 1000;
export function countSpec(col: string): CountSpec | undefined {
  const s = col.trim();
  const m = /^count\s*\(/i.exec(s);
  if (!m) return undefined;
  let depth = 0, quote = "", end = -1;
  for (let i = m[0].length - 1; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) { end = i; break; }
  }
  const inner = s.slice(m[0].length, end < 0 ? s.length : end).trim();
  const rest = end < 0 ? "" : s.slice(end + 1).trim();
  const w = /^([A-Za-z]+)(?:\s+where\s+([\s\S]*))?$/i.exec(inner);
  const label = /^as\s+(.+)$/i.exec(rest)?.[1]?.trim().replace(/^["']|["']$/g, "");
  const problem = end < 0 ? "count( is not closed" : rest && !label ? `Write the column name as “as Name” (got “${rest}”)` : !w?.[2] ? "Write count(<kind> where <query>), e.g. count(responses where space = row.space)" : undefined;
  return { kind: (w?.[1] ?? inner.split(/\s/)[0] ?? "").toLowerCase(), where: w?.[2]?.trim() ?? "", ...(label ? { label } : {}), ...(problem ? { problem } : {}) };
}
/** The list kinds a list's count columns read (the list refreshes when they change). */
export const countKindsOf = (e: Embed): EmbedKind[] => (e.show ?? []).flatMap((n) => { const c = countSpec(n); return c && isEmbedKind(c.kind) ? [c.kind] : []; });

/** The body of a live list: its query lines, ORDER BY and show line. */
export function parseEmbedBody(body: string, bodyFrom = 0): Pick<Embed, "query" | "follow" | "order" | "show" | "showSpans" | "limit"> {
  const parts: string[] = [];
  let follow: string | undefined;
  let order: string | undefined, show: string[] | undefined, showSpans: Embed["showSpans"], limit: number | undefined;
  let at = bodyFrom;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    const sm = /^show\b\s*(.*)$/i.exec(line);
    if (/^follow(?:\s|$)/i.test(line)) {
      follow = follow === undefined ? /^follow\s+Basic\/(\S+)$/i.exec(line)?.[1] || "" : "";
    } else if (sm) {
      show = [];
      showSpans = [];
      const kw = raw.search(/show\b/i) + 4;
      const start = at + kw + (raw.slice(kw).length - raw.slice(kw).trimStart().length);
      let off = 0;
      for (const piece of splitTop(sm[1] ?? "")) {
        const name = piece.trim();
        const lead = piece.length - piece.trimStart().length;
        if (name) { show.push(name); showSpans.push({ name, from: start + off + lead, to: start + off + lead + name.length }); }
        off += piece.length + 1;
      }
    } else if (/^order\s+by\b/i.test(line)) order = line;
    else if (/^limit\s+\d+$/i.test(line)) limit = Math.max(1, Number(line.split(/\s+/)[1]));
    else if (line && !line.startsWith("#") && !line.startsWith("//")) parts.push(line);
    at += raw.length + 1;
  }
  const query = parts.length <= 1 ? parts[0] ?? "" : parts.map((p) => `(${p})`).join(" AND ");
  return { query, ...(follow !== undefined ? { follow } : {}), ...(order ? { order } : {}), ...(show ? { show, showSpans } : {}), ...(limit ? { limit } : {}) };
}

/** A page's Markdown as prose, live lists and transclusions, in order. Other code fences are prose. */
export function splitBlocks(md: string): Block[] {
  const out: Block[] = [];
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  let prose: string[] = [], proseFrom = 0, at = 0;
  const flush = () => { if (prose.length) out.push({ type: "md", text: prose.join("\n"), from: proseFrom }); prose = []; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = FENCE_OPEN.exec(line);
    if (f) {
      // Find the closing fence (same character, at least as long).
      let j = i + 1, close = -1, end = at + line.length + 1;
      for (; j < lines.length; j++) {
        if (new RegExp(`^\\s{0,3}${f[2][0] === "`" ? "`" : "~"}{${f[2].length},}\\s*$`).test(lines[j])) { close = j; break; }
      }
      const info = f[3].toLowerCase();
      const bodyLines = lines.slice(i + 1, close < 0 ? lines.length : close);
      for (let k = i + 1; k <= (close < 0 ? lines.length - 1 : close); k++) end += lines[k].length + 1;
      if (isEmbedKind(info)) {
        flush();
        const bodyFrom = at + line.length + 1;
        const body = bodyLines.join("\n");
        out.push({ type: "embed", embed: { kind: info, body, from: at, to: Math.min(end, md.length), bodyFrom, bodyTo: bodyFrom + body.length, line: i, ...parseEmbedBody(body, bodyFrom) } });
      } else {
        if (!prose.length) proseFrom = at;
        prose.push(line, ...bodyLines, ...(close >= 0 ? [lines[close]] : []));
      }
      at = end;
      i = close < 0 ? lines.length : close;
      continue;
    }
    const t = TRANSCLUDE.exec(line);
    if (t) {
      flush();
      out.push({ type: "transclude", t: { ref: t[1].trim(), ...splitRef(t[1]), from: at, to: at + line.length, line: i } });
    } else {
      if (!prose.length) proseFrom = at;
      prose.push(line);
    }
    at += line.length + 1;
  }
  flush();
  return out;
}

/** `## Title {aside}`: the section goes in the page's side column (src/wiki/model.ts ASIDE). */
const H2_LINE = /^(\s{0,3}##(?!#)\s+.*?)\s*\{aside\}\s*$/i;
const H2_ANY = /^\s{0,3}##(?!#)\s/;
/**
 * A page's Markdown as its main column and its side column: the `## … {aside}` sections, in source
 * order, with the marker taken off their headings; everything else (the text before the first `##`
 * and the unmarked sections) is the main column. Headings inside code fences do not count.
 */
export function splitAsides(md: string): { main: string; aside: string } {
  if (!/\{aside\}/i.test(md)) return { main: md, aside: "" };
  const main: string[] = [], aside: string[] = [];
  let side = false, fence: string | undefined;
  for (const line of md.split("\n")) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) fence = fence ? (line.trim().startsWith(fence) ? undefined : fence) : f[1].slice(0, 3);
    if (!fence && !f && H2_ANY.test(line)) {
      const m = H2_LINE.exec(line);
      side = Boolean(m);
      (side ? aside : main).push(m ? m[1] : line);
      continue;
    }
    (side ? aside : main).push(line);
  }
  return { main: main.join("\n"), aside: aside.join("\n").trim() };
}
export const hasAside = (md: string) => splitAsides(md).aside !== "";
/** The Markdown as one column (a transclusion, another viewer): `{aside}` taken off the headings. */
export const stripAside = (md: string) => md.replace(/^([ \t]{0,3}##(?!#)[ \t]+.*?)[ \t]*\{aside\}[ \t]*$/gim, "$1");

export const embedsOf = (md: string) => splitBlocks(md).flatMap((b) => (b.type === "embed" ? [b.embed] : []));
export const transclusionsOf = (md: string) => splitBlocks(md).flatMap((b) => (b.type === "transclude" ? [b.t] : []));

/** Text outside code (fenced and inline), for finding links and mentions in prose. */
export function proseOnly(md: string): string {
  return splitBlocks(md).map((b) => (b.type === "md" ? b.text : "")).join("\n")
    .replace(/^\s{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\s{0,3}\1[^\n]*$/gm, "")
    .replace(/`[^`\n]*`/g, "").replace(/<!--[\s\S]*?-->/g, "");
}

/** Inline [[Page]] / [[Page#Section]] links (not transclusions), outside code. */
export function pageLinksOf(md: string): { ref: string; page: string; section?: string }[] {
  const out: { ref: string; page: string; section?: string }[] = [];
  for (const m of proseOnly(md).matchAll(/(^|[^!])\[\[([^\]\n]+)\]\]/g)) out.push({ ref: m[2].trim(), ...splitRef(m[2]) });
  return out;
}

/** @handles in prose (not in code), as written. */
export const handlePattern = /(?<![\w`/])@([A-Za-z0-9](?:[\w.-]{0,62}[\w-])?)(?![\w-]|\.[\w-])/g;
export function mentionsOf(md: string): string[] {
  const out = new Set<string>();
  for (const m of proseOnly(md).matchAll(handlePattern)) out.add(m[1]);
  return [...out];
}

// ---------- template and form names inside live lists ----------
/** The template and form names a live list's query refers to (`from template "X"`, `form = "Y"`). */
export function namedInEmbed(e: Embed): { kind: "template" | "form"; name: string }[] {
  const out: { kind: "template" | "form"; name: string }[] = [];
  const q = e.query;
  for (const m of q.matchAll(/\bfrom\s+template\s+(?:"([^"]+)"|'([^']+)'|(\S+))/gi)) out.push({ kind: "template", name: (m[1] ?? m[2] ?? m[3]).trim() });
  for (const m of q.matchAll(/\bform\s*(?:=|!=)\s*(?:"([^"]+)"|'([^']+)'|([^\s()]+))/gi)) out.push({ kind: "form", name: (m[1] ?? m[2] ?? m[3]).trim() });
  for (const m of q.matchAll(/\bform\s+(?:not\s+)?in\s*\(([^)]*)\)/gi)) for (const v of m[1].split(",")) { const n = v.trim().replace(/^["']|["']$/g, ""); if (n) out.push({ kind: "form", name: n }); }
  return out;
}

// ---------- stored resolutions (the issue-link extension on a page) ----------
export interface PageLink { type: string; target: string; text?: string }
export function pageLinksStored(c: any, linkExt: string): PageLink[] {
  return (c?.extension || []).filter((e: any) => e.url === linkExt).map((e: any) => {
    const part = (u: string) => e.extension?.find((x: any) => x.url === u);
    return { type: part("type")?.valueCode ?? "", target: part("target")?.valueReference?.reference ?? "", text: part("text")?.valueString };
  }).filter((l: PageLink) => l.target);
}
export function pageLinkExtension(linkExt: string, l: PageLink): any {
  return { url: linkExt, extension: [{ url: "type", valueCode: l.type }, { url: "target", valueReference: { reference: l.target } }, ...(l.text ? [{ url: "text", valueString: l.text }] : [])] };
}
/** The stored id for a name or reference as written (case-insensitive), of one link type. */
export function storedTarget(links: PageLink[], type: string, text: string): string | undefined {
  const t = text.trim().toLowerCase();
  return links.find((l) => l.type === type && l.text?.trim().toLowerCase() === t)?.target;
}

// ---------- sections of a page, for transclusion ----------
/** The Markdown of one `##` section of a page (or the whole page), by title (case-insensitive). */
export function sectionText(sections: { title?: string; markdown: string; sections?: { title?: string; markdown: string }[] }[], title?: string): string | undefined {
  const md = (s: { title?: string; markdown: string; sections?: { title?: string; markdown: string }[] }) =>
    [s.markdown, ...(s.sections || []).map((x) => `### ${x.title ?? ""}\n\n${x.markdown}`)].filter((x) => x.trim()).join("\n\n");
  if (!title) return sections.map((s) => (s.title ? `## ${s.title}\n\n${md(s)}` : md(s))).join("\n\n");
  const t = title.trim().toLowerCase();
  const s = sections.find((x) => (x.title ?? "").trim().toLowerCase() === t);
  if (s) return md(s);
  for (const x of sections) for (const y of x.sections || []) if ((y.title ?? "").trim().toLowerCase() === t) return y.markdown;
  return undefined;
}

/** Rewrite [[Old…]] and ![[Old…]] references to a renamed page (case-insensitive on the old title). */
export function renameRefs(md: string, from: string, to: string): string {
  const esc = from.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return md.replace(new RegExp(`(!?\\[\\[)\\s*${esc}\\s*(#[^\\]\\n]*)?\\]\\]`, "gi"), (_m, open, sec) => `${open}${to}${sec ?? ""}]]`);
}

// ---------- GitHub alerts, ISO dates ----------
/** `> [!NOTE]` … : the five GitHub alert kinds in two looks (plain, warning). */
export const ALERT_LOOK: Record<string, "note" | "warning"> = { NOTE: "note", TIP: "note", IMPORTANT: "note", WARNING: "warning", CAUTION: "warning" };
