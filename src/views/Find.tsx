// Find (⌘K, /, Search in the top bar): one box over the place you are in. In a space, a removable
// "in <space>" chip keeps it there: page titles match at once from the space's outline (each with
// where it sits), then page text and issues from the server's full-text search as they arrive; an
// issue key goes straight to that issue. Without the chip it searches the whole site: issues, pages,
// comments, forms, people and spaces. "All matching issues" opens the issue list with the same scope.
import React, { useEffect, useMemo, useState } from "react";
import { fhir } from "../fhir";
import { taskToIssue, type Issue } from "../model";
import { navigate } from "../router";
import { useStore } from "../store";
import { Icon, Modal } from "../ui";
import { HIT_KINDS, HitRow, Marked, issueHit, useSiteSearch, type Hit } from "./SiteSearch";
import { ancestorsOf, rowHref, useTree } from "../wiki/outline";
import { spaceHome } from "./common";
import { searchUrl } from "./IssueList";
import { CREATE_KINDS } from "./CreateMenu";

interface Item { id: string; group: string; node: React.ReactNode; run: () => void }

export function Find({ spaceKey, onClose, onCreate }: { spaceKey?: string; onClose: () => void; onCreate: () => void }) {
  const space = useStore((s) => s.spaces.find((x) => x.key === spaceKey));
  const [scoped, setScoped] = useState(Boolean(space));
  const sp = scoped ? space : undefined;
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const tree = useTree(sp?.id);
  const spaces = useStore((s) => s.spaces);
  const t = q.trim();
  const key = t.toUpperCase();
  const isKey = /^[A-Z][A-Z0-9]*-\d+$/.test(key);
  const [byKey, setByKey] = useState<Issue | null>(null);
  useEffect(() => {
    setByKey(null);
    if (!isKey) return;
    let live = true;
    fhir("GET", `Task?identifier=${encodeURIComponent(key)}&_elements=identifier,extension,status,statusReason,businessStatus,code,description,owner`, undefined, {}, true)
      .then((b) => { const r = b.entry?.[0]?.resource; if (live && r) setByKey(taskToIssue(r)); }, () => {});
    return () => { live = false; };
  }, [key, isKey]);
  // Server hits: in a space, issues and page text there; otherwise every kind, site-wide.
  const hits = useSiteSearch(isKey ? "" : t, sp ? 8 : 5, HIT_KINDS, sp?.id);
  const items: Item[] = useMemo(() => {
    const out: Item[] = [];
    const ql = t.toLowerCase();
    if (byKey) out.push({ id: `k-${byKey.id}`, group: "Issue", node: <HitRow hit={issueHit(byKey, t)} q={t} />, run: () => navigate(`/browse/${byKey.key}`) });
    // Page titles from the outline: at once, no request.
    const titled = new Set<string>();
    if (sp && tree && ql.length >= 1) {
      const rows = [...tree.byId.values()].filter((r) => r.title.toLowerCase().includes(ql)).sort((a, b) => Number(!a.title.toLowerCase().startsWith(ql)) - Number(!b.title.toLowerCase().startsWith(ql)) || (b.date ?? "").localeCompare(a.date ?? "")).slice(0, 8);
      for (const r of rows) {
        titled.add(`p-${r.id}`);
        out.push({ id: `p-${r.id}`, group: "Pages", run: () => navigate(rowHref(r, sp)),
          node: <div className="hit"><div className="hit-line"><span className="ellipsis hit-title"><Marked text={r.title} q={t} /></span></div><div className="hit-snippet muted small ellipsis">{ancestorsOf(tree, r.id).map((a) => a.title).join(" › ") || sp.name}</div></div> });
      }
    }
    for (const h of (hits ?? []).filter((h: Hit) => !titled.has(h.id) && !(byKey && h.id === `t-${byKey.id}`))) {
      out.push({ id: h.id, group: h.kind === "Pages" && sp ? "Page text" : h.kind, node: <HitRow hit={h} q={t} />, run: () => navigate(h.href) });
    }
    if (!sp && ql) for (const x of spaces.filter((x) => x.name.toLowerCase().includes(ql) || x.key.toLowerCase() === ql).slice(0, 5)) {
      out.push({ id: `s-${x.id}`, group: "Spaces", run: () => navigate(spaceHome(x.key)), node: <div className="hit-line"><span className="proj-avatar sm" style={{ background: x.color }}>{x.key.slice(0, 2)}</span> <Marked text={x.name} q={t} /></div> });
    }
    const order = ["Issue", "Pages", "Issues", "Page text", "Comments", "Forms", "People", "Spaces"];
    out.sort((a, b) => order.indexOf(a.group) - order.indexOf(b.group));
    if (t.length >= 2) out.push({ id: "all-issues", group: "More", run: () => navigate(searchUrl(`${sp ? `space = ${sp.key} AND ` : ""}text ~ "${t.replace(/"/g, "")}" ORDER BY updated DESC`)), node: <span><Icon name="search" /> All issues matching “{t}”{sp ? ` in ${sp.name}` : ""}</span> });
    if (!t) out.push(...CREATE_KINDS.slice(0, 1).map((k) => ({ id: `new-${k.id}`, group: "Actions", run: onCreate, node: <span><Icon name="plus" /> {k.label}</span> })));
    return out;
  }, [t, tree, hits, byKey, sp, spaces]);
  useEffect(() => setHi(0), [t, scoped]);
  const run = (i: Item) => { onClose(); i.run(); };
  let last = "";
  return (
    <Modal onClose={onClose} label="Find" width={680} className="palette find">
      <div className="palette-input"><Icon name="search" />
        {sp && <span className="scope-chip">in {sp.name}<button aria-label={`Search everywhere, not only in ${sp.name}`} title="Search everywhere" onClick={() => setScoped(false)}><Icon name="close" size={12} /></button></span>}
        <input autoFocus placeholder={sp ? "Pages and issues here: titles, words, or an issue key" : "Search issues, pages, comments, forms, people…"} aria-label="Find" value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setHi((h) => Math.min(items.length - 1, h + 1)); }
            if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
            if (e.key === "Enter" && items[hi]) run(items[hi]);
            if (e.key === "Backspace" && !q && sp) setScoped(false);
          }} />
        {!sp && space && <button className="link-btn small nowrap" onClick={() => setScoped(true)}>Only in {space.name}</button>}
      </div>
      <div className="palette-list" role="listbox">
        {items.map((it, ix) => {
          const head = it.group !== last ? <div className="palette-group" key={"g" + it.group}>{it.group}</div> : null;
          last = it.group;
          return (
            <React.Fragment key={it.id}>
              {head}
              <div role="option" aria-selected={ix === hi} className={`palette-item hit-item ${ix === hi ? "hi" : ""}`} onMouseEnter={() => setHi(ix)} onClick={() => run(it)}>{it.node}</div>
            </React.Fragment>
          );
        })}
        {t.length >= 2 && hits !== null && !items.some((i) => i.group !== "More") && <div className="pad muted small">Nothing matches “{t}”{sp ? ` in ${sp.name}` : ""}.</div>}
      </div>
      <div className="palette-foot muted small">{hits === null ? "Searching…" : "↑↓ to move · ↵ to open"}{sp && " · Backspace removes the space"}</div>
    </Modal>
  );
}
