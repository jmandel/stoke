// Keep creation a normal local link. The target opens NewPage for review,
// and no draft is reserved until the author explicitly creates it.
export interface Creation {
  space: string;
  parent: string;
  template: string;
  title?: string;
}
const id = (s: string) => /^[A-Za-z0-9.-]{1,64}$/.test(s) && s !== "." && s !== "..";
export function creationPath({ space, parent, template, title }: Creation) {
  if (!space || !id(parent) || !id(template)) throw Error("Choose a space, parent page and template.");
  const params = new URLSearchParams({ space, parent, template });
  if (title?.trim()) params.set("title", title.trim());
  return "/pages/new?" + params;
}
export function creationMarkdown(label: string, creation: Creation) {
  const text = label
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[\\`[\]*_~<>|&]/g, "\\$&");
  if (!text) throw Error("Enter a label for the link.");
  return "[" + text + "](" + creationPath(creation) + ")";
}
export function creationFromPath(path: string): Creation | undefined {
  if (!path.startsWith("/pages/new?") || path.includes("#")) return;
  const params = new URLSearchParams(path.slice("/pages/new?".length));
  const space = params.get("space"),
    parent = params.get("parent"),
    template = params.get("template");
  if (!space || !parent || !template || !id(parent) || !id(template)) return;
  if (
    [...params.keys()].some(
      (k) => !["space", "parent", "template", "title"].includes(k) || params.getAll(k).length !== 1,
    )
  )
    return;
  return { space, parent, template, title: params.get("title") || undefined };
}
export function parseCreation(source: string) {
  const link = /^\[((?:\\.|[^\]\\\n])+)\]\((\/pages\/new\?[^()\s]+)\)$/.exec(source);
  if (!link) return;
  const args = creationFromPath(link[2]);
  if (!args) return;
  return { ...args, label: link[1].replace(/\\([\\`[\]*_~<>|&])/g, "$1") };
}
// Evaluate the pattern in the reader's local day when opening the composer.
export function suggestedTitle(pattern: string, day: string, space?: { key: string; name: string }) {
  return pattern.replace(/@(currentDate|spaceKey|spaceName)\b/gi, (token, name) => {
    switch (name.toLowerCase()) {
      case "currentdate":
        return day;
      case "spacekey":
        return space?.key ?? token;
      default:
        return space?.name ?? token;
    }
  });
}
