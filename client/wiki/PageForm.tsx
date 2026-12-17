import { createContext, useContext, lazy, Suspense, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ClipboardList, Pencil } from "lucide-react";
import { Link, useWorkspace } from "../workspace";
import { isArchivedForm } from "../../src/forms/archive";
import { canEditResponse } from "../../src/forms/responsePolicy";
import { type Questionnaire, type QuestionnaireResponse } from "../../src/forms/model";
import { columnsFor, columnTitle, rowsFor, cellText, type Row } from "../../src/forms/summary";
import { loadPageForm, pageFormAnchor, selectedAnswer, type PageFormBlock } from "../../src/wiki/pageForm";
import { all, read } from "../api";
import { useLiveDetail } from "../useData";
import { collectionPath, loadActions, loadHome } from "../forms/collections";
import { archiveValue } from "../forms/archiveValue";
import { type Collection, isSharedDocument } from "../../src/forms/collection";
import { isPageQuestionnaire } from "../../src/forms/pageEligibility";
import { Overlay } from "./Overlay";

const Answer = lazy(async () => ({ default: (await import("../forms/Answer")).Answer }));

// Capture one version on open. Background refreshes must never advance the
// response ETag underneath the editor or silently replace a collaborator's work.
function EditDocument({
  q,
  qr,
  collection,
}: {
  q: Questionnaire;
  qr: QuestionnaireResponse;
  collection: Collection;
}) {
  const [editing, edit] = useState<{ q: Questionnaire; qr: QuestionnaireResponse; collection: Collection }>();
  const [busy, setBusy] = useState(false);
  const dirty = useRef(false);
  function close() {
    if (busy || (dirty.current && !confirm("Discard your unsaved form changes?"))) return;
    edit(undefined);
  }
  return (
    <>
      <button
        className="button small"
        type="button"
        onClick={() => {
          dirty.current = false;
          edit({ q, qr, collection });
        }}
      >
        <Pencil aria-hidden /> Edit form
      </button>
      {editing &&
        createPortal(
          <Overlay heading={editing.collection.title} close={close} busy={busy}>
            <div
              className="folio-form"
              onChangeCapture={() => {
                dirty.current = true;
              }}
              onClickCapture={(e) => {
                if ((e.target as Element).closest('button[type="button"]')) dirty.current = true;
              }}
            >
              <Suspense fallback={<p role="status">Opening form…</p>}>
                <Answer {...editing} onBusyChange={setBusy} onSaved={() => edit(undefined)} />
              </Suspense>
            </div>
          </Overlay>,
          document.body,
        )}
    </>
  );
}

function Inline({
  q,
  collection,
  open,
  reason,
  returnTo,
}: {
  q: Questionnaire;
  collection: Collection;
  open: boolean;
  reason?: string;
  returnTo: string;
}) {
  // Keep the original questions while input is in flight. A live close or
  // upgrade must never replace the answers that someone is still typing.
  const [draft, retain] = useState<{ q: Questionnaire; collection: Collection }>();
  if (!draft && !open) return <div>{reason || "This collection is not accepting submissions."}</div>;
  const current = draft ?? { q, collection };
  return (
    <div
      onInput={() => {
        if (!draft) retain(current);
      }}
    >
      {draft && (!open || collection.questionnaire !== draft.collection.questionnaire) && (
        <p role="alert">
          This collection changed. Your answers are still here. Copy them before leaving the page.
        </p>
      )}
      <Suspense fallback={<p role="status">Opening form…</p>}>
        <Answer {...current} returnTo={returnTo} />
      </Suspense>
    </div>
  );
}

