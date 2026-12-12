// A wiki page's body with its building blocks (docs/page-blocks.md): prose, live lists,
// transclusions, callouts, [[links]] and action item checkboxes; the page's properties as header
// rows; the outline. Every list and transclusion on a page is resolved together (src/blocks/render.ts),
// so a page costs a fixed few searches, and lists refetch when what they show changes (one
// site-activity Subscription for the tab, filtered by kind).
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fhir } from "../fhir";
import { Link, navigate } from "../router";
import { attempt, getState, requireAccount, useStore } from "../store";
import { Avatar, Markdown, Spinner, fmtDate } from "../ui";
import { headingId } from "../markdown";
import { useShowFhir } from "../settings";
import { onNotice, watchKind } from "../live/client";
import { EXT } from "../model";
import { splitBlocks, pageLinksStored, storedTarget, countKindsOf, MAX_EMBEDS, type Embed, type EmbedKind } from "./model";
import { renderBlocks, type Rendered, type Transcluded } from "./render";
import { resultCsv, type Cell, type IO, type ResolveCtx, type Result } from "./resolve";
import { propsOf, readProps, type PropValue } from "./properties";
import { actionsOf, checklistItems } from "./checklist";
import { personLookup } from "./resolve";
import { stripComments } from "../sourceLines";

// ---------- context and IO ----------
const io: IO = { get: (path: string) => fhir("GET", path) };
export function useResolveCtx(page?: { id: string; space?: string; raw?: any }): ResolveCtx {
  const spaces = useStore((s) => s.spaces);
  const trackers = useStore((s) => s.trackers);
  const users = useStore((s) => s.users);
  const me = useStore((s) => s.me);
  return useMemo(() => ({
    page: page ? { id: page.id, space: page.space, links: pageLinksStored(page.raw, EXT.link) } : undefined,
    spaces: spaces.map((s) => ({ id: s.id, key: s.key, name: s.name, raw: s.raw })),
    trackers,
    users: [...users.values()].map((u) => ({ id: u.id, name: u.name, login: u.login })),
    me,
  }), [spaces, trackers, users, me, page?.id, page?.space, page?.raw]);
}

/** What a list kind's rows are stored as, for the live-update filter (src/live/topics.ts kinds). */
const TOPIC_KIND: Record<EmbedKind, string> = { issues: "issue", pages: "page", actions: "page", responses: "response", forms: "form", people: "account" };

