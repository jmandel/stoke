import {issueKey} from "../../src/port/links";
import {pageUrl} from "../../src/wiki/urls";
import { splitRef, storedTarget, type PageLink } from "../../src/blocks/model";

export const fragment = (title: string) =>
  title
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");

/** Work only on prose in the reading copy. Keep line positions aligned with
 * the original Markdown for the checklist ids. */
export function readingCopy(
  source: string,
  links: PageLink[],
  keys: Set<string>,
  find: (title: string) => string | undefined,
  mentions?: Set<string>,
) {
  let fence = "";
  return source
    .split("\n")
    .map((line) => {
      const delimiter = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (delimiter) {
        if (!fence) fence = delimiter;
        else if (delimiter.startsWith(fence) && !line.slice(line.indexOf(delimiter) + delimiter.length).trim()) fence = "";
        return line;
      }
      if (fence || /^\s{4}/.test(line)) return line;
      return line
        .replace(
          /^> \[!(TIP|NOTE|WARNING|CAUTION|IMPORTANT)\]\s*$/i,
          (_, name) => "> **" + name.charAt(0).toUpperCase() + name.slice(1).toLowerCase() + "**  ",
        )
        .replace(
          /`[^`]*`|<[^>]*>|https?:\/\/[^\s<>]+|!?\[[^\]]*\]\([^)]*\)|\[\[([^\]]+)\]\]|\b([A-Z][A-Z0-9_]+)-\d+\b/g,
          (whole, ref, tracker) => {
            if (tracker && keys.has(tracker)) {
              mentions?.add(whole);
              return "[" + whole + "](/browse/" + whole + ")";
            }
            if (mentions && whole.startsWith("[")) {
              const target=issueKey(/^\[[^\]]*\]\(([^)]*)\)$/.exec(whole)?.[1] || "");
              if (target && keys.has(target.split("-")[0])) mentions.add(target);
            }
            if (!ref) return whole;
            const href = wikiHref(ref, links, find);
            return href ? "[" + ref.replace(/[[\]\\]/g, "\\$&") + "](" + href + ")" : whole;
          },
        );
    })
    .join("\n");
}

/** Split only at standalone headings, as section boundaries in the model.
 * Reference definitions and raw HTML can span sections. Keep these documents
 * together. Joining all chunks returns the original bytes, including blanks. */
export function proseChunks(text: string, target = 12_000) {
  if (text.length < target * 2 || /^(?: {0,3}\[[^\n\]]+\]:|\s*<(?:[a-z!]|\/))/im.test(text)) return [text];
  const chunks: string[] = [];
  let start = 0,
    fence = "";
  for (const match of text.matchAll(/^(?: {0,3}(?:`{3,}|~{3,})[^\n]*|#{1,3} +[^\n]*)/gm)) {
    const line = match[0].trimStart();
    const at = match.index;
    if (line.startsWith("#")) {
      if (!fence && at - start >= target && text.slice(at - 2, at) === "\n\n") {
        chunks.push(text.slice(start, at));
        start = at;
      }
      continue;
    }
    if (!fence) fence = /^(?:`+|~+)/.exec(line)![0];
    else if (line.startsWith(fence) && [...line.trim()].every((x) => x === fence[0])) fence = "";
  }
  chunks.push(text.slice(start));
  return chunks;
}

// Use the same prose boundaries as the reader. Live query results, code
// samples and included documents are not mentions in this publication.
export function mentionedKeys(text:string, trackers:Set<string>) {
  const found=new Set<string>();
  readingCopy(text,[],trackers,()=>undefined,found);
  return [...found];
}

export function wikiHref(ref:string,links:PageLink[],find:(title:string)=>string|undefined) {
  const { page, section } = splitRef(ref);
  const target = storedTarget(links, "links to", ref) || storedTarget(links, "links to", page);
  const id = target?.startsWith("Composition/") ? target.slice(12) : find(page);
  if (!id || !/^[-a-zA-Z0-9.]+$/.test(id)) return;
  return pageUrl({id,title:page}) + (section ? "#" + fragment(section) : "");
}
