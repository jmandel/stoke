// Confluence storage format (XHTML with ac:/ri:/at: elements) -> Stoke page Markdown
// (docs/confluence-port.md). Pure: the importer (scripts/port-confluence.ts) gives it a context that
// resolves pages, people and attachments; it returns the Markdown, the page properties found in
// `details` macros, and a note for everything it approximated or dropped.
//
// Parsing: htmlparser2 in XML mode (storage is XHTML: namespaced tags, self-closing elements,
// CDATA bodies), with HTML entities (&nbsp;, &rsquo;, …) decoded by `entities` afterwards, since
// XML mode decodes only the five XML ones.
import { formReplacements, type ArchivedFormPage } from "./confluenceForms";
import { importCheckbox } from "./checkbox";
import { creationMarkdown, creationPath } from "../wiki/creation";
import { igIndex, igTemplate } from "../wiki/igProposal";
import { tableContext } from "../wiki/table";
import { parseDocument } from "htmlparser2";
import type { ChildNode, Element } from "domhandler";
import { decodeHTML } from "entities";
import { translatedSearch, rewriteLink, rewriteLegacyProse, type LinkOutcome, type LinkResolver } from "./links";

export type Grade = "exact" | "approximate" | "lossy" | "dropped";
export const GRADES: Grade[] = ["exact", "approximate", "lossy", "dropped"];
/** One thing in the source and how it was carried over. `what` is a stable code (macro:jira, table:merged-cells, …). */
export interface PortNote { what: string; grade: Grade; detail?: string }

export interface PageRef { title: string; spaceKey?: string }
export interface ConvertContext {
  /** The Confluence page being converted (for relative references). */
  pageId?: string; spaceKey?: string; title?: string;
  /** Reviewed non-attendance macros on this exact source version only. */
  sourceVersion?: number; archivedForms?: ArchivedFormPage;
  /** Confluence template IDs actually imported in the page's own space. */
  templateIds?: ReadonlySet<string>;
  /** The Stoke title of an imported page, or undefined if the page is not imported. */
  page?: (ref: PageRef) => string | undefined;
  /** The Stoke title of an imported page by Confluence page id. */
  pageById?: (id: string) => string | undefined;
  legacyWiki?: LinkResolver["legacyWiki"];
  /**
   * An imported page that `[[Title]]` would not reach (its title is used by another page in another
   * space, so page() and pageById() leave it out): its Stoke path, for a plain link.
   */
  pagePath?: (ref: PageRef | { id: string }) => string | undefined;
  /** A Confluence user (by user key or username): the @handle to write, and the display name. */
  user?: (ref: { userKey?: string; username?: string }) => { handle?: string; name: string } | undefined;
  /** An attachment by file name (on this page unless `page` is given): where it can be read now. */
  attachment?: (ref: { filename: string; inlineImage?: boolean; page?: PageRef }) => { url: string; image?: boolean; size?: number } | undefined;
  /** This page's attachments, for the `attachments` macro. */
  attachments?: () => { filename: string; url: string; size?: number }[];
  /** A Confluence space key -> the Stoke space key, if the space is imported. */
  space?: (key: string) => string | undefined;
  /** A vote macro's results, by title (from the rendered page: the plugin keeps them outside the storage format). */
  vote?: (title: string) => VoteResult | undefined;
  /** Jira issue snapshot captured at export time (summary, status), if any. */
  jira?: (key: string) => { summary?: string; status?: string } | undefined;
  /** Is this Jira key an issue Stoke has (its project is a mirrored tracker)? Then it is written as a bare key: a live reference. */
  issueKey?: (key: string) => boolean;
  /** A JQL table -> an `issues` list: the query, ORDER BY and columns in Stoke's language, or why not. */
  tracker?: (key: string) => boolean;
  jql?: (jql: string, columns?: string) => { query: string; order?: string; show: string[]; dropped: string[] } | { error: string };
  confluenceBase?: string; jiraBase?: string;
  /** Converting a template: placeholders and template variables become hints. */
  template?: boolean;
}
export interface Converted {
  markdown: string;
  /** From `details` macros: "Key: value" pairs, in order (keys cleaned, duplicates suffixed). */
  properties: { key: string; value: string }[];
  notes: PortNote[];
}

