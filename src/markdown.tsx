// GitHub-flavoured Markdown with tracker-aware references:
//   SIA-3          -> link to that issue (opens the issue dialog), struck through when Done
//   #123            -> in GitHub-imported spaces, the same-numbered issue (or GitHub if not imported)
//   @login          -> a known person: their avatar (text height) and name, linking to their page
//   github.com/<repo>/issues/123 links -> the imported issue when we have it
// and, for wiki pages (docs/page-blocks.md):
//   [[Page]] / [[Page#Section]] -> a link to the page (by the id the proxy stored for it, else by
//                                  title among the pages the caller knows), or "Missing: Page"
//   > [!NOTE] … / > [!WARNING] … -> a callout, in two looks (NOTE, TIP, IMPORTANT plain; WARNING, CAUTION warning)
//   ## headings                 -> an id ("h-" + the heading as a slug), for the outline
//   off-site links              -> marked external (an arrow icon); a link into the HL7 sites a port
//                                  copies from (confluence.hl7.org, wiki.hl7.org, jira.hl7.org) also
//                                  names the host, so readers know they leave the ported copy
import React, { useEffect, useMemo, useRef } from "react";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { navigate, setQuery } from "./router";
import { fetchRefIssues, findIssueByKey, getState, refIssue, useRefTick, useStore } from "./store";
import { isPlaceholderImage } from "./binary/model";
import { stateOf, statusLabel, type Issue, type Space, type Tracker } from "./model";
import { AV_COLORS } from "./ui";
import { externalHost, isLegacyHost } from "./port/links";
import { renderWithSourceLines } from "./sourceLines";

// External links open in a new tab; internal ones are handled by the click delegate below.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && /^https?:/i.test(node.getAttribute("href") ?? "") && !(node.getAttribute("href") ?? "").startsWith(location.origin)) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

interface RefContext { keys: Set<string>; users: Map<string, string>; people: Map<string, { name: string; avatar?: string }>; space?: string; ghIssues?: string; pageRef?: (ref: string) => string | undefined }

