// A space's page outline in the browser: GET Group/<id>/$outline (src/wiki/outlineServer.ts), one
// light row per page, cached per space. Everything that needs a space's pages as a list or tree reads
// this, never the pages themselves: the Pages view (a finder tree, or by kind), the space's page tree in the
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
 * A space's page tree in the sidebar, Confluence-style: the pages under the space's home page (and
 * any other top-level pages) as a collapsible tree. Only open branches are drawn, so a space with
 * 1,445 pages costs a few dozen rows; the path to the page on screen opens by itself and that page
 * is marked (weight and the bar, not colour alone). A branch with many pages shows the first
 * MAX_KIDS and a button for the rest.
 */
const MAX_KIDS = 100;
export function PageTree({ space, pageId: asked }: { space: Space; pageId?: string }) {
  const t = useTree(space.id);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [all, setAll] = useState<Set<string>>(new Set());
  const home = t ? t.roots.find((r) => r.home) : undefined;
  const pageId = asked ?? home?.id;
  // The path to the page on screen opens (a branch closed by hand stays closed until another page opens it).
  useEffect(() => {
    if (!t || !pageId) return;
    const up = ancestorsOf(t, pageId).map((r) => r.id);
    if (up.length) setOpen((s) => (up.every((id) => s.has(id)) ? s : new Set([...s, ...up])));
  }, [t, pageId]);
  if (!t) return null;
  const top = [...(home ? t.kids.get(home.id) ?? [] : []), ...t.roots.filter((r) => r !== home)];
  if (!top.length) return null;
  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const rows = (list: OutlineRow[], depth: number, parent: string): React.ReactNode[] => {
    const shown = all.has(parent) ? list : list.slice(0, MAX_KIDS);
    const out: React.ReactNode[] = [];
    for (const r of shown) {
      const kids = t.kids.get(r.id) ?? [];
      const on = r.id === pageId, isOpen = open.has(r.id);
      out.push(
        <div key={r.id} className="side-tree-row" style={{ paddingLeft: depth * 12 }}>
          {kids.length ? <button className="side-tree-twisty" onClick={() => toggle(r.id)} aria-expanded={isOpen} aria-label={`${isOpen ? "Collapse" : "Expand"} ${r.title}`} title={`${kids.length} page${kids.length === 1 ? "" : "s"} under it`}>{isOpen ? "▾" : "▸"}</button> : <span className="side-tree-twisty" aria-hidden />}
          <Link to={rowHref(r, space)} className={`side-item side-page ${on ? "active" : ""}`} aria-current={on ? "page" : undefined} title={r.title}><span className="ellipsis">{r.title}</span></Link>
        </div>,
      );
      if (isOpen && kids.length) out.push(...rows(kids, depth + 1, r.id));
    }
    if (shown.length < list.length) out.push(<button key={`${parent}-all`} className="link-btn small side-more" style={{ paddingLeft: 22 + depth * 12 }} onClick={() => setAll((s) => new Set([...s, parent]))}>Show all {list.length}</button>);
    return out;
  };
  return <><div className="side-label" aria-hidden>Page tree</div><nav className="side-tree" aria-label="Page tree">{rows(top, 0, "")}</nav></>;
}

/** A space's shortcuts (space-shortcut on its Group): plain links, in order, above its page tree. */
export function SpaceShortcuts({ space }: { space: Space }) {
  const list = space.shortcuts ?? [];
  if (!list.length) return null;
  return (
    <><div className="side-label" aria-hidden>Shortcuts</div><nav className="side-shortcuts" aria-label="Space shortcuts">
      {list.map((s, i) => s.url.startsWith("/")
        ? <Link key={i} to={s.url} className="side-item side-page" title={s.title}><span className="ellipsis">{s.title}</span></Link>
        : <a key={i} href={s.url} target="_blank" rel="noreferrer" className="side-item side-page" title={`${s.title} (${s.url})`}><span className="ellipsis">{s.title}</span></a>)}
    </nav></>
  );
}
