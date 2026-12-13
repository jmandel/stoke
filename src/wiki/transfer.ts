import { scanAll } from "../scan";
import { EXT } from "../model";
import { pageLinksStored } from "../blocks/model";
import { referencesOf } from "../blocks/stamp";
import { archiveRoot } from "./archive";
import { isDraft, EXT_PAGE } from "./model";
import type { OutlineRow } from "./outlineServer";

// The public outline intentionally omits preliminary and archived pages.
// Follow every parent edge for a transfer, including unpublished children.
export async function descendants(root: string, read: (path: string) => Promise<any>) {
  const seen = new Set([root]);
  const children = new Map<string, string>();
  const queue = [root];
  while (queue.length) {
    const batch = queue.splice(0, 30);
    const parents = batch.map((id) => "Composition/" + id).join(",");
    const rows = await scanAll("Composition?parent-page=" + parents + "&_elements=id,extension&_count=500", read);
    for (const row of rows) {
      if (isDraft(row) || seen.has(row.id)) continue;
      const parent = row.extension
        ?.find((e: any) => e.url === EXT_PAGE.parent)
        ?.valueReference?.reference?.split("/")[1];
      if (!batch.includes(parent)) throw Error("Page ancestry changed during the move.");
      seen.add(row.id);
      children.set(row.id, parent);
      queue.push(row.id);
    }
  }
  return children;
}

export function transferSummary(resources: any[], destination: OutlineRow[]) {
  const pages = resources.filter((r) => !isDraft(r));
  const warnings = new Set<string>();
  const names = new Map<string, string[]>();
  for (const r of [...destination, ...pages]) {
    if (r.status === "preliminary" || archiveRoot(r)) continue;
    const name = r.title?.toLowerCase();
    if (name) names.set(name, [...(names.get(name) ?? []), "Composition/" + r.id]);
  }
  for (const r of resources) {
    const links = pageLinksStored(r, EXT.link);
    const label = r.title + (isDraft(r) ? " (draft)" : "");
    if (!isDraft(r) && (names.get(r.title?.toLowerCase())?.length ?? 0) > 1)
      warnings.add(label + " · duplicate title in destination");
    for (const ref of referencesOf(r)) {
      const prior = links.find((l) => l.text === ref.text && l.type === ref.type)?.target;
      const targets = names.get(ref.page?.toLowerCase() ?? "") ?? [];
      const issue = ref.kind
        ? "review " + ref.kind + " reference"
        : targets.length > 1
          ? "multiple local matches"
          : !targets.length
            ? "no local match"
            : prior && !targets.includes(prior)
              ? "different local target"
              : undefined;
      if (issue) warnings.add(label + " → " + ref.text + " · " + issue);
    }
  }
  return {
    pages: pages.length,
    archived: pages.filter(archiveRoot).length,
    preliminary: pages.filter((r) => r.status === "preliminary").length,
    drafts: resources.length - pages.length,
    warnings: [...warnings].sort(),
  };
}