// Keep the original table anchor on a capture page. Its rows are already
// rendered by the linked session schedule. Historical views stay independent.
export const SessionPanels = createContext<string[]>([]);
export function PageForm({ block, preview = false }: { block: PageFormBlock; preview?: boolean }) {
  const me = useWorkspace((s) => s.me);
  const scheduled = useContext(SessionPanels).includes(block.collection?.slice(6) || "") && block.view === "table" && !preview;
  const denied = block.view === "unavailable";
  const { data, error, retry } = useLiveDetail(denied || scheduled ? "" : JSON.stringify(block), async (signal) => {
    const loaded = await loadPageForm(block, {
      read: (path) => read(path, signal),
      all: (path) => all(path, signal),
    });
    const [actions, home] = await Promise.all([
      loadActions(loaded.collection.id, signal),
      loadHome(loaded.collection.home, signal),
    ]);
    return { ...loaded, actions, home };
  });
  const [index, setIndex] = useState(1);
  const group = pageFormAnchor(block);
  const anchor = pageFormAnchor(block, index);
  const section = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = section.current;
    if (!el || preview) return;
    const root = el.closest(".folio-article") || document;
    const siblings = Array.from(root.querySelectorAll('[data-form-placement="' + group + '"]'));
    const occurrence = siblings.indexOf(el) + 1;
    if (occurrence !== index) setIndex(occurrence);
    else if ((data || scheduled) && location.hash === "#" + anchor) el.scrollIntoView({ block: "start" });
  }, [!!data, preview, anchor, group, index, scheduled]);

  if (scheduled) {
    const to = new URL(location.href);
    to.searchParams.set("sessions", "1");
    return (
      <section id={anchor} ref={section} data-form-placement={group} className="page-form page-form-message">
        <Link to={to.pathname + to.search + "#sessions"}>Browse the session schedule</Link>
      </section>
    );
  }
  if (!data || denied)
    return (
      <section ref={section} data-form-placement={group} className="page-form page-form-message" role="status">
        <ClipboardList aria-hidden />
        {denied ? (
          "These form responses are unavailable."
        ) : error ? (
          <>
            This form or its responses couldn’t be loaded for your account.
            <button type="button" className="button small" onClick={retry}>
              Retry
            </button>
          </>
        ) : (
          "Loading form…"
        )}
      </section>
    );

  const { q, versions, responses, collection, home, actions } = data;
  const shared = isSharedDocument(collection);
  const path = collectionPath(collection.id);
  const returnTo = location.pathname + location.search + "#" + anchor;
  const back = "returnTo=" + encodeURIComponent(returnTo);
  const rows = rowsFor(responses);
  const selected = selectedAnswer(block, responses);
  const preferred = rows.find((row) => row.qr === selected);
  const template = (row: Row) => versions.get(row.qr.questionnaire!)!;
  const display = (form: Questionnaire, value: string) => (isArchivedForm(form) ? archiveValue(value) : value);
  const columns = (form: Questionnaire) => {
    const fields = columnsFor([form]);
    if (!block.columns) return fields;
    const byId = new Map(fields.map((f) => [f.linkId, f]));
    return block.columns.flatMap((id) => byId.get(id) ?? []);
  };
  const view = block.view;
  const canSubmit = actions.submit && !!me && !preview && !block.response && isPageQuestionnaire(q);

  function responseLink(row: Row) {
    const edit = actions.amend && canEditResponse(template(row), row.qr, me, collection);
    if (edit && shared) return <EditDocument q={template(row)} qr={row.qr} collection={collection} />;
    return (
      <Link to={"/responses/" + row.qr.id + (edit ? "?edit=1&" + back : "")}>
        {edit ? "Edit response" : "View response"}
      </Link>
    );
  }
  function answers(row: Row) {
    const form = template(row);
    const pairs = columns(form).flatMap((column) => {
      const value = cellText(row.cells.get(column.linkId));
      return value
        ? [
            <div key={column.linkId}>
              <dt>{columnTitle(column)}</dt>
              <dd>{display(form, value)}</dd>
            </div>,
          ]
        : [];
    });
    return (
      <div key={row.qr.id} className="page-form-record">
        {!block.response && (
          <div className="fm-line">
            {row.qr.authored && <time>{row.qr.authored.slice(0, 10)}</time>}
            {versions.size > 1 && <span>Version {form.version}</span>}
            {responseLink(row)}
          </div>
        )}
        {pairs.length ? (
          <dl>{pairs}</dl>
        ) : shared ? (
          <span className="muted">No answers yet.{actions.amend && me ? " Choose Edit form to start." : ""}</span>
        ) : (
          <div>No visible answers in this view.</div>
        )}
      </div>
    );
  }

  // Keep version-specific tables separate. An omitted column never implies a
  // blank answer to a question that did not exist in the submitted version.
  function table(form: Questionnaire) {
    const fields = columns(form);
    const records = rows.filter((row) => template(row) === form);
    if (!records.length) return null;
    return (
      <div key={form.id} className="page-form-scroll" tabIndex={0} role="region" aria-label={collection.title}>
        <table>
          {versions.size > 1 && (
            <caption>
              Version {form.version} · {records.length} responses
            </caption>
          )}
          <thead>
            <tr>
              {fields.map((c) => (
                <th key={c.linkId} scope="col">
                  {columnTitle(c)}
                </th>
              ))}
              <th scope="col">Response</th>
            </tr>
          </thead>
          <tbody>
            {records.map((row) => (
              <tr key={row.qr.id}>
                {fields.map((c) => (
                  <td key={c.linkId}>{display(form, cellText(row.cells.get(c.linkId))) || "—"}</td>
                ))}
                <td>{responseLink(row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  function content() {
    if (view === "register" || view === "inline" || view === "definition") {
      if (view === "definition")
        return (
          <div>
            <Link to={"/forms/" + q.id}>View form</Link>
          </div>
        );
      if (preview)
        return (
          <div>
            {view === "inline" ? "Inline form" : "Fill out button"} · {actions.status}
          </div>
        );
      if (view === "inline")
        return (
          <Inline
            key={collection.id + ":" + me}
            q={q}
            collection={collection}
            returnTo={returnTo}
            open={canSubmit}
            reason={actions.reason}
          />
        );
      return canSubmit ? null : <div>{actions.reason || "This collection is not accepting submissions."}</div>;
    }
    if (!rows.length)
      return <div>{shared ? "No entries yet." : "No submitted responses are available to you."}</div>;
    if (view === "table") return [...versions.values()].map(table);
    if (view === "history")
      return (
        <details>
          <summary>History ({rows.length})</summary>
          {rows.map(answers)}
        </details>
      );
    if (view === "list") return rows.map(answers);
    if (!preferred)
      return (
        <>
          <div role="status">
            {block.preferred ? "The selected response is unavailable." : "No current response selected."}
          </div>
          {rows.map(answers)}
        </>
      );
    return (
      <>
        {answers(preferred)}
        {rows.length > 1 && (
          <details>
            <summary>Other responses ({rows.length - 1})</summary>
            {rows.filter((row) => row !== preferred).map(answers)}
          </details>
        )}
      </>
    );
  }

  return (
    <section
      ref={section}
      data-form-placement={group}
      id={preview ? undefined : anchor}
      className="page-form"
      aria-label={collection.title}
    >
      <div className="page-form-title">
        <ClipboardList aria-hidden />
        <strong>
          <Link
            to={
              shared && block.response && preferred
                ? "/responses/" + preferred.qr.id + "?" + back
                : path + "?" + back
            }
          >
            {collection.title}
          </Link>
        </strong>
        {(view === "table" || view === "list") && (
          <span>
            {rows.length} {rows.length === 1 ? "response" : "responses"}
          </span>
        )}
        {block.response && preferred && responseLink(preferred)}
        {canSubmit && view !== "inline" && (
          <Link className="button small" to={path + "?fill=1&" + back}>
            {shared ? "Add entry" : "Fill out"}
          </Link>
        )}
      </div>
      <div className="page-form-meta">
        <span>{shared ? (block.response ? "Shared form" : "Shared register") : actions.status}</span>
        {(!shared || !block.response) && <Link to={"/pages/" + home.id}>{home.title}</Link>}
        {shared && (
          <small>
            Saved changes are public immediately.{" "}
            {actions.amend ? (
              <>
                Editors of <strong>{home.title}</strong> can update these answers.
              </>
            ) : null}
          </small>
        )}
        {(!shared || !block.response) && actions.manage && !preview && (
          <Link to={path + "?tab=settings&" + back}>{shared ? "Manage register" : "Manage submissions"}</Link>
        )}
        {collection.visibility === "private" && (
          <small>Only authors and collection managers can read each response.</small>
        )}
        {error && (
          <small role="alert">
            Couldn’t refresh.{" "}
            <button type="button" className="button small" onClick={retry}>
              Retry
            </button>
          </small>
        )}
        {actions.reason && !["inline", "register"].includes(view) && <small>{actions.reason}</small>}
      </div>
      {content()}
    </section>
  );
}
