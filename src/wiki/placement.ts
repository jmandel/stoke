import type { OutlineRow } from "./outlineServer";
import { EXT_PAGE } from "./model";

const titles = new Intl.Collator("en", { numeric: true });
export function siblingOrder(a: OutlineRow, b: OutlineRow) {
  return (a.order ?? Infinity) - (b.order ?? Infinity) || titles.compare(a.title, b.title) || a.id.localeCompare(b.id);
}

export function branchIds(rows: OutlineRow[], id: string) {
  const children = new Map<string, string[]>();
  for (const r of rows)
    if (r.parent) {
      if (!children.has(r.parent)) children.set(r.parent, []);
      children.get(r.parent)!.push(r.id);
    }
  const ids = new Set([id]);
  for (const parent of ids) for (const child of children.get(parent) ?? []) ids.add(child);
  return ids;
}

export type Placement = { id: string; parent?: string; order?: number };
// Unnumbered siblings follow explicit positions, in natural title order.
// Allocate a gap where possible. When inserting into the alphabetical tail,
// only its preceding rows need explicit positions. Leave the suffix alone.
export function placements(
  rows: OutlineRow[],
  id: string,
  parent: string | undefined,
  before: string | undefined,
): Placement[] {
  if (!rows.some((r) => r.id === id && !r.template)) throw Error("The page is no longer in the published tree.");
  if (parent && (!rows.some((r) => r.id === parent && !r.template) || branchIds(rows, id).has(parent)))
    throw Error("Choose a published parent outside this branch.");
  if (before === undefined) return [{ id, parent }];
  const others = rows.filter((r) => r.id !== id && !r.template && r.parent === parent).sort(siblingOrder);
  const at = before ? others.findIndex((r) => r.id === before) : others.length;
  if (at < 0) throw Error("The selected sibling moved. Choose a new position.");
  const lo = others[at - 1]?.order,
    hi = others[at]?.order;
  const edits: Placement[] = [];
  if ((!at || lo != null) && (hi == null || lo == null || hi - lo > 0.00001)) {
    const order = lo == null ? (hi ?? 100) - 100 : hi == null ? lo + 100 : Math.round((lo + hi) * 500000) / 1000000;
    return [{ id, parent, order }];
  }
  if (hi == null) {
    let n = 0;
    for (const r of others.slice(0, at)) {
      if (r.order != null) n = r.order;
      else edits.push({ id: r.id, parent, order: (n += 100) });
    }
    return [{ id, parent, order: n + 100 }, ...edits];
  }
  // Equal or exhausted decimal ranks. Space out the explicitly ordered prefix.
  for (const [i, r] of others.entries()) {
    if (r.order == null) break;
    const order = (i + (i >= at ? 2 : 1)) * 100;
    if (r.order !== order) edits.push({ id: r.id, parent, order });
  }
  return [{ id, parent, order: (at + 1) * 100 }, ...edits];
}

export function placed(resource: any, location: Placement) {
  const ext = (resource.extension ?? []).filter((e: any) => e.url !== EXT_PAGE.parent && e.url !== EXT_PAGE.order);
  if (location.parent)
    ext.push({ url: EXT_PAGE.parent, valueReference: { reference: "Composition/" + location.parent } });
  if (location.order != null) ext.push({ url: EXT_PAGE.order, valueDecimal: location.order });
  const { extension, ...body } = resource;
  return ext.length ? { ...body, extension: ext } : body;
}
