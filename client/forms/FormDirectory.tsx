import { schedulePath } from "../process/sessions";
import { StructuredPages } from "./StructuredPages";
import { pagesPath, templateFamilies } from "./pageDirectory";
import { TemplateDocuments } from "./Documents";
import { useState } from "react";
import { ArrowRight, CalendarDays, ClipboardList, FileText, Files, Plus } from "lucide-react";
import { Link, useWorkspace } from "../workspace";
import { PageHeader } from "../ui/PageHeader";
import { Tabs } from "../ui/Tabs";
import { useData } from "../useData";
import { Wait } from "../process/common";
import { useListFilters, replaceFilters } from "../useListFilters";
import { filterPath } from "../filterParams";
import { protectedBallot } from "../../src/ballot/model";
import { formRoleOf } from "../../src/connectathon/questionnaires";
import { isPageQuestionnaire } from "../../src/forms/pageEligibility";
import { isArchivedForm } from "../../src/forms/archive";
import { canonicalOf, EXT_FORM, formTitle, ownerOf, spaceOf, type Questionnaire } from "../../src/forms/model";
import { isSharedDocument } from "../../src/forms/collection";
import {
  type CollectionRow,
  collectionPath,
  historyPath,
  directoryCollections,
  loadFormsDirectory,
  loadHome,
} from "./collections";
import { periodLabel } from "./CollectionSetup";
import { pageUrl } from "../../src/wiki/urls";

const rowPath = (c: CollectionRow) => (c.singleDocument ? "/responses/" + c.singleDocument : collectionPath(c.id));
const responseCount = (c: CollectionRow) =>
  c.singleDocument
    ? "Shared document"
    : isSharedDocument(c)
      ? c.count === 1
        ? "1 entry"
        : c.count + " entries"
      : c.count === 1
        ? "1 response"
        : c.count + " responses";

// An event can have an older imported template or an open native one.
// The link on the Basic identifies both. Preserve the event date as context.
function scheduleName(title: string) {
  const dated = /^(\d{4})\s*-\s*(0[1-9]|1[0-2])\s+(.+)$/.exec(title);
  const name = (dated?.[3] || title).replace(/^HL7 FHIR (?=Connectathon \d+$)/, "");
  const month =
    dated && new Date(+dated[1], +dated[2] - 1).toLocaleDateString("en-US", { month: "long", year: "numeric" });
  return { label: name + " · Session proposals", month };
}

function ContextLinks({ c, space, specific }: { c: CollectionRow; space: string; specific: boolean }) {
  const schedule = c.eventTitle && c.event ? scheduleName(c.eventTitle) : undefined;
  const title = schedule?.label || (specific ? c.homeTitle : c.title);
  const subtitle = schedule ? [space, schedule.month, "View schedule"] : [space, specific ? c.title : "Imported"];
  return (
    <>
      <div>
        <Link className="fc-pool" to={schedule ? schedulePath(c.event!) : collectionPath(c.id)}>
          <strong>
            {schedule && <CalendarDays size={16} aria-hidden="true" />}
            {title}
          </strong>
        </Link>
        <small>{subtitle.filter(Boolean).join(" · ")}</small>
      </div>
      <div>
        {schedule ? (
          <Link className="fc-home" to={collectionPath(c.id)}>
            <ClipboardList size={14} aria-hidden="true" />
            Responses and details
          </Link>
        ) : c.space ? (
          <Link className="fc-home" to={pageUrl({ id: c.home, title: c.homeTitle })} title={c.homeTitle}>
            <FileText size={14} aria-hidden="true" />
            {specific || c.homeTitle.toLowerCase() === c.title.toLowerCase() ? "View wiki page" : c.homeTitle}
          </Link>
        ) : (
          c.homeTitle
        )}
      </div>
    </>
  );
}

export const shortVersion = (value?: string) => (value && value.length > 14 ? value.slice(0, 8) : value);
export const Status = ({ value }: { value: string }) => <span className={"fc-status fc-" + value}>{value}</span>;
const contains = (text: string, ...values: unknown[]) => {
  const haystack = values.join(" ").toLowerCase();
  return text
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .every((word) => haystack.includes(word));
};

const statusOrder = { open: 0, scheduled: 1, closed: 2, archived: 3 };

