import { useState } from "react";
import { ArrowLeft, ChevronRight, ClipboardList, Search } from "lucide-react";
import { type PageFormBlock, loadPageForm, pageFormBlock } from "../../src/wiki/pageForm";
import { columnsFor, columnTitle, rowsFor, cellText } from "../../src/forms/summary";
import { isSharedDocument } from "../../src/forms/collection";
import { type InsertionPoint } from "../../src/wiki/format";
import { read, all } from "../api";
import { loadCollections, collectionPath } from "../forms/collections";
import { ReadFailure } from "../ReadFailure";
import { useSnapshot } from "../useData";
import { notify, useWorkspace } from "../workspace";
import { canPlaceCollection } from "./formChoices";
import { PageForm } from "./PageForm";

type Insert = { point: InsertionPoint; close: () => void };
export function CollectionPicker({
  space,
  single,
  fill,
  choose,
}: {
  space: string;
  single: boolean;
  fill: boolean;
  choose: (id: string) => void;
}) {
  const spaces = useWorkspace((s) => s.spaces);
  const [text, search] = useState("");
  const { data, error, retry } = useSnapshot("collection-list", (signal) => loadCollections(signal));
  const matches = (data || [])
    .filter(
      (c) =>
        !c.documentArchive && canPlaceCollection(c, space, spaces, single) &&
        (single || !isSharedDocument(c) || c.submit !== "disabled") &&
        (!fill || (c.status === "open" && c.submit === "signed-in-readers")) &&
        [c.title, c.homeTitle, c.status, spaces.find((s) => s.id === c.space)?.name]
          .join(" ")
          .toLowerCase()
          .includes(text.trim().toLowerCase()),
    )
    .sort((a, b) => Number(b.space === space) - Number(a.space === space) || a.title.localeCompare(b.title));
  return (
    <>
      <p>
        {fill
          ? "Add a response to an open collection and show it on this page. Private responses stay in the collection."
          : single
            ? "Choose a shared form or a collection, then choose the answers to display. Edits update every copy."
            : "Use the same responses across pages. Submissions and closing dates are shared."}
      </p>
      <label className="folio-filter">
        <Search />
        <input
          type="search"
          aria-label="Find a collection"
          autoFocus
          value={text}
          placeholder="Search collections, home pages or spaces"
          onChange={(e) => search(e.target.value)}
        />
      </label>
      {error ? (
        <ReadFailure retry={retry}>Couldn’t load collections. {error}</ReadFailure>
      ) : !data ? (
        <p role="status">Loading collections…</p>
      ) : !matches.length ? (
        <p role="status">{text ? "No matching collections." : "No collections are available for this page."}</p>
      ) : (
        <div className="folio-form-list">
          {matches.map((c) => (
            <button type="button" key={c.id} onClick={() => choose(c.id)}>
              <ClipboardList />
              <span>
                <strong>{c.title}</strong>
                <small>
                  {c.homeTitle} · {c.status}
                  {c.visibility === "private" && " · Private responses"}
                </small>
              </span>
              <small>
                {isSharedDocument(c)
                  ? c.submit === "disabled"
                    ? "Shared form"
                    : "Shared register"
                  : c.count + (c.count === 1 ? " response" : " responses")}
              </small>
              <ChevronRight />
            </button>
          ))}
        </div>
      )}
    </>
  );
}

const views = [
  ["register", "Fill out button"],
  ["inline", "Inline form"],
  ["table", "Table"],
  ["list", "List"],
  ["history", "History"],
] as const;
type View = (typeof views)[number][0];

