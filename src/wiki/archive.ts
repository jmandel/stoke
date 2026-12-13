import { CS_WIKI, EXT_PAGE } from "./model";

const rootUrl = EXT_PAGE.archiveRoot;
function marker(c: any) {
  return c.coding?.some((x: any) => x.system === CS_WIKI && x.code === "archived");
}

export function archiveRoot(page: any): string | undefined {
  const category = page?.category?.find(marker);
  if (!category) return;
  return category.extension?.find((e: any) => e.url === rootUrl)?.valueReference?.reference?.split("/")[1] || page.id;
}

// Only the published resource carries the archive marker. A restore removes
// exactly this branch's marker, leaving earlier archives under it intact.
export function archivedAs(page: any, root?: string) {
  const { category = [], ...rest } = page;
  const other = category.filter((cc: any) => !marker(cc));
  if (root)
    other.push({
      coding: [{ system: CS_WIKI, code: "archived" }],
      extension: [{ url: rootUrl, valueReference: { reference: "Composition/" + root } }],
    });
  return other.length ? { ...rest, category: other } : rest;
}
