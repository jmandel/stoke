// A space's Pages (/s/<KEY>/pages): every page of the space from its outline (src/wiki/outline.tsx),
// drawn and filtered in the browser, so a 1,445-page space opens and filters at once.
//   Tree: dense rows, a branch opens and closes, "Level 1 / 2 / All", the number of pages under each,
//         a filter that keeps the matches with the pages above them (matches marked), sort by place or
//         by last edited (a flat list with each page's path). Keyboard: ↑↓ move, → open, ← close, ↵ go.
//   By kind: minutes (one line per meeting series, a cell per month), agendas, requests and proposals,
//         decisions, then everything else, from the pages' labels and titles.
// Templates are listed under the tree.
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Space } from "../model";
import { Link, navigate, setQuery, useLocation } from "../router";
import { requireAccount, useStore } from "../store";
import { Icon, Spinner, fmtDate } from "../ui";
import { SpaceHead } from "../views/common";
import { ancestorsOf, rowHref, treeOf, useOutline, type OutlineRow, type Tree } from "./outline";
import { CS_WIKI, compositionToPage, type Page, type PageType } from "./model";
import { searchAll } from "../fhir";
import { editHref } from "./api";
import { SpaceIssuesLink } from "../views/IssueList";

type Sort = "place" | "edited";

/** `landing`: shown as the space's landing view (a space without a home page), with the quiet link to its issues. */
export function SpacePagesView({ space, onNew, landing = false }: { space: Space; onNew: (t: PageType) => void; landing?: boolean }) {
  const rows = useOutline(space.id);
  const tree = useMemo(() => (rows ? treeOf(rows) : undefined), [rows]);
  const { query } = useLocation();
  const view = query.get("view") === "kinds" ? "kinds" : "tree";
  const q = query.get("q") ?? "";
  const setQ = (s: string) => setQuery("q", s || undefined);
  const open = async (t: PageType) => { if (await requireAccount()) onNew(t); };
  return (
    <div className="page pages-page">
      <SpaceHead space={space} current={landing ? "overview" : "pages"} fhir={`Composition?subject=Group/${space.id}&_elements=title`}
        actions={<button className="btn btn-primary" onClick={() => open("wiki-page")}><Icon name="plus" /> New page</button>}>
        {space.description && landing && <p className="muted">{space.description.split("\n")[0]}</p>}
        {landing && space.trackers.length > 0 && <p className="small"><SpaceIssuesLink space={space} /></p>}
      </SpaceHead>
      <Unpublished key={space.id} space={space} />
      <div className="pages-bar">
        <input className="input pages-filter" type="search" placeholder={tree ? `Filter ${tree.byId.size.toLocaleString()} page${tree.byId.size === 1 ? "" : "s"} by title` : "Filter pages by title"} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter pages by title" autoFocus />
        <div className="seg" role="group" aria-label="View">
          <button className={view === "tree" ? "on" : ""} aria-pressed={view === "tree"} onClick={() => setQuery("view", undefined)}>Tree</button>
          <button className={view === "kinds" ? "on" : ""} aria-pressed={view === "kinds"} onClick={() => setQuery("view", "kinds")}>By kind</button>
        </div>
      </div>
      {!tree ? <Spinner /> : view === "tree" ? <TreeView tree={tree} space={space} q={q} /> : <KindsView tree={tree} space={space} q={q} />}
      {tree && (
        <section className="pages-templates">
          <h2 className="section-h">Templates</h2>
          {tree.templates.length ? <ul className="plain-rows">{tree.templates.map((t) => <li key={t.id}><Link to={`/pages/${t.id}`}>{t.title}</Link></li>)}</ul>
            : <p className="muted small">No templates. A template is a page that new pages start from (a copy).</p>}
          <button className="link-btn small" onClick={() => open("wiki-template")}>New template</button>
        </section>
      )}
    </div>
  );
}

