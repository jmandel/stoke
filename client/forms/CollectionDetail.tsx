import { useState, useEffect } from "react";
import { Copy, Download, FileText, Plus } from "lucide-react";
import { Link, go, notify, useWorkspace, identify } from "../workspace";
import { all } from "../api";
import { Wait } from "../process/common";
import { useData } from "../useData";
import { filterPath } from "../filterParams";
import { replaceFilters, useListFilters } from "../useListFilters";
import { pageUrl } from "../../src/wiki/urls";
import { isSharedDocument } from "../../src/forms/collection";
import {
  authorOf,
  canonicalOf,
  formTitle,
  type QuestionnaireResponse,
  type Questionnaire,
} from "../../src/forms/model";
import { canEditResponse } from "../../src/forms/responsePolicy";
import { columnsFor, rowsFor, columnTitle, cellText, summarize, toCsv } from "../../src/forms/summary";
import { isPageQuestionnaire } from "../../src/forms/pageEligibility";
import { Answer } from "./Answer";
import { OwningSpace, localTime, periodLabel } from "./CollectionSetup";
import { Status, shortVersion } from "./FormDirectory";
import {
  collectionPath,
  placementRows,
  isDocumentCollection,
  loadRows,
  historyPath,
  isPageHistory,
  exactVersion,
  loadActions,
  loadCollection,
  loadHome,
  loadVersions,
  returnPage,
} from "./collections";
import { CollectionSettings } from "./CollectionSettings";
import { DocumentLinks, matchesDocument } from "./Documents";
import { archiveRecordLabel, archiveValue } from "./archiveValue";
import { isArchivedForm } from "../../src/forms/archive";
import { scheduleOn } from "../../src/connectathon/schedule";
import { proposalDefaults, schedulePath } from "../process/sessions";

