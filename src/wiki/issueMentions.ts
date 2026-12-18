import { Parser } from "htmlparser2";
import { decodeHTML } from "entities";
import { issueKey } from "../port/links";
import { CS_WIKI } from "./model";
import { stripHints } from "../narrative";
import { pageUrl } from "./urls";

export const issueKeyPattern = /^[A-Z][A-Z0-9_]+-\d+$/;
export const mentionBatch = 8;

const BLOCK_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "tr", "div", "blockquote", "pre", "br"]);
const SKIP_TAGS = new Set(["script", "style"]);

/** Extract plain text from an HTML/XHTML narrative div using htmlparser2 + entities (no regex HTML stripping). */
function htmlToPlainText(html: string): string {
  const parts: string[] = [];
  let skipDepth = 0;
  const parser = new Parser(
    {
      onopentag(name) {
        const tag = name.toLowerCase();
        if (SKIP_TAGS.has(tag)) { skipDepth++; return; }
        if (skipDepth) return;
        if (tag === "br") parts.push("\n");
        else parts.push(" ");
      },
      ontext(text) {
        if (!skipDepth) parts.push(text);
      },
      onclosetag(name) {
        const tag = name.toLowerCase();
        if (SKIP_TAGS.has(tag)) { skipDepth = Math.max(0, skipDepth - 1); return; }
        if (skipDepth) return;
        if (BLOCK_TAGS.has(tag)) parts.push("\n");
        else parts.push(" ");
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  return decodeHTML(parts.join(""));
}

// HAPI parses an unquoted hyphen as a search operator. Even a phrase
// matches token boundaries (FHIR 123), so verify the written key too.
export function mentionSearch(key: string, offset = 0) {
  if (!issueKeyPattern.test(key)) throw Error("Expected an issue key");
  return "Composition?" + new URLSearchParams({
    _text: '"' + key + '"', status: "final,amended", type: CS_WIKI + "|wiki-page",
    "category:not": "archived", _sort: "-date,_id",
    _elements: "id,meta,title,date,event,subject,type,status,text",
    _count: String(mentionBatch), _offset: String(offset),
  });
}

export function mentionPassage(div: string, key: string) {
  if (!issueKeyPattern.test(key)) return;
  const exact = new RegExp("\\b" + key + "\\b", "i");
  const plain = stripHints(htmlToPlainText(div))
    .replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (_, label, url) =>
      issueKey(url) === key && !exact.test(label) ? label + " " + key : label);
  let best, score = -1, occurrence = 0;
  for (const line of plain.split(/\r?\n/)) {
    const text = line.trim().replace(/^[-*+]\s+/, "");
    const hit = exact.exec(text);
    if (!hit) continue;
    const before = text.slice(0, hit.index), after = text.slice(hit.index + hit[0].length);
    const rank = /\b(resolved|resolution|voted?|motion|persuasive|approved|deferred|carried)\b/i.test(before.slice(-70) + after.slice(0, 124)) ? 2 : (before + after).trim() ? 1 : 0;
    if (rank > score) {
      score = rank;
      best = {
        before: before.length > 70 ? "…" + before.slice(-70).replace(/^\S+\s/, "") : before,
        match: hit[0], occurrence: occurrence + 1,
        after: after.length > 124 ? after.slice(0, 124).replace(/\s\S*$/, "") + "…" : after,
      };
    }
    occurrence += text.match(new RegExp(exact.source, "gi"))!.length;
  }
  return best;
}

export function pageMention(page: any, key: string) {
  if (page?.resourceType !== "Composition" || !["final", "amended"].includes(page.status) ||
      !page.id || !page.meta?.versionId || !page.text?.div) return;
  const snippet = mentionPassage(page.text.div, key);
  if (!snippet) return;
  return {
    id: String(page.id), title: String(page.title || page.id), version: String(page.meta.versionId),
    space: String(page.subject?.reference || "").replace(/^Group\//, ""),
    meeting: page.event?.[0]?.period?.start as string | undefined,
    published: page.date as string | undefined, snippet,
    url: pageUrl(page) + "?" + new URLSearchParams({ version: page.meta.versionId, mention: key, occurrence: String(snippet.occurrence) }),
  };
}