/** Resolve a page's blocks, and again (debounced) when something they show changes. */
function useBlocks(md: string, raw: any, ctx: ResolveCtx, reader: IO = io) {
  const [out, setOut] = useState<Rendered>();
  const [tick, setTick] = useState(0);
  const has = useMemo(() => splitBlocks(md).some((b) => b.type !== "md"), [md]);
  const kinds = useMemo(() => [...new Set(splitBlocks(md).flatMap((b) => (b.type === "embed" ? [b.embed.kind, ...countKindsOf(b.embed)].map((k) => TOPIC_KIND[k]) : b.type === "transclude" ? ["page"] : [])))], [md]);
  useEffect(() => {
    if (!has) { setOut(undefined); return; }
    let on = true;
    const t = setTimeout(() => renderBlocks(md, raw, ctx, reader).then((r) => on && setOut(r)), out ? 400 : 0); // typing in the editor: wait for a pause
    return () => { on = false; clearTimeout(t); };
  }, [md, raw, ctx, tick, has]);
  useEffect(() => {
    const offs = kinds.map(watchKind);
    let timer: ReturnType<typeof setTimeout> | undefined;
    offs.push(onNotice((n) => {
      if (n.slot !== "kind" && n.slot !== "gap") return;
      // Drafts change while people type; lists and transclusions show published pages only.
      if (n.slot === "kind" && n.focus.every((f) => /^Composition\/[^/]+-draft\//.test(f))) return;
      clearTimeout(timer);
      timer = setTimeout(() => setTick((x) => x + 1), 500);
    }));
    return () => { clearTimeout(timer); offs.forEach((f) => f()); };
  }, [kinds.join(",")]);
  return out;
}

// ---------- the body ----------
export function PageBody({ markdown, page, space, className = "wiki-prose", interactive = true, sample, sourceLines }: {
  markdown: string; page?: { id: string; space?: string; raw?: any; draftOf?: string }; space?: string; className?: string;
  /** Reader view: action item boxes tick the page (POST $tick). The editor preview leaves them alone. */
  interactive?: boolean;
  /** The help page: fixed sample data instead of the server. */
  sample?: { io: IO; ctx: ResolveCtx };
  /** The editor preview: top-level blocks carry data-source-line, for scrolling with the source (src/wiki/scrollSync.ts). */
  sourceLines?: boolean;
}) {
  const live = useResolveCtx(page && { id: page.draftOf ?? page.id, space: page.space, raw: page.raw });
  const ctx = sample?.ctx ?? live;
  const out = useBlocks(markdown, page?.raw, ctx, sample?.io);
  const blocks = useMemo(() => splitBlocks(markdown), [markdown]);
  // Each prose block's first line in the page's Markdown (splitBlocks gives its character offset).
  const lineAt = useMemo(() => {
    if (!sourceLines) return undefined;
    const md = markdown.replace(/\r\n?/g, "\n");
    let line = 0, at = 0;
    return blocks.map((b) => {
      if (b.type !== "md") return 0;
      for (let i = md.indexOf("\n", at); i >= 0 && i < b.from; i = md.indexOf("\n", i + 1)) line++;
      at = Math.max(at, b.from);
      return line;
    });
  }, [blocks, markdown, sourceLines]);
  const known = useKnownTitles(sample ? undefined : page?.space);
  const stored = useMemo(() => pageLinksStored(page?.raw, EXT.link), [page?.raw]);
  const pageRef = useCallback((ref: string) => {
    const s = storedTarget(stored, "links to", ref) ?? storedTarget(stored, "transcludes", ref);
    if (s?.startsWith("Composition/")) return s.slice(12);
    return known.get(ref.split("#")[0].trim().toLowerCase());
  }, [stored, known]);
  let e = 0, t = 0;
  return (
    <div className={`page-body ${className}`}>
      {blocks.map((b, k) => {
        if (b.type === "md") return <Prose key={k} line={lineAt?.[k]} text={b.text} space={space} pageRef={pageRef} raw={page?.raw} pageId={page?.draftOf ?? page?.id} interactive={interactive && !page?.draftOf} />;
        if (b.type === "embed") { const i = e++; return i >= MAX_EMBEDS ? <p key={k} className="muted small">More than {MAX_EMBEDS} lists on one page: this one is not shown.</p> : <EmbedList key={k} embed={b.embed} result={out?.embeds[i]?.result} line={sourceLines ? b.embed.line : undefined} />; }
        const i = t++;
        return <TranscludedBlock key={k} t={out?.transclusions[i]} refText={b.t.ref} space={space} line={sourceLines ? b.t.line : undefined} />;
      })}
    </div>
  );
}

/** One request per space for every block on the page (each prose block asks), shared for a few seconds. */
const titleLoads = new Map<string, { at: number; p: Promise<Map<string, string>> }>();
function loadTitles(spaceId: string): Promise<Map<string, string>> {
  const c = titleLoads.get(spaceId);
  if (c && Date.now() - c.at < 5_000) return c.p;
  const p = fhir("GET", `Composition?subject=Group/${spaceId}&status=final,amended&_elements=id,title&_count=500`, undefined, {}, true)
    .then((b: any) => new Map<string, string>((b.entry || []).map((x: any) => [String(x.resource.title ?? "").toLowerCase(), x.resource.id])));
  titleLoads.set(spaceId, { at: Date.now(), p });
  p.catch(() => titleLoads.delete(spaceId));
  return p;
}

/** Titles of the pages in a space (for [[links]] the proxy has not stored yet, as in the editor preview). */
function useKnownTitles(spaceId?: string) {
  const [map, setMap] = useState(new Map<string, string>());
  useEffect(() => {
    if (!spaceId) return;
    let on = true;
    loadTitles(spaceId).then((m) => on && setMap(m), () => {});
    return () => { on = false; };
  }, [spaceId]);
  return map;
}

/** A run of prose. In the reader view, each action item's box ticks the page (one line edit, POST $tick). */
/** `line`: the block's first line in the page's Markdown (the editor preview tags blocks with their lines). */
function Prose({ text, line, space, pageRef, raw, pageId, interactive }: { text: string; line?: number; space?: string; pageRef: (r: string) => string | undefined; raw?: any; pageId?: string; interactive: boolean }) {
  const shown = useMemo(() => stripComments(text), [text]);
  const sourceLine = useMemo(() => (line === undefined ? undefined : (l: number) => line + shown.lineOf(l)), [line, shown]);
  const onRendered = useCallback((root: HTMLElement) => {
    const boxes = [...root.querySelectorAll<HTMLInputElement>("li > input[type=checkbox]")];
    const users = [...getState().users.values()].map((u) => ({ id: u.id, name: u.name, login: u.login }));
    const items = checklistItems(text, personLookup(users));
    const stored = actionsOf(raw);
    boxes.forEach((box, i) => {
      const item = items[i];
      const it = item?.owner ? stored.find((s) => s.text.replace(/\s+/g, " ").trim().toLowerCase() === item.text.replace(/\s+/g, " ").trim().toLowerCase()) : undefined;
      box.closest("li")?.classList.add("task-item");
      if (!it || !interactive || !pageId) { box.disabled = true; return; }
      box.disabled = false;
      box.title = it.done ? "Done: untick to reopen" : "Tick when done";
      box.setAttribute("aria-label", `${it.done ? "Done" : "Open"}: ${item.text}`);
      box.onclick = async (ev) => {
        ev.preventDefault();
        if (!(await requireAccount())) return;
        box.disabled = true;
        const res = await attempt("Could not tick the item", () => fhir("POST", `Composition/${pageId}/$tick`, { resourceType: "Parameters", parameter: [{ name: "item", valueString: it.id }, { name: "done", valueBoolean: !it.done }] }));
        box.disabled = false;
        if (res) box.checked = !it.done; // the page reloads from its change event
      };
    });
  }, [text, raw, pageId, interactive]);
  return <Markdown text={shown.text} space={space} pageRef={pageRef} onRendered={onRendered} sourceLine={sourceLine} />;
}

// ---------- transclusion ----------
function TranscludedBlock({ t, refText, space, line }: { t?: Transcluded; refText: string; space?: string; line?: number }) {
  if (!t) return <div className="md-transclude" aria-busy="true" data-source-line={line}><p className="muted small">From {refText.split("#")[0]}…</p></div>;
  if (t.missing) return <p className="md-missing" data-source-line={line}>Missing: {refText} <span className="muted">({t.missing})</span></p>;
  return (
    <div className="md-transclude" data-source-line={line}>
      <p className="md-transclude-from">From {t.href ? <Link to={t.href}>{t.title}</Link> : t.title}{refText.includes("#") ? ` › ${refText.split("#").slice(1).join("#").trim()}` : ""}</p>
      <Markdown text={(t.markdown ?? "").replace(/<!--[\s\S]*?-->/g, "")} space={space} />
    </div>
  );
}

// ---------- live lists ----------
const NOUN: Record<EmbedKind, [string, string]> = { issues: ["issue", "issues"], pages: ["page", "pages"], actions: ["action item", "action items"], responses: ["response", "responses"], forms: ["form", "forms"], people: ["person", "people"] };

function CellView({ c }: { c?: Cell }) {
  if (!c || c.text === "—") return <span className="muted">—</span>;
  // In a list a problem is a mark with its reason on hover (the page's own header shows it in full).
  const warn = c.problem ? <span className={c.warning ? "prop-warn" : "prop-bad"} title={c.problem} aria-label={c.problem}> ⚠</span> : null;
  const link = (body: React.ReactNode) => (c.href ? (c.href.startsWith("/") ? <Link to={c.href}>{body}</Link> : <a href={c.href}>{body}</a>) : body);
  switch (c.kind) {
    case "people": { const names = c.text.split(", "); return <span>{(c.people ?? []).map((id, i) => getState().users.get(id)?.name ?? names[i] ?? id).join(", ")}{warn}</span>; }
    case "date": return <span className="nowrap">{c.date ? fmtDate(c.date.slice(0, 10)) : c.text}{warn}</span>;
    case "datetime": return <span className="nowrap">{fmtWhen(c.date ?? c.text, c.text)}{warn}</span>;
    case "status": return <><span className={`lozenge ${c.done ? "lozenge-done" : "lozenge-new"}`}>{c.text}</span>{warn}</>;
    case "done": return <span>{c.done ? "✓ Done" : "Open"}</span>;
    case "count": return <span className="num">{c.text}</span>;
    case "key": return <Link to={c.href!} className={`nowrap ${c.done ? "issue-ref is-done" : "issue-ref"}`}>{c.text}</Link>;
    case "title": return <span className={c.done ? "embed-done" : undefined}>{link(c.text)}{warn}</span>;
    default: return <>{link(c.text)}{warn}</>;
  }
}
/**
 * A date as people read it ("Jan 5, 2027"), with the time as written when the value has one
 * ("Jan 5, 2027, 11:00 ET": the zone it was given in, not the reader's).
 */
function fmtWhen(iso: string, written?: string) {
  if (iso.length <= 10) return fmtDate(iso);
  const time = written && /\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)?\s*(?:[A-Z]{1,5}|[+-]\d{2}:?\d{2})?\s*$/i.exec(written.replace(/^\S+\s*|^[A-Za-z]{3}[a-z]*\.? \d{1,2},? \d{4},?\s*(?:at\s*)?/, ""))?.[0];
  return `${fmtDate(iso.slice(0, 10))}${time ? `, ${time.trim()}` : ""}`;
}

export function EmbedList({ embed, result, look, line }: { embed: Embed; result?: Result; look?: "table" | "rows"; line?: number }) {
  const showFhir = useShowFhir();
  const [sort, setSort] = useState<{ col: string; dir: 1 | -1 } | null>(null);
  const [filter, setFilter] = useState("");
  const host = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width < 560));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const rows = useMemo(() => {
    if (!result) return [];
    const q = filter.trim().toLowerCase();
    let xs = q ? result.rows.filter((r) => result.columns.some((c) => (r.cells[c.id]?.text ?? "").toLowerCase().includes(q))) : result.rows;
    if (sort) xs = [...xs].sort((a, b) => { const x = a.cells[sort.col]?.sort ?? "", y = b.cells[sort.col]?.sort ?? ""; return x === y ? 0 : x === "" ? 1 : y === "" ? -1 : (x < y ? -1 : 1) * sort.dir; });
    return xs;
  }, [result, sort, filter]);
  const [one, many] = NOUN[embed.kind];
  const csv = () => {
    if (!result) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([resultCsv({ ...result, rows })], { type: "text/csv" }));
    a.download = `${many.replace(/ /g, "-")}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const asRows = look === "rows" || (look !== "table" && narrow);
  return (
    <section className="embed" ref={host} aria-label={`List of ${many}`} data-source-line={line}>
      <div className="embed-head">
        <span className="embed-count">{!result ? `Loading ${many}…` : result.error ? `${many[0].toUpperCase()}${many.slice(1)}` : `${filter ? `${rows.length} of ` : ""}${result.total} ${result.total === 1 ? one : many}${result.truncated ? ` (first ${result.rows.length} shown; narrow the query)` : ""}`}</span>
        {result && !result.error && result.rows.length > 12 && <input className="input embed-filter" type="search" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label={`Filter the ${many}`} />}
        <span className="grow" />
        {result && !result.error && result.rows.length > 0 && <button className="link-btn small" onClick={csv}>CSV</button>}
        {showFhir && result?.searches[0] && <Link className="embed-fhir mono small" to={`/fhir?q=${encodeURIComponent(result.searches[result.searches.length - 1])}`} title={result.searches.join("\n")}>{result.searches[result.searches.length - 1]}</Link>}
      </div>
      {!result ? <div className="embed-loading"><Spinner /></div>
        : result.error ? <p className="embed-error">⚠ {result.error}</p>
        : <>
          {result.notes.map((n, i) => <p key={i} className="embed-error small">⚠ {n}</p>)}
          {!rows.length ? <p className="muted small embed-empty">No {many} match.</p>
            : asRows ? (
              <ul className="embed-rows">
                {rows.map((r) => (
                  <li key={r.id} className={r.done ? "embed-done-row" : undefined}>
                    <div className="embed-row-title"><CellView c={r.cells[result.columns[0]?.id]} /></div>
                    {result.columns.length > 1 && <div className="embed-row-meta">{result.columns.slice(1).filter((c) => r.cells[c.id] && r.cells[c.id].text !== "—").map((c, i) => <span key={c.id} className={r.cells[c.id].kind === "count" ? "embed-meta-item embed-meta-count" : "embed-meta-item"}>{i > 0 && <span aria-hidden> · </span>}<span className={r.cells[c.id].kind === "count" ? undefined : "sr-only"}>{c.label}: </span><CellView c={r.cells[c.id]} /></span>)}</div>}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="table-scroll"><table className="issue-table embed-table">
                <thead><tr>{result.columns.map((c) => {
                  const dir = sort?.col === c.id ? sort.dir : 0;
                  return <th key={c.id} className={c.count ? "sortable num" : "sortable"} aria-sort={dir === 1 ? "ascending" : dir === -1 ? "descending" : undefined}>
                    <button className="th-sort" onClick={() => setSort(dir === 1 ? { col: c.id, dir: -1 } : dir === -1 ? null : { col: c.id, dir: 1 })}>{c.label}{dir !== 0 && <span className="sort-arrow">{dir === 1 ? "▲" : "▼"}</span>}</button>
                  </th>;
                })}</tr></thead>
                <tbody>{rows.map((r) => (
                  <tr key={r.id} className={r.done ? "embed-done-row" : undefined} onClick={(ev) => { if (!(ev.target as HTMLElement).closest("a,button,input") && r.href.startsWith("/")) navigate(r.href); }}>
                    {result.columns.map((c) => <td key={c.id} className={c.count ? "num" : undefined}><CellView c={r.cells[c.id]} /></td>)}
                  </tr>
                ))}</tbody>
              </table></div>
            )}
        </>}
    </section>
  );
}

// ---------- properties ----------
/** A page's properties: as the proxy stamped them, else (not stamped yet) read from the section as text. */
export function pagePropsOf(raw: any, propertiesMd?: string): PropValue[] {
  const stamped = propsOf(raw);
  if (stamped.length) return stamped;
  const users = [...getState().users.values()].map((u) => ({ id: u.id, name: u.name, login: u.login }));
  return readProps(propertiesMd, undefined, { person: personLookup(users) }).values;
}

function PropValueView({ v, space }: { v: PropValue; space?: string }) {
  const warn = v.problem ? <span className={v.warning ? "prop-warn" : "prop-bad"}> ⚠ {v.problem}</span> : null;
  if (!v.ok) return <><Markdown text={v.text} space={space} className="inline-md" />{warn}</>;
  switch (v.type) {
    case "people": return <span className="embed-people">{(v.people ?? []).map((id, i) => <span key={id} className="nowrap">{i > 0 && ", "}<Avatar id={id} size={18} /> {getState().users.get(id)?.name ?? id}</span>)}{warn}</span>;
    case "date": case "date-time": return <span>{v.date ? fmtWhen(v.date, v.text) : v.text}{warn}</span>;
    case "status": return <><span className="lozenge lozenge-new">{v.choice ?? v.text}</span>{warn}</>;
    case "link": return <a href={v.link!.url} target={v.link!.url.startsWith("/") ? undefined : "_blank"} rel="noreferrer">{v.link!.label ?? v.link!.url}</a>;
    default: return <><Markdown text={v.choice ?? v.text} space={space} className="inline-md" />{warn}</>;
  }
}

/** The page's properties as labelled header rows (dt/dd pairs, to sit inside a `dl`). */
export function PropertyRows({ values, space }: { values: PropValue[]; space?: string }) {
  return <>{values.filter((v) => v.text).map((v) => <React.Fragment key={v.key}><dt>{v.label}</dt><dd><PropValueView v={v} space={space} /></dd></React.Fragment>)}</>;
}

// ---------- outline ----------
/** The page's `##` headings, for pages with three or more (the outline in the right margin). */
export function outlineOf(markdown: string): { id: string; title: string }[] {
  const out: { id: string; title: string }[] = [];
  let fence = false;
  for (const line of markdown.split("\n")) {
    if (/^\s{0,3}(`{3,}|~{3,})/.test(line)) fence = !fence;
    const m = !fence && /^\s{0,3}##(?!#)\s+(.*?)\s*#*\s*$/.exec(line);
    if (m) { const title = m[1].replace(/[*_`]/g, ""); out.push({ id: headingId(title), title }); }
  }
  return out;
}
export function Outline({ markdown }: { markdown: string }) {
  const items = outlineOf(markdown);
  if (items.length < 3) return null;
  return (
    <nav className="wiki-outline" aria-label="On this page">
      <p className="wiki-outline-h">On this page</p>
      <ul>{items.map((x) => <li key={x.id}><a href={`#${x.id}`} onClick={(e) => { e.preventDefault(); document.getElementById(x.id)?.scrollIntoView({ block: "start" }); history.replaceState(null, "", `#${x.id}`); }}>{x.title}</a></li>)}</ul>
    </nav>
  );
}
