// The sidebar's page tree for the space you are in. A ported space has over a thousand pages, so the
// tree is read a level at a time with lean searches (titles and the tree extensions only): the top
// level (`parent-page:missing=true`), then the children of each page you open (`parent-page=…`). The
// page on screen opens its ancestors. The space's home page is the space row itself, so it is left out.
import React, { useEffect, useState } from "react";
import { searchAll } from "../fhir";
import { Link } from "../router";
import type { Space } from "../model";
import { Icon } from "../ui";
import { CS_WIKI, compositionToPage, type Page } from "./model";
import { pageHref } from "./api";

const LEAN = "_elements=title,type,category,subject,status,extension";
/** Children by parent: `root:<Group id>` for a space's top level, else the parent page's id. */
const kids = new Map<string, Page[]>();
const pending = new Map<string, Promise<Page[]>>();
const byId = new Map<string, Page>();
const listeners = new Set<() => void>();
const sortPages = (xs: Page[]) => xs.sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.title.localeCompare(b.title));

function childrenOf(key: string, query: string): Promise<Page[]> {
  if (kids.has(key)) return Promise.resolve(kids.get(key)!);
  if (!pending.has(key)) {
    pending.set(key, searchAll(`Composition?${query}&status=final,amended&type=${encodeURIComponent(`${CS_WIKI}|wiki-page`)}&${LEAN}&_count=500`, true)
      .then((cs) => { const ps = sortPages(cs.map(compositionToPage).filter((p) => !p.draftOf)); ps.forEach((p) => byId.set(p.id, p)); kids.set(key, ps); return ps; }, () => { kids.set(key, []); return []; })
      .finally(() => { pending.delete(key); listeners.forEach((f) => f()); }));
  }
  return pending.get(key)!;
}
/** Forget the tree (after a page is created, moved, renamed or deleted). */
export function refreshPageTree() { kids.clear(); byId.clear(); listeners.forEach((f) => f()); }

/** The ids from the top of the tree down to a page (the page included), reading pages it does not know yet. */
async function pathTo(id: string): Promise<string[]> {
  const out: string[] = [];
  for (let at: string | undefined = id; at && out.length < 12;) {
    out.unshift(at);
    let p = byId.get(at);
    if (!p) { const [c] = await searchAll(`Composition?_id=${encodeURIComponent(at)}&${LEAN}`, true).catch(() => []); if (!c) break; p = compositionToPage(c); byId.set(p.id, p); }
    at = p.parent;
  }
  return out;
}

export function PageTree({ space, pageId }: { space: Space; pageId?: string }) {
  const [, tick] = useState(0);
  const [open, setOpen] = useState<Set<string>>(new Set());
  useEffect(() => { const f = () => tick((x) => x + 1); listeners.add(f); return () => { listeners.delete(f); }; }, []);
  useEffect(() => { childrenOf(`root:${space.id}`, `subject=Group/${space.id}&parent-page:missing=true`); }, [space.id]);
  // The page on screen: its ancestors open (and it, to show what is under it).
  useEffect(() => {
    if (!pageId) return;
    let live = true;
    pathTo(pageId).then((ids) => { if (live) setOpen((o) => new Set([...o, ...ids])); });
    return () => { live = false; };
  }, [pageId]);
  useEffect(() => { for (const id of open) childrenOf(id, `parent-page=Composition/${id}`); }, [open]);
  const toggle = (id: string) => setOpen((o) => { const n = new Set(o); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const roots = kids.get(`root:${space.id}`);
  if (!roots) return null;
  const rows = (ps: Page[], depth: number): React.ReactNode => ps.filter((p) => !p.home).map((p) => {
    const ch = kids.get(p.id);
    const isOpen = open.has(p.id);
    const leaf = ch !== undefined && ch.length === 0;
    return (
      <React.Fragment key={p.id}>
        <div className={`side-page ${p.id === pageId ? "active" : ""}`} style={{ paddingLeft: 4 + depth * 14 }}>
          {leaf ? <span className="side-page-toggle" aria-hidden /> : (
            <button className="side-page-toggle" onClick={() => toggle(p.id)} aria-expanded={isOpen} aria-label={`${isOpen ? "Close" : "Open"} ${p.title}`}>
              <span className={`chev ${isOpen ? "open" : ""}`}><Icon name="right" size={12} /></span>
            </button>
          )}
          <Link to={pageHref(p)} className="side-page-link" title={p.title}>{p.title}</Link>
        </div>
        {isOpen && ch && rows(ch, depth + 1)}
      </React.Fragment>
    );
  });
  return <div className="side-tree">{rows(roots, 0)}</div>;
}
