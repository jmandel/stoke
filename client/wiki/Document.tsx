import { contactQuery } from "../filterParams";
import { replaceFilters } from "../useListFilters";
import { listOffset } from "./readerFilters";
import {issueKeyPattern} from "../../src/wiki/issueMentions";
import {AnalyticsReport} from "../Analytics";
import {pageUrl} from "../../src/wiki/urls";
import {isLegacyWiki} from "../../src/port/legacyWiki";
import { PageForm } from "./PageForm";
import { parsePageFormBlock } from "../../src/wiki/pageForm";
import {QuarterSummary} from "../forms/Week";
import {fencedBlocks} from "../../src/wiki/fences";
import {parseQuarterBlock} from "../../src/wiki/quarters";
import { PollArchive, PollText, ArchiveNotice } from "./PollArchive";
import { motions } from "../../src/wiki/motion";
import { PublishedMotions, MotionRead } from "./Motion";
import { attendanceBlocks } from "../../src/wiki/attendance";
import { AttendanceRead } from "./Attendance";
import { namedPath } from "../../src/views";
import { linkTables } from "./tableLinks";
import { createPortal } from "react-dom";
import { fragment, readingCopy, proseChunks } from "./prose";
import { issueNavigator } from "./agenda";
import { useTree } from "../tree";
import React, { useRef, useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Code2, Radio } from "lucide-react";
import { actionsOf, actionItems, type StoredItem } from "../../src/blocks/checklist";
import { personLookup } from "../../src/blocks/resolve";
import { EXT } from "../../src/model";
import { resolveEmbed, type Result } from "../../src/blocks/resolve";
import {
  parseEmbedBody,
  MAX_EMBEDS,
  MAX_TRANSCLUSIONS,
  pageLinksStored,
  sectionText,
  splitAsides,
  splitBlocks,
  splitRef,
  storedTarget,
  type Embed,
  type Transclusion,
} from "../../src/blocks/model";
import { compositionToPage, type Page } from "../../src/wiki/model";
import { Link, identify, notify, useWorkspace } from "../workspace";
import { read, write, nativeIssueFilter } from "../api";
import { Markdown } from "../Markdown";

function useLinks(page: Page) {
  return useMemo(() => pageLinksStored(page.raw, EXT.link), [page.raw]);
}

// Each published list owns its condition, sort and page. Preview controls
// and contact searches stay out of history. Only Apply commits a query.
function useTableFilters(issues: boolean, slot?: string) {
  const href = useWorkspace((s) => slot ? s.href : "");
  const params = new URL(href, location.origin).searchParams;
  const [local, setLocal] = useState({ condition: "", sort: "", page: "" });
  const extra = issues ? (slot && params.get(slot)) ?? local.condition : "";
  const sort = (slot && params.get(slot + "Sort")) ?? local.sort;
  const page = (slot && params.get(slot + "Page")) ?? local.page;
  function apply(condition: string) {
    const hidden = !slot || contactQuery(condition);
    setLocal({ condition: hidden ? condition : "", sort: "", page: "" });
    if (slot) replaceFilters({ [slot]: hidden ? "" : condition, [slot + "Sort"]: "", [slot + "Page"]: "" });
  }
  function order(col: string) {
    const next = sort === col ? "-" + col : col;
    if (slot) replaceFilters({ [slot + "Sort"]: next, [slot + "Page"]: "" });
    else setLocal({ ...local, sort: next, page: "" });
  }
  function jump(n: number) {
    const value = n > 1 ? String(n) : "";
    if (slot) replaceFilters({ [slot + "Page"]: value });
    else setLocal({ ...local, page: value });
  }
  return { extra, sort: Number(sort), page, apply, order, jump };
}

