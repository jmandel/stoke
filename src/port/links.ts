import type { JqlResult } from "./jql";
import {gforgeIssue} from "./gforge";
// Links in ported content (docs/confluence-port.md, "Links"): a link to a Confluence page or a Jira
// issue that Stoke holds points inside Stoke; everything else stays an ordinary external link. One
// set of rules for the Confluence converter (src/port/confluence.ts), the Jira mirror's text
// (src/port/jira.ts, scripts/mirror-jira.ts) and the in-place migration of what is already ported
// (scripts/migrate-links.ts).
//
//   confluence.hl7.org/display/<SPACE>/<Title>[#anchor]        -> [[Title]] / [[Title#Section]]
//   …/pages/viewpage.action?pageId=N, …/spaces/<K>/pages/N/…   -> the page with that id
//   …/x/<tinyid>                                               -> the page whose id it encodes
//   …/download/attachments/…                                   -> kept (files are not ported)
//   jira.hl7.org/browse/KEY, …/projects/P/issues/KEY           -> KEY (a live chip), "label (KEY)"
//   jira.hl7.org/issues/?jql=…, IssueNavigator ?jqlQuery=…     -> a Stoke issue search, when it translates
// Keep live external references. For the retired wiki, link the migrated page
// when known or leave a readable, inert citation.
import {isLegacyWiki} from "./legacyWiki";

export const CONFLUENCE_HOST = "confluence.hl7.org", JIRA_HOST = "jira.hl7.org";
/** The HL7 sites a port copies from: a link left pointing there is marked "external" with its host (src/markdown.tsx). */
export const LEGACY_HOSTS = ["confluence.hl7.org", "wiki.hl7.org", "jira.hl7.org"];

export interface ConfluenceTarget { id?: string; space?: string; title?: string; anchor?: string }
export type JiraTarget = { key: string } | { jql: string } | { filter: string } | { project: string };

/** A Confluence tiny link's id (`/x/14kSG`): the page id's bytes, little-endian, in URL-safe base64. */
export function tinyIdToPageId(tiny: string): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,11}$/.test(tiny)) return undefined;
  const b = atob(tiny.replace(/-/g, "/").replace(/_/g, "+").padEnd(11, "A") + "=");
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b.charCodeAt(i));
  return n > 0n ? n.toString() : undefined;
}

const decode = (s: string) => { try { return decodeURIComponent(s.replace(/\+/g, " ")); } catch { return s.replace(/\+/g, " "); } };
/** A URL's path, query and fragment when it is on `host` (absolute, scheme-less or, with `relative`, a bare path). */
function onHost(href: string, host: string, relative = false): string | undefined {
  const h = href.trim().replace(/&amp;/g, "&");
  const m = new RegExp(`^(?:https?:)?//(?:www\\.)?${host.replace(/\./g, "\\.")}(?::\\d+)?(/[^\\s]*)?$`, "i").exec(h) ?? (/^confluence\.hl7\.org|^jira\.hl7\.org/i.test(h) ? new RegExp(`^${host.replace(/\./g, "\\.")}(/[^\\s]*)?$`, "i").exec(h) : null);
  if (m) return m[1] ?? "/";
  return relative && h.startsWith("/") && !h.startsWith("//") ? h : undefined;
}