const count = (t: Tree, id: string): number => (t.kids.get(id) ?? []).reduce((n, c) => n + 1 + count(t, c.id), 0);
const Mark = ({ text, q }: { text: string; q: string }) => {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  return i < 0 ? <>{text}</> : <>{text.slice(0, i)}<mark>{text.slice(i, i + q.length)}</mark>{text.slice(i + q.length)}</>;
};
const day = (r: OutlineRow) => (r.date ? fmtDate(r.date.slice(0, 10)) : "");

function TreeView({ tree, space, q }: { tree: Tree; space: Space; q: string }) {
  const [level, setLevel] = useState(2);
  const [sort, setSort] = useState<Sort>("place");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const [sel, setSel] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const counts = useMemo(() => new Map([...tree.byId.keys()].map((id) => [id, count(tree, id)])), [tree]);
  const f = q.trim().toLowerCase();
  // The rows to draw: the tree to the chosen level (plus what was opened, minus what was closed), or
  // with a filter every match and the pages above it, or by last edited a flat list.
  const rows = useMemo(() => {
    const out: { r: OutlineRow; depth: number; flat?: boolean }[] = [];
    if (sort === "edited") {
      for (const r of [...tree.byId.values()].filter((r) => !f || r.title.toLowerCase().includes(f)).sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")).slice(0, 500)) out.push({ r, depth: 0, flat: true });
      return out;
    }
    let keep: Set<string> | null = null;
    if (f) {
      keep = new Set();
      for (const r of tree.byId.values()) if (r.title.toLowerCase().includes(f)) { keep.add(r.id); for (const a of ancestorsOf(tree, r.id)) keep.add(a.id); }
    }
    const walk = (pid: string, depth: number) => {
      for (const r of tree.kids.get(pid) ?? []) {
        if (keep && !keep.has(r.id)) continue;
        out.push({ r, depth });
        const isOpen = keep ? true : (open.has(r.id) || depth + 1 < level) && !closed.has(r.id);
        if (isOpen) walk(r.id, depth + 1);
      }
    };
    walk("", 0);
    return out;
  }, [tree, f, sort, level, open, closed]);
  useEffect(() => setSel(0), [f, sort, level]);
  const MAX = 800;
  const toggle = (id: string, to?: boolean) => {
    const isOpen = !closed.has(id) && (open.has(id) || rows.find((x) => x.r.id === id)!.depth + 1 < level);
    const want = to ?? !isOpen;
    setOpen((s) => { const n = new Set(s); if (want) n.add(id); else n.delete(id); return n; });
    setClosed((s) => { const n = new Set(s); if (want) n.delete(id); else n.add(id); return n; });
  };
  const onKey = (e: React.KeyboardEvent) => {
    const r = rows[sel];
    if (e.key === "ArrowDown") { e.preventDefault(); setSel((x) => Math.min(rows.length - 1, x + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSel((x) => Math.max(0, x - 1)); }
    else if (e.key === "ArrowRight" && r && !f && sort === "place") { e.preventDefault(); toggle(r.r.id, true); }
    else if (e.key === "ArrowLeft" && r && !f && sort === "place") { e.preventDefault(); toggle(r.r.id, false); }
    else if (e.key === "Enter" && r) { e.preventDefault(); navigate(rowHref(r.r, space)); }
  };
  useEffect(() => { list.current?.querySelector(".tree-row.sel")?.scrollIntoView({ block: "nearest" }); }, [sel]);
  return (
    <div className="pages-tree" onKeyDown={onKey}>
      <div className="pages-tools">
        <div className="seg" role="group" aria-label="Open to level">
          {[[1, "Level 1"], [2, "2"], [99, "All"]].map(([l, name]) => <button key={l} className={level === l && !open.size && !closed.size ? "on" : ""} onClick={() => { setLevel(l as number); setOpen(new Set()); setClosed(new Set()); }} disabled={Boolean(f) || sort === "edited"}>{name}</button>)}
        </div>
        <div className="seg" role="group" aria-label="Order">
          <button className={sort === "place" ? "on" : ""} aria-pressed={sort === "place"} onClick={() => setSort("place")}>Tree order</button>
          <button className={sort === "edited" ? "on" : ""} aria-pressed={sort === "edited"} onClick={() => setSort("edited")}>Last edited</button>
        </div>
        <span className="muted small">{f ? `${rows.filter((x) => x.r.title.toLowerCase().includes(f)).length.toLocaleString()} match` : ""}</span>
      </div>
      <ul className="tree-rows" ref={list} role="list" tabIndex={0} aria-label="Pages">
        {rows.slice(0, MAX).map((x, k) => {
          const n = counts.get(x.r.id) ?? 0;
          const isOpen = f ? true : !closed.has(x.r.id) && (open.has(x.r.id) || x.depth + 1 < level);
          return (
            <li key={x.r.id} className={`tree-row ${k === sel ? "sel" : ""}`} style={{ paddingLeft: 6 + x.depth * 18 }} onMouseDown={() => setSel(k)}>
              {!x.flat && (n ? <button className="tree-toggle" onClick={() => toggle(x.r.id)} aria-expanded={isOpen} aria-label={`${isOpen ? "Close" : "Open"} ${x.r.title}`} disabled={Boolean(f)}>
                <span className={`chev ${isOpen ? "open" : ""}`}><Icon name="right" size={12} /></span></button> : <span className="tree-toggle" aria-hidden />)}
              <Link to={rowHref(x.r, space)} className="tree-title ellipsis"><Mark text={x.r.title} q={f} />{x.flat && <span className="tree-path muted small"> · {ancestorsOf(tree, x.r.id).map((a) => a.title).join(" › ")}</span>}</Link>
              <span className="tree-count muted small">{n && !x.flat ? n.toLocaleString() : ""}</span>
              <span className="tree-date muted small">{day(x.r)}</span>
            </li>
          );
        })}
        {rows.length > MAX && <li className="tree-row muted small">{(rows.length - MAX).toLocaleString()} more; filter to narrow</li>}
        {!rows.length && <li className="tree-row muted">{f ? "No page title has that." : "No pages yet."}</li>}
      </ul>
    </div>
  );
}

// ---------- by kind ----------
const KINDS: { id: string; name: string; test: (r: OutlineRow) => boolean }[] = [
  { id: "minutes", name: "Minutes", test: (r) => r.labels?.some((l) => /meeting-notes|minutes/.test(l)) || /\bminutes\b/i.test(r.title) },
  { id: "agendas", name: "Agendas", test: (r) => r.labels?.some((l) => /agenda/.test(l)) || /\bagenda\b/i.test(r.title) },
  { id: "requests", name: "Requests and proposals", test: (r) => r.labels?.some((l) => /request|scope-statement|proposal|withdrawal|ballot/.test(l)) || /\b(publication request|withdrawal|proposal|scope statement)\b/i.test(r.title) },
  { id: "decisions", name: "Decisions", test: (r) => r.labels?.some((l) => /decision/.test(l)) || /\bdecisions?\b/i.test(r.title) },
];
/** A meeting's month, from its title ("… 2024-05-13", "CC 20240513") or its last edit. */
const monthOf = (r: OutlineRow): string | undefined => {
  const m = /(20\d\d)[-‐ ]?(0[1-9]|1[0-2])[-‐ ]?(\d\d)?/.exec(r.title);
  return m ? `${m[1]}-${m[2]}` : r.date?.slice(0, 7);
};

function KindsView({ tree, space, q }: { tree: Tree; space: Space; q: string }) {
  const f = q.trim().toLowerCase();
  const all = [...tree.byId.values()].filter((r) => !r.home && (!f || r.title.toLowerCase().includes(f)));
  const groups = KINDS.map((k) => ({ ...k, rows: all.filter((r) => k.test(r)) }));
  const taken = new Set(groups.flatMap((g) => g.rows.map((r) => r.id)));
  const rest = all.filter((r) => !taken.has(r.id));
  const [month, setMonth] = useState<{ series: string; month: string } | null>(null);
  // Minutes by series: the nearest page above with "minutes" in its title names the series.
  const minutes = groups[0].rows;
  const series = new Map<string, OutlineRow[]>();
  for (const r of minutes) {
    const above = [...ancestorsOf(tree, r.id)].reverse().find((a) => /minutes|meeting/i.test(a.title));
    const name = (above?.title ?? "Other").replace(/\s*(meeting\s+)?minutes.*$/i, "").trim() || above?.title || "Other";
    if (!series.has(name)) series.set(name, []);
    series.get(name)!.push(r);
  }
  const years = [...new Set(minutes.map(monthOf).filter(Boolean).map((m) => m!.slice(0, 4)))].sort().reverse().slice(0, 3);
  const list = (rows: OutlineRow[], max = 12) => (
    <ul className="tree-rows">
      {[...rows].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? "")).slice(0, max).map((r) => (
        <li key={r.id} className="tree-row"><Link to={rowHref(r, space)} className="tree-title ellipsis"><Mark text={r.title} q={f} /></Link><span className="tree-date muted small">{day(r)}</span></li>
      ))}
      {rows.length > max && <li className="tree-row muted small">{rows.length - max} more: filter, or use the tree</li>}
      {!rows.length && <li className="tree-row muted small">None</li>}
    </ul>
  );
  const picked = month ? (series.get(month.series) ?? []).filter((r) => monthOf(r) === month.month) : [];
  return (
    <div className="pages-kinds">
      <section>
        <h2 className="section-h">Minutes <span className="muted small">{minutes.length.toLocaleString()}</span></h2>
        {[...series].sort((a, b) => b[1].length - a[1].length).map(([name, rs]) => (
          <div key={name} className="kind-series">
            <div className="kind-series-name"><b>{name}</b> <span className="muted small">{rs.length}</span></div>
            {years.map((y) => (
              <div key={y} className="kind-year">
                <span className="muted small kind-y">{y}</span>
                <div className="kind-months" role="group" aria-label={`${name} ${y}`}>
                  {Array.from({ length: 12 }, (_, i) => {
                    const m = `${y}-${String(i + 1).padStart(2, "0")}`;
                    const n = rs.filter((r) => monthOf(r) === m).length;
                    const on = month?.series === name && month.month === m;
                    return <button key={m} className={`kind-month ${n ? "has" : ""} ${on ? "on" : ""}`} disabled={!n} title={`${m}: ${n}`} aria-pressed={on} onClick={() => setMonth(on ? null : { series: name, month: m })}>{n || ""}</button>;
                  })}
                </div>
              </div>
            ))}
            {month?.series === name && list(picked, 50)}
          </div>
        ))}
      </section>
      <section>
        {groups.slice(1).map((g) => <React.Fragment key={g.id}><h2 className="section-h">{g.name} <span className="muted small">{g.rows.length}</span></h2>{list(g.rows)}</React.Fragment>)}
        <h2 className="section-h">Everything else, last edited first <span className="muted small">{rest.length.toLocaleString()}</span></h2>
        {list(rest, 15)}
      </section>
    </div>
  );
}

/** Empty page identities are deliberately absent from the published tree. */
function Unpublished({ space }: { space: Space }) {
  const [pages, setPages] = useState<Page[]>([]);
  const me = useStore((s) => s.me);
  useEffect(() => {
    if (!me) return;
    let active = true;
    const kind = encodeURIComponent(CS_WIKI + "|");
    searchAll(`Composition?subject=Group/${space.id}&type=${kind}wiki-page,${kind}wiki-template&status=preliminary&_elements=id,title,type,status,extension&_count=200`, true).then(
      (cs) => { if (active) setPages(cs.map(compositionToPage).filter((p) => !p.draftOf)); },
      () => {},
    );
    return () => { active = false; };
  }, [space.id, me]);
  if (!me || !pages.length) return null;
  return <details className="wr-unpublished"><summary>Not published yet ({pages.length})</summary>
    {pages.map((p) => <div key={p.id}><Link to={editHref(p)}>{p.title}</Link> · {p.type === "wiki-template" ? "Template" : "Page"}</div>)}
  </details>;
}
