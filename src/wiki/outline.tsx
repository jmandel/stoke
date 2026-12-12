// A space's page outline in the browser: GET Group/<id>/$outline (src/wiki/outlineServer.ts), one
// light row per page, cached per space. Everything that needs a space's pages as a list or tree reads
// this, never the pages themselves: the Pages view (a finder tree, or by kind), a page's trail in the
// sidebar, its breadcrumbs and "Pages under this one", New page's "Under", page titles for [[links]],
// and Find's title matches.
import React, { useEffect, useMemo, useState } from "react";
import { fhir } from "../fhir";
import { Link } from "../router";
import type { Space } from "../model";
import { spaceHome } from "../views/common";
import type { OutlineRow } from "./outlineServer";
export type { OutlineRow } from "./outlineServer";

const cache = new Map<string, Promise<OutlineRow[]>>();
const got = new Map<string, OutlineRow[]>();
const listeners = new Set<() => void>();
export const pageUrl = (id: string) => `/pages/${id}`;

/** A space's outline (fetched once per space; refreshOutline after a page is created, moved, renamed or deleted). */
export function loadOutline(groupId: string): Promise<OutlineRow[]> {
  let p = cache.get(groupId);
  if (!p) {
    p = fhir("GET", `Group/${groupId}/$outline`, undefined, {}, true).then((rows: OutlineRow[]) => { got.set(groupId, rows); listeners.forEach((f) => f()); return rows; });
    p.catch(() => cache.delete(groupId));
    cache.set(groupId, p);
  }
  return p;
}
export function refreshOutline(groupId?: string) {
  if (groupId) cache.delete(groupId); else cache.clear();
  for (const g of [...got.keys()]) if (!groupId || g === groupId) loadOutline(g);
}
export function useOutline(groupId?: string): OutlineRow[] | undefined {
  const [, tick] = useState(0);
  useEffect(() => { const f = () => tick((x) => x + 1); listeners.add(f); return () => { listeners.delete(f); }; }, []);
  useEffect(() => { if (groupId) loadOutline(groupId).catch(() => {}); }, [groupId]);
  return groupId ? got.get(groupId) : undefined;
}

/** The outline as a tree: pages by parent ("" = the top), each level in page order then title. Templates are left out. */
export interface Tree { byId: Map<string, OutlineRow>; kids: Map<string, OutlineRow[]>; roots: OutlineRow[]; templates: OutlineRow[] }
export const byPlace = (a: OutlineRow, b: OutlineRow) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.title.localeCompare(b.title, undefined, { numeric: true });
export function treeOf(rows: OutlineRow[]): Tree {
  const pages = rows.filter((r) => !r.template);
  const byId = new Map(pages.map((r) => [r.id, r]));
  const kids = new Map<string, OutlineRow[]>();
  for (const r of pages) {
    const p = r.parent && byId.has(r.parent) ? r.parent : "";
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p)!.push(r);
  }
  for (const xs of kids.values()) xs.sort(byPlace);
  return { byId, kids, roots: kids.get("") ?? [], templates: rows.filter((r) => r.template).sort((a, b) => a.title.localeCompare(b.title)) };
}
/** The pages above one, top first. */
export function ancestorsOf(t: Tree, id: string): OutlineRow[] {
  const out: OutlineRow[] = [];
  for (let at = t.byId.get(id)?.parent; at && out.length < 20;) { const p = t.byId.get(at); if (!p) break; out.unshift(p); at = p.parent; }
  return out;
}
export function useTree(groupId?: string) {
  const rows = useOutline(groupId);
  return useMemo(() => (rows ? treeOf(rows) : undefined), [rows]);
}
/** Where a page links: its space's home for the home page, else the page. */
export const rowHref = (r: OutlineRow, space?: Space) => (r.home && space ? spaceHome(space.key) : pageUrl(r.id));

/**
 * While reading a page, in the sidebar under its space: where it sits. Its ancestors (each one line,
 * indented), the page and the pages beside it (the page on screen marked), and the pages under it.
 * On the space's landing view (no page id), its home page.
 */
export function PageTrail({ space, pageId: asked }: { space: Space; pageId?: string }) {
  const t = useTree(space.id);
  const pageId = asked ?? [...(t?.byId.values() ?? [])].find((r) => r.home)?.id;
  if (!t || !pageId || !t.byId.has(pageId)) return null;
  const up = ancestorsOf(t, pageId);
  const me = t.byId.get(pageId)!;
  const beside = (t.kids.get(me.parent && t.byId.has(me.parent) ? me.parent : "") ?? []);
  const MAX = 15;
  const at = beside.findIndex((r) => r.id === pageId);
  const from = Math.max(0, Math.min(at - Math.floor(MAX / 2), beside.length - MAX));
  const shown = beside.slice(from, from + MAX);
  const row = (r: OutlineRow, depth: number, on = false) => (
    <Link key={r.id} to={rowHref(r, space)} className={`side-item side-page ${on ? "active" : ""}`} aria-current={on ? "page" : undefined} style={{ paddingLeft: 10 + depth * 12 }} title={r.title}>
      <span className="ellipsis">{r.title}</span>
    </Link>
  );
  return (
    <div className="side-trail" aria-label="Where this page is">
      {up.map((r, k) => row(r, k))}
      {from > 0 && <span className="side-more muted small" style={{ paddingLeft: 10 + up.length * 12 }}>{from} more above</span>}
      {shown.map((r) => r.id === pageId ? <React.Fragment key={r.id}>{row(r, up.length, true)}{(t.kids.get(r.id) ?? []).slice(0, MAX).map((c) => row(c, up.length + 1))}{(t.kids.get(r.id) ?? []).length > MAX && <span className="side-more muted small" style={{ paddingLeft: 10 + (up.length + 1) * 12 }}>{(t.kids.get(r.id) ?? []).length - MAX} more under it</span>}</React.Fragment> : row(r, up.length))}
      {from + MAX < beside.length && <span className="side-more muted small" style={{ paddingLeft: 10 + up.length * 12 }}>{beside.length - from - MAX} more below</span>}
    </div>
  );
}