export function FormPlacement({
  id,
  single,
  created,
  point,
  close,
  back,
}: Insert & {
  id: string;
  single: boolean;
  created: boolean;
  back: () => void;
}) {
  const collection = "Basic/" + id;
  const [view, show] = useState<View>(created ? "register" : "table");
  const [selected, select] = useState<string>();
  const [columns, chooseColumns] = useState<string[]>();
  const [text, search] = useState("");
  const [failed, fail] = useState("");
  const { data, error, retry } = useSnapshot(collection + single, async (signal) => {
    const loaded = await loadPageForm(
      { collection, view: single ? "list" : "definition" },
      { read: (path) => read(path, signal), all: (path) => all(path, signal) },
    );
    if (loaded.collection.status === "archived" || (single && loaded.collection.visibility !== "readers"))
      throw Error("Access changed. Choose another collection.");
    return loaded;
  });
  const block: PageFormBlock | undefined = single
    ? selected
      ? { response: "QuestionnaireResponse/" + selected, view: "answer" }
      : undefined
    : { collection, view, ...(view === "table" && columns ? { columns } : {}) };
  function insert() {
    if (!block) return;
    const markdown = pageFormBlock(block);
    try {
      if (point.apply(markdown, true)) {
        close();
        notify("Added to the page draft.");
        return;
      }
    } catch {
      /* A collaborator may have replaced the selected range. */
    }
    fail(markdown);
  }
  if (failed)
    return (
      <div className="folio-form-saved">
        <p role="alert">
          The editor lost your selection. Retry or copy this block into the page. Your collection and answers are
          safe.
        </p>
        <textarea
          className="input mono"
          aria-label="Saved form block"
          readOnly
          value={failed}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
        />
        <button type="button" className="button primary" onClick={insert}>
          Retry insert
        </button>
      </div>
    );
  const rows = rowsFor(data?.responses ?? [])
    .map((row) => {
      const summary = [...row.cells.values()].map(cellText).filter(Boolean).join(" · ");
      const author = row.qr.author?.display || row.qr.author?.reference?.split("/")[1];
      const detail = [author, row.qr.authored?.slice(0, 10), "v" + row.version].filter(Boolean).join(" · ");
      return {
        id: row.qr.id!,
        summary: summary || (isSharedDocument(data?.collection) ? "No answers yet" : "Response " + row.qr.id),
        detail,
      };
    })
    .filter((row) =>
      [row.summary, row.detail, row.id].join(" ").toLowerCase().includes(text.trim().toLowerCase()),
    );
  const fields = data ? columnsFor([data.q]) : [];
  return (
    <>
      <button
        type="button"
        className="button quiet small"
        autoFocus
        onClick={() => (selected ? select(undefined) : back())}
      >
        <ArrowLeft />
        {selected ? "Choose another response" : "All collections"}
      </button>
      {created && (
        <p role="status">
          Collection created.{" "}
          <a href={collectionPath(id)} target="_blank" rel="noreferrer">
            Open collection
          </a>
          . It remains available even if you discard this draft.
        </p>
      )}
      {error ? (
        <ReadFailure retry={retry}>Couldn’t open the collection. {error}</ReadFailure>
      ) : !data ? (
        <p role="status">Loading collection…</p>
      ) : (
        <>
          <h3>{data.collection.title}</h3>
          <p className="muted">
            {data.collection.visibility === "private"
              ? "Each response is visible only to its author and collection managers."
              : "Anyone who can read the home page can see these responses wherever they appear."}
          </p>
          {single && !selected && (
            <>
              <label className="folio-filter">
                <Search />
                <input
                  type="search"
                  aria-label="Find a response"
                  placeholder="Search answers, people or dates"
                  value={text}
                  onChange={(e) => search(e.target.value)}
                />
              </label>
              {!rows.length ? (
                <p role="status">No matching responses.</p>
              ) : (
                <div className="folio-form-list">
                  {rows.map((row) => (
                    <button type="button" key={row.id} onClick={() => select(row.id)}>
                      <span>
                        <strong className="folio-form-description">{row.summary.slice(0, 180)}</strong>
                        <small>{row.detail}</small>
                      </span>
                      <ChevronRight />
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
          {!single && (
            <>
              <label>
                Show on this page
                <select className="input" value={view} onChange={(e) => show(e.target.value as View)}>
                  {views.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {view === "table" && fields.length > 0 && (
                <details className="folio-form-columns">
                  <summary>Columns ({columns?.length ?? fields.length})</summary>
                  {fields.map((c) => (
                    <label key={c.linkId}>
                      <input
                        type="checkbox"
                        checked={!columns || columns.includes(c.linkId)}
                        onChange={(e) => {
                          const next = new Set(columns ?? fields.map((f) => f.linkId));
                          if (e.target.checked) next.add(c.linkId);
                          else next.delete(c.linkId);
                          chooseColumns(fields.map((f) => f.linkId).filter((id) => next.has(id)));
                        }}
                      />
                      {columnTitle(c)}
                    </label>
                  ))}
                </details>
              )}
            </>
          )}
          {block && (
            <>
              <div className="folio-form-preview" inert>
                <PageForm block={block} preview />
              </div>
              <footer>
                <button
                  type="button"
                  className="button primary"
                  disabled={view === "table" && !single && columns?.length === 0}
                  onClick={insert}
                >
                  {single ? "Insert response" : "Insert collection"}
                </button>
              </footer>
            </>
          )}
        </>
      )}
    </>
  );
}