/** The id a `##` heading gets, for the outline and #Section links. */
export const headingId = (text: string) => `h-${text.toLowerCase().replace(/<[^>]+>/g, "").replace(/&[a-z]+;/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60)}`;
const ALERTS: Record<string, [string, string]> = { NOTE: ["note", "Note"], TIP: ["note", "Tip"], IMPORTANT: ["note", "Important"], WARNING: ["warning", "Warning"], CAUTION: ["warning", "Caution"] };

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function makeMarked(ctx: RefContext) {
  const m = new Marked({ gfm: true, breaks: true });
  m.use({
    renderer: {
      // Images (uploads are /fhir/Binary/<id>): lazy, alt text kept; an upload still running
      // (![Uploading <name>…]()) shows as a status instead of a broken image.
      image({ href, title, text }: { href: string | null; title?: string | null; text: string }) {
        if (isPlaceholderImage(href, text)) return `<span class="md-uploading">${esc(text)}</span>`;
        return `<img src="${esc(href ?? "")}" alt="${esc(text ?? "")}"${title ? ` title="${esc(title)}"` : ""} loading="lazy">`;
      },
      // Off-site links: the external icon (CSS, .ext); into the legacy HL7 sites also the host as text.
      link(this: any, { href, title, tokens }: { href: string; title?: string | null; tokens: any[] }) {
        const inner: string = this.parser.parseInline(tokens);
        const host = externalHost(href ?? "");
        const own = typeof location !== "undefined" && host === location.hostname;
        const t = title ? ` title="${esc(title)}"` : "";
        if (!host || own || /<img\b/.test(inner)) return `<a href="${esc(href ?? "")}"${t}>${inner}</a>`;
        const legacy = isLegacyHost(host);
        return `<a class="ext" href="${esc(href)}"${t || ` title="External: ${esc(host)}"`}>${inner}</a>${legacy ? `<span class="ext-host" title="Not ported: this link leaves Stoke for the original ${esc(host)}">${esc(host)}</span>` : ""}`;
      },
      heading(this: any, { tokens, depth, text }: { tokens: any[]; depth: number; text: string }) {
        const inner = this.parser.parseInline(tokens);
        return depth === 2 ? `<h2 id="${headingId(text)}">${inner}</h2>\n` : `<h${depth}>${inner}</h${depth}>\n`;
      },
      // GitHub alerts: a quote whose first line is [!NOTE] (or TIP, IMPORTANT, WARNING, CAUTION).
      blockquote(this: any, { tokens }: { tokens: any[] }) {
        const body: string = this.parser.parse(tokens);
        const m = /^<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<br>\s*)?/i.exec(body);
        if (!m) return `<blockquote>\n${body}</blockquote>\n`;
        const [look, label] = ALERTS[m[1].toUpperCase()];
        const rest = ("<p>" + body.slice(m[0].length)).replace(/^<p>\s*<\/p>\s*/, "");
        return `<div class="md-alert md-alert-${look}"><p class="md-alert-title">${look === "warning" ? "⚠ " : ""}${label}</p>${rest}</div>\n`;
      },
    },
    extensions: [
      {
        name: "issueRef",
        level: "inline",
        start(src: string) {
          const re = ctx.ghIssues ? /\b[A-Z][A-Z0-9]+-\d+\b|(?:^|[^\w&/])#\d+\b/ : /\b[A-Z][A-Z0-9]+-\d+\b/;
          const mm = re.exec(src);
          if (!mm) return undefined;
          return mm.index + (mm[0].startsWith("#") || /^[A-Z]/.test(mm[0]) ? 0 : 1);
        },
        tokenizer(src: string) {
          const key = /^([A-Z][A-Z0-9]+)-(\d+)\b/.exec(src);
          if (key && ctx.keys.has(key[1])) return { type: "issueRef", raw: key[0], key: key[0], label: key[0] };
          const num = ctx.ghIssues && ctx.space ? /^#(\d+)\b/.exec(src) : null;
          if (num) return { type: "issueRef", raw: num[0], key: `${ctx.space}-${num[1]}`, label: num[0], gh: `${ctx.ghIssues}/${num[1]}` };
          return undefined;
        },
        renderer(t: any) {
          // Imported GitHub numbers we don't hold fall back to the GitHub issue.
          if (t.gh && !findIssueByKey(t.key)) return `<a href="${esc(t.gh)}">${esc(t.label)}</a>`;
          return `<a class="issue-ref" data-key="${esc(t.key)}" href="/browse/${esc(t.key)}">${esc(t.label)}</a>`;
        },
      },
      {
        name: "pageRef",
        level: "inline",
        start(src: string) { const i = src.search(/(?<!!)\[\[/); return i < 0 ? undefined : i; },
        tokenizer(src: string) {
          const mm = /^\[\[([^\]\n]+)\]\]/.exec(src);
          return mm ? { type: "pageRef", raw: mm[0], ref: mm[1].trim() } : undefined;
        },
        renderer(t: any) {
          const [page, section] = t.ref.split("#");
          const id = ctx.pageRef?.(t.ref);
          const label = esc(section ? `${page.trim()} › ${section.trim()}` : page.trim());
          return id ? `<a class="page-ref" href="/pages/${esc(id)}${section ? `#${headingId(section)}` : ""}">${label}</a>` : `<span class="page-ref-missing" title="No page with this title">Missing: ${label}</span>`;
        },
      },
      {
        name: "mention",
        level: "inline",
        start(src: string) {
          const mm = /(?:^|[^\w`])@[A-Za-z0-9][\w-]*/.exec(src);
          return mm ? mm.index + (mm[0].startsWith("@") ? 0 : 1) : undefined;
        },
        tokenizer(src: string) {
          const mm = /^@([A-Za-z0-9][\w-]{0,38})/.exec(src);
          const id = mm && ctx.users.get(mm[1].toLowerCase());
          return id ? { type: "mention", raw: mm![0], id, login: mm![1] } : undefined;
        },
        renderer(t: any) {
          // The person as Confluence and Jira show a mention: their name, here with their avatar at text height.
          const p = ctx.people.get(t.id);
          if (!p) return `<a class="mention" data-user="${esc(t.id)}" href="/people/${encodeURIComponent(t.id)}">@${esc(t.login)}</a>`;
          const initials = p.name.split(/\s+/).map((w) => w[0] ?? "").slice(0, 2).join("").toUpperCase();
          const color = AV_COLORS[[...t.id].reduce((a: number, c: string) => a + c.charCodeAt(0), 0) % AV_COLORS.length];
          const av = p.avatar ? `<img class="mention-av" src="${esc(p.avatar)}" alt="" loading="lazy">` : `<span class="mention-av" style="background:${color}" aria-hidden="true">${esc(initials)}</span>`;
          return `<a class="mention" data-user="${esc(t.id)}" href="/people/${encodeURIComponent(t.id)}" title="@${esc(t.login)}">${av}${esc(p.name)}</a>`;
        },
      },
    ],
  } as any);
  return m;
}

/** Everything the renderer needs to resolve references, rebuilt only when users or spaces change. */
/**
 * An issue reference as a chip: the key, the summary and the status in its tracker's words (struck
 * through when done; the status's category is its colour, its text is the meaning). Unknown: just the key.
 */
function chip(a: HTMLAnchorElement, issue: Issue | null | undefined, trackers: Tracker[]) {
  const key = a.dataset.key!;
  a.classList.toggle("is-done", Boolean(issue?.done));
  a.classList.toggle("is-missing", issue === null);
  if (!issue) { a.title = issue === null ? `${key}: no such issue here` : key; return; }
  const tr = trackers.find((t) => t.id === issue.tracker);
  const status = statusLabel(tr, issue);
  a.title = `${key}: ${issue.summary} (${status})`;
  if (a.dataset.chip === `${issue.versionId}:${status}`) return;
  a.dataset.chip = `${issue.versionId}:${status}`;
  a.classList.add("issue-chip");
  a.replaceChildren(
    Object.assign(document.createElement("span"), { className: "chip-key", textContent: key }),
    Object.assign(document.createElement("span"), { className: "chip-summary", textContent: issue.summary }),
    Object.assign(document.createElement("span"), { className: `chip-status cat-${stateOf(tr, issue.status)?.category ?? "new"}`, textContent: status }),
  );
}

/** The key prefix of a GitHub-imported space's issues: its first tracker's. */
const ghPrefix = (spaces: Space[], trackers: Tracker[], p?: Space) => trackers.find((t) => t.id === p?.trackers[0])?.key;

function useRefContext(space?: string, pageRef?: (ref: string) => string | undefined): RefContext {
  const spaces = useStore((s) => s.spaces);
  const trackers = useStore((s) => s.trackers);
  const users = useStore((s) => s.users);
  return useMemo(() => {
    const byHandle = new Map<string, string>();
    const people = new Map<string, { name: string; avatar?: string }>();
    for (const u of users.values()) {
      people.set(u.id, { name: u.name, avatar: u.avatar });
      byHandle.set(u.id.toLowerCase(), u.id); // @<account id>, as the proxy's stamper reads it (imported accounts have no login)
      if (u.login) byHandle.set(u.login.toLowerCase(), u.id);
      if (!/\s/.test(u.name)) byHandle.set(u.name.toLowerCase(), u.id); // e.g. @lloydbot
    }
    const p = spaces.find((x) => x.key === space);
    const gh = p?.source?.match(/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues/)?.[0];
    // Issue keys are <tracker prefix>-<n>: only trackers' prefixes are references (space keys are not).
    return { keys: new Set(trackers.map((t) => t.key)), users: byHandle, people, space: ghPrefix(spaces, trackers, p), ghIssues: gh, pageRef };
  }, [spaces, trackers, users, space, pageRef]);
}

/**
 * `pageRef` resolves [[Page#Section]] to a page id (wiki pages); `onRendered` runs after each render
 * with the root element (the page renderer ties checkboxes to action items there). `sourceLine`
 * tags each top-level block with data-source-line (its line in `text`, mapped; src/sourceLines.ts).
 */
export function Markdown({ text, className = "", space, pageRef, onRendered, sourceLine }: { text: string; className?: string; space?: string; pageRef?: (ref: string) => string | undefined; onRendered?: (root: HTMLElement) => void; sourceLine?: (line: number) => number }) {
  const ctx = useRefContext(space, pageRef);
  const data = useStore((s) => s.data);
  const tick = useRefTick();
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => {
    const m = makeMarked(ctx);
    return DOMPurify.sanitize(sourceLine ? renderWithSourceLines(m, text || "", sourceLine) : m.parse(text || "") as string, { ADD_ATTR: ["target", "loading"] });
  }, [text, ctx, sourceLine]);

  // Decorate references with live issue state (summary tooltip, struck through when done).
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const { spaces, trackers } = getState();
    for (const a of root.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      // Full GitHub issue URLs for issues we imported become internal references.
      const m = a.href.match(/^(https:\/\/github\.com\/[^/]+\/[^/]+\/issues)\/(\d+)(?:[#?].*)?$/);
      const prefix = m && ghPrefix(spaces, trackers, spaces.find((x) => x.source === m[1]));
      if (prefix && !a.classList.contains("issue-ref") && findIssueByKey(`${prefix}-${m![2]}`)) {
        a.classList.add("issue-ref");
        a.dataset.key = `${prefix}-${m![2]}`;
        if (a.textContent === a.href) a.textContent = a.dataset.key;
        a.removeAttribute("target");
        a.setAttribute("href", `/browse/${a.dataset.key}`);
      }
      if (a.classList.contains("issue-ref")) chip(a, refIssue(a.dataset.key!), trackers);
    }
    // Issues no loaded space holds (a mirrored Jira issue in a ported page): fetched once, in batches.
    const missing = [...root.querySelectorAll<HTMLAnchorElement>("a.issue-ref")].map((a) => a.dataset.key!).filter((k) => refIssue(k) === undefined);
    if (missing.length) fetchRefIssues(missing);
    if (onRendered) onRendered(root);
  }, [html, data, tick, onRendered]);

  return (
    <div ref={ref} className={`markdown ${className}`} dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        const a = (e.target as HTMLElement).closest("a");
        if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
        if (a.classList.contains("issue-ref")) { e.preventDefault(); e.stopPropagation(); setQuery("selectedIssue", a.dataset.key, false); return; }
        const href = a.getAttribute("href") ?? "";
        if (href.startsWith("/") && !href.startsWith("/fhir")) { e.preventDefault(); e.stopPropagation(); navigate(href); }
      }} />
  );
}
