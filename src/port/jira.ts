// Jira wiki markup -> Markdown, for mirrored HL7 Jira issues and comments (scripts/mirror-jira.ts).
// Pure and forgiving: what it does not know stays as text. Covers what HL7 Jira text uses: headings,
// bold, italics, monospace, code and noformat blocks, quotes, lists, links, user mentions, images.
//
//   h2. Title            -> ## Title
//   *bold* _it_ {{code}} -> **bold** *it* `code`
//   {code:json}…{code}   -> ```json … ```
//   [text|https://x]     -> [text](https://x)
//   [~username]          -> @<the account the username was mirrored as>

import { importCheckbox } from "./checkbox";
import { rewriteMarkdownLinks, type LinkOutcome, type LinkResolver } from "./links";

export interface JiraMarkupContext {
  /** A Jira username -> the @handle to write (the mirrored account's id). */
  user?: (username: string) => string | undefined;
  /** Links to ported Confluence pages and mirrored issues point inside Stoke (src/port/links.ts). */
  links?: LinkResolver;
  outcome?: (o: LinkOutcome) => void;
}

export function jiraToMarkdown(src: string | null | undefined, ctx: JiraMarkupContext = {}): string {
  if (!src) return "";
  const text = src.replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
  // Skip tokenization for ordinary prose. Bare URLs still go through the
  // resolver, and indented lines still need the legacy wiki paste rule.
  const plain = !/[{}[!*_#+|-]|^(?:[^\S\n]*(?:h[1-6]|bq)\.\s| {4}|\t)/m.test(text);
  const md = (plain ? text : markup(text, ctx)).replace(/\n{3,}/g, "\n\n").trim();
  return ctx.links ? rewriteMarkdownLinks(md, ctx.links, ctx.outcome) : md;
}

function markup(text: string, ctx: JiraMarkupContext) {
  const out: string[] = [];
  const blocks = text.split(/(\{code(?::[^}]*)?\}[\s\S]*?\{code\}|\{noformat\}[\s\S]*?\{noformat\})/g);
  for (const b of blocks) {
    const code = /^\{code(?::([^}|]*))?[^}]*\}([\s\S]*?)\{code\}$/.exec(b);
    if (code) { out.push(`\n\`\`\`${(code[1] ?? "").trim()}\n${code[2].replace(/^\n|\n$/g, "")}\n\`\`\`\n`); continue; }
    const nf = /^\{noformat\}([\s\S]*?)\{noformat\}$/.exec(b);
    if (nf) { out.push(`\n\`\`\`\n${nf[1].replace(/^\n|\n$/g, "")}\n\`\`\`\n`); continue; }
    out.push(prose(b, ctx));
  }
  return out.join("");
}

function prose(s: string, ctx: JiraMarkupContext): string {
  // {quote}…{quote} blocks become quoted lines.
  s = s.replace(/\{quote\}([\s\S]*?)\{quote\}/g, (_, q: string) => "\n" + q.trim().split("\n").map((l) => `> ${l}`).join("\n") + "\n");
  // {panel}, {color} and the like: keep the text.
  s = s.replace(/\{(?:panel|color|div|section|column)(?::[^}]*)?\}/g, "");
  return s.split("\n").map((line) => {
    // Jira indentation on a pasted link is presentation. Markdown would
    // treat the line as code. Explicit code and noformat blocks bypass prose.
    let l = /^(?: {4,}|\t)\s*(?:\[[^\]\n]*\|?|<)?https?:\/\/(?:www\.)?wiki\.hl7\.org(?:\/|$)/i.test(line) ? line.trimStart() : line;
    const h = /^\s*h([1-6])\.\s+(.*)$/.exec(l);
    if (h) return `${"#".repeat(Number(h[1]))} ${inline(h[2], ctx)}`;
    if (/^\s*bq\.\s+/.test(l)) return `> ${inline(l.replace(/^\s*bq\.\s+/, ""), ctx)}`;
    // Lists: "* a", "** b", "# one", "#* mixed".
    const li = /^\s*([*#-]+)\s+(.*)$/.exec(l);
    if (li && !/^-{4,}$/.test(li[1])) {
      const marks = li[1];
      const depth = marks.length - 1;
      const bullet = marks.endsWith("#") ? "1." : "-";
      return `${"  ".repeat(depth)}${bullet} ${importCheckbox(inline(li[2], ctx))}`;
    }
    if (/^\s*-{4,}\s*$/.test(l)) return "---";
    // Tables: ||head|| and |cell| rows stay readable as pipe rows.
    if (/^\s*\|\|/.test(l)) { const cells = l.trim().replace(/^\|\||\|\|$/g, "").split("||"); return `| ${cells.map((c) => inline(c, ctx)).join(" | ")} |\n|${cells.map(() => " --- ").join("|")}|`; }
    if (/^\s*\|/.test(l)) l = l.replace(/(?<!\\)\|([ \t]*[☐☑])(?=\s|\||$)/g,
      (_, box) => "|" + importCheckbox(box));
    l = inline(l, ctx);
    return l;
  }).join("\n");
}

function inline(s: string, ctx: JiraMarkupContext): string {
  if (!/[{}[!*_+-]/.test(s)) return s;
  // Links first, so their text is not re-marked: [text|url], [url], [~user].
  const stash: string[] = [];
  const keep = (x: string) => `\u0000${stash.push(x) - 1}\u0000`;
  s = s.replace(/\{\{([^}]+)\}\}/g, (_, c: string) => keep(`\`${c}\``));
  s = s.replace(/\[~([^\]]+)\]/g, (_, u: string) => keep(`@${ctx.user?.(u) || u}`));
  s = s.replace(/\[([^\]|]+)\|((?:https?|mailto):[^\]]+)\]/g, (_, t: string, u: string) => keep(`[${t}](${u.trim()})`));
  s = s.replace(/\[((?:https?|mailto):[^\]|]+)\]/g, (_, u: string) => keep(`<${u.trim()}>`));
  s = s.replace(/!([^!\s][^!]*?\.(?:png|jpe?g|gif|webp))(\|[^!]*)?!/gi, (_, f: string) => keep(/^https?:/.test(f) ? `![](${f})` : `(attachment: ${f})`));
  s = s.replace(/(^|[\s(])\*(\S(?:[^*]*?\S)?)\*(?=[\s).,;:!?]|$)/g, "$1**$2**");
  s = s.replace(/(^|[\s(])_(\S(?:[^_]*?\S)?)_(?=[\s).,;:!?]|$)/g, "$1*$2*");
  s = s.replace(/(^|[\s(])-(\S(?:[^-]*?\S)?)-(?=[\s).,;:!?]|$)/g, "$1~~$2~~");
  s = s.replace(/(^|[\s(])\+(\S(?:[^+]*?\S)?)\+(?=[\s).,;:!?]|$)/g, "$1$2");
  s = s.replace(/\{\{|\}\}/g, "`");
  // A stashed piece can hold another (a link whose text has {{code}}): restore until none is left.
  for (let i = 0; i < 5 && s.includes("\u0000"); i++) s = s.replace(/\u0000(\d+)\u0000/g, (_, k: string) => stash[Number(k)]);
  return s.replace(/\u0000/g, "");
}
