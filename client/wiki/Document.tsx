import { fragment, readingCopy, proseChunks } from "./prose";
import { useTree } from "../tree";
import React, { useRef, useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, Code2, Radio } from "lucide-react";
import { actionsOf, actionItems, type StoredItem } from "../../src/blocks/checklist";
import { personLookup } from "../../src/blocks/resolve";
import { EXT } from "../../src/model";
import { resolveEmbed, type Result } from "../../src/blocks/resolve";
import {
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
import { read, write } from "../api";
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
  const revision = useWorkspace((s) => s.revision);
  const me = useWorkspace((s) => s.me);
  const links = useLinks(page);
  const key = useWorkspace((s) => s.spaces.find((x) => x.id === page.space)?.key);
  const terms = [embed.query.replace(/\bin this space\b/gi, key ? "space = " + key : "in this space"), embed.order]
    .filter(Boolean)
    .join(" ");
  const browse =
    "/issues?q=" + encodeURIComponent(terms) + (embed.show ? "&cols=" + encodeURIComponent(embed.show.join(",")) : "");
  useEffect(() => {
    const { spaces, trackers, users } = useWorkspace.getState();
    const c = new AbortController();
    const ctx = { spaces, trackers, users: [...users.values()], me, page: { id: page.id, space: page.space, links } };
    setData(undefined);
    fail("");
    setOffset(0);
    resolveEmbed(embed, ctx, { get: (path) => read(path, c.signal) }).then(
      (r) => {
        if (!c.signal.aborted) setData(r);
      },
      (e) => {
        if (!c.signal.aborted) fail(e.message);
      },
    );
    return () => c.abort();
  }, [page.id, page.space, links, me, revision, embed.kind, embed.body]);
  const rows = [...(data?.rows ?? [])];
  if (sort.col)
    rows.sort((a, b) => {
      const x = a.cells[sort.col]?.sort ?? "",
        y = b.cells[sort.col]?.sort ?? "";
      return sort.sign * (x < y ? -1 : x > y ? 1 : 0);
    });
  return (
    <section className="folio-list">
      <header>
        <Radio />
        Live {embed.kind}
        {data && !data.error && (
          <span>
            {data.total.toLocaleString()}
            {data.truncated && data.total === rows.length ? "+" : ""}
          </span>
        )}
        {embed.kind === "issues" && <Link to={browse}>Open all</Link>}
        <button onClick={() => inspect(!query)} aria-expanded={query}>
          <Code2 />
          Query
        </button>
      </header>
      {(query || data?.error) && <pre>{embed.body || "All"}</pre>}
      {failure || data?.error ? (
        <p role="alert">{failure || data?.error}</p>
      ) : !data ? (
        <span className="spinner" />
      ) : !rows.length ? (
        <p className="muted">No matching {embed.kind}.</p>
      ) : (
        <div className="folio-scroll">
          <table>
            <thead>
              <tr>
                {data.columns.map((col) => (
                  <th key={col.id}>
                    <button
                      onClick={() => {
                        setOffset(0);
                        order({ col: col.id, sign: sort.col === col.id ? -sort.sign : 1 });
                      }}
                    >
                      {col.label}
                      {sort.col === col.id && (sort.sign > 0 ? <ArrowUp /> : <ArrowDown />)}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(offset, offset + 10).map((row) => (
                <tr key={row.id}>
                  {data.columns.map((col, i) => {
                    const cell = row.cells[col.id];
                    const dest = cell?.href || (i === 0 ? row.href : "");
                    const label = cell?.text || "—";
                    return (
                      <td key={col.id} title={cell?.problem} className={cell?.kind === "key" ? "mono" : ""}>
                        {/^\/(?![/\\])/.test(dest) ? (
                          <Link to={dest}>{label}</Link>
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
          {rows.length > 10 && (
            <footer>
              <button aria-label="Previous ten" disabled={!offset} onClick={() => setOffset(offset - 10)}>
                <ChevronLeft />
              </button>
              {offset + 1}–{Math.min(offset + 10, rows.length)} of {rows.length}
              <button aria-label="Next ten" disabled={offset + 10 >= rows.length} onClick={() => setOffset(offset + 10)}>
                <ChevronRight />
              </button>
            </footer>
          )}
        </div>
      )}
      {data?.notes.map((line, i) => (
        <small key={i}>{line}</small>
      ))}
      {data?.truncated && <small>Only the first {rows.length} matches are shown. Refine the query to see more.</small>}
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
      {target ? <Link to={"/pages/" + target.split("/")[1]}>{reference.ref}</Link> : <span>{reference.ref}</span>}
      {text == null ? <small>Included section unavailable</small> : <Markdown text={text} />}
    </section>
  );
}

export const Document = React.memo(function Document({
  page,
  text,
  editable = false,
}: {
  page: Page;
  text: string;
  editable?: boolean;
}) {
  const users = useWorkspace((s) => s.users);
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
  const article = useRef<HTMLDivElement>(null);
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

  const links = useLinks(page);
  const parts = useMemo(() => splitAsides(text), [text]);
  let lists = 0,
    inclusions = 0;
  const body = (input: string) =>
    splitBlocks(input).map((item, i) => {
      if (item.type === "embed")
        return ++lists <= MAX_EMBEDS ? (
          <LiveTable key={i} embed={item.embed} page={page} />
        ) : (
          <small key={i}>Live list limit reached</small>
        );
      if (item.type === "transclude")
        return ++inclusions <= MAX_TRANSCLUSIONS ? (
          <Inclusion key={item.t.ref + i} page={page} reference={item.t} />
        ) : (
          <small key={i}>Inclusion limit reached</small>
        );
      const text = readingCopy(item.text, links, keys, (title) => names.get(title.toLowerCase()));
      // Use the server's stable action id only when the source line is unambiguous.
      if (!stored.length) return <Prose key={i} text={text} />;
      const lines = text.split("\n");
      const elements: React.ReactNode[] = [];
      let start = 0;
      if (stored.length)
        for (const it of actionItems(item.text, person)) {
          const matches = stored.filter((a) => a.text === it.text && a.done === it.done);
          if (matches.length !== 1) continue;
          if (start < it.line) elements.push(<Prose key={"md" + start} text={lines.slice(start, it.line).join("\n")} />);
          elements.push(
            <Tick
              key={matches[0].id}
              item={matches[0]}
              id={page.id}
              text={lines[it.line].replace(/^\s*[-+*]\s+\[.\]\s+/, "")}
            />,
          );
          start = it.line + 1;
        }
      if (start < lines.length) elements.push(<Prose key={"md" + start} text={lines.slice(start).join("\n")} />);
      return <React.Fragment key={i}>{elements}</React.Fragment>;
    });
  return (
    <div className="folio-article" ref={article}>
      <div>{body(parts.main)}</div>
      {parts.aside && <aside>{body(parts.aside)}</aside>}
    </div>
  );
});

function Tick({ id, item, text }: { id: string; item: StoredItem; text: string }) {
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
  return (
    <div className="folio-tick">
      <input type="checkbox" aria-label={item.text} disabled={busy} checked={item.done} onChange={toggle} />
      <Markdown text={text} />
    </div>
  );
}

const Piece = React.memo(Markdown);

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