export async function loadDetail(id: string, signal: AbortSignal) {
  const [{ c, raw }, actions] = await Promise.all([loadCollection(id, signal), loadActions(id, signal)]);
  const [home, versions] = await Promise.all([loadHome(c.home, signal), loadVersions(c.questionnaire, signal)]);
  const q = exactVersion(versions, c.questionnaire);
  if (q?.derivedFrom?.length && scheduleOn(raw)) {
    for (const source of q.derivedFrom) {
      if (!exactVersion(versions,source)) {
        const original = exactVersion(await loadVersions(source,signal),source);
        if (original) versions.push(original);
      }
    }
  }
  const upgrade = q
    ? versions.find(
        (v) =>
          isPageQuestionnaire(v) && v.version.localeCompare(q.version || "", undefined, { numeric: true }) > 0,
      )
    : undefined;
  return { c, raw, actions, home, versions, q, upgrade };
}
export type Detail = Awaited<ReturnType<typeof loadDetail>>;
export async function loadPlacements(id: string, rows: QuestionnaireResponse[], signal: AbortSignal) {
  const pages = await all("Basic/" + id + "/$where-used", signal);
  const ids = new Set(rows.map((qr) => "QuestionnaireResponse/" + qr.id));
  return pages.flatMap((raw) => placementRows(raw, id, ids));
}
const tabLabels = { responses: "Responses", summary: "Summary", settings: "Settings", usage: "Where used" };
export function CollectionDetail({ id, params }: { id: string; params: URLSearchParams }) {
  const path = collectionPath(id),
    tab = params.get("tab") || "responses",
    fill = params.get("fill") === "1",
    back = returnPage();
  const { data, error, retry } = useData("collection:" + id, (s) => loadDetail(id, s));
  const history = data && isPageHistory(data.raw, data.c) ? historyPath(data.home) : undefined;
  useEffect(() => {
    if (history) go(history, true);
  }, [history]);
  // A document index needs only source titles and dates. Request the
  // original answers on demand for one response, a summary or CSV.
  const indexOnly = tab !== "summary" && !!data && isDocumentCollection(data.raw);
  const results = useData(!history && !fill && data ? (indexOnly ? "index:" : "responses:") + id : "", (s) =>
    loadRows(data!.c, s, indexOnly),
  );
  const usage = useData(
    !fill && results.data && (tab === "settings" || tab === "usage") ? "usage:" + id : "",
    (s) => loadPlacements(id, results.data!, s),
    results.data?.length.toString(),
  );
  const [insert, showInsert] = useState(false);
  const [draft, setDraft] = useState<Detail>();
  useEffect(() => {
    if (!fill) setDraft(undefined);
  }, [fill]);
  useEffect(() => {
    const changes = [data?.c.start, data?.c.end].flatMap((t) =>
      t && Date.parse(t) > Date.now() ? [Date.parse(t)] : [],
    );
    if (!changes.length) return;
    const timer = setTimeout(retry, Math.min(2147483647, Math.max(25, Math.min(...changes) - Date.now() + 50)));
    return () => clearTimeout(timer);
  }, [data]);
  const current = fill && draft ? draft : data;
  if (history || !current) return <Wait error={error} />;
  const { c, actions, q, home, upgrade } = current;
  const shared = isSharedDocument(c);
  const imported = isArchivedForm(q);
  const schedule = scheduleOn(current.raw);
  const event = schedule?.event;
  const link = (tab: string) => filterPath(location.href, { tab: tab === "responses" ? "" : tab, fill: "" });
  const canFill = actions.submit && q && isPageQuestionnaire(q);
  const fillLink = filterPath(location.href, { tab: "", fill: "1" });
  if (fill && schedule && q && isPageQuestionnaire(q)) {
    return <section className="fc-proposal">
      <Link to={back || schedulePath(schedule.event)}>Back to schedule</Link>
      <h1>Propose a session</h1>
      <p>{c.title} · {schedule.zone?.replaceAll("_"," ")}</p>
      {canFill ? <div onInput={() => setDraft(current)}>
        <Answer q={proposalDefaults(q,schedule,params)} collection={c} returnTo={back || schedulePath(schedule.event)}/>
      </div> : actions.submitAfterSignIn ?
        <button className="button primary" onClick={async()=>{if(await identify()) retry();}}>Choose an account to continue</button> :
        <p role="status">{actions.reason || "Session proposals are closed."}</p>}
    </section>
  }
  const share = async () => {
    try {
      await navigator.clipboard.writeText(location.origin + path);
      notify("Collection link copied");
    } catch {
      notify("Unable to copy link", "error");
    }
  };
  return (
    <>
      <div className="fm-line">
        <Link to={back || "/forms?tab=collections"}>{back ? "Return to page" : "Forms"}</Link>
        <div className="fm-tools">
          {event && (
            <Link className="button small" to={schedulePath(event)}>
              View schedule
            </Link>
          )}
          <button className="button small" onClick={share}>
            <Copy size={14} />
            Share
          </button>
          <button className="button small" onClick={() => showInsert(!insert)} aria-expanded={insert}>
            Insert on a page
          </button>
          {!schedule && actions.manage && q && isPageQuestionnaire(q) && (
            <Link className="button small" to={collectionPath("new") + "?from=" + id + "&template=" + q.id}>
              <Plus size={14} />
              Start another
            </Link>
          )}
        </div>
      </div>
      {insert && (
        <p className="fm-notice">
          Edit the destination page and choose Insert → Add a form → Show an existing collection. Search for “
          {c.title}” to share these responses.
        </p>
      )}
      <div className="fm-line">
        <h1>{c.title}</h1>
        <Status value={actions.status} />
      </div>
      <div className="fc-context">
        <span>
          <OwningSpace home={home} />
        </span>
        {q ? (
          <Link to={"/forms/" + q.id}>
            {imported ? "View template" : formTitle(q) + " · v" + shortVersion(q.version)}
          </Link>
        ) : (
          <strong>Template missing or ambiguous</strong>
        )}
        {!imported && <span>{periodLabel(c)}</span>}
        {actions.manage && upgrade && <Link to={link("settings")}>Update available</Link>}
      </div>
      {imported ? (
        <p className="muted">Imported from Confluence. These records are read-only.</p>
      ) : (
        <p className="muted">
          {shared
            ? "Anyone can read saved entries. Page editors can update shared work while open."
            : c.visibility === "private"
              ? "Only the author and collection managers can read each response."
              : "Everyone who can read the owning space can read these responses."}{" "}
          {shared && actions.status === "open"
            ? ""
            : actions.reason || (c.submit === "disabled" ? "New submissions are disabled." : "")}
        </p>
      )}
      {fill ? (
        <>
          <Link to={path}>Back to responses</Link>
          <Fill key={id} detail={current} onStart={setDraft} retry={retry} />
        </>
      ) : (
        <>
          <nav className="fm-tabs" aria-label="Collection">
            {Object.entries(tabLabels).map(([key, title]) => (
              <Link key={key} to={link(key)} aria-current={tab === key ? "page" : undefined}>
                {shared && key === "responses" ? "Entries" : title}
              </Link>
            ))}
          </nav>
          {tab === "usage" && (
            <>
              <h2>Collection page</h2>
              <Link to={pageUrl(home)}>{home.title}</Link>
              <h2>Visible placements</h2>
              {usage.data && !usage.data.length && <p>This collection has no visible placements.</p>}
              {usage.data?.map((row) => (
                <Link key={row.to} to={row.to} className="fm-row">
                  <FileText size={15} />
                  <div>{row.title}</div>
                  {row.view}
                </Link>
              ))}
            </>
          )}
          {!results.data ? (
            <Wait error={results.error} />
          ) : tab === "usage" || tab === "settings" ? (
            !usage.data ? (
              <Wait error={usage.error} />
            ) : tab === "settings" ? (
              <CollectionSettings
                key={c.versionId}
                detail={current}
                rows={results.data.length}
                placements={usage.data}
              />
            ) : null
          ) : (
            <CollectionResults
              detail={current}
              rows={results.data}
              summary={tab === "summary"}
              fillLink={canFill ? fillLink : undefined}
            />
          )}
        </>
      )}
    </>
  );
}
function Fill({ detail, onStart, retry }: { detail: Detail; onStart: (d: Detail) => void; retry: () => void }) {
  const { q, c, actions } = detail;
  if (!q || !actions.submit || !isPageQuestionnaire(q))
    return (
      <p className="fm-notice">
        New responses are unavailable.{" "}
        <button className="button small" onClick={retry}>
          Check again
        </button>
      </p>
    );
  return (
    <div onInput={() => onStart(detail)}>
      <Answer q={q} collection={c} />
    </div>
  );
}
function CollectionResults({
  detail,
  rows,
  summary,
  fillLink,
}: {
  detail: Detail;
  rows: QuestionnaireResponse[];
  summary: boolean;
  fillLink?: string;
}) {
  const users = useWorkspace((s) => s.users),
    me = useWorkspace((s) => s.me);
  const { text, params, search } = useListFilters("collection");
  const [limit, more] = useState(50);
  const documents = isDocumentCollection(detail.raw);
  const shared = isSharedDocument(detail.c);
  const imported = isArchivedForm(detail.q);
  const author = (r: QuestionnaireResponse) =>
    users.get(authorOf(r) || "")?.name || r.author?.display || authorOf(r) || "Unrecorded";
  const status = params.get("status"),
    person = params.get("author"),
    version = params.get("version"),
    from = params.get("from"),
    until = params.get("until");
  const byVersion = new Map<string, QuestionnaireResponse[]>();
  const filtered = rows.filter((r) => {
    const when = r.authored ? Date.parse(r.authored) : NaN;
    return (
      (!version || r.questionnaire === version) &&
      (!person || person === authorOf(r)) &&
      (!status || status === r.status) &&
      (!from || when >= Date.parse(from + "T00:00:00")) &&
      (!until || when <= Date.parse(until + "T23:59:59.999")) &&
      (!text ||
        (documents
          ? matchesDocument(r, text)
          : [author(r), ...Array.from(rowsFor([r])[0].cells.values()).map(cellText)]
              .join(" ")
              .toLowerCase()
              .includes(text.toLowerCase())))
    );
  });
  for (const r of filtered) {
    const key = r.questionnaire || "";
    if (!byVersion.has(key)) byVersion.set(key, []);
    byVersion.get(key)!.push(r);
  }
  const persons = new Map(rows.flatMap((r) => (authorOf(r) ? [[authorOf(r)!, author(r)] as const] : [])));
  const versions = [...new Set(rows.map((r) => r.questionnaire))];
  return (
    <>
      <div className="fm-line">
        <h2>
          {filtered.length}{" "}
          {shared
            ? filtered.length === 1
              ? "entry"
              : "entries"
            : filtered.length === 1
              ? "response"
              : "responses"}
        </h2>
        {fillLink && !summary && (
          <Link className="button primary" to={fillLink}>
            {scheduleOn(detail.raw) ? "Propose a session" : shared ? "Add entry" : "Fill out"}
          </Link>
        )}
      </div>
      {!!rows.length && (
        <div className="fc-filters">
          <input
            className="input"
            type="search"
            aria-label={shared ? "Search entries" : "Search responses"}
            placeholder={
              shared ? "Search entries" : documents ? "Search by page title or date" : "Search responses"
            }
            value={text}
            onChange={(e) => search(e.target.value)}
          />
          {(person || persons.size > 1) && (
            <select
              className="input"
              aria-label="Author"
              value={person || ""}
              onChange={(e) => replaceFilters({ author: e.target.value })}
            >
              <option value="">All authors</option>
              {[...persons].map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          )}
          {!shared && (status || new Set(rows.map((r) => r.status)).size > 1) && (
            <select
              className="input"
              aria-label="Response status"
              value={status || ""}
              onChange={(e) => replaceFilters({ status: e.target.value })}
            >
              <option value="">All statuses</option>
              <option value="completed">Completed</option>
              <option value="amended">Amended</option>
            </select>
          )}
          {(version || versions.length > 1) && (
            <select
              className="input"
              aria-label="Template version"
              value={version || ""}
              onChange={(e) => replaceFilters({ version: e.target.value })}
            >
              <option value="">All versions</option>
              {versions.map((v) => (
                <option key={v} value={v}>
                  Version {shortVersion(v?.split("|")[1])}
                </option>
              ))}
            </select>
          )}
          <label>
            From{" "}
            <input
              type="date"
              className="input"
              value={from || ""}
              onChange={(e) => replaceFilters({ from: e.target.value })}
            />
          </label>
          <label>
            To{" "}
            <input
              type="date"
              className="input"
              value={until || ""}
              onChange={(e) => replaceFilters({ until: e.target.value })}
            />
          </label>
          {(text || status || version || from || until || person) && (
            <button
              className="button small"
              onClick={() => search("", { author: "", status: "", version: "", from: "", until: "" })}
            >
              Clear filters
            </button>
          )}
        </div>
      )}
      {!filtered.length && (
        <div className="fc-empty">
          {shared ? (
            rows.length ? (
              "No matching entries."
            ) : (
              "No entries yet."
            )
          ) : rows.length ? (
            "No responses match these filters."
          ) : fillLink ? (
            "Be the first to fill out this form."
          ) : imported && detail.q ? (
            <>
              No responses are available in this import.{" "}
              <Link to={"/forms/" + detail.q.id}>View the questions</Link>
            </>
          ) : (
            "No responses to show."
          )}
        </div>
      )}
      {Array.from(byVersion.entries()).map(([canonical, records]) => {
        const q = exactVersion(detail.versions, canonical);
        if (!q)
          return (
            <p key={canonical} role="alert">
              Template version unavailable. {records.length} responses cannot be summarized.
            </p>
          );
        const columns = columnsFor([q]),
          values = documents && !summary ? [] : rowsFor(records);
        const download = async () => {
          let exportValues = values;
          if (documents && !summary) {
            try {
              const ids = new Set(records.map((r) => r.id));
              const full = await loadRows(detail.c, new AbortController().signal);
              exportValues = rowsFor(full.filter((r) => ids.has(r.id) && r.questionnaire === canonical));
              if (exportValues.length !== ids.size)
                throw Error("The response list changed. Refresh and try again.");
            } catch (e: any) {
              notify(e.message, "error");
              return;
            }
          }
          const url = URL.createObjectURL(
            new Blob([toCsv(columns, exportValues, author)], { type: "text/csv;charset=utf-8" }),
          );
          const a = document.createElement("a");
          a.href = url;
          a.download = detail.c.id + "-" + q.id + ".csv";
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        };
        const absent = columnsFor(
          detail.versions.filter(
            (t) => versions.includes(canonicalOf(t)) || canonicalOf(t) === detail.c.questionnaire,
          ),
        ).filter((c) => !columns.some((col) => col.linkId === c.linkId));
        return (
          <section key={canonical}>
            {(!imported || versions.length > 1 || detail.actions.manage) && (
              <div className="fm-line">
                <strong>
                  Version {shortVersion(q.version)} · {records.length} of{" "}
                  {rows.filter((r) => r.questionnaire === canonical).length}
                </strong>
                {detail.actions.manage && (
                  <button className="button small" onClick={download}>
                    <Download size={14} />
                    Export CSV
                  </button>
                )}
              </div>
            )}
            {!!absent.length && <small>Absent in this version · {absent.map(columnTitle).join(", ")}</small>}
            {summary ? (
              columns.map((col) => {
                const stats = summarize(col.item, values);
                return (
                  <div key={col.linkId} className="fm-read">
                    <strong>{columnTitle(col)}</strong>
                    <small>
                      {stats.answered} answered · {values.length - stats.answered} blank
                    </small>
                    {stats.kind === "counts" ? (
                      stats.bars.map((b, i) => (
                        <div className="fc-bar" key={i}>
                          <span>{b.label}</span>
                          <progress value={b.count} max={Math.max(1, stats.answered)} />
                          <strong>{b.count}</strong>
                        </div>
                      ))
                    ) : stats.kind === "numbers" ? (
                      <p>
                        Mean {stats.mean.toFixed(2)} · Median {stats.median} · Range {stats.min}–{stats.max}
                      </p>
                    ) : stats.kind === "dates" ? (
                      <p>
                        {stats.first} – {stats.last}
                      </p>
                    ) : (
                      stats.texts.slice(0, 5).map((t, i) => <p key={i}>{archiveValue(t.text)}</p>)
                    )}
                  </div>
                );
              })
            ) : documents ? (
              <DocumentLinks rows={records} />
            ) : (
              <div className="fm-grid">
                <table>
                  <thead>
                    <tr>
                      <th>{shared ? "Last editor" : "Response"}</th>
                      <th>{shared ? "Updated" : "Submitted"}</th>
                      {columns.map((col) => (
                        <th key={col.linkId}>{columnTitle(col)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {values.slice(0, limit).map(({ qr, cells }) => (
                      <tr key={qr.id}>
                        <td>
                          {imported ? (
                            <>
                              <Link className="fc-record" to={"/responses/" + qr.id}>
                                {archiveRecordLabel(cells)}
                              </Link>
                              {(authorOf(qr) || qr.author?.display) && <small>{author(qr)}</small>}
                            </>
                          ) : (
                            <>
                              <Link to={"/responses/" + qr.id}>{author(qr)}</Link>
                              {!shared && <small>{qr.status}</small>}
                            </>
                          )}
                          {detail.actions.amend && canEditResponse(q, qr, me, detail.c) && (
                            <Link to={"/responses/" + qr.id + "?edit=1"}>{shared ? "Edit entry" : "Amend"}</Link>
                          )}
                        </td>
                        <td>{qr.authored && localTime(qr.authored)}</td>
                        {columns.map((col) => (
                          <td key={col.linkId}>{archiveValue(cellText(cells.get(col.linkId)))}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {!summary && values.length > limit && (
              <button className="button" onClick={() => more(limit + 50)}>
                Show more responses
              </button>
            )}
          </section>
        );
      })}
    </>
  );
}

export function ResponsePlacements({ id, qr }: { id: string; qr: QuestionnaireResponse }) {
  const [open, toggle] = useState(false);
  const { data, error } = useData(open ? "placement:" + qr.id : "", async (signal) =>
    (await loadPlacements(id, [qr], signal)).filter((p) => p.response === "QuestionnaireResponse/" + qr.id),
  );
  return (
    <details onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>Where used</summary>
      {open &&
        (!data ? (
          <Wait error={error} />
        ) : data.length ? (
          data.map((row) => (
            <Link className="fm-row" key={row.to} to={row.to}>
              <FileText size={15} />
              {row.title}
            </Link>
          ))
        ) : (
          <p className="muted">No visible pages embed this response directly.</p>
        ))}
      <Link to={collectionPath(id) + "?tab=usage"}>See all collection placements</Link>
    </details>
  );
}