/** Resolve as this viewer. The stored links keep renamed pages connected. */
export function LiveTable({ embed, page, interactive = false, slot }: {
  embed: Embed;
  page: Page;
  interactive?: boolean;
  slot?: string;
}) {
  const [data, setData] = useState<Result>();
  const [failure, fail] = useState("");
  const { extra, sort, page: current, apply: refine, order, jump } = useTableFilters(embed.kind === "issues", slot);
  const [query, inspect] = useState(false);
  const revision = useWorkspace((s) => s.revision);
  const me = useWorkspace((s) => s.me);
  const links = useLinks(page);
  const key = useWorkspace((s) => s.spaces.find((x) => x.id === page.space)?.key);
  const [filtering, showFilter] = useState(false);
  const [pending, enter] = useState<string>();
  // An address can supply a condition, never a new follow, show or limit directive.
  const invalid = !!extra && (/[\r\n]/.test(extra) || parseEmbedBody(extra).query !== extra);
  const body = extra ? embed.body + "\n" + extra : embed.body;
  const canTick = interactive && embed.kind === "actions";
  const followed = data?.followed;
  const columns = data?.columns.map((c) => c.id);
  const browse = embed.kind !== "issues" || invalid || contactQuery(extra) ? undefined
    : embed.follow === undefined ? issueNavigator(body, key, columns)
    : !followed ? undefined
    : extra || embed.query || embed.order || embed.show ? issueNavigator(followed.query, key, columns)
    : namedPath(followed.id);
  const apply = () => {
    refine((pending ?? extra).trim());
    enter(undefined);
  };
  const clear = () => {
    refine("");
    enter(undefined);
    showFilter(false);
  };
  const size = Math.min(100, embed.limit || 10);
  useEffect(() => {
    const { spaces, trackers, users } = useWorkspace.getState();
    const c = new AbortController();
    const ctx = { nativeFilter: nativeIssueFilter, spaces, trackers, users: [...users.values()], me, page: { id: page.id, space: page.space, links } };
    setData(undefined);
    fail("");
    if (invalid) {
      fail("Enter a single issue condition.");
      return;
    }
    resolveEmbed(extra ? { ...embed, body, ...parseEmbedBody(body) } : embed, ctx, {
      get: (path) => read(path, c.signal),
    }).then(
      (r) => {
        if (!c.signal.aborted) setData(r);
      },
      (e) => {
        if (!c.signal.aborted) fail(e.message);
      },
    );
    return () => c.abort();
  }, [page.id, page.space, links, me, revision, embed.kind, body, invalid]);
  const rows = [...(data?.rows ?? [])];
  const offset = listOffset(current, size, rows.length);
  const sorted = columns?.[Math.abs(sort) - 1];
  if (sorted)
    rows.sort((a, b) => {
      const x = a.cells[sorted]?.sort ?? "",
        y = b.cells[sorted]?.sort ?? "";
      return Math.sign(sort) * (x < y ? -1 : x > y ? 1 : 0);
    });
  return (
    <section className="folio-list">
      <header>
        <div className="folio-list-title">
          <Radio />
          {followed ? <Link to={namedPath(followed.id)}>Following {followed.title}</Link>
            : embed.follow !== undefined ? "Saved view" : embed.kind === "issues" ? "Live issues · Page query" : "Live " + embed.kind}
        </div>
        {data && !data.error && (
          <span>
            {data.approximate && "≥"}
            {data.total.toLocaleString()}
            {!data.approximate && data.truncated && data.total === rows.length ? "+" : ""}
          </span>
        )}
        <div className="folio-list-actions">
          {browse && (
            <Link to={browse} target="_blank" rel="noopener" title="Open in a new tab">
              Open all
            </Link>
          )}
          {embed.kind === "issues" && (
            <button type="button" onClick={() => showFilter(!filtering)} aria-expanded={filtering}>
              {extra ? "Filtered" : "Filter"}
            </button>
          )}
          <button type="button" onClick={() => inspect(!query)} aria-expanded={query}>
            <Code2 />
            Query
          </button>
        </div>
      </header>
      {filtering && (
        <div className="folio-filter">
          <input
            className="input mono"
            aria-label="Additional issue condition"
            placeholder="e.g. priority = High"
            value={pending ?? extra}
            onChange={(e) => enter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                apply();
              }
            }}
          />
          <button type="button" onClick={apply}>
            Apply
          </button>
          <button type="button" onClick={clear}>
            Clear
          </button>
        </div>
      )}
      {extra && !filtering && (
        <small>
          Filtering by {extra}{" "}
          <button type="button" onClick={clear}>
            Clear
          </button>
        </small>
      )}
      {(query || data?.error) && <pre>{body || "All"}{followed && "\n\nEffective query · view revision " + followed.version + "\n" + followed.query}</pre>}
      {failure || data?.error ? (
        <p role="alert">{failure || data?.error}</p>
      ) : !data ? (
        <span className="spinner" />
      ) : !rows.length ? (
        <p className="muted">{data.truncated ? "No matches in the portion searched." : "No matching "+embed.kind+"."}</p>
      ) : (
        <>
          <div className="folio-scroll">
          <table>
            <thead>
              <tr>
                {canTick && <th>Done</th>}
                {data.columns.map((col, i) => (
                  <th key={col.id}>
                    <button
                      type="button"
                      onClick={() => order(String(i + 1))}
                    >
                      {col.label}
                      {sorted === col.id && (sort > 0 ? <ArrowUp /> : <ArrowDown />)}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(offset, offset + size).map((row) => (
                <tr key={row.id}>
                  {canTick && (
                    <td>
                      <ActionCheck
                        id={row.ref.slice(12)}
                        item={{ id: row.id.split("#")[1], done: !!row.done, text: row.cells.item?.text || row.id }}
                      />
                    </td>
                  )}
                  {data.columns.map((col, i) => {
                    const cell = row.cells[col.id];
                    const dest = cell?.href || (i === 0 ? row.href : "");
                    const label = cell?.text || (embed.kind === "actions" && col.id === "owner" ? "Unassigned" : "—");
                    return (
                      <td key={col.id} title={cell?.problem} className={cell?.kind === "key" ? "mono" : ""}>
                        {/^\/(?![/\\])/.test(dest) ? (
                          <Link to={dest} target={interactive ? undefined : "_blank"} rel="noopener">
                            {label}
                          </Link>
                        ) : isLegacyWiki(dest || "") ? (
                          <span title={dest}>{label} <em>(defunct wiki)</em></span>
                        ) : /^https?:\/\//.test(dest) ? (
                          <a href={dest} rel="noreferrer">
                            {label}
                          </a>
                        ) : (
                          label
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          {rows.length > size && (
            <footer>
              <button
                type="button"
                aria-label="Previous rows"
                disabled={!offset}
                onClick={() => jump(offset / size)}
              >
                <ChevronLeft />
              </button>
              {offset + 1}–{Math.min(offset + size, rows.length)} of {rows.length}
              <button
                type="button"
                aria-label="Next rows"
                disabled={offset + size >= rows.length}
                onClick={() => jump(offset / size + 2)}
              >
                <ChevronRight />
              </button>
            </footer>
          )}
        </>
      )}
      {data?.notes.map((line, i) => (
        <small key={i}>{line}</small>
      ))}
      {data?.truncated && <small>{data.approximate ? "Partial results. Narrow the query to search the full selection." : "Only the first "+rows.length+" matches are shown. Refine the query to see more."}</small>}
    </section>
  );
}

function Inclusion({ page, reference }: { page: Page; reference: Transclusion }) {
  const links = useLinks(page);
  const target = storedTarget(links, "transcludes", reference.ref);
  const [text, setText] = useState<string>();
  const revision = useWorkspace((s) => s.revision);
  useEffect(() => {
    if (!target || !/^Composition\/[a-zA-Z0-9.-]+$/.test(target)) return;
    const c = new AbortController();
    setText(undefined);
    read(target, c.signal).then(
      (raw) => {
        if (c.signal.aborted || raw.status === "preliminary") return;
        setText(sectionText(compositionToPage(raw).sections, reference.section));
      },
      () => {},
    );
    return () => c.abort();
  }, [target, reference.section, revision]);
  return (
    <section className="folio-inclusion">
      {target ? <Link to={pageUrl({id:target.split("/")[1],title:reference.ref})}>{reference.ref}</Link> : <span>{reference.ref}</span>}
      {text == null ? <small>Included section unavailable</small> : <Markdown wiki text={text} />}
    </section>
  );
}

export const Document = React.memo(function Document({
  page,
  text,
  editable = false,
  published = false,
  shareFilters = false,
}: {
  page: Page;
  text: string;
  editable?: boolean;
  published?:boolean;
  shareFilters?: boolean;
}) {
  const users = useWorkspace((s) => s.users);
  const [markerPrefix] = useState(() => crypto.randomUUID());
  const stored = useMemo(() => (editable ? actionsOf(page.raw) : []), [editable, page.raw]);
  const person = useMemo(() => (stored.length ? personLookup([...users.values()]) : () => undefined), [stored, users]);
  const trackers = useWorkspace((s) => s.trackers);
  const tree = useTree(text.includes("[[") ? page.space : undefined);
  const names = useMemo(() => {
    const table = new Map<string, string | undefined>();
    for (const row of tree?.latest || []) {
      const key = row.title.toLowerCase();
      table.set(key, table.has(key) ? undefined : row.id);
    }
    return table;
  }, [tree]);
  const keys = useMemo(() => new Set(trackers.map((t) => t.key)), [trackers]);
  const links = useLinks(page);
  const article = useRef<HTMLDivElement>(null);
  // An issue citation opens this exact publication. Ignore live tables and
  // included pages, whose current content may differ from the cited text.
  const jumped = useRef(false);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const key = params.get("mention");
    const occurrence = Number(params.get("occurrence")) || 1;
    if (!key || !issueKeyPattern.test(key)) return;
    const root = article.current!;
    const highlight = () => {
      let n = 0;
      for (const link of root.querySelectorAll<HTMLAnchorElement>('a[href$="/browse/'+key+'"]')) {
        if (link.closest(".folio-inclusion,.folio-scroll") || link.closest(".folio-article") !== root) continue;
        link.classList.add("folio-cited-issue");
        if (++n===occurrence && !jumped.current) {
          jumped.current = true;
          link.scrollIntoView({block:"center",inline:"nearest"});
        }
      }
    };
    highlight();
    root.addEventListener("folio-sections",highlight);
    return () => root.removeEventListener("folio-sections",highlight);
  }, [text, tree, stored, person, keys, links, editable]);
  // Loading people and stored actions can replace a prose block with CellProse.
  // Reconnect table references without repeating initial heading navigation.
  useEffect(() => {
    if (!text.includes("See table ")) return;
    const root = article.current!;
    const connect = () => linkTables(root);
    connect();
    root.addEventListener("folio-sections", connect);
    return () => root.removeEventListener("folio-sections", connect);
  }, [text, tree, stored, person, keys, links, editable]);
  useEffect(() => {
    const root = article.current!;
    let pending = location.hash;
    const assign = () => {
      const slugs = new Set<string>();
      for (const heading of root.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
        const slug = fragment(heading.textContent || "") || "section";
        let id = slug,
          n = 2;
        while (slugs.has(id)) id = slug + "-" + n++;
        slugs.add(id);
        heading.id = id;
        if (pending && "#" + encodeURIComponent(id) === pending) {
          heading.scrollIntoView({ block: "start" });
          pending = "";
        }
      }
    };
    assign();
    root.addEventListener("folio-sections", assign);
    return () => root.removeEventListener("folio-sections", assign);
  }, [text, tree]);
  const archive=/^cf-\d+$/.test(page.id)&&text.includes("macro:vote")&&text.includes(" (options: ")&&text.includes("**Vote:");
  const parts = useMemo(() => splitAsides(text), [text]);
  let lists = 0,
    inclusions = 0;
  const body = (input: string) =>
    splitBlocks(input).map((item, i) => {
      if (item.type === "embed")
        return ++lists <= MAX_EMBEDS ? (
          <LiveTable key={"list" + lists + ":" + item.embed.body} embed={item.embed} page={page} interactive={editable}
            slot={published && shareFilters ? "list" + lists : undefined} />
        ) : (
          <small key={i}>Live list limit reached</small>
        );
      if (item.type === "transclude")
        return ++inclusions <= MAX_TRANSCLUSIONS ? (
          <Inclusion key={item.t.ref + i} page={page} reference={item.t} />
        ) : (
          <small key={i}>Inclusion limit reached</small>
        );
      const readProse = (source: string) => readingCopy(archive ? source
        .replace(/^- ## /gm,"- ")
        .replace(/!\[\]\(https:\/\/confluence\.hl7\.org\/download\/resources\/[^)]+\/comment_add\.png\)/g,"comment button")
        : source, links, keys, (title) => names.get(title.toLowerCase()));
      if (!stored.length) return <Prose key={i} text={readProse(item.text)} />;
      // Mark the position before wiki and issue links change line lengths.
      const source = item.text.split("\n");
      const matches = actionItems(item.text, person).flatMap((it) => {
        const candidates = stored.filter((a) => a.text === it.text);
        return candidates.length === 1 && candidates[0].done === it.done ? [{ it, action: candidates[0] }] : [];
      });
      const markers = new Map<string, StoredItem>();
      for (const { it, action } of matches.slice().reverse()) {
        if (it.column == null) continue;
        const token = `${markerPrefix}-${i}-${it.line}-${it.column}`;
        markers.set(token, action);
        const row = source[it.line];
        source[it.line] =
          row.slice(0, it.column) + `<span data-cell-check="${token}"></span>` + row.slice(it.column + (row[it.column] === "[" ? 3 : 1));
      }
      const lines = readProse(source.join("\n")).split("\n");
      const elements: React.ReactNode[] = [];
      const prose = (from: number, to: number) => {
        const text = lines.slice(from, to).join("\n");
        return text.includes("data-cell-check") && markers.size ? (
          <CellProse key={"md" + from} text={text} markers={markers} id={page.id} />
        ) : (
          <Prose key={"md" + from} text={text} />
        );
      };
      let start = 0;
      for (const { it, action } of matches) {
        if (it.column != null) continue;
        if (start < it.line) elements.push(prose(start, it.line));
        elements.push(
          <Tick key={action.id} item={action} id={page.id} text={lines[it.line].replace(/^\s*[-+*]\s+\[.\]\s+/, "")} />,
        );
        start = it.line + 1;
      }
      if (start < lines.length) elements.push(prose(start, lines.length));
      return <React.Fragment key={i}>{elements}</React.Fragment>;
    });
  const evidence=useMemo(()=>published&&page.versionId&&text.includes("```motion")?{
    page:page.id,version:page.versionId,ids:motions(text).map(b=>b.value.id)
  }:null,[published,page.id,page.versionId,text]);
  return (
    <PublishedMotions.Provider value={evidence}>
    <div className="folio-article" ref={article}>
      <div><PollArchive.Provider value={archive}>
        {archive && <ArchiveNotice page={page.id}/>}
        {body(parts.main)}
      </PollArchive.Provider></div>
      {parts.aside && <aside>{body(parts.aside)}</aside>}
      {evidence&&new URLSearchParams(location.search).has("motion")&&!evidence.ids.includes(new URLSearchParams(location.search).get("motion")!)&&<p role="status">Motion unavailable in this version.</p>}
    </div>
    </PublishedMotions.Provider>
  );
});

// Use the same React checkbox as a standalone action, preserving one intact
// Markdown table. Only mount into slots created for this particular render.
function CellProse({ text, markers, id }: { text: string; markers: Map<string, StoredItem>; id: string }) {
  const root = useRef<HTMLDivElement>(null);
  const [slots, setSlots] = useState<React.ReactPortal[]>([]);
  React.useLayoutEffect(() => {
    const collect = () =>
      setSlots(
        [...root.current!.querySelectorAll<HTMLElement>(":is(td,th) span[data-cell-check]")].flatMap((el) => {
          const item = markers.get(el.dataset.cellCheck!);
          return item ? [createPortal(<ActionCheck item={item} id={id} />, el, item.id)] : [];
        }),
      );
    const node = root.current!;
    collect();
    node.addEventListener("folio-sections", collect);
    return () => node.removeEventListener("folio-sections", collect);
  }, [text, markers, id]);
  return (
    <div ref={root}>
      <Prose text={text} />
      {slots}
    </div>
  );
}

function Tick({ id, item, text }: { id: string; item: StoredItem; text: string }) {
  return (
    <div className="folio-tick">
      <ActionCheck id={id} item={item} />
      <Markdown wiki text={text} />
    </div>
  );
}

function ActionCheck({ id, item }: { id: string; item: StoredItem }) {
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    if (!(await identify())) return;
    setBusy(true);
    try {
      await write("POST", "Composition/" + id + "/$tick", {
        resourceType: "Parameters",
        parameter: [
          { name: "item", valueString: item.id },
          { name: "done", valueBoolean: !item.done },
        ],
      });
      useWorkspace.getState().refresh();
    } catch (e) {
      notify((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };
  return <input type="checkbox" aria-label={item.text} disabled={busy} checked={item.done} onChange={toggle} />;
}

const Piece = React.memo(function Piece({text,className}:{text:string;className?:string}){
 const reports=fencedBlocks(text,"report",raw=>/^```report\s*\n([a-z][a-zA-Z0-9_.-]*)\s*\n```$/.exec(raw.trim())?.[1])
   .slice(0,8).map(({from,to,value})=>({from,to,report:value}));
 const forms=fencedBlocks(text,"page-form",parsePageFormBlock).map(({from,to,value})=>({from,to,form:value}));
 const blocks=[...forms,...reports,...attendanceBlocks(text),...motions(text),...fencedBlocks(text,"quarters",parseQuarterBlock).map(({from,to,value})=>({from,to,week:value}))].sort((a,b)=>a.from-b.from);
 if(!blocks.length)return <PollText text={text} className={className}/>;
 let start=0;
 const parts:React.ReactNode[]=[];
 for(const b of blocks){
   if(b.from>start)parts.push(<Markdown wiki key={"p"+start} text={text.slice(start,b.from)} className={className}/>);
   parts.push("form" in b?<PageForm key={"f"+b.from} block={b.form}/>:"report" in b?<AnalyticsReport key={"r"+b.from} name={b.report}/>:"week" in b?<QuarterSummary key={"w"+b.from} {...b.week}/>:"attendance" in b?<AttendanceRead key={"a"+b.from} value={b.attendance}/>:<MotionRead key={"m"+b.from} motion={b.value}/>);
   start=b.to;
 }
 if(start<text.length)parts.push(<Markdown wiki key={"p"+start} text={text.slice(start)} className={className}/>);
 return <>{parts}</>;
});

// Large imports can take hundreds of milliseconds to parse, sanitize and lay
// out. Paint the opening section first, then fill in the rest between frames.
// The source, the editor and every small page remain a single document.
const Prose = React.memo(function Prose({ text }: { text: string }) {
  const chunks = useMemo(() => proseChunks(text), [text]);
  const [count, setCount] = useState(1);
  const tail = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (chunks.length <= 1) return;
    if (count > 1) tail.current?.dispatchEvent(new Event("folio-sections", { bubbles: true }));
    if (count >= chunks.length) return;
    const frame = requestAnimationFrame(() => setCount((x) => x + 1));
    return () => cancelAnimationFrame(frame);
  }, [chunks, count]);
  if (chunks.length === 1) return <Piece text={text} />;
  return (
    <>
      {chunks.slice(0, count).map((block, i) => (
        <Piece className="folio-part" key={i} text={block} />
      ))}
      <span ref={tail} hidden={count >= chunks.length} className="spinner" aria-label="Reading more sections" />
    </>
  );
});