/** What a Confluence URL points at: a page (by id, or space and title), or nothing we can resolve (an attachment, a search, the dashboard). */
export function confluenceTarget(href: string, relative = false): ConfluenceTarget | undefined {
  const path = onHost(href, CONFLUENCE_HOST, relative);
  if (!path) return undefined;
  const hash = path.indexOf("#");
  const anchor = hash >= 0 ? decode(path.slice(hash + 1)) || undefined : undefined;
  const p = hash >= 0 ? path.slice(0, hash) : path;
  if (/^\/download\//i.test(p)) return undefined;
  const withAnchor = (t: ConfluenceTarget): ConfluenceTarget => (anchor ? { ...t, anchor } : t);
  let m = /^\/pages\/viewpage\.action\?(?:.*&)?pageId=(\d+)/i.exec(p) ?? /^\/(?:wiki\/)?spaces\/[^/?]+\/pages\/(\d+)(?:[/?]|$)/i.exec(p) ?? /^\/pages\/(?:editpage|viewpreviousversions|viewinfo|diffpagesbyversion)\.action\?(?:.*&)?pageId=(\d+)/i.exec(p);
  if (m) return withAnchor({ id: m[1] });
  m = /^\/x\/([A-Za-z0-9_-]+)\/?$/.exec(p);
  if (m) { const id = tinyIdToPageId(m[1]); return id ? withAnchor({ id }) : undefined; }
  m = /^\/display\/([^/?]+)\/([^?]+?)\/?(?:\?.*)?$/i.exec(p);
  if (m && !/^\d{4}\/\d{2}\/\d{2}\//.test(m[2])) return withAnchor({ space: decode(m[1]), title: decode(m[2]) });
  if (/^\/pages\/viewpage\.action\?/i.test(p)) {
    const q = new URLSearchParams(p.slice(p.indexOf("?") + 1));
    if (q.get("spaceKey") && q.get("title")) return withAnchor({ space: q.get("spaceKey")!, title: q.get("title")! });
  }
  return undefined;
}

/** What a Jira URL points at: an issue, a JQL search, a saved filter. */
export function jiraTarget(href: string): JiraTarget | undefined {
  const legacy = gforgeIssue(href);
  if (legacy) return { key: legacy };
  const path = onHost(href, JIRA_HOST);
  if (!path) return undefined;
  const p = path.replace(/#.*$/, "");
  let m = /^\/(?:browse|projects\/[^/]+\/issues)\/([A-Z][A-Z0-9_]+-\d+)\b/i.exec(p);
  if (m) return { key: m[1].toUpperCase() };
  const q = p.includes("?") ? new URLSearchParams(p.slice(p.indexOf("?") + 1)) : undefined;
  const project = /^\/(?:browse|projects)\/([a-z][a-z0-9_]*)(?:\/issues)?\/?$/i.exec(p);
  if (project) return { project: project[1].toUpperCase() };
  m = /^\/(?:issues\/?|secure\/IssueNavigator\.jspa|browse\/[^/?]+|projects\/[^/?]+\/issues\/?)(?:\?|$)/i.exec(p);
  if (m && q) {
    const jql = q.get("jql") ?? q.get("jqlQuery");
    if (["jql", "jqlQuery", "filter", "requestId"].reduce((n,k) => n + q.getAll(k).length, 0) > 1) return;
    if (/^\/projects\//i.test(p)) return;
    if (jql?.trim()) return { jql: jql.trim() };
    const filter = q.get("filter") ?? q.get("requestId");
    if (filter) return { filter };
    const key = q.get("selectedIssue");
    if (key && /^[A-Z][A-Z0-9_]+-\d+$/i.test(key)) return { key: key.toUpperCase() };
  }
  return undefined;
}

/** The host of a link that leaves Stoke (absolute http(s)), else undefined. */
export function externalHost(href: string): string | undefined {
  const m = /^(?:https?:)?\/\/([^/?#:\s]+)/i.exec(href.trim());
  return m ? m[1].toLowerCase().replace(/^www\./, "") : undefined;
}
export const isLegacyHost = (host?: string) => Boolean(host && LEGACY_HOSTS.includes(host));

// ---------- rewriting ----------
/** Where a Confluence page lives in Stoke: `title` when `[[title]]` resolves to it (same space or a unique title), else only its path. */
export interface PageHit { title?: string; path: string; sections?: string[] }
export interface LinkResolver {
  legacyWiki?: (href: string) => string | undefined;
  /** A Confluence page Stoke holds (ported here), else undefined: exported elsewhere counts as not here. */
  page(t: ConfluenceTarget): PageHit | undefined;
  /** A Jira key Stoke holds (a mirrored issue). */
  issue(key: string): boolean;
  tracker?(key: string): boolean;
  /** JQL -> Stoke's issue query, when it translates. */
  jql?(jql: string): string | { query: string; partialSort: boolean } | undefined;
}
/** A missing sort can be signalled in the navigator. Never drop a selection criterion. */
export function translatedSearch(t?: JqlResult) {
  if (!t || "error" in t || t.dropped.some(d => !d.startsWith("ORDER BY "))) return;
  return { query: [t.query, t.order].filter(Boolean).join(" "), partialSort: t.dropped.length > 0 };
}

export type LinkOutcome = { kind: "page" | "issue" | "search"; href: string } | { kind: "external"; href: string; host: string; why?: string };

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** A Confluence anchor (`PageTitle-SectionHeading`, spaces dropped) -> the section title on the page, if one matches. */
function sectionFor(anchor: string | undefined, sections: string[] | undefined): string | undefined {
  if (!anchor || !sections?.length) return undefined;
  const a = squash(anchor), tail = squash(anchor.replace(/^[^-]*-/, ""));
  return sections.find((s) => squash(s) === a || squash(s) === tail);
}
const mdLabel = (s: string) => s.replace(/([[\]])/g, "\\$1");
const sameAsHref = (label: string, href: string) => !label.trim() || label.trim() === href.trim() || label.trim().replace(/^<|>$/g, "") === href.trim();

/**
 * The Markdown for one link (`label` as Markdown, "" for a bare URL), or undefined to keep it as it
 * is. `outcome` hears what happened, for the report.
 */
export function rewriteLink(href: string, label: string, r: LinkResolver, outcome?: (o: LinkOutcome) => void, relative = false): string | undefined {
  // A label that is itself a URL (Jira writes [url|other url]) gets the same rules first, so one pass is final.
  const bare = label.trim().replace(/^<|>$/g, "");
  if (/^https?:\/\/\S+$/.test(bare) && bare !== href.trim()) label = rewriteLink(bare, "", r) ?? label;
  if (isLegacyWiki(href)) {
    const path = r.legacyWiki?.(href);
    const text = label && !isLegacyWiki(bare) ? label : "`" + href.replaceAll("`", "%60") + "`";
    if (path) {
      outcome?.({kind:"page", href});
      return "[" + text + "](" + path + ")";
    }
    outcome?.({kind:"external", href, host:"wiki.hl7.org", why:"defunct wiki"});
    return text + " *(defunct wiki)*";
  }
  const ct = confluenceTarget(href, relative);
  if (ct) {
    const hit = r.page(ct);
    if (hit) {
      outcome?.({ kind: "page", href });
      const section = sectionFor(ct.anchor, hit.sections);
      if (hit.title && !/[[\]|#\n]/.test(hit.title)) return `[[${hit.title}${section ? `#${section}` : ""}]]`;
      const text = sameAsHref(label, href) ? mdLabel(hit.title ?? "page") : label;
      return `[${text}](${hit.path}${section ? `#h-${section.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60)}` : ""})`;
    }
    outcome?.({ kind: "external", href, host: CONFLUENCE_HOST, why: ct.id ? `page ${ct.id} not here` : `"${ct.title}" (${ct.space}) not here` });
    return undefined;
  }
  const jt = jiraTarget(href);
  if (jt && "key" in jt && r.issue(jt.key)) {
    outcome?.({ kind: "issue", href });
    const plain = label.trim().replace(/^\*+|\*+$/g, "");
    return sameAsHref(label, href) || plain.toUpperCase() === jt.key ? jt.key : `${label} (${jt.key})`;
  }
  if (jt && "project" in jt && r.tracker?.(jt.project)) {
    outcome?.({ kind: "search", href });
    return `[${sameAsHref(label, href) ? jt.project : label}](/t/${jt.project})`;
  }
  if (jt && ("jql" in jt || ("filter" in jt && /^[1-9]\d{0,12}$/.test(jt.filter)))) {
    const translated = r.jql?.("jql" in jt ? jt.jql : "filter = " + jt.filter);
    if (translated) {
      const q = typeof translated === "string" ? translated : translated.query;
      const suffix = typeof translated !== "string" && translated.partialSort ? "&jiraSort=partial" : "";
      const text = sameAsHref(label, href) ? ("filter" in jt ? "Jira filter " + jt.filter : mdLabel("Issues: " + q)) : label;
      outcome?.({ kind: "search", href });
      return `[${text}](/issues?q=${encodeURIComponent(q).replace(/\(/g, "%28").replace(/\)/g, "%29")}${suffix})`;
    }
  }
  const host = externalHost(href);
  if (host) outcome?.({ kind: "external", href, host, ...(jt ? { why: "key" in jt ? `${jt.key} not mirrored` : "jql" in jt ? "JQL does not translate" : "project" in jt ? "tracker not imported" : `saved filter ${jt.filter}` } : {}) });
  return undefined;
}

/**
 * Every link in a Markdown text: `[label](url)` (not images), `<url>` and bare URLs, outside code.
 * Returns the new text; `outcome` hears each link's fate.
 */
export function rewriteMarkdownLinks(md: string, r: LinkResolver, outcome?: (o: LinkOutcome) => void): string {
  if (!md || !/https?:|confluence\.hl7|jira\.hl7/i.test(md)) return md;
  return rewriteUnprotected(md,r,outcome);
}

// Run after converting Confluence storage, which can contain bare URLs
// alongside anchors. Leave every other already-converted link alone.
export function rewriteLegacyProse(md:string,r:LinkResolver,outcome?:(o:LinkOutcome)=>void) {
  return /wiki\.hl7\.org/i.test(md) ? rewriteUnprotected(md,r,outcome,isLegacyWiki) : md;
}

export function rewriteJiraSearches(md: string, resolver: LinkResolver, outcome?: (o:LinkOutcome)=>void) {
  return /jira\.hl7\.org/i.test(md) ? rewriteUnprotected(md,resolver,outcome,href => {
    const target = jiraTarget(href);
    return !!target && !("key" in target);
  }) : md;
}

function rewriteUnprotected(md:string,r:LinkResolver,outcome?: (o:LinkOutcome)=>void,accept?: (href:string)=>boolean) {
  // Code (fences and inline) and hints (<!-- … -->, the port's note naming the source page) are left alone.
  const parts = md.split(/(^ {0,3}(?:```|~~~)[^\n]*\n[\s\S]*?^ {0,3}(?:```|~~~)[ \t]*$|`[^`\n]+`|<!--[\s\S]*?-->)/m);
  return parts.map((part, i) => (i % 2 ? part : rewriteProse(part, r, outcome,accept))).join("");
}
function rewriteProse(s: string, r: LinkResolver, outcome?: (o: LinkOutcome) => void,accept?: (href:string)=>boolean): string {
  // [label](url "title"), <url>, bare url: one pass, so a rewritten link is not seen again.
  return s.replace(/(!?)\[((?:\\.|[^\]\\])*)\]\(\s*<?((?:[^()\s>]|\([^()\s>]*\))+)>?(?:\s+"[^"]*")?\s*\)|<((?:https?:)?\/\/[^>\s]+)>|((?:https?:\/\/)[^\s<>()\]]+[^\s<>()\].,;:!?'"])/g,
    (whole, bang: string, label: string, url: string, angle: string, bare: string, offset: number) => {
      if (bang || (bare && s[offset + whole.length] === "(")) return whole;
      const href = url ?? angle ?? bare;
      if (accept && !accept(href)) return whole;
      return rewriteLink(href, url ? label : "", r, outcome) ?? whole;
    });
}

/** Counts for a report: rewritten to pages, issues and searches; left external, by host; samples of legacy links that did not resolve. */
export class LinkTally {
  page = 0; issue = 0; search = 0;
  external = new Map<string, number>();
  unresolved: { href: string; why?: string; where: string }[] = [];
  hear = (where: string) => (o: LinkOutcome) => {
    if (o.kind !== "external") { this[o.kind]++; return; }
    this.external.set(o.host, (this.external.get(o.host) ?? 0) + 1);
    if (isLegacyHost(o.host)) this.unresolved.push({ href: o.href, why: o.why, where });
  };
  summary(sample = 25): string {
    const ext = [...this.external].sort((a, b) => b[1] - a[1]);
    return [
      `links rewritten: ${this.page} to pages, ${this.issue} to issues, ${this.search} to issue searches`,
      `left external: ${ext.reduce((n, [, c]) => n + c, 0)} (${ext.slice(0, 12).map(([h, c]) => `${h} ${c}`).join(", ")}${ext.length > 12 ? ", …" : ""})`,
      `legacy links not rewritten (${this.unresolved.length}), by reason: ${[...this.unresolved.reduce((m, u) => { const k = (u.why ?? (/\/download\/|\/rest\//.test(u.href) ? "a file (not ported)" : externalHost(u.href) === "wiki.hl7.org" ? "the old wiki" : "other")).replace(/page \d+ not here|"[^"]*" \([^)]*\) not here/, "page not here").replace(/[A-Z][A-Z0-9_]*-\d+ not mirrored/, "issue not mirrored").replace(/saved filter \d+/, "saved filter"); return m.set(k, (m.get(k) ?? 0) + 1); }, new Map<string, number>())].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ")}`,
      `a sample:`,
      ...this.unresolved.slice(0, sample).map((u) => `  ${u.where}: ${u.href}${u.why ? ` (${u.why})` : ""}`),
    ].join("\n");
  }
}

export function issueKey(url: string) {
  const jira = jiraTarget(url);
  if (jira && "key" in jira) return jira.key;
  return /^(?:https?:\/\/[^\s/]+)?\/browse\/([A-Z][A-Z0-9_]+-\d+)\b/.exec(url)?.[1];
}
