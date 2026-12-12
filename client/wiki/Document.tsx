import React, { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Code2, Radio } from "lucide-react";
import { EXT } from "../../src/model";
import { resolveEmbed, type Result } from "../../src/blocks/resolve";
import { MAX_EMBEDS, MAX_TRANSCLUSIONS, pageLinksStored, sectionText, splitAsides, splitBlocks, splitRef, storedTarget, type Embed, type Transclusion } from "../../src/blocks/model";
import { compositionToPage, type Page } from "../../src/wiki/model";
import { Link, useWorkspace } from "../workspace";
import { read } from "../api";
import { Markdown } from "../Markdown";

function useLinks(page: Page) {
  return useMemo(() => pageLinksStored(page.raw, EXT.link), [page.raw]);
}

/** Resolve as this viewer. The stored links keep renamed pages connected. */
export function LiveTable({ embed, page }: { embed: Embed; page: Page }) {
  const [data, setData] = useState<Result>();
  const [failure, fail] = useState("");
  const [offset, setOffset] = useState(0);
  const [sort, order] = useState({ col: "", sign: 1 });
  const [query, inspect] = useState(false);
  const revision = useWorkspace(s => s.revision);
  const me = useWorkspace(s => s.me);
  const links = useLinks(page);
  useEffect(() => {
    const { spaces, trackers, users } = useWorkspace.getState();
    const c = new AbortController();
    const ctx = { spaces, trackers, users: [...users.values()], me, page: { id: page.id, space: page.space, links } };
    setData(undefined); fail(""); setOffset(0);
    resolveEmbed(embed, ctx, { get: path => read(path, c.signal) }).then(r => {
      if (!c.signal.aborted) setData(r);
    }, e => { if (!c.signal.aborted) fail(e.message); });
    return () => c.abort();
  }, [page.id, page.space, links, me, revision, embed.kind, embed.body]);
  const rows = [...(data?.rows ?? [])];
  if (sort.col) rows.sort((a,b) => {
    const x = a.cells[sort.col]?.sort ?? "", y = b.cells[sort.col]?.sort ?? "";
    return sort.sign * (x < y ? -1 : x > y ? 1 : 0);
  });
  return <section className="folio-list">
    <header><Radio />Live {embed.kind}{data && !data.error && <span>{data.total.toLocaleString()}{data.truncated && data.total === rows.length ? "+" : ""}</span>}
      <button onClick={() => inspect(!query)} aria-expanded={query}><Code2 />Query</button>
    </header>
    {(query || data?.error) && <pre>{embed.body || "All"}</pre>}
    {failure || data?.error ? <p role="alert">{failure || data?.error}</p> : !data ? <span className="spinner"/> :
      !rows.length ? <p className="muted">No matching {embed.kind}.</p> : <div className="folio-scroll">
      <table><thead><tr>{data.columns.map(col => <th key={col.id}>
        <button onClick={() => { setOffset(0); order({ col: col.id, sign: sort.col === col.id ? -sort.sign : 1 }); }}>{col.label}
          {sort.col === col.id && (sort.sign > 0 ? <ArrowUp/> : <ArrowDown/>)}</button>
      </th>)}</tr></thead><tbody>
        {rows.slice(offset, offset + 10).map(row => <tr key={row.id}>{data.columns.map((col,i) => {
          const cell = row.cells[col.id];
          const dest = cell?.href || (i === 0 ? row.href : "");
          const label = cell?.text || "—";
          return <td key={col.id} title={cell?.problem} className={cell?.kind === "key" ? "mono" : ""}>
            {/^\/(?![/\\])/.test(dest) ? <Link to={dest}>{label}</Link> : /^https?:\/\//.test(dest) ? <a href={dest} rel="noreferrer">{label}</a> : label}
          </td>;
        })}</tr>)}
      </tbody></table>
      {rows.length > 10 && <footer>
        <button aria-label="Previous ten" disabled={!offset} onClick={() => setOffset(offset - 10)}><ChevronLeft/></button>
        {offset+1}–{Math.min(offset + 10, rows.length)} of {rows.length}
        <button aria-label="Next ten" disabled={offset + 10 >= rows.length} onClick={() => setOffset(offset + 10)}><ChevronRight/></button>
      </footer>}
    </div>}
    {data?.notes.map((line,i) => <small key={i}>{line}</small>)}
    {data?.truncated && <small>Only the first {rows.length} matches are shown. Refine the query to see more.</small>}
  </section>;
}

function Inclusion({ page, reference }: { page: Page; reference: Transclusion }) {
  const links = useLinks(page);
  const target = storedTarget(links, "transcludes", reference.ref);
  const [text, setText] = useState<string>();
  const revision = useWorkspace(s => s.revision);
  useEffect(() => {
    if (!target || !/^Composition\/[a-zA-Z0-9.-]+$/.test(target)) return;
    const c = new AbortController();
    setText(undefined);
    read(target, c.signal).then(raw => {
      if (c.signal.aborted || raw.status === "preliminary") return;
      setText(sectionText(compositionToPage(raw).sections, reference.section));
    }, () => {});
    return () => c.abort();
  }, [target, reference.section, revision]);
  return <section className="folio-inclusion">
    {target ? <Link to={"/pages/" + target.split("/")[1]}>{reference.ref}</Link> : <span>{reference.ref}</span>}
    {text == null ? <small>Included section unavailable</small> : <Markdown text={text}/>}
  </section>;
}

export function Document({ page, text }: { page: Page; text: string }) {
  const links = useLinks(page);
  const parts = useMemo(() => splitAsides(text), [text]);
  let lists = 0, inclusions = 0;
  const body = (input: string) => splitBlocks(input).map((item, i) => {
    if (item.type === "embed") return ++lists <= MAX_EMBEDS ? <LiveTable key={i} embed={item.embed} page={page}/> : <small key={i}>Live list limit reached</small>;
    if (item.type === "transclude") return ++inclusions <= MAX_TRANSCLUSIONS ? <Inclusion key={item.t.ref+i} page={page} reference={item.t}/> : <small key={i}>Inclusion limit reached</small>;
    const text = item.text.replace(/```[\s\S]*?```|`[^`\n]*`|\[\[([^\]\n]+)\]\]/g, (whole, ref) => {
      if (!ref) return whole;
      const target = storedTarget(links, "links to", ref) || storedTarget(links, "links to", splitRef(ref).page);
      if (!target || !/^Composition\/[a-zA-Z0-9.-]+$/.test(target)) return whole;
      return "[" + ref.replace(/[[\]\\]/g, "\\$&") + "](/pages/" + target.split("/")[1] + ")";
    });
    return <Markdown key={i} text={text}/>;
  });
  return <div className="folio-article"><div>{body(parts.main)}</div>{parts.aside && <aside>{body(parts.aside)}</aside>}</div>;
}