const CONFLUENCE = "https://confluence.hl7.org", JIRA = "https://jira.hl7.org";
const EMBED_FENCE = /^```(issues|pages|actions|responses|forms|people|page-form)\b/;

// ---------- DOM helpers ----------
const isEl = (n: ChildNode | undefined): n is Element => !!n && (n as any).type !== "text" && (n as any).type !== "comment" && (n as any).type !== "cdata" && "name" in (n as any);
const kids = (n: Element): ChildNode[] => (n.children || []) as ChildNode[];
const kidEls = (n: Element, name?: string) => kids(n).filter((c): c is Element => isEl(c) && (!name || c.name === name));
const child = (n: Element, name: string) => kids(n).find((c): c is Element => isEl(c) && c.name === name);
const attr = (n: Element | undefined, a: string) => (n?.attribs?.[a] !== undefined ? decodeHTML(n.attribs[a]) : undefined);
/** All text under a node (CDATA included), entities decoded. */
function textOf(n: ChildNode): string {
  const t = (n as any).type;
  if (t === "text") return decodeHTML((n as any).data);
  if (t === "cdata") return kidsText(n as any);
  if (t === "comment") return "";
  return kidsText(n as Element);
}
const kidsText = (n: Element): string => kids(n).map(textOf).join("");
/** A macro's parameters: name -> element (for rich values like ri:page) and text. */
function params(m: Element): Map<string, Element> {
  const out = new Map<string, Element>();
  for (const p of kidEls(m, "ac:parameter")) out.set(attr(p, "ac:name") ?? "", p);
  return out;
}
const param = (m: Element, name: string) => { const p = params(m).get(name); return p ? kidsText(p).trim() : undefined; };
const descendants = (n: Element, name: string): Element[] => kidEls(n).flatMap((c) => (c.name === name ? [c, ...descendants(c, name)] : descendants(c, name)));

// ---------- Markdown helpers ----------
/** Escape text so Markdown shows it as written (inline; line-start rules are handled per block). */
export function escapeText(s: string, inCell = false): string {
  // Most prose nodes contain no Markdown metacharacters.
  if (!/[\\*`[\]_&<~|]/.test(s)) return s;
  let out = s.replace(/\\/g, "\\\\").replace(/([*`[\]])/g, "\\$1")
    .replace(/(^|[^\w])_|_(?=[^\w]|$)/g, (m) => m.replace("_", "\\_"))
    .replace(/&(?=#?\w+;)/g, "&amp;")
    .replace(/<(?=[A-Za-z/!?])/g, "&lt;");
  if (/~[^~]*~/.test(out)) out = out.replace(/~/g, "\\~");
  if (inCell) out = out.replace(/\|/g, "\\|");
  return out;
}
/** Escape what would start a block at the beginning of a line (heading, quote, list, setext rule). */
function escapeLineStarts(md: string): string {
  return md.split("\n").map((l) => {
    const t = l.replace(/^[ \t]+/, "");
    if (/^(#{1,6}(\s|$)|>|[-+*]\s|\d{1,9}[.)]\s)/.test(t)) return t.replace(/^(\d{1,9})([.)])/, "$1\\$2").replace(/^([#>+*-])/, "\\$1");
    if (/^(=+|-{3,})\s*$/.test(t)) return "\\" + t;
    return t;
  }).join("\n");
}
const fence = (body: string, lang = "") => {
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const f = "`".repeat(longest + 1);
  return `${f}${lang}\n${body.replace(/\n+$/, "")}\n${f}`;
};
/** Code on one line (inside a table cell or a property value). */
const inlineCode = (s: string) => {
  const t = s.replace(/\s+/g, " ").trim();
  if (!t) return "";
  const ticks = "`".repeat(Math.max(1, ...[...t.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${ticks}${/^`|`$/.test(t) ? ` ${t} ` : t}${ticks}`.replace(/\|/g, "\\|");
};
const indent = (s: string, pad: string) => s.split("\n").map((l) => (l ? pad + l : l)).join("\n");
const quote = (s: string) => s.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n");
/** Wrap inline Markdown in a marker, keeping surrounding whitespace outside (`** x**` is not bold). */
function wrap(inner: string, mark: string, close = mark) {
  const m = /^((?:\s|<br>)*)([\s\S]*?)((?:\s|<br>)*)$/.exec(inner)!;
  if (!m[2]) return inner;
  if (m[2].startsWith(mark) && m[2].endsWith(close) && m[2].length > mark.length + close.length && !m[2].slice(mark.length, -close.length).includes(mark)) return inner; // <b><b>x</b></b>
  return `${m[1]}${mark}${m[2]}${close}${m[3]}`;
}

// ---------- the converter ----------
const BLOCK_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "table", "pre", "blockquote", "hr", "div", "ac:task-list", "ac:layout", "ac:layout-section", "ac:layout-cell", "section", "center", "dl", "ac:adf-extension"]);
/** Macros that sit inside a line of text. */
const INLINE_MACROS = new Set(["jira", "status", "status-handy", "anchor", "view-file", "viewpdf", "viewdoc", "viewppt", "viewxls", "profile", "profile-picture", "auibutton", "button-handy", "multimedia", "lozenge", "mention", "date"]);
const isBlock = (n: ChildNode) => isEl(n) && (BLOCK_TAGS.has(n.name) || (n.name === "ac:structured-macro" && !isInlineMacro(n)) || n.name === "ac:macro");
function isInlineMacro(m: Element) {
  const name = attr(m, "ac:name") ?? "";
  if (name === "jira") return !!param(m, "key") && !param(m, "jqlQuery");
  return INLINE_MACROS.has(name);
}

export function convertStorage(xhtml: string, ctx: ConvertContext = {}): Converted {
  const creations = new Set<string>();
  const doc = parseDocument(xhtml, { xmlMode: true, recognizeCDATA: true, recognizeSelfClosing: true, decodeEntities: false,
    withStartIndices: !!ctx.archivedForms, withEndIndices: !!ctx.archivedForms });
  const replacements = ctx.archivedForms && formReplacements(doc, xhtml, ctx.pageId, ctx.sourceVersion, ctx.archivedForms);
  const notes: PortNote[] = [];
  const note = (what: string, grade: Grade, detail?: string) => notes.push({ what, grade, ...(detail ? { detail } : {}) });
  const properties: { key: string; value: string }[] = [];
  const cBase = ctx.confluenceBase ?? CONFLUENCE, jBase = ctx.jiraBase ?? JIRA;
  const root = doc as unknown as Element;

  // Heading levels: the shallowest heading used becomes ## (Stoke's section level).
  // A shallowest level used only once or twice above many headings of the next level (minutes
  // templates end with one "h1 Action Items" after eight h2s) is treated as that level's peer.
  // Count all levels in one pass. Headings in cells render as bold text
  // and cannot affect section depth, so skip the entire cell subtree.
  const counts = [0, 0, 0, 0, 0, 0];
  function countHeadings(parent: Element) {
    for (const node of kids(parent)) {
      if (!isEl(node) || node.name === "td" || node.name === "th") continue;
      if (/^h[1-6]$/.test(node.name)) counts[Number(node.name[1]) - 1]++;
      countHeadings(node);
    }
  }
  countHeadings(root);
  let top = counts.findIndex((n) => n > 0) + 1 || 2;
  if (top < 6 && counts[top - 1] <= 2 && counts[top] >= 2 * counts[top - 1] + 1) top++;
  const level = (n: number) => Math.min(6, Math.max(2, n - top + 2));

  let inCell = 0, inHeading = 0, inTask = 0, inLayout = 0;
  /** Side-column sections from layouts, written after the rest of the page. */
  const asides: string[] = [];
  /** Live lists found inside a list item, written after the list (see list()). */
  const hoisted: string[] = [];
  // Markdown tables cannot contain fenced blocks. Collect generated live lists
  // at the outer table, before inline conversion or nested tables flatten them.
  type Extra = { label: string; markdown: string };
  let extras: Extra[] | undefined;
  let listNumber = 0, tableNumber = 0, cellContext = "";
  function afterTable(label: string, markdown = "") {
    const slot = { label, markdown };
    extras!.push(slot);
    return slot;
  }
  let styleNoted = false;

  const confluencePageUrl = (ref: PageRef) => `${cBase}/display/${encodeURIComponent(ref.spaceKey ?? ctx.spaceKey ?? "")}/${encodeURIComponent(ref.title).replace(/%20/g, "+")}`;
  const pageRefOf = (el: Element | undefined): PageRef | undefined => {
    const t = attr(el, "ri:content-title");
    return t ? { title: t, spaceKey: attr(el, "ri:space-key") ?? ctx.spaceKey } : undefined;
  };
  /** `[[Title]]` for an imported page, else a Markdown link to Confluence. */
  function pageLink(ref: PageRef, label?: string, anchor?: string): string {
    const t = ctx.page?.(ref);
    const shown = (label ?? "").trim();
    if (t) {
      if (/[[\]|\n]/.test(t)) { note("link:page-title-brackets", "approximate", t); return escapeText(shown || t, inCell > 0); }
      const target = anchor ? `${t}#${anchor}` : t;
      if (shown && shown !== t && shown !== target) note("link:label", "approximate", `"${shown}" -> [[${t}]]`);
      if (anchor) note("link:anchor", "approximate", anchor);
      note("link:to-page", "exact");
      return `[[${target}]]`;
    }
    const path = ctx.pagePath?.(ref);
    if (path) { note("link:to-page", "exact"); return `[${escapeText(shown || ref.title, inCell > 0)}](${path})`; }
    note("link:page-not-imported", "approximate", ref.title);
    return `[${escapeText(shown || ref.title, inCell > 0)}](${confluencePageUrl(ref)}${anchor ? `#${encodeURIComponent(anchor)}` : ""})`;
  }
  function mention(u: Element): string {
    const key = attr(u, "ri:userkey"), username = attr(u, "ri:username");
    const p = ctx.user?.({ userKey: key, username });
    if (p?.handle) { note("mention", "exact"); return `@${p.handle}`; }
    if (p?.name) { note("mention:unresolved", "approximate", p.name); return escapeText(p.name, inCell > 0); }
    note("mention:unknown-user", "lossy", key ?? username);
    return "(unknown user)";
  }
  function attachmentLink(a: Element, label?: string): string {
    const filename = attr(a, "ri:filename") ?? "attachment";
    const pg = pageRefOf(child(a, "ri:page"));
    const hit = ctx.attachment?.({ filename, page: pg });
    const shown = escapeText((label ?? "").trim() || filename, inCell > 0);
    if (hit) { note("attachment:link", hit.url.includes("/fhir/Binary/") ? "exact" : "approximate", filename); return `[${shown}](${hit.url})`; }
    note("attachment:missing", "lossy", filename);
    return shown;
  }
  // Links written as URLs (Confluence pages in any URL form, Jira issues and searches): src/port/links.ts.
  const links: LinkResolver = {
    legacyWiki: ctx.legacyWiki,
    page: (t) => {
      const title = t.id ? ctx.pageById?.(t.id) : t.title ? ctx.page?.({ title: t.title, spaceKey: t.space }) : undefined;
      if (title) return { title, path: t.id ? `/pages/cf-${t.id}` : "" };
      const path = ctx.pagePath?.(t.id ? { id: t.id } : { title: t.title ?? "", spaceKey: t.space });
      return path ? { path } : undefined;
    },
    issue: (k) => Boolean(ctx.issueKey?.(k)),
    tracker: ctx.tracker,
    jql: q => translatedSearch(ctx.jql?.(q)),
  };
  const heard = (o: LinkOutcome) => {
    if (o.kind !== "external") { note(`link:to-${o.kind}`, "exact"); return; }
    if (o.host === "confluence.hl7.org") note("link:page-not-imported", "approximate", o.href);
    else if (o.host === "wiki.hl7.org") note("link:defunct-wiki", "approximate", o.href);
    else if (o.host === "jira.hl7.org") note("link:external", "exact", `${o.href}${o.why ? ` (${o.why})` : ""}`);
  };
  const urlLink = (href: string, label: string) => rewriteLink(href, label, links, heard, true);

  // ----- inline -----
  function inline(nodes: ChildNode[]): string {
    return nodes.map(inlineNode).join("");
  }
  function inlineNode(n: ChildNode): string {
    const t = (n as any).type;
    if (t === "text") {
      // A URL typed as plain text (Confluence links it when shown): one that Stoke holds becomes its link here too.
      const text = decodeHTML((n as any).data).replace(/[\s ]+/g, " ");
      if (!/(?:confluence|jira)\.hl7\.org/i.test(text) || inHeading) return escapeText(text, inCell > 0);
      return text.split(/(https?:\/\/(?:confluence|jira)\.hl7\.org[^\s<>"]*[^\s<>".,;:!?)\]])/i).map((part, i) => (i % 2 ? urlLink(part, "") ?? escapeText(part, inCell > 0) : escapeText(part, inCell > 0))).join("");
    }
    if (t === "cdata") return escapeText(kidsText(n as any), inCell > 0);
    if (t === "comment") return "";
    const el = n as Element;
    switch (el.name) {
      case "strong": case "b": return wrap(inline(kids(el)), "**");
      case "em": case "i": case "cite": return wrap(inline(kids(el)), "*");
      case "s": case "del": case "strike": return wrap(inline(kids(el)), "~~");
      case "u": case "ins": note("style:underline", "approximate"); return inline(kids(el));
      case "sup": case "sub": return wrap(inline(kids(el)), `<${el.name}>`, `</${el.name}>`);
      case "code": case "tt": case "kbd": {
        const s = kidsText(el).replace(/\s+/g, " ");
        if (!s.trim()) return s;
        const ticks = "`".repeat(Math.max(1, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));
        return `${ticks}${s.startsWith("`") || s.endsWith("`") ? ` ${s} ` : s}${ticks}`.replace(/\|/g, inCell ? "\\|" : "|");
      }
      case "br": return inCell || inHeading ? (inHeading ? " " : "<br>") : "\n";
      case "span": case "font": case "small": case "big": case "q": case "abbr": case "label": {
        const style = attr(el, "style") ?? "";
        if (!styleNoted && /(?:^|;)\s*(?:color|background)/.test(style) && !/var\(--ds-text,\s*#(?:333333|172b4d)\)/i.test(style)) { styleNoted = true; note("style:color", "approximate"); }
        return inline(kids(el));
      }
      case "a": {
        const href = attr(el, "href") ?? "";
        const label = inline(kids(el)).trim();
        if (!href || href.startsWith("#")) { if (attr(el, "name") && !label) return ""; return label; }
        const plain = kidsText(el).trim();
        const conf = urlLink(href, !plain || plain === href ? "" : label);
        if (conf) return conf;
        if (!label || plain === href) return href.replace(/[()]/g, (c) => encodeURIComponent(c));
        return `[${label}](${href.replace(/[() ]/g, (c) => encodeURIComponent(c))})`;
      }
      case "img": { const src = attr(el, "src") ?? ""; note("image:url", "approximate"); return src ? `![${escapeText(attr(el, "alt") ?? "")}](${src})` : ""; }
      case "time": {
        const d = attr(el, "datetime") ?? kidsText(el);
        note("date-chip", "approximate");
        return inTask ? `by ${d}` : d;
      }
      case "ac:link": return acLink(el);
      case "ac:image": return acImage(el);
      case "ac:emoticon": {
        note("emoticon", "exact");
        const fb = attr(el, "ac:emoji-fallback");
        if (fb && !/^:/.test(fb)) return fb;
        return EMOTICONS[attr(el, "ac:name") ?? ""] ?? "";
      }
      case "ac:placeholder": {
        if (ctx.template) { note("placeholder:hint", "exact"); return `<!-- ${kidsText(el).replace(/--/g, "–").trim()} -->`; }
        return ""; // not shown in a page's view either
      }
      case "at:var": note("template-variable", "approximate"); return `<!-- ${attr(el, "at:name") ?? "variable"} -->`;
      case "ac:inline-comment-marker": note("inline-comment-marker", "approximate"); return inline(kids(el));
      case "ac:structured-macro": case "ac:macro": return inlineMacro(el);
      case "ri:user": return mention(el);
      case "ac:task-list": case "ul": case "ol": case "table": case "p": case "div": default:
        if (isBlock(el)) return flattenBlocks(blockNode(el));
        return inline(kids(el));
    }
  }
  /** Blocks forced into one line (inside a table cell or a property value). */
  function flattenBlocks(bs: string[]): string {
    return bs.map((b) => b.split("\n").map((l) => l.replace(/^>\s?/, "").replace(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/, "").replace(/^(\s*)[-*+] \[( |x)\] /, "$1[$2] ").replace(/^(\s*)[-*+] /, "$1• ").replace(/^#{2,6} (.*)$/, "**$1**").replace(/^`{3,}.*$/, "")).filter((l) => l.trim()).join(inCell ? "<br>" : "; ")).filter(Boolean).join(inCell ? "<br>" : "; ");
  }
  function acLink(el: Element): string {
    const body = child(el, "ac:link-body"), plain = child(el, "ac:plain-text-link-body");
    const label = body ? inline(kids(body)) : plain ? escapeText(kidsText(plain), inCell > 0) : "";
    const anchor = attr(el, "ac:anchor");
    const page = child(el, "ri:page"), att = child(el, "ri:attachment"), user = child(el, "ri:user"), space = child(el, "ri:space");
    const url = child(el, "ri:url"), blog = child(el, "ri:blog-post"), entity = child(el, "ri:content-entity");
    if (user) return label.trim() && !/^@/.test(label.trim()) ? `${label} (${mention(user)})` : mention(user);
    const linkBody = body ?? plain;
    if (page) return pageLink(pageRefOf(page)!, linkBody ? kidsText(linkBody).trim() : undefined, anchor);
    if (att) return attachmentLink(att, linkBody ? kidsText(linkBody) : undefined);
    if (url) { const href = attr(url, "ri:value") ?? ""; return urlLink(href, label) ?? `[${label || escapeText(href)}](${href})`; }
    if (space) {
      const k = attr(space, "ri:space-key") ?? "";
      const mapped = ctx.space?.(k);
      note("link:space", mapped ? "exact" : "approximate", k);
      return `[${label || escapeText(k)}](${mapped ? `/s/${mapped}` : `${cBase}/display/${k}`})`;
    }
    if (blog) { note("link:blog-post", "approximate"); return `[${label || escapeText(attr(blog, "ri:content-title") ?? "blog post")}](${cBase}/display/${attr(blog, "ri:space-key") ?? ctx.spaceKey}/${attr(blog, "ri:posting-day")}/${encodeURIComponent(attr(blog, "ri:content-title") ?? "")})`; }
    if (entity) {
      const id = attr(entity, "ri:content-id") ?? "";
      const t = ctx.pageById?.(id);
      if (t) { note("link:to-page", "exact"); return `[[${t}]]`; }
      const path = ctx.pagePath?.({ id });
      if (path) { note("link:to-page", "exact"); return `[${label || id}](${path})`; }
      note("link:content-entity", "approximate", id);
      return `[${label || id}](${cBase}/pages/viewpage.action?pageId=${id})`;
    }
    if (anchor) { note("link:same-page-anchor", "approximate", anchor); return label || escapeText(anchor); }
    return label;
  }
  function acImage(el: Element): string {
    const alt = (attr(el, "ac:alt") ?? attr(el, "ac:title") ?? "").replace(/[[\]\\\r\n]+/g, " ").trim();
    if (attr(el, "ac:width") || attr(el, "ac:height")) note("image:size", "approximate");
    const url = child(el, "ri:url"), att = child(el, "ri:attachment");
    if (url) { note("image:external", "approximate"); return `![${alt}](${attr(url, "ri:value")})`; }
    if (att) {
      const filename = attr(att, "ri:filename") ?? "image";
      const hit = ctx.attachment?.({ filename, inlineImage:true, page: pageRefOf(child(att, "ri:page")) });
      if (hit?.image) { note("image", "exact"); return `![${alt || filename.replace(/\.[a-z0-9]+$/i, "")}](${hit.url})`; }
      if (hit) { note("image:link-only", "lossy", filename); return `[${escapeText(alt || filename)}](${hit.url})`; }
      note("image:missing", "lossy", filename);
      return escapeText(alt || filename);
    }
    note("image:unknown-source", "dropped");
    return "";
  }
  function inlineMacro(m: Element): string {
    const name = attr(m, "ac:name") ?? "";
    switch (name) {
      case "jira": {
        const key = param(m, "key");
        if (key && !param(m, "jqlQuery")) {
          // A mirrored issue: the bare key, which Stoke shows as a live reference (summary and status).
          if (ctx.issueKey?.(key)) { note("macro:jira", "exact", "mirrored issue"); return key; }
          const snap = ctx.jira?.(key);
          note("macro:jira", "approximate");
          return `[${key}](${jBase}/browse/${key})${snap?.summary ? ` ${escapeText(snap.summary, inCell > 0)}` : ""}${snap?.status ? ` (${escapeText(snap.status, inCell > 0)})` : ""}`;
        }
        return flattenBlocks(blockMacro(m));
      }
      case "status": case "lozenge": { note(`macro:${name}`, "approximate"); const t = param(m, "title") ?? ""; return t ? wrap(escapeText(t, inCell > 0), "**") : ""; }
      case "status-handy": { note("macro:status-handy", "approximate"); const t = param(m, "Status") ?? param(m, "status") ?? ""; return t ? wrap(escapeText(t, inCell > 0), "**") : ""; }
      case "anchor": note("macro:anchor", "dropped"); return "";
      case "view-file": case "viewpdf": case "viewdoc": case "viewppt": case "viewxls": case "multimedia": {
        const p = params(m);
        const a = [...p.values()].map((x) => child(x, "ri:attachment")).find(Boolean);
        note(`macro:${name}`, "approximate");
        if (!a) { const f = param(m, "name") ?? "file"; return escapeText(f); }
        return `Attachment: ${attachmentLink(a)}`;
      }
      case "profile": case "profile-picture": case "mention": {
        const u = [...params(m).values()].map((x) => child(x, "ri:user")).find(Boolean);
        note(`macro:${name}`, "approximate");
        return u ? mention(u) : "";
      }
      case "auibutton": case "button-handy": {
        const urlEl = params(m).get("url") ?? params(m).get("link");
        const url = (urlEl && attr(descendants(urlEl, "a")[0], "href")) || (param(m, "url") ?? param(m, "link") ?? ""), title = param(m, "title") ?? param(m, "name") ?? url;
        const pg = [...params(m).values()].map((x) => child(x, "ri:page") ?? descendants(x, "ri:page")[0]).find(Boolean);
        note(`macro:${name}`, "approximate");
        // Buttons sit side by side with nothing between them: keep them apart.
        if (pg) return ` ${pageLink(pageRefOf(pg)!, title)} `;
        return ` ${url ? urlLink(url, escapeText(title, inCell > 0)) ?? `[${escapeText(title, inCell > 0)}](${url})` : escapeText(title, inCell > 0)} `;
      }
      case "date": note("macro:date", "approximate"); return escapeText(param(m, "date") ?? "");
      default: return flattenBlocks(blockMacro(m));
    }
  }

  // ----- blocks -----
  /** Children as blocks: runs of inline content become paragraphs. */
  function flow(nodes: ChildNode[]): string[] {
    const out: string[] = [];
    let buf: ChildNode[] = [];
    const flush = () => {
      if (!buf.length) return;
      const s = escapeLineStarts(inline(buf).replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/[ \t]{2,}/g, " ").trim());
      if (s && s !== "\\") out.push(s.replace(/\n{2,}/g, "\n"));
      buf = [];
    };
    for (const n of nodes) {
      // Confluence wraps block macros in formatting spans, especially in minutes.
      // Route these through flow so the list can move a fence outside its item.
      if (isEl(n) && n.name === "span" && kids(n).some(isBlock)) { flush(); out.push(...flow(kids(n))); }
      else if (isBlock(n)) { flush(); out.push(...blockNode(n as Element)); }
      else buf.push(n);
    }
    flush();
    return out.filter((b) => b.trim());
  }
  function blockNode(el: Element): string[] {
    switch (el.name) {
      case "p": case "div": case "center": case "section": case "ac:layout-cell": return flow(kids(el));
      case "ac:layout": return kidEls(el, "ac:layout-section").flatMap(layoutSection);
      case "ac:layout-section": return layoutSection(el);
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": {
        inHeading++;
        let text = inline(kids(el)).replace(/\s+/g, " ").trim();
        inHeading--;
        if (!text) return [];
        // A section title (##) is plain text in Stoke (the outline, links to #Section): links keep their label. Deeper headings keep their links.
        if (!inCell && level(Number(el.name[1])) === 2 && /(?<!!)\[[^\]]*\]\(|(?<!!)\[\[/.test(text)) { note("heading:link", "approximate"); text = text.replace(/(?<![!\\])\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/(?<!!)\[\[([^\]]*)\]\]/g, "$1"); }
        if (/^\*\*[^*]+\*\*$/.test(text)) text = text.slice(2, -2);
        if (inCell) return [`**${text}**`];
        const n = level(Number(el.name[1]));
        if (n === 2 && /^(properties)$/i.test(text.replace(/\\/g, ""))) { note("heading:reserved-name", "approximate", text); return [`## ${text} (page section)`]; }
        return [`${"#".repeat(n)} ${text.replace(/#+$/, "")}`];
      }
      case "ul": case "ol": return [list(el)];
      case "ac:task-list": return [taskList(el)];
      case "table": return table(el);
      case "pre": note("code", inCell ? "approximate" : "exact"); return [inCell ? inlineCode(kidsText(el)) : fence(kidsText(el))];
      case "blockquote": { const b = flow(kids(el)); return b.length ? [quote(b.join("\n\n"))] : []; }
      case "hr": return ["---"];
      case "dl": return kidEls(el).map((d) => (d.name === "dt" ? `**${inline(kids(d)).trim()}**` : flow(kids(d)).join("\n\n")));
      case "ac:structured-macro": case "ac:macro": return isInlineMacro(el) ? [inlineMacro(el)] : blockMacro(el);
      case "ac:adf-extension": return adf(el);
      default: return flow(kids(el));
    }
  }
  function list(el: Element, depth = 0): string {
    const ordered = el.name === "ol";
    const items = kidEls(el, "li");
    return items.map((li, i) => {
      const marker = ordered ? `${i + 1}. ` : "- ";
      const parts: string[] = [];
      let buf: ChildNode[] = [];
      const flush = () => { if (buf.length) { const s = flow([{ type: "tag", name: "p", attribs: {}, children: buf } as any]); parts.push(...s); buf = []; } };
      for (const c of kids(li)) {
        if (isEl(c) && (c.name === "ul" || c.name === "ol")) { flush(); parts.push(list(c, depth + 1)); }
        else if (isEl(c) && c.name === "ac:task-list") { flush(); parts.push(taskList(c)); }
        else if (isBlock(c)) { flush(); parts.push(...blockNode(c as Element)); }
        else buf.push(c);
      }
      flush();
      // A live list (```issues, ```pages…) works only as a top-level block: it goes right after the whole list.
      hoisted.push(...parts.filter((x) => EMBED_FENCE.test(x)));
      parts.splice(0, parts.length, ...parts.filter((x) => !EMBED_FENCE.test(x)));
      if (!parts.length) parts.push("");
      const pad = " ".repeat(marker.length);
      const [first, ...rest] = parts;
      // A task list wrapped in a list item already supplies its own marker.
      // A second bullet before the checkbox would turn it into literal text.
      let s = /^- \[[ x]\] /.test(first) ? first : marker + indent(first, pad).slice(pad.length);
      for (const r of rest) s += (/^(\s*)([-*+]|\d+\.) /.test(r) ? "\n" : "\n\n") + indent(r, pad);
      return s;
    }).join("\n") + (depth === 0 && hoisted.length ? `\n\n${hoisted.splice(0).join("\n\n")}` : "");
  }
  function taskList(el: Element): string {
    const tasks = kidEls(el, "ac:task").map((t) => {
      const done = kidsText(child(t, "ac:task-status") ?? t).trim() === "complete";
      const body = child(t, "ac:task-body");
      inTask++;
      const parts = body ? flow(kids(body)) : [];
      inTask--;
      const [first = "", ...rest] = parts;
      const owner = /@[A-Za-z0-9]/.test(first);
      if (inCell) note("task:in-table-cell", "approximate", "Checkbox retained in its original cell");
      note(owner ? "task:action-item" : "task:checkbox", "exact");
      return `- [${done ? "x" : " "}] ${first.replace(/\n/g, " ")}${rest.length ? "\n" + indent(rest.join("\n\n"), "  ") : ""}`;
    }).join("\n");
    return tasks;
  }

  // ----- layouts -----
  /**
   * Confluence page layouts (ac:layout-section with two or three ac:layout-cell) and section/column
   * macros: Stoke has one side column, made of `## Title {aside}` sections. The wider column stays in
   * the page (the right of two_left_sidebar, the widest column macro, else the first); the other
   * columns become aside sections, written after the rest of the page (so later text never falls into
   * one; readers see them beside the main column, or after it on phones). An aside column that does
   * not start with a section heading gets one: its first bold line or panel title, else "More". Three
   * or more columns: the first stays, the rest go aside (approximate). Linear, as before: equal columns
   * of only buttons, links, images or panels (decoration), one column with content, anything in a
   * table cell, and a layout inside another.
   */
  function layoutSection(sec: Element): string[] {
    const type = attr(sec, "ac:type") ?? "";
    const cells = kidEls(sec, "ac:layout-cell");
    return columns(cells.map((c) => () => flow(kids(c))), type === "two_left_sidebar" ? 1 : 0, /equal/.test(type), `layout ${type || "section"}`, cells.map(panelsOnly));
  }
  /** A cell holding only panels and callouts (and blank space): decoration, whatever the panels hold. */
  const PANELS = new Set(["panel", "info", "tip", "note", "warning"]);
  const panelsOnly = (c: Element) => {
    const ks = kids(c).filter((n) => !((n as any).type === "text" && !kidsText(n as any).trim()) && (n as any).type !== "comment");
    return ks.length > 0 && ks.every((n) => isEl(n) && (n.name === "ac:structured-macro" || n.name === "ac:macro") && PANELS.has(attr(n, "ac:name") ?? ""));
  };
  /** A block that only decorates: a panel or callout, or a line of links, buttons or images. */
  const decorative = (b: string) => /^>/.test(b) || !b.replace(/!?\[[^\]]*\]\([^)]*\)|\[\[[^\]]*\]\]|https?:\/\/\S+|\*\*|[\s·|,•-]/g, "");
  /** Columns (each converted when called): the main one stays, the others are queued as aside sections. */
  function columns(cols: (() => string[])[], mainAt: number, equal: boolean, what: string, panelCols: boolean[] = []): string[] {
    if (cols.length < 2 || inCell || inLayout) {
      if (cols.length > 1) note("layout:columns-nested", "approximate", `${what}: ${cols.length} columns in order (inside ${inCell ? "a table cell" : "another layout"})`);
      inLayout++;
      try { return cols.flatMap((c) => c()); } finally { inLayout--; }
    }
    inLayout++;
    let parts: string[][];
    try { parts = cols.map((c) => c()); } finally { inLayout--; }
    const filled = parts.filter((x) => x.length);
    if (filled.length < 2) return parts.flat();
    if (equal && parts.every((x, i) => !x.length || panelCols[i] || x.every(decorative))) { note("layout:decorative", "approximate", `${what}: ${parts.length} columns of buttons, links or panels, in order`); return parts.flat(); }
    const at = parts.length > 2 ? 0 : Math.min(mainAt, parts.length - 1);
    const side = parts.filter((x, i) => i !== at && x.length);
    note("layout:columns", parts.length > 2 ? "approximate" : "exact", parts.length > 2 ? `${what}: ${parts.length} columns; the first in the page, the others in the side column` : what);
    for (const col of side) asides.push(...asideSections(col));
    return parts[at];
  }
  /** One column's blocks as `## … {aside}` sections. */
  function asideSections(blocks: string[]): string[] {
    const out = [...blocks];
    if (!/^## /.test(out[0])) {
      let title = "More";
      const bold = /^\*\*([^*\n]+)\*\*$/.exec(out[0]) ?? /^#{3,6} (.+)$/.exec(out[0]);
      const panel = /^> \*\*([^*\n]+)\*\*(?:\n>[ \t]*(?=\n|$))*(?:\n|$)/.exec(out[0]);
      if (bold) { title = bold[1].trim(); out.shift(); }
      else if (panel) { title = panel[1].trim(); out[0] = out[0].slice(panel[0].length); if (!out[0].replace(/[>\s]/g, "")) out.shift(); }
      out.unshift(`## ${title}`);
    }
    return out.map((b) => (/^## /.test(b) ? `${b.replace(/\s+$/, "")} {aside}` : b));
  }

  // ----- tables -----
  function table(el: Element): string[] {
    const rows: Element[] = [];
    const collect = (n: Element) => { for (const c of kidEls(n)) { if (c.name === "tr") rows.push(c); else if (["thead", "tbody", "tfoot"].includes(c.name)) collect(c); } };
    collect(el);
    if (!rows.length) return [];
    if (!inCell) { extras = []; listNumber = 0; }
    // Reserve the parent's place before traversing its own child tables.
    const number = inCell && extras ? ++tableNumber : 0;
    const nested = number ? afterTable("Table " + number + cellContext) : undefined;
    const grid: { text: string; th: boolean }[][] = [];
    const pending: Map<number, { left: number; th: boolean }> = new Map();
    let merged = false, blocky = false;
    rows.forEach((tr, r) => {
      const row: { text: string; th: boolean }[] = [];
      let c = 0;
      const fillSpans = () => { while (pending.get(c)?.left) { const p = pending.get(c)!; row[c] = { text: "", th: p.th }; p.left--; c++; } };
      for (const cell of kidEls(tr).filter((x) => x.name === "td" || x.name === "th")) {
        fillSpans();
        const th = cell.name === "th";
        const previousContext = cellContext;
        cellContext = tableContext(c ? row[0]?.text ?? "" : "", r && grid[0]?.[c]?.th ? grid[0][c].text : "");
        inCell++;
        const bs = flow(kids(cell));
        cellContext = previousContext;
        if (bs.length > 1 || bs.some((b) => /^(\s*[-*+] |\s*\d+\. |>|```|\|)/m.test(b))) blocky = true;
        const text = flattenBlocks(bs).replace(/^(\s*<br>\s*)+|(\s*<br>\s*)+$/g, "").replace(/(\*\*|\*|~~)((?:<br>)+)$/, "$2$1").replace(/<br>(\*\*|\*|~~)$/, "$1").trim();
        inCell--;
        const cs = Math.max(1, Number(attr(cell, "colspan") ?? 1) || 1), rs = Math.max(1, Number(attr(cell, "rowspan") ?? 1) || 1);
        if (cs > 1 || rs > 1) merged = true;
        row[c] = { text: importCheckbox(text), th };
        if (rs > 1) pending.set(c, { left: rs - 1, th });
        for (let k = 1; k < cs; k++) { row[c + k] = { text: "", th }; if (rs > 1) pending.set(c + k, { left: rs - 1, th }); }
        c += cs;
      }
      fillSpans();
      grid[r] = row;
    });
    const width = Math.max(...grid.map((r) => r.length));
    for (const r of grid) for (let c = 0; c < width; c++) r[c] ??= { text: "", th: false };
    // Trailing empty rows (left for people to fill in) carry nothing.
    while (grid.length > 1 && grid[grid.length - 1].every((x) => !x.text)) grid.pop();
    if (merged) note("table:merged-cells", "approximate");
    if (blocky) note("table:block-content-in-cell", "approximate");
    // Two columns with the keys as header cells down the side: a key/value table, kept as a table.
    const headerRow = grid[0].every((x) => x.th || !x.text);
    if (!headerRow) note("table:no-header-row", "approximate");
    else note("table", "exact");
    const line = (r: { text: string }[]) => `| ${r.map((x) => x.text.replace(/\n/g, "<br>") || " ").join(" | ")} |`;
    const out = [line(grid[0]), `|${" --- |".repeat(width)}`, ...grid.slice(1).map(line)];
    if (nested) {
      nested.markdown = out.join("\n");
      note("table:nested", "approximate", "Inner table follows its parent");
      return [`See table ${number} below`];
    }
    const blocks = extras ?? [];
    extras = undefined;
    if (listNumber) note("table:live-lists", "approximate", "Live lists follow the table in cell order");
    return [out.join("\n"), ...blocks.flatMap(({ label, markdown }) => [`**${label}**`, markdown])];
  }

  // ----- block macros -----
  function rich(m: Element) { const b = child(m, "ac:rich-text-body"); return b ? flow(kids(b)) : []; }
  function plainBody(m: Element) { const b = child(m, "ac:plain-text-body"); return b ? kidsText(b) : ""; }
  function blockMacro(m: Element): string[] {
    const blocks = macroBlocks(m);
    if (!extras) return blocks;
    return blocks.map(block => {
      if (!EMBED_FENCE.test(block)) return block;
      afterTable("List " + ++listNumber, block);
      return `See list ${listNumber} below`;
    });
  }
  function macroBlocks(m: Element): string[] {
    const name = attr(m, "ac:name") ?? "";
    const forms = replacements?.get(m);
    if (forms) {
      note(`macro:${name}`, "approximate", "archival form, read only");
      return forms;
    }
    const title = param(m, "title");
    switch (name) {
      case "code": case "noformat": {
        note(`macro:${name}`, "exact");
        const lang = (param(m, "language") ?? "").toLowerCase().replace(/[^a-z0-9+#-]/g, "");
        const body = plainBody(m);
        if (inCell) return [inlineCode(body)];
        return [...(title ? [`**${escapeText(title)}**`] : []), fence(body, lang === "none" ? "" : lang)];
      }
      case "panel": {
        // Visual grouping, not a quotation: its title as a bold line, then its content, inline (no quote, so nesting adds no bars).
        note("macro:panel", "approximate", "the box is not drawn");
        return [...(title && !inCell ? [`**${escapeText(title)}**`] : []), ...rich(m)];
      }
      case "info": case "tip": case "note": case "warning": {
        const kind = { info: "NOTE", tip: "TIP", note: "WARNING", warning: "CAUTION" }[name]!;
        note(`macro:${name}`, "exact");
        const body = rich(m);
        const head = kind ? [`[!${kind}]`] : [];
        if (title) head.push(`**${escapeText(title)}**`);
        if (inCell) return body;
        // A live list or a transclusion works only as a top-level block: it follows the quote.
        const live = body.filter((b) => EMBED_FENCE.test(b) || /^!\[\[/.test(b));
        const rest = body.filter((b) => !live.includes(b));
        const all = rest.length || title || !live.length ? [head.join("\n"), ...rest].filter(Boolean).join("\n\n") : "";
        return [...(all ? [quote(all)] : []), ...live];
      }
      case "expand": case "cloak": case "toggle-cloak": case "expand-ui": case "ui-expand": {
        note(`macro:${name}`, "approximate", "shown open");
        return [...(title ? [`**${escapeText(title)}**`] : []), ...rich(m)];
      }
      case "toc": case "toc-zone": note(`macro:${name}`, "approximate", "automatic outline"); return name === "toc-zone" ? rich(m) : [];
      case "excerpt": {
        const hidden = param(m, "hidden") === "true";
        note("macro:excerpt", hidden ? "approximate" : "exact", hidden ? "hidden excerpt now shown" : undefined);
        return rich(m);
      }
      case "details": return details(m);
      case "detailssummary": return detailsSummary(m);
      case "children": return children(m);
      case "pagetree": {
        const root = [...params(m).values()].map((x) => descendants(x, "ri:page")[0]).find(Boolean);
        const r = param(m, "root") ?? "";
        note("macro:pagetree", "approximate", "direct children only; the sidebar tree shows the rest");
        const scope = root ? pageScope(pageRefOf(root)!) : /@parent/.test(r) ? undefined : "under this page";
        return scope ? [fence(`${scope}\nshow title`, "pages")] : [];
      }
      case "pagetreesearch": case "livesearch": case "search": note(`macro:${name}`, "dropped", "site search"); return [];
      case "contentbylabel": return contentByLabel(m);
      case "recently-updated": {
        // The newest pages of the last 30 days first, each with who last edited it and when
        // (Composition.date and its attester: for a ported page, the last edit and editor at the
        // source), ten at a time with "Show 10 more". Confluence's macro has no time parameter; its
        // `max` (how many it shows) becomes the page size.
        const max = Math.max(1, Math.min(100, Number(param(m, "max")) || 10));
        const sp = (param(m, "spaces") ?? param(m, "space") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        const lost: string[] = [];
        const where: string[] = [];
        if (!sp.length || sp.every((k) => k === "@self" || k === ctx.spaceKey)) where.push("in this space");
        else if (!sp.includes("@all")) {
          const ks = sp.map((k) => (k === "@self" ? ctx.spaceKey && ctx.space?.(ctx.spaceKey) : ctx.space?.(k)));
          if (ks.every(Boolean)) where.push(ks.length > 1 ? `space in (${ks.join(", ")})` : `space = ${ks[0]}`);
          else { where.push("in this space"); lost.push(`spaces ${sp.join(", ")}`); }
        }
        where.push("updated > -30d");
        const labels = (param(m, "labels") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        const lines = [where.join(" AND ")];
        if (labels.length) lines.push(labels.length > 1 ? `(${labels.map((l) => `Labels ~ "${l}"`).join(" OR ")})` : `Labels ~ "${labels[0]}"`);
        const types = (param(m, "types") ?? "page").split(",").map((x) => x.trim()).filter((x) => x && x !== "page");
        if (types.length) lost.push(`${types.join(", ")} (pages only)`);
        const author = param(m, "author");
        if (author) lost.push(`author ${author}`);
        note("macro:recently-updated", lost.length ? "approximate" : "exact", lost.length ? `not carried over: ${lost.join("; ")}` : undefined);
        return [fence([...lines, "ORDER BY updated DESC", "show title, updated by, updated", `limit ${max}`].join("\n"), "pages")];
      }
      case "include": case "excerpt-include": case "include-page": {
        const pg = [...params(m).values()].map((x) => descendants(x, "ri:page")[0]).find(Boolean);
        if (!pg) { note(`macro:${name}`, "dropped", "no target"); return []; }
        const ref = pageRefOf(pg)!;
        const t = ctx.page?.(ref);
        if (t && !/[[\]|\n]/.test(t)) { note(`macro:${name}`, name === "include" ? "exact" : "approximate", name === "include" ? undefined : "whole page, not just its excerpt"); return [`![[${t}]]`]; }
        note(`macro:${name}`, "lossy", `target not imported: ${ref.title}`);
        return [`Included from ${pageLink(ref)}`];
      }
      case "jira": {
        const jql = (param(m, "jqlQuery") ?? "").trim();
        const link = `[Jira issues: ${escapeText(jql || "query")}](${jBase}/issues/?jql=${encodeURIComponent(jql).replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
        // Translated against the mirrored trackers: a live issues list. What has no Stoke form (a Jira-only
        // sort, a column) makes it approximate; a query that can't translate stays a link with the reason.
        const t = jql ? ctx.jql?.(jql, param(m, "columns")) : undefined;
        if (t && "query" in t) {
          note("macro:jira-query", t.dropped.length ? "approximate" : "exact", t.dropped.length ? `not carried over: ${t.dropped.join(", ")}` : undefined);
          return [["```issues", t.query, ...(t.order ? [t.order] : []), `show ${t.show.join(", ")}`, "```"].join("\n")];
        }
        note("macro:jira-query", "lossy", t && "error" in t ? `${jql} (${t.error})` : jql);
        return [`${link}${t && "error" in t ? ` *(not translated: ${escapeText(t.error)})*` : ""}`];
      }
      case "jirachart": case "jiraroadmap": { const jql = safeDecodeURIComponent(param(m, "jql") ?? param(m, "jqlQuery") ?? ""); note(`macro:${name}`, "lossy"); return [`[Jira chart: ${escapeText(jql)}](${jBase}/issues/?jql=${encodeURIComponent(jql)})`]; }
      case "attachments": {
        const list = ctx.attachments?.() ?? [];
        note("macro:attachments", "approximate", `${list.length} files`);
        return list.length ? [list.map((a) => `- [${escapeText(a.filename)}](${a.url})${a.size ? ` (${fmtSize(a.size)})` : ""}`).join("\n")] : ["(No attachments.)"];
      }
      case "gallery": {
        const list = (ctx.attachments?.() ?? []).filter((a) => /\.(png|jpe?g|gif|webp)$/i.test(a.filename));
        note("macro:gallery", "approximate");
        return list.length ? [list.map((a) => `![${escapeText(a.filename)}](${a.url})`).join("\n")] : [];
      }
      case "drawio": case "gliffy": case "inc-drawio": {
        const dn = param(m, "diagramName") ?? param(m, "name") ?? "diagram";
        const hit = ctx.attachment?.({ filename: `${dn}.png`, inlineImage:true });
        if (hit?.image) { note(`macro:${name}`, "approximate", "preview image only (not editable)"); return [`![${dn}](${hit.url})`]; }
        note(`macro:${name}`, "lossy", "no preview image");
        return [`Diagram "${escapeText(dn)}": see ${pageLink({ title: ctx.title ?? "", spaceKey: ctx.spaceKey })} on Confluence`];
      }
      case "vote": {
        const opts = plainBody(m).split("\n").map((s) => s.trim()).filter(Boolean);
        const result = title ? ctx.vote?.(title) : undefined;
        if (result) {
          note("macro:vote", "approximate", "results as of the export, as a table (no longer open for voting)");
          const who = (u: string) => escapeText(ctx.user?.({ username: u })?.name ?? u, true);
          // e-vote pages put each vote in a table cell: one line per choice there.
          if (inCell) return [`**Vote: ${escapeText(title!, true)}** (${result.total} votes when ported)`, ...result.choices.map((c) => `${escapeText(c.choice, true)}: ${c.votes}${c.voters.length ? ` (${c.voters.map(who).join(", ")})` : ""}`), ...result.comments.map((c) => `Comment: ${escapeText(c, true)}`)];
          const rows = result.choices.map((c) => `| ${escapeText(c.choice, true)} | ${c.votes} | ${c.voters.map(who).join(", ") || " "} |`);
          const comments = result.comments.map((c) => `- ${escapeText(c, false)}`);
          return [`**Vote: ${escapeText(title!)}** (${result.total} votes, results when ported)`, ["| Choice | Votes | Voters |", "| --- | --- | --- |", ...rows].join("\n"), ...(comments.length ? [comments.join("\n")] : [])];
        }
        note("macro:vote", "lossy", "options kept; votes and voters are stored by the plugin");
        return [`**Vote${title ? `: ${escapeText(title)}` : ""}**${opts.length ? ` (options: ${opts.map((o) => escapeText(o)).join(" · ")})` : ""}`];
      }
      case "create-from-template": {
        const id = param(m,"templateId");
        const key = ctx.spaceKey && ctx.space?.(ctx.spaceKey);
        if (ctx.template || !key || !ctx.pageId || !/^\d+$/.test(ctx.pageId) || !id || !/^\d+$/.test(id) || !ctx.templateIds?.has(id)
            || [...params(m).keys()].some(k => !["templateId","templateName","title","buttonLabel","createButtonLabel"].includes(k))) {
          note("macro:create-from-template", "lossy", "no matching local template and parent");
          return [];
        }
        const parent = "cf-" + ctx.pageId, template = "cf-tpl-" + id;
        if (key === "FHIR" && ((parent === igIndex && template === igTemplate) || (parent === "cf-498537691" && id === "92930070"))) {
          note("macro:create-from-template", "exact", "directory provides creation");
          return [];
        }
        const creation = {space:key, parent, template, title};
        const path = creationPath(creation);
        if (creations.has(path)) {
          note("macro:create-from-template", "approximate", "same creation offered earlier on this page");
          return [];
        }
        creations.add(path);
        note("macro:create-from-template", "exact");
        return [creationMarkdown(param(m, "buttonLabel") || param(m, "createButtonLabel") || "Create from template", creation)];
      }
      case "create-page": case "createpage": note(`macro:${name}`, "dropped", "New page offers the space's templates"); return [];
      case "html": case "html-bobswift": case "html-include": case "iframe": case "widget": case "widget-connector": case "gadget": case "style": case "css": {
        const url = param(m, "url") ?? param(m, "src");
        if (!url && /^\s*(<style[\s\S]*?<\/style>\s*)+$/i.test(plainBody(m))) { note(`macro:${name}`, "approximate", "CSS only (styling dropped)"); return []; }
        note(`macro:${name}`, url ? "lossy" : "dropped", url ? "link kept" : "embedded HTML");
        return url ? [`Embedded content: ${url}`] : [];
      }
      case "section": {
        // Column macros side by side: Stoke's two-column section. The widest column (by its width
        // parameter: a percentage, or pixels; a column without one takes the rest) is the main one.
        const body = child(m, "ac:rich-text-body");
        const isCol = (c: ChildNode) => isEl(c) && c.name === "ac:structured-macro" && attr(c, "ac:name") === "column";
        const cols = body ? kids(body).filter(isCol) as Element[] : [];
        if (cols.length < 2) { note("macro:section", "approximate", "contents kept"); return rich(m); }
        const width = (c: Element) => { const w = param(c, "width") ?? ""; const n = parseFloat(w); return !w || !Number.isFinite(n) ? Infinity : /%/.test(w) ? n * 10 : n; };
        let at = 0;
        cols.forEach((c, i) => { if (width(c) > width(cols[at])) at = i; });
        const before = kids(body!).filter((c) => !isCol(c));
        note("macro:section", "exact", "columns");
        const widths = cols.map((c) => param(c, "width") ?? "");
        return [...flow(before), ...columns(cols.map((c) => () => rich(c)), at, widths.every((w) => w === widths[0]), "section/column macros")];
      }
      case "column": case "div": case "roundrect": case "content-slider": case "content-block": case "navitabs": case "aui-tabs": case "localtabgroup": case "localtab": case "table-filter": case "table-plus": case "table-chart": case "table-excerpt": case "table-transformer": case "pivot-table": case "center": case "align": case "span": case "show-if": case "hide-if": case "cloak-zone": {
        note(`macro:${name}`, "approximate", "contents kept, control or styling dropped");
        return [...(title && name !== "column" ? [`**${escapeText(title)}**`] : []), ...rich(m)];
      }
      case "contributors": case "contributors-summary": case "page-info": case "listlabels": case "popular-labels": case "related-labels": case "blog-posts": case "userlister": case "calendar": case "team-calendar": case "chart": case "spaces": case "space-details": case "favpages": case "sql": case "sql-query": case "csv": case "json-table": case "network": case "lucidchart": case "tasks-report-macro": case "decisionreport": case "profile-picture": case "global-reports": case "index": case "space-attachments": case "recently-used-labels": case "change-history": {
        if (name === "tasks-report-macro") return tasksReport(m);
        note(`macro:${name}`, "dropped", DROPPED_WHY[name]);
        return [];
      }
      case "unmigrated-wiki-markup": note("macro:unmigrated-wiki-markup", "lossy"); return [fence(plainBody(m))];
      default: {
        // Form plugins (ConfiForms, HL7's request forms): their bodies are field definitions, rules
        // and email templates, never shown to readers. The form itself needs a Stoke form.
        if (FORM_MACRO.test(name)) { note(`macro:${name}`, "dropped", "form plugin: rebuild as a Stoke form"); return name === "confiform" || !name.startsWith("confiform") ? [`*(Form "${escapeText(param(m, "formName") ?? name)}" was not ported: it needs a Stoke form.)*`] : []; }
        if (INLINE_MACROS.has(name)) return [inlineMacro(m)];
        const body = rich(m);
        note(`macro:${name}`, body.length ? "lossy" : "dropped", body.length ? "unknown macro: contents kept" : "unknown macro");
        return body;
      }
    }
  }
  const pageScope = (ref: PageRef) => {
    if (ref.title === ctx.title) return "under this page";
    const t = ctx.page?.(ref);
    return t ? `under "${t.replace(/"/g, "'")}"` : undefined;
  };
  function children(m: Element): string[] {
    const pg = [...params(m).values()].map((x) => descendants(x, "ri:page")[0]).find(Boolean);
    const scope = pg ? pageScope(pageRefOf(pg)!) : "under this page";
    const deep = param(m, "all") === "true" || Number(param(m, "depth") ?? 1) > 1;
    note("macro:children", deep ? "approximate" : "exact", deep ? "direct children only" : undefined);
    if (!scope) { note("macro:children-target-not-imported", "lossy"); return []; }
    const sort = param(m, "sort");
    const order = sort === "title" ? "ORDER BY title" : sort === "modified" ? "ORDER BY updated DESC" : "";
    return [fence([scope, order, "show title"].filter(Boolean).join("\n"), "pages")];
  }
  function cqlToQuery(cql: string): { lines: string[]; lost: string[] } {
    const lines: string[] = [], lost: string[] = [];
    for (const raw of cql.split(/\s+and\s+/i)) {
      const c = raw.trim().replace(/^\((.*)\)$/, "$1");
      let x: RegExpExecArray | null;
      if (/^parent\s*=\s*currentContent\(\)$/i.test(c)) lines.push("under this page");
      else if (/^ancestor\s*=\s*currentContent\(\)$/i.test(c)) { lines.push("under this page"); lost.push(`${c} (direct children only)`); }
      else if (/^space\s*=\s*currentSpace\(\)$/i.test(c)) lines.push("in this space");
      else if ((x = /^space\s*=\s*"?([A-Za-z0-9]+)"?$/i.exec(c))) { const k = ctx.space?.(x[1]); if (k) lines.push(`space = ${k}`); else lost.push(c); }
      else if ((x = /^label\s*=\s*"([^"]+)"$/i.exec(c) ?? /^label\s*=\s*(\S+)$/i.exec(c))) lines.push(`Labels ~ "${x[1]}"`);
      else if ((x = /^label\s+in\s*\(([^)]*)\)$/i.exec(c))) { const ls = x[1].split(",").map((s) => s.trim().replace(/^"|"$/g, "")).filter(Boolean); lines.push(ls.length > 1 ? `(${ls.map((l) => `Labels ~ "${l}"`).join(" OR ")})` : `Labels ~ "${ls[0]}"`); }
      else if (/^type\s*(=|in)/i.test(c)) { /* pages only */ }
      else if ((x = /^title\s*~\s*"([^"]+)"$/i.exec(c))) lines.push(`title ~ "${x[1]}"`);
      else lost.push(c);
    }
    return { lines, lost };
  }
  function detailsSummary(m: Element): string[] {
    const cql = param(m, "cql") ?? "";
    const label = param(m, "label");
    const { lines, lost } = cql ? cqlToQuery(cql) : { lines: label ? [`Labels ~ "${label}"`] : [], lost: [] as string[] };
    if (!cql && param(m, "spaces") !== "@all") lines.unshift("in this space");
    const headings = (param(m, "headings") ?? "").split(",").map((h) => h.trim()).filter(Boolean).map(cleanKey);
    const first = param(m, "firstcolumn");
    const sort = param(m, "sortBy");
    note("macro:detailssummary", lost.length || !headings.length ? "approximate" : "exact", [lost.length ? `not carried over: ${lost.join("; ")}` : "", !headings.length ? "no headings: showing title only" : "", first ? `first column "${first}" is "Title"` : ""].filter(Boolean).join("; ") || undefined);
    const show = ["title", ...headings].join(", ");
    const order = sort ? `ORDER BY ${/[^\w]/.test(sort) ? `"${sort}"` : sort}` : "";
    return [fence([...(lines.length ? lines : ["in this space"]), order, `show ${show}`].filter(Boolean).join("\n"), "pages")];
  }
  function contentByLabel(m: Element): string[] {
    const cql = param(m, "cql");
    let lines: string[] = [], lost: string[] = [];
    if (cql) ({ lines, lost } = cqlToQuery(cql));
    else {
      const labels = (param(m, "labels") ?? param(m, "label") ?? "").split(/[,\s]+/).filter(Boolean);
      const all = param(m, "operator") === "AND";
      if (labels.length) lines.push(labels.length > 1 ? `(${labels.map((l) => `Labels ~ "${l.replace(/^[+-]/, "")}"`).join(all ? " AND " : " OR ")})` : `Labels ~ "${labels[0]}"`);
      const sp = param(m, "spaces") ?? param(m, "space");
      if (!sp || sp === "@self" || sp === ctx.spaceKey) lines.unshift("in this space");
      else if (sp !== "@all") { const k = ctx.space?.(sp); if (k) lines.unshift(`space = ${k}`); else lost.push(`spaces = ${sp}`); }
    }
    note("macro:contentbylabel", lost.length ? "approximate" : "exact", lost.length ? `not carried over: ${lost.join("; ")}` : undefined);
    return [fence([...(lines.length ? lines : ["in this space"]), "ORDER BY updated DESC", "show title, updated"].join("\n"), "pages")];
  }
  function tasksReport(m: Element): string[] {
    const values = (key:string) => (param(m,key)??"").split(",").map(x=>x.trim()).filter(Boolean);
    const unavailable = (why:string) => {
      note("macro:tasks-report-macro","lossy",why);
      const link = ctx.pageId && /^\d+$/.test(ctx.pageId) ? " [Original report]("+cBase+"/pages/viewpage.action?pageId="+ctx.pageId+")" : "";
      return [`**Action report unavailable.** ${why}${link}`];
    };
    // Creation belongs to the individual action. Neither the page date nor
    // the due date is a substitute for its creation history.
    if(param(m,"createddateFrom"))return unavailable("The export lacks individual task creation dates for the report’s start date filter.");
    if(param(m,"assignees")||param(m,"assignee")||param(m,"creator"))return unavailable("The original people filter needs account mapping.");
    const known = new Set(["spaces","pages","spaceAndPage","labels","pageSize","status","columns","sortBy","reverseSort"]);
    if([...params(m).keys()].some(k=>!known.has(k)))return unavailable("An original filter is unsupported.");
    const status=param(m,"status")||"incomplete";
    if(!["complete","incomplete"].includes(status))return unavailable("Unknown task status.");
    const spaces=new Set(values("spaces")), pages=new Set(values("pages"));
    for(const location of values("spaceAndPage")){
      const match=/^(space|page):(.+)$/.exec(location);
      if(!match)return unavailable("The original location could not be identified.");
      (match[1]==="space"?spaces:pages).add(match[2]);
    }
    const names:string[]=[];
    for(const key of spaces){
      const name=key===ctx.spaceKey?key:ctx.space?.(key);
      if(!name||!/^[\w.-]+$/.test(name))return unavailable("A selected space is outside this import.");
      names.push(name);
    }
    const roots:string[]=[];
    for(const id of pages){
      if(!/^\d+$/.test(id)||!ctx.pagePath?.({id}))return unavailable("A selected page is outside this import.");
      roots.push("cf-"+id);
    }
    const clause=(field:string,list:string[])=>{
      const vs=list.map(v=>JSON.stringify(v));
      return vs.length===1?field+" = "+vs[0]:field+" IN ("+vs.join(", ")+")";
    };
    const locations=[names.length&&clause("space",names),roots.length&&clause("branch",roots)].filter(Boolean);
    const lines:string[]=[];
    if(locations.length)lines.push(locations.length>1?"("+locations.join(" OR ")+")":String(locations[0]));
    const labels=values("labels");
    if(labels.some(l=>!/^[-.\p{L}\p{N}_]+$/u.test(l)||STATE_LABELS.some(s=>s.re.test(l))))return unavailable("An original label needs manual mapping.");
    if(labels.length)lines.push(clause("label",labels));
    lines.push("done = "+String(status==="complete"));
    const sort=param(m,"sortBy"), size=Number(param(m,"pageSize")||20);
    const order=sort==="assignee"?"owner":sort==="page title"?"page":"due";
    lines.push("ORDER BY "+order+(param(m,"reverseSort")==="true"?" DESC":" ASC"));
    lines.push("limit "+(Number.isInteger(size)&&size>0?Math.min(200,size):20));
    note("macro:tasks-report-macro","approximate","Stoke action items only. Checklist boxes without an owner or an explicit Unassigned marker are excluded.");
    return [fence(lines.join("\n"),"actions")];
  }
  function details(m: Element): string[] {
    const body = child(m, "ac:rich-text-body");
    if (!body) return [];
    if (param(m, "hidden") === "true") note("macro:details-hidden", "approximate", "hidden properties are shown in the header");
    const firstTable = descendants(body, "table")[0];
    let kept = 0, left = 0;
    const leftover: Element[] = [];
    if (firstTable) {
      const rows: Element[] = [];
      const collect = (n: Element) => { for (const c of kidEls(n)) { if (c.name === "tr") rows.push(c); else if (["thead", "tbody", "tfoot"].includes(c.name)) collect(c); } };
      collect(firstTable);
      for (const tr of rows) {
        const cells = kidEls(tr).filter((x) => x.name === "td" || x.name === "th");
        if (cells.length < 2) { leftover.push(tr); left++; continue; }
        const key = cleanKey(kidsText(cells[0]));
        // Probe only scalar properties. Converting a rich value here and again
        // as a leftover row would emit its checklist or child table twice.
        if (!key || cells.length > 2 || descendants(cells[1], "table").length || descendants(cells[1], "ac:task-list").length) {
          leftover.push(tr); left++; continue;
        }
        inCell++;
        const bs = flow(kids(cells[1]));
        const complex = bs.length > 3 || bs.some((b) => /^\|/m.test(b));
        inCell--;
        if (complex) { leftover.push(tr); left++; continue; }
        const segs = bs.flatMap((b) => b.split(/\n|<br>/)).map((l) => l.replace(/^\s*([-*+]|\d+\.) /, "").replace(/^(?:[•☐☑]|\[[ xX]\]) /, "").trim()).filter((l) => l && !/^[,;.\s]*$/.test(l));
        const value = segs.reduce((acc, s) => (!acc ? s : /[:;,]$/.test(acc) ? `${acc} ${s}` : `${acc}; ${s}`), "").replace(/\s+/g, " ").trim();
        if (ctx.template && !value.replace(/<!--[\s\S]*?-->/g, "").trim()) {
          const hint = bs.join(" ").match(/<!--([\s\S]*?)-->/)?.[1]?.trim();
          addProp(key, hint ? `<!-- ${hint} -->` : "");
        } else addProp(key, value);
        kept++;
      }
    }
    note("macro:details", left ? "approximate" : "exact", left ? `${kept} properties; ${left} rows too complex for a property line, kept in the page` : `${kept} properties`);
    // Everything in the body except the rows that became properties stays in the page.
    const rest: string[] = [];
    for (const c of kids(body)) {
      if (isEl(c) && (c === firstTable || descendants(c, "table")[0] === firstTable)) {
        // A row too rich for one line: its key in bold, then its value as ordinary blocks (lists
        // and tables stay what they are); rows of three or more cells stay a table.
        const wide = leftover.filter((tr) => kidEls(tr).filter((x) => x.name === "td" || x.name === "th").length > 2);
        for (const tr of leftover.filter((x) => !wide.includes(x))) {
          const cells = kidEls(tr).filter((x) => x.name === "td" || x.name === "th");
          if (cells.length === 2) { const key = cleanKey(kidsText(cells[0])); if (key) rest.push(`**${escapeText(key)}**`); rest.push(...flow(kids(cells[1]))); }
          else if (cells.length === 1) rest.push(...flow(kids(cells[0])));
        }
        if (wide.length) rest.push(...table({ ...firstTable, children: [{ type: "tag", name: "tbody", attribs: {}, children: wide } as any] } as Element));
        if (c !== firstTable) rest.push(...flow(kids(c).filter((x) => x !== firstTable && !(isEl(x) && descendants(x, "table")[0] === firstTable))));
      } else rest.push(...(isBlock(c) ? blockNode(c as Element) : flow([c])));
    }
    return rest;
  }
  function addProp(key0: string, value: string) {
    let key = key0, n = 2;
    const k = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    while (properties.some((p) => k(p.key) === k(key))) key = `${key0} (${n++})`;
    properties.push({ key, value });
  }
  function adf(el: Element): string[] {
    const node = child(el, "ac:adf-node");
    const type = attr(node, "type") ?? "";
    if (node && type === "panel") {
      const pt = kidEls(node, "ac:adf-attribute").find((a) => attr(a, "key") === "panel-type");
      const kind = ({ info: "NOTE", note: "IMPORTANT", tip: "TIP", warning: "WARNING", error: "CAUTION", success: "TIP" } as Record<string, string>)[pt ? kidsText(pt).trim() : ""];
      const content = child(node, "ac:adf-content");
      note("adf:panel", "exact");
      const body = content ? flow(kids(content)) : [];
      // A typed panel is a callout; an untyped one only groups (inline, no quote).
      return inCell || !kind ? body : [quote([`[!${kind}]`, ...body].join("\n\n"))];
    }
    if (node && type === "decision-list") {
      note("adf:decision-list", "approximate");
      return [kidEls(node, "ac:adf-node").map((d) => `- **Decision:** ${inline(kids(child(d, "ac:adf-content") ?? d)).trim()}`).join("\n")];
    }
    const fb = child(el, "ac:adf-fallback");
    note(`adf:${type || "unknown"}`, fb ? "approximate" : "dropped");
    return fb ? flow(kids(fb)) : [];
  }

  let blocks = [...flow(kids(root)), ...asides];
  let markdown = blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
  markdown = markdown ? markdown + "\n" : "";
  return { markdown: rewriteLegacyProse(markdown, links, heard), properties, notes };
}

/** A property key as Stoke can read it: one line, no colon or "<", at most 60 characters. */
export function cleanKey(s: string): string {
  return s.replace(/[\s ]+/g, " ").replace(/[:<]/g, " ").replace(/\s+/g, " ").trim().replace(/\s*\*$/, "").slice(0, 60).trim();
}
const fmtSize = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`);

const EMOTICONS: Record<string, string> = {
  tick: "✅", cross: "❌", warning: "⚠️", information: "ℹ️", plus: "➕", minus: "➖", question: "❓", smile: "🙂", sad: "🙁",
  cheeky: "😛", laugh: "😃", wink: "😉", "thumbs-up": "👍", "thumbs-down": "👎", "light-on": "💡", "light-off": "💡", "yellow-star": "⭐",
  "red-star": "⭐", "green-star": "⭐", "blue-star": "⭐", heart: "❤️", "broken-heart": "💔",
};
/** Form plugins: ConfiForms and HL7's own request forms (publication, ballot, errata, STU requests). */
const FORM_MACRO = /^(confiform.*|stu-publication-request|out-of-cycle-ballot-request|stu-extension-request|errata-request|unballoted-stu-update-request|initiate-unballoted-stu-request|publication-requests|.*-request)$/;
const DROPPED_WHY: Record<string, string> = {
  contributors: "history shows who wrote a page", "contributors-summary": "history shows who wrote a page", "page-info": "page header", listlabels: "no labels in Stoke",
  "popular-labels": "no labels in Stoke", "related-labels": "no labels in Stoke", "blog-posts": "no blog posts in Stoke", userlister: "space members",
  calendar: "no calendar yet", "team-calendar": "no calendar yet", chart: "charts belong in reports", spaces: "the space list", "space-details": "the space page",
  favpages: "per user", sql: "no SQL", "sql-query": "no SQL", csv: "no CSV tables", "json-table": "no JSON tables", network: "per user", lucidchart: "external diagram",
  decisionreport: "no decision report", index: "site search", "space-attachments": "no attachment list", "recently-used-labels": "no labels", "change-history": "page history",
};

// ---------- page-level helpers for the importer ----------
/** Labels that carry state, mapped to a property (key, value); everything else stays a label. */
export const STATE_LABELS: { re: RegExp; key: string; value: (m: RegExpExecArray) => string }[] = [
  { re: /^fhir-ig-proposal-(pending|approved|retracted|withdrawn|rejected)$/, key: "Status", value: (m) => m[1][0].toUpperCase() + m[1].slice(1) },
  { re: /^(approved|pending|draft|final|retired|superseded|withdrawn|in-progress|complete|completed)$/, key: "Status", value: (m) => m[1][0].toUpperCase() + m[1].slice(1).replace(/-/g, " ") },
];
// Apply the same label convention to a template and its eventual child pages.
// Keep explicit fields from a details table, and merge a pre-existing Labels row.
export function templateProperties(fields: Converted["properties"], labels: {prefix?:string;name:string}[]) {
  const props = fields.map(p => ({...p}));
  const { properties, rest } = labelsToProperties(labels.filter(l=>l.prefix==="global").map(l=>l.name));
  for (const p of properties) if (!props.some(x=>x.key.toLowerCase()===p.key.toLowerCase())) props.push(p);
  if (rest.length) {
    const prior = props.find(p=>p.key.toLowerCase()==="labels");
    if (prior) prior.value = [...new Set([...prior.value.split(",").map(s=>s.trim()).filter(Boolean), ...rest])].join(", ");
    else props.push({key:"Labels",value:rest.join(", ")});
  }
  return props;
}

/** Split labels into state properties and the rest. Two state labels for one key are both kept, joined, and flagged. */
export function labelsToProperties(labels: string[]): { properties: { key: string; value: string }[]; rest: string[]; conflicts: string[] } {
  const props = new Map<string, string[]>();
  const rest: string[] = [];
  for (const l of labels) {
    const hit = STATE_LABELS.map((s) => ({ s, m: s.re.exec(l) })).find((x) => x.m);
    if (hit) props.set(hit.s.key, [...(props.get(hit.s.key) ?? []), hit.s.value(hit.m!)]);
    else rest.push(l);
  }
  const conflicts = [...props].filter(([, v]) => v.length > 1).map(([k, v]) => `${k}: ${v.join(" + ")}`);
  return { properties: [...props].map(([key, v]) => ({ key, value: v.join(", ") })), rest, conflicts };
}

/** Navigation and chrome Stoke provides itself: dropping these loses no content, so they don't make a page lossy. */
export const BENIGN_DROPS = new Set(["macro:pagetreesearch", "macro:livesearch", "macro:contributors", "macro:contributors-summary", "macro:page-info", "macro:listlabels", "macro:popular-labels", "macro:anchor", "macro:change-history", "macro:search", "macro:recently-used-labels", "macro:related-labels", "macro:space-details", "macro:index"]);
/** A page's grade for the report: a benign drop counts as approximate, any other drop as lossy. */
export const pageLevelGrade = (notes: PortNote[]) => pageGrade(notes.map((n) => (n.grade === "dropped" && BENIGN_DROPS.has(n.what) ? { ...n, grade: "approximate" as Grade } : n.grade === "dropped" ? { ...n, grade: "lossy" as Grade } : n)));
/** The notes that are not exact, counted: "macro:jira ×19 (approximate); …". */
export function summarizeNotes(notes: PortNote[]): string {
  const m = new Map<string, { grade: Grade; n: number }>();
  for (const n of notes) if (n.grade !== "exact") { const k = `${n.what}|${n.grade}`; m.set(k, { grade: n.grade, n: (m.get(k)?.n ?? 0) + 1 }); }
  return [...m].map(([k, v]) => `${k.split("|")[0]}${v.n > 1 ? ` ×${v.n}` : ""} (${v.grade})`).join("; ");
}
/**
 * A ported page's whole Markdown includes the opening hint (where it came from, the version and its last editor, the grade and its
 * notes), the converted body, then `## Properties` from `details` macros and labels.
 */
export function portedPageMarkdown(p: any, out: Converted, confluenceBase = CONFLUENCE): { markdown: string; grade: Grade; notes: PortNote[]; labels: string[]; url: string } {
  const labels: string[] = (p.metadata?.labels?.results ?? []).map((l: any) => l.name);
  const lp = labelsToProperties(labels);
  const notes = [...out.notes];
  if (lp.properties.length) notes.push({ what: "label:state-to-property", grade: "exact", detail: lp.properties.map((x) => `${x.key}: ${x.value}`).join(", ") });
  if (lp.conflicts.length) notes.push({ what: "label:conflicting-state", grade: "approximate", detail: lp.conflicts.join("; ") });
  if (lp.rest.length) notes.push({ what: "label:kept-as-property", grade: "approximate" });
  const grade = pageLevelGrade(notes);
  const url = `${confluenceBase}/spaces/${p.space.key}/pages/${p.id}`;
  const lastEdited = p.version?.when;
  const props = [...out.properties];
  for (const x of lp.properties) if (!props.some((y) => y.key.toLowerCase() === x.key.toLowerCase())) props.push(x);
  if (lp.rest.length) props.push({ key: "Labels", value: lp.rest.join(", ") });
  const summary = summarizeNotes(notes);
  const hint = `<!-- Ported from Confluence ${url} (version ${p.version?.number ?? "?"}, last edited by ${(p.version?.by?.displayName ?? "unknown").replace(/--/g, "–")} on ${(lastEdited ?? "").slice(0, 10)}). Port: ${grade}${summary ? `: ${summary.replace(/--/g, "–").slice(0, 900)}` : ""} -->`;
  const markdown = [hint, out.markdown.trim(), props.length ? "## Properties" : "", props.map((x) => `- ${x.key}: ${x.value}`).join("\n")].filter(Boolean).join("\n\n") + "\n";
  return { markdown, grade, notes, labels, url };
}

/** Grade of a page: the worst grade among its notes ("exact" with no notes). */
export function pageGrade(notes: PortNote[]): Grade {
  let g = 0;
  for (const n of notes) g = Math.max(g, GRADES.indexOf(n.grade));
  return GRADES[g];
}

// ---------- vote results (the survey plugin's rendered table) ----------
export interface VoteResult { total: number; choices: { choice: string; votes: number; voters: string[] }[]; comments: string[] }
/**
 * Vote results from a page's rendered view (body.view): each `table.voteTable` has one row per
 * choice (choice, your vote, "N Votes, P%", voters' usernames in <i>, comments). The title is the
 * `alt` of the row's vote button. Email addresses (mailto links) are not read.
 */
export function votesFromView(html: string): Map<string, VoteResult> {
  const doc = parseDocument(html, { decodeEntities: true }) as unknown as Element;
  const out = new Map<string, VoteResult>();
  const all = (n: Element, pred: (e: Element) => boolean): Element[] => kidEls(n).flatMap((c) => (pred(c) ? [c, ...all(c, pred)] : all(c, pred)));
  const cls = (e: Element, c: string) => (e.attribs?.class ?? "").split(/\s+/).includes(c);
  const text = (n: ChildNode): string => ((n as any).type === "text" ? (n as any).data : isEl(n) ? kids(n).map(text).join("") : "");
  for (const t of all(doc, (e) => e.name === "table" && cls(e, "voteTable"))) {
    const tbody = kidEls(t, "tbody")[0] ?? t;
    let title = "";
    const choices: VoteResult["choices"] = [], comments: string[] = [];
    for (const tr of kidEls(tbody, "tr")) {
      const tds = kidEls(tr, "td");
      if (tds.length < 3) continue;
      const btn = all(tr, (e) => cls(e, "castvote"))[0];
      title ||= btn?.attribs?.alt ?? "";
      const result = all(tr, (e) => cls(e, "resultsbar-text"))[0];
      const votes = Number(/(\d+)/.exec(result ? text(result) : "")?.[1] ?? 0);
      const voterCell = tds[3];
      const voters = voterCell ? all(voterCell, (e) => e.name === "i").flatMap((i) => text(i).split(",")).map((s) => s.trim()).filter(Boolean) : [];
      const comment = tds[4] ? text(tds[4]).replace(/\s+/g, " ").trim() : "";
      if (comment) comments.push(comment);
      choices.push({ choice: text(tds[0]).replace(/\s+/g, " ").trim(), votes, voters });
    }
    if (title) out.set(title, { total: choices.reduce((a, c) => a + c.votes, 0), choices, comments });
  }
  return out;
}

// ---------- space shortcuts (the sidebar's links above the page tree) ----------
/**
 * A space's shortcuts from the export's shortcuts/<SPACE>.json: what Confluence's space IA plugin
 * answered (GET /rest/ia/1.0/link: an array of links; or the sidebar context, whose `quickLinks` hold
 * them). Pinned pages and external links, in position order; hidden links and the sidebar's own
 * navigation (web items: Pages, Blog) are left out. A page Stoke has links to it there (`page`
 * gives its Stoke path), a space Stoke has to the space, anything else to Confluence or the web.
 */
function safeDecodeURIComponent(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function shortcutsFromExport(answer: unknown, ctx: { page?: (id: string, title?: string) => string | undefined; space?: (key: string) => string | undefined; confluenceBase?: string } = {}): { title: string; url: string }[] {
  const base = ctx.confluenceBase ?? CONFLUENCE;
  const looksLike = (x: any) => x && typeof x === "object" && typeof x.title === "string" && (typeof x.url === "string" || x.resourceId != null);
  const lists: any[][] = [];
  const visit = (v: any, depth = 0) => {
    if (depth > 3 || !v || typeof v !== "object") return;
    if (Array.isArray(v)) { if (v.some(looksLike)) lists.push(v); return; }
    for (const k of ["quickLinks", "links", "results"]) if (v[k]) visit(v[k], depth + 1);
    if (depth === 0) for (const x of Object.values(v)) visit(x, depth + 1); // { "<path>": answer, … }
  };
  visit(answer);
  const seen = new Set<string>();
  const out: { title: string; url: string }[] = [];
  for (const list of lists) {
    for (const l of [...list].filter(looksLike).sort((a, b) => (a.position ?? 0) - (b.position ?? 0))) {
      const type = String(l.type ?? "").toUpperCase();
      if (l.hidden || type === "WEB_ITEM" || (l.webItemKey && !l.resourceId && type !== "EXTERNAL_LINK")) continue;
      const title = String(l.title ?? l.customTitle ?? "").replace(/\s+/g, " ").trim();
      let url = String(l.url ?? "").trim();
      const pageId = type === "PINNED_PAGE" && l.resourceId != null ? String(l.resourceId) : /(?:\/pages\/|pageId=)(\d+)/.exec(url)?.[1];
      const display = /^(?:https?:\/\/confluence\.hl7\.org)?\/display\/([^/?#]+)\/?([^?#]*)$/.exec(url);
      const spaceOnly = /^(?:https?:\/\/confluence\.hl7\.org)?\/(?:display|spaces)\/([^/?#]+)\/?(?:overview)?$/.exec(url);
      const stokePage = pageId ? ctx.page?.(pageId) : display?.[2] ? ctx.page?.("", safeDecodeURIComponent(display[2].replace(/\+/g, " "))) : undefined;
      const stokeSpace = spaceOnly ? ctx.space?.(safeDecodeURIComponent(spaceOnly[1])) : undefined;
      if (stokePage) url = stokePage;
      else if (stokeSpace) url = `/s/${stokeSpace}`;
      else if (url.startsWith("/")) url = base + url;
      else if (!/^https?:\/\//i.test(url)) continue;
      if (!title || seen.has(`${title}|${url}`)) continue;
      seen.add(`${title}|${url}`);
      out.push({ title, url });
    }
    if (out.length) break; // the first answer that has links (the link listing, else the sidebar context)
  }
  return out;
}

// A sanitized field export can preserve the words but lose every cell boundary.
// Accept layout only for a complete, verbatim field suffix (ignoring whitespace).
// Never copy link targets, attributes other than spans, or macro metadata.
export function recoverFieldTable(field: string, storage: string) {
  const doc = parseDocument(storage, {xmlMode:true,decodeEntities:false}) as unknown as Element;
  const compact = (s:string) => s.replace(/\s/g,"");
  const lines = field.trim().split("\n");
  for (const table of descendants(doc,"table")) {
    if (descendants(table,"table").length || !descendants(table,"ac:task").length) continue;
    let text = "";
    function render(n:ChildNode):string {
      if (!isEl(n)) {
        const value = textOf(n);
        text += value;
        return value.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
      }
      if (n.name === "ac:task") {
        const body = child(n,"ac:task-body");
        const status = child(n,"ac:task-status");
        const done = status && kidsText(status).trim()==="complete";
        return `<ac:task><ac:task-status>${done?"complete":"incomplete"}</ac:task-status><ac:task-body>${body ? kids(body).map(render).join("") : ""}</ac:task-body></ac:task>`;
      }
      if (n.name === "br") return "<br/>";
      const body=kids(n).map(render).join("");
      if (!["table","thead","tbody","tfoot","tr","th","td","p","ac:task-list"].includes(n.name)) return body;
      const spans = ["colspan","rowspan"].map(key=>{
        const v=attr(n,key);
        return v && /^[1-9]\d{0,2}$/.test(v) ? ` ${key}="${v}"` : "";
      }).join("");
      return `<${n.name}${spans}>${body}</${n.name}>`;
    }
    const markup=render(table);
    const expected=compact(text);
    if (!expected || !compact(field).endsWith(expected)) continue;
    let i=lines.length, length=0;
    while(i && length<expected.length)length+=compact(lines[--i]).length;
    if (length===expected.length) return {intro:lines.slice(0,i).join("\n"),table:convertStorage(markup).markdown.trim()};
  }
}

// Read the macro definitions, even when Confluence's separate rendered view
// (which contains the submitted votes) was not part of the export.
export function pollItems(storage: string) {
  if (!storage.includes('"vote"') && !storage.includes("'vote'")) return [];
  const doc = parseDocument(storage, { xmlMode:true, recognizeCDATA:true, decodeEntities:false }) as unknown as Element;
  return descendants(doc,"ac:structured-macro").filter(m=>attr(m,"ac:name")==="vote").map(m=>{
    const text=child(m,"ac:plain-text-body");
    const flags:Record<string,boolean>={};
    for(const name of ["changeableVotes","visibleVoters","alwaysShowResults","showComments"]){
      const value=param(m,name);
      if(value==="true"||value==="false")flags[name]=value==="true";
    }
    return {id:attr(m,"ac:macro-id"),title:param(m,"title"),flags,
      options:text?kidsText(text).split("\n").map(s=>s.trim()).filter(Boolean):[]};
  });
}
