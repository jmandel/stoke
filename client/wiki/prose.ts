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
          /`[^`]*`|<[^>]*>|https?:\/\/\S+|!?\[[^\]]*\]\([^)]*\)|\[\[([^\]]+)\]\]|\b([A-Z][A-Z0-9_]+)-\d+\b/g,
          (whole, ref, tracker) => {
            if (tracker && keys.has(tracker)) return "[" + whole + "](/browse/" + whole + ")";
            if (!ref) return whole;
            const { page, section } = splitRef(ref);
            const target = storedTarget(links, "links to", ref) || storedTarget(links, "links to", page);
            const id = target?.startsWith("Composition/") ? target.slice(12) : find(page);
            if (!id || !/^[-a-zA-Z0-9.]+$/.test(id)) return whole;
            return (
              "[" + ref.replace(/[[\]\\]/g, "\\$&") + "](/pages/" + id + (section ? "#" + fragment(section) : "") + ")"
            );
          },
        );
    })
    .join("\n");
}