export function FormDirectory({ spaceKey }: { spaceKey?: string } = {}) {
  const { params, text, search } = useListFilters(spaceKey ? `forms:${spaceKey}` : "forms"),
    spaces = useWorkspace((s) => s.spaces),
    me = useWorkspace((s) => s.me);
  const home = params.get("home") || "",
    key = spaceKey || params.get("space") || "",
    space = spaces.find((s) => s.key === key);
  const basePath = spaceKey ? `/s/${spaceKey}/forms` : "/forms";
  const templates = params.get("tab") === "templates" || params.get("mine") === "1";
  const status = params.get("status") || "",
    sort = params.get("sort") || "",
    mine = !!me && params.get("mine") === "1";
  const page = useData(home, (s) => loadHome(home, s));
  const legacyTemplate = !params.has("tab") && home ? page.data?.template : undefined;
  const pages =
    !templates &&
    (params.get("tab") === "pages" ||
      !!legacyTemplate ||
      (!params.has("tab") && !home && !params.has("status") && !params.has("sort") && !params.has("q")));
  const needCollections = !pages && (!templates || !!(key || home));
  const templatesMode: "collections" | "all" | "only" = templates
    ? key || home
      ? "all"
      : "only"
    : "collections";
  const dirKey =
    pages || (home && !params.has("tab") && !page.data)
      ? ""
      : `forms-dir:${templatesMode}:${needCollections ? home : ""}`;
  const { data: dirData, error: dirError } = useData(dirKey, (signal) =>
    loadFormsDirectory(signal, {
      home: needCollections ? home || undefined : undefined,
      templates: templatesMode,
    }),
  );
  const collections = dirData?.collections;
  const forms = dirData?.forms;
  const ready = templates ? !!forms && (!needCollections || !!collections) : !!forms && !!collections;
  const scoped = collections?.filter((c) => !key || c.space === space?.id);
  const names = new Map(forms?.map((q) => [canonicalOf(q), q]));
  const used = new Set(scoped?.map((c) => c.canonical));
  const family = templateFamilies(forms ?? []);
  const template = family(params.get("template") || "");
  const catalogue = new Map<string, string>();
  const titleCounts = new Map<string, number>();
  for (const c of collections ?? []) {
    if (!c.documentArchive) titleCounts.set(c.title, (titleCounts.get(c.title) || 0) + 1);
  }
  for (const c of scoped ?? []) {
    const form = names.get(c.canonical);
    if (!c.documentArchive && form?.id) catalogue.set(family(form.id), formTitle(form));
  }
  const groups = new Map(spaces.map((s) => [s.id, s.name]));
  const group = (id?: string) => (id && groups.get(id)) || "";
  const [limit, setLimit] = useState(50);
  const qs = forms
    ?.filter(
      (q) =>
        !protectedBallot(q) &&
        !formRoleOf(q) &&
        !q.extension?.some((e) => e.url === EXT_FORM.workflow) &&
        (isArchivedForm(q) || !!ownerOf(q)) &&
        (!mine || ownerOf(q) === me) &&
        (!status || q.status === status) &&
        (!(key || home) || used.has(canonicalOf(q))) &&
        contains(text, formTitle(q), q.publisher, group(spaceOf(q))),
    )
    .sort((a, b) =>
      sort === "name"
        ? formTitle(a).localeCompare(formTitle(b))
        : (b.date || b.meta?.lastUpdated || "").localeCompare(a.date || a.meta?.lastUpdated || ""),
    );
  const isSpecific = (c: CollectionRow) =>
    !!c.space && (titleCounts.get(c.title) ?? 0) > 1 && isArchivedForm(names.get(c.canonical));
  const entryLabel = (c: CollectionRow) =>
    c.eventTitle ? scheduleName(c.eventTitle).label : c.singleDocument || isSpecific(c) ? c.homeTitle : c.title;
  const rows = scoped
    ?.filter(
      (c) =>
        !c.documentArchive &&
        (!template || family(names.get(c.canonical)?.id || "") === template) &&
        (status ? c.status === status : c.status !== "archived") &&
        contains(
          text,
          c.title,
          c.homeTitle,
          c.eventTitle,
          c.eventTitle && "session proposals schedule",
          group(c.space),
          names.get(c.canonical)?.title,
        ),
    )
    .sort(
      (a, b) =>
        (!sort ? statusOrder[a.status] - statusOrder[b.status] : 0) ||
        (sort === "count" ? b.count - a.count : sort === "end" ? (a.end || "~").localeCompare(b.end || "~") : 0) ||
        entryLabel(a).localeCompare(entryLabel(b), undefined, { numeric: true }) ||
        a.homeTitle.localeCompare(b.homeTitle, undefined, { numeric: true }),
    );
  const newLink = pages
    ? filterPath("/pages/new", { space: key, start: "template" })
    : filterPath(templates ? "/forms/new" : collectionPath("new"), {
        space: key,
        home: templates ? "" : home,
      });
  const total = templates ? qs?.length : rows?.length;
  const tab = (name: string) =>
    filterPath(basePath, { tab: name, home: name === "pages" || pages ? "" : home, space: spaceKey ? "" : key });
  if (home && !params.has("tab") && !page.data) return <Wait error={page.error} />;
  return (
    <>
      <PageHeader
        breadcrumb={
          spaceKey && space ? (
            <>
              <Link to={"/s/" + space.key}>{space.name}</Link>
              <span>/</span>
              <span>Forms &amp; requests</span>
            </>
          ) : undefined
        }
        title={spaceKey ? "Forms & requests" : "Forms & requests"}
        documentTitle={spaceKey && space ? `Forms · ${space.name} · Stoke` : "Forms & requests · Stoke"}
        description="Structured request pages, response collections, and reusable form templates."
        actions={
          <Link className="button primary" to={newLink}>
            <Plus size={16} />
            {pages ? "New structured page" : templates ? "New template" : "New collection"}
          </Link>
        }
      />
      <Tabs ariaLabel="Forms">
        <Link aria-current={pages ? "page" : undefined} to={tab("pages")}>
          Structured pages
        </Link>
        <Link aria-current={!pages && !templates ? "page" : undefined} to={tab("collections")}>
          Collections
        </Link>
        <Link aria-current={templates ? "page" : undefined} to={tab("templates")}>
          Templates
        </Link>
      </Tabs>
      {pages ? (
        <StructuredPages initial={legacyTemplate} spaceKey={spaceKey} />
      ) : (
        <>
          {home && (
            <div className="fm-line">
              {page.data ? (
                <span>
                  Managed on <Link to={pageUrl(page.data)}>{page.data.title}</Link>
                </span>
              ) : (
                <Wait error={page.error} />
              )}
              <button
                className="button small"
                onClick={() => replaceFilters({ tab: templates ? "templates" : "collections", home: "" })}
              >
                Remove page filter
              </button>
            </div>
          )}
          <div className="fc-filters">
            <input
              type="search"
              className="input"
              placeholder={templates ? "Find templates or publishers" : "Find collections, pages or templates"}
              aria-label="Find forms"
              value={text}
              onChange={(e) => search(e.target.value)}
            />
            {!templates && (
              <select
                className="input"
                aria-label="Collection template"
                value={template}
                onChange={(e) => replaceFilters({ tab: "collections", template: e.target.value })}
              >
                <option value="">All templates</option>
                {template && !catalogue.has(template) && <option value={template}>Template unavailable</option>}
                {[...catalogue]
                  .sort((a, b) => a[1].localeCompare(b[1]))
                  .map(([id, title]) => (
                    <option key={id} value={id}>
                      {title}
                    </option>
                  ))}
              </select>
            )}
            {!spaceKey && (
            <select
              className="input"
              aria-label="Space"
              value={key}
              onChange={(e) =>
                replaceFilters({
                  tab: templates ? "templates" : "collections",
                  space: e.target.value,
                  template: "",
                  home: "",
                })
              }
            >
              <option value="">All spaces</option>
              {spaces.map((s) => (
                <option key={s.id} value={s.key}>
                  {s.name}
                </option>
              ))}
            </select>
            )}
            <select
              className="input"
              aria-label="Status"
              value={status}
              onChange={(e) => replaceFilters({ status: e.target.value })}
            >
              <option value="">{templates ? "All statuses" : "All except archived"}</option>
              {(templates ? ["active", "draft", "retired"] : ["open", "scheduled", "closed", "archived"]).map(
                (x) => (
                  <option key={x} value={x}>
                    {x[0].toUpperCase() + x.slice(1)}
                  </option>
                ),
              )}
            </select>
            <select
              className="input"
              aria-label="Sort by"
              value={sort}
              onChange={(e) => replaceFilters({ sort: e.target.value })}
            >
              {templates ? (
                <>
                  <option value="">Recently changed</option>
                  <option value="name">Name</option>
                </>
              ) : (
                <>
                  <option value="">Open first</option>
                  <option value="name">Name</option>
                  <option value="count">Most responses</option>
                  <option value="end">Closing soonest</option>
                </>
              )}
            </select>
          </div>
          <div className="fm-line">
            <span className="muted">
              {total !== undefined && ready
                ? `${total} ${templates ? "template" : "collection"}${total === 1 ? "" : "s"}`
                : null}
            </span>
            {!templates && (text || status || template || key) && (
              <button
                className="button quiet small"
                onClick={() => search("", { tab: "collections", status: "", space: "", template: "" })}
              >
                Clear filters
              </button>
            )}
            {templates && me && (
              <label>
                <input
                  type="checkbox"
                  checked={mine}
                  onChange={(e) => replaceFilters({ mine: e.target.checked ? "1" : "", tab: "templates" })}
                />{" "}
                My templates
              </label>
            )}
            {templates && (key || home) && (
              <Link to="/forms?tab=templates">
                Browse all templates <ArrowRight size={13} />
              </Link>
            )}
          </div>
          {!templates && rows?.some((c) => c.eventTitle) && (
            <p className="muted fc-schedule-guide">
              Connectathon track pages describe what teams plan to test. Open a session schedule to see when they
              plan to meet.
            </p>
          )}
          {!ready ? (
            <Wait error={dirError} />
          ) : !total ? (
            <section className="fc-empty">
              {templates ? <ClipboardList /> : <Files />}
              <h2>{templates ? "No matching templates" : "No matching collections"}</h2>
              <p>
                {templates
                  ? "Publish questions to reuse in your collections."
                  : "Start a collection to gather responses on a published page."}
              </p>
              <Link className="button" to={newLink}>
                {templates ? "New template" : "New collection"}
              </Link>
            </section>
          ) : (
            <div className="fc-list">
              {templates ? (
                <>
                  {qs?.slice(0, limit).map((q) => (
                    <Link className="fc-entry" key={q.id} to={"/forms/" + q.id}>
                      <div>
                        <strong>{formTitle(q)}</strong>
                        <small>{q.publisher || "Unlisted publisher"}</small>
                      </div>
                      <div>
                        Version {shortVersion(q.version)}
                        <small>{group(spaceOf(q))}</small>
                      </div>
                      <Status value={q.status} />
                      <span>{(q.date || q.meta?.lastUpdated)?.slice(0, 10)}</span>
                    </Link>
                  ))}
                </>
              ) : (
                rows?.slice(0, limit).map((c) => {
                  const q = names.get(c.canonical);
                  if (c.eventTitle || isArchivedForm(q))
                    return (
                      <div className="fc-entry fc-import" key={c.id}>
                        <ContextLinks c={c} space={group(c.space)} specific={isSpecific(c)} />
                        <Status value={c.status} />
                        <span>{c.count || !isArchivedForm(q) ? responseCount(c) : "No visible responses"}</span>
                      </div>
                    );
                  return (
                    <Link className="fc-entry" key={c.id} to={rowPath(c)}>
                      <div>
                        <strong>{c.singleDocument ? c.homeTitle : c.title}</strong>
                        <small>
                          {[group(c.space), c.singleDocument ? c.title : c.homeTitle].filter(Boolean).join(" · ")}
                        </small>
                      </div>
                      <div>
                        {q ? formTitle(q) : "Template unavailable"} · v{shortVersion(c.canonical.split("|")[1])}
                        <small>{periodLabel(c)}</small>
                      </div>
                      <Status value={c.status} />
                      <span>{responseCount(c)}</span>
                    </Link>
                  );
                })
              )}
              {total > limit && (
                <button className="button" onClick={() => setLimit(limit + 50)}>
                  Show more {templates ? "templates" : "collections"}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </>
  );
}
export function TemplateCollections({ q }: { q: Questionnaire }) {
  const { data, error } = useData("collections:" + q.id, (signal) =>
    directoryCollections(signal, undefined, canonicalOf(q)),
  );
  const grouped = data?.filter((c) => c.documents);
  const histories = data?.filter((c) => c.historyPage);
  const ordinary = data?.filter((c) => !c.documentArchive);
  return (
    <>
      {!!grouped?.length && (
        <Link className="button" to={pagesPath(q.id)}>
          Browse current pages
        </Link>
      )}
      {grouped?.map((c) => (
        <details key={c.id} className="fc-archive">
          <summary>Imported responses ({c.documents!.length})</summary>
          <TemplateDocuments id={c.id} rows={c.documents!} />
        </details>
      ))}
      {!!histories?.length && (
        <section>
          <h2>Page history</h2>
          {histories.map((c) => (
            <Link key={c.id} className="fm-row" to={historyPath({ id: c.home, title: c.homeTitle })}>
              {c.homeTitle}
            </Link>
          ))}
        </section>
      )}
      {((!grouped?.length && !histories?.length) || !!ordinary?.length) && (
        <section>
          <div className="fm-line">
            <h2>Collections</h2>
            {isPageQuestionnaire(q) && (
              <Link className="button primary" to={collectionPath("new") + "?template=" + q.id}>
                Collect responses
              </Link>
            )}
          </div>
          {!data ? (
            <Wait error={error} />
          ) : !data.length ? (
            <p className="muted">No collections use this version yet.</p>
          ) : (
            ordinary?.map((c) =>
              c.eventTitle ? (
                <div key={c.id} className="fc-entry fc-import">
                  <ContextLinks c={c} space="" specific={false} />
                  <Status value={c.status} />
                  <span>{responseCount(c)}</span>
                </div>
              ) : (
                <Link key={c.id} className="fm-row" to={rowPath(c)}>
                  <div>
                    <strong>{c.singleDocument ? c.homeTitle : c.title}</strong>
                    <small>
                      {c.singleDocument ? c.title : c.homeTitle} · {responseCount(c)}
                    </small>
                  </div>
                  <Status value={c.status} />
                </Link>
              ),
            )
          )}
        </section>
      )}
    </>
  );
}
