// Responses to a form: per-question summaries, a table (one column per question, sections
// flattened), CSV export, a read-only view of one response, and $validate against its form.
import React, { useEffect, useMemo, useRef, useState } from "react";
import { formVersions, listResponses, validateResponse, type ValidationIssue } from "./api";
import { formTitle, type Questionnaire, type QuestionnaireResponse } from "./model";
import { ResponseView } from "./ResponseView";
import { cellText, columnsFor, rowsFor, summarize, toCsv, type Column, type Row, type Summary } from "./summary";
import { useShowFhir } from "../settings";
import { Link } from "../router";

export interface FormResponsesProps {
  /** Any version of the form; responses to every version with the same url are shown. */
  questionnaire: Questionnaire;
  /** Only responses to this exact version (default false: all versions). */
  thisVersionOnly?: boolean;
  /** Display name for a response's author (Practitioner id, or undefined for anonymous). */
  authorName?: (id: string | undefined, qr: QuestionnaireResponse) => string;
  /** Pre-loaded responses (skips the search), e.g. when the caller already has them. */
  responses?: QuestionnaireResponse[];
  /** Extra per-response content (e.g. "→ SIA-17"), shown next to the author in the table and on the open response. */
  badge?: (qr: QuestionnaireResponse) => React.ReactNode;
  /** Shown above the summaries, after the response count (e.g. "4 responses became issues"). */
  note?: React.ReactNode;
}

const defaultName = (id: string | undefined, qr: QuestionnaireResponse) => qr.author?.display ?? id ?? "Anonymous";
const authorId = (qr: QuestionnaireResponse) => qr.author?.reference?.replace(/^Practitioner\//, "");
const shortDate = (iso?: string) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

export function FormResponses({ questionnaire: q, thisVersionOnly, authorName = defaultName, responses: given, badge, note }: FormResponsesProps) {
  const [versions, setVersions] = useState<Questionnaire[]>([q]);
  const [qrs, setQrs] = useState<QuestionnaireResponse[] | null>(given ?? null);
  const [error, setError] = useState<string | null>(null);
  const [drafts, setDrafts] = useState(false);
  const [view, setView] = useState<"summary" | "table">("summary");
  const [open, setOpen] = useState<QuestionnaireResponse | null>(null);
  const [find, setFind] = useState("");
  const [page, setPage] = useState(0);
  const canonical = thisVersionOnly || !q.url ? `${q.url}|${q.version}` : q.url;

  useEffect(() => {
    let live = true;
    setError(null);
    if (q.url && !thisVersionOnly) formVersions(q.url).then((vs) => live && vs.length && setVersions(vs)).catch(() => {});
    if (!given) listResponses(canonical).then((r) => live && setQrs(r)).catch((e) => live && setError(String(e?.message ?? e)));
    return () => { live = false; };
  }, [canonical, given]);

  const shown = useMemo(() => (qrs || []).filter((r) => drafts || r.status === "completed" || r.status === "amended"), [qrs, drafts]);
  const nDrafts = (qrs || []).filter((r) => r.status === "in-progress").length;
  const columns = useMemo(() => columnsFor(versions), [versions]);
  const name = (qr: QuestionnaireResponse) => authorName(authorId(qr), qr);
  // The list pattern every list shares: the scope (this form) fixed, your words narrowing it, pages of PAGE.
  const all = useMemo(() => rowsFor(shown), [shown]);
  const rows = useMemo(() => {
    const w = find.trim().toLowerCase();
    return w ? all.filter((r) => name(r.qr).toLowerCase().includes(w) || [...r.cells.values()].some((v) => cellText(v).toLowerCase().includes(w))) : all;
  }, [all, find]);
  useEffect(() => setPage(0), [find, drafts]);
  const PAGE = 50;
  const paged = rows.slice(page * PAGE, page * PAGE + PAGE);
  const formFor = (qr: QuestionnaireResponse) => {
    const v = qr.questionnaire?.split("|")[1];
    return versions.find((x) => x.version === v) ?? versions[versions.length - 1] ?? q;
  };

  const download = () => {
    const blob = new Blob(["﻿" + toCsv(columns, rows, name)], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${(q.title || q.name || "responses").replace(/[^A-Za-z0-9]+/g, "-").toLowerCase()}-responses.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  if (error) return <p className="ff-notice error" role="alert">Could not load responses: {error}</p>;
  if (!qrs) return <p className="muted">Loading responses…</p>;
  return (
    <div className="fr">
      <div className="fr-bar">
        <input className="input fr-find" type="search" placeholder="Filter by name or answer" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Filter responses" />
        <p className="fr-count"><b>{rows.length}</b>{find ? ` of ${all.length}` : ""} {all.length === 1 ? "response" : "responses"}
          {versions.length > 1 && !thisVersionOnly && <span className="muted"> to {versions.length} versions</span>}
        </p>
        {nDrafts > 0 && <label className="check-label"><input type="checkbox" checked={drafts} onChange={(e) => setDrafts(e.target.checked)} /> Include {nDrafts} unsubmitted draft{nDrafts === 1 ? "" : "s"}</label>}
        <button type="button" className="btn btn-sm" onClick={download} disabled={!rows.length}>Download CSV</button>
      </div>
      {note}
      <div className="fb-tabs" role="tablist" aria-label="Responses view">
        <button role="tab" aria-selected={view === "summary"} className={`fb-tab ${view === "summary" ? "on" : ""}`} onClick={() => setView("summary")}>Summary</button>
        <button role="tab" aria-selected={view === "table"} className={`fb-tab ${view === "table" ? "on" : ""}`} onClick={() => setView("table")}>Table</button>
      </div>
      {!rows.length ? <p className="muted fr-empty">{find ? "No response matches." : "No responses yet."}</p>
        : view === "summary" ? <Summaries columns={columns} rows={rows} name={name} onOpen={setOpen} />
        : <>
          <Table columns={columns} rows={paged} name={name} onOpen={setOpen} openId={open?.id} badge={badge} />
          {rows.length > PAGE && <div className="pager"><button className="btn btn-sm" disabled={!page} onClick={() => setPage(page - 1)}>← Previous</button><span className="muted small">{page * PAGE + 1}–{Math.min(rows.length, page * PAGE + PAGE)} of {rows.length}</span><button className="btn btn-sm" disabled={(page + 1) * PAGE >= rows.length} onClick={() => setPage(page + 1)}>Next {PAGE} →</button></div>}
        </>}
      {open && <OpenResponse qr={open} form={formFor(open)} name={name(open)} onClose={() => setOpen(null)} badge={badge} />}
    </div>
  );
}

function Table({ columns, rows, name, onOpen, openId, badge }: { columns: Column[]; rows: Row[]; name: (qr: QuestionnaireResponse) => string; onOpen: (qr: QuestionnaireResponse) => void; openId?: string; badge?: (qr: QuestionnaireResponse) => React.ReactNode }) {
  return (
    <div className="fr-table-wrap" tabIndex={0} role="region" aria-label="Responses table (scrolls sideways)">
      <table className="fr-table">
        <thead>
          <tr>
            <th scope="col" className="fr-sticky">Response</th>
            <th scope="col">Status</th>
            {columns.map((c) => (
              <th scope="col" key={c.linkId} title={c.linkId}>
                {c.sections.length > 0 && <span className="fr-sec">{c.sections.join(" › ")} › </span>}{c.label}
                {c.onlyInVersions && <span className="fr-ver"> (v{c.onlyInVersions.join(", v")})</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.qr.id} className={openId === r.qr.id ? "on" : ""}>
              <th scope="row" className="fr-sticky">
                <button type="button" className="link-btn fr-open" onClick={() => onOpen(r.qr)}>{name(r.qr)}</button>
                <div className="muted small">{shortDate(r.qr.authored)}{r.version ? ` · v${r.version}` : ""}</div>
                {badge?.(r.qr)}
              </th>
              <td>{r.qr.status === "in-progress" ? "Draft" : r.qr.status === "amended" ? "Amended" : "Submitted"}</td>
              {columns.map((c) => <td key={c.linkId}><span className="fr-cell">{cellText(r.cells.get(c.linkId))}</span></td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Summaries({ columns, rows, name, onOpen }: { columns: Column[]; rows: Row[]; name: (qr: QuestionnaireResponse) => string; onOpen: (qr: QuestionnaireResponse) => void }) {
  return (
    <div className="fr-sums">
      {columns.map((c) => (
        <section className="fr-sum" key={c.linkId} aria-labelledby={`fr-h-${c.linkId}`}>
          <h3 id={`fr-h-${c.linkId}`} className="fr-sum-h">{c.sections.length > 0 && <span className="fr-sec">{c.sections.join(" › ")} › </span>}{c.label}</h3>
          <SummaryBody s={summarize(c.item, rows)} total={rows.length} name={name} onOpen={onOpen} />
        </section>
      ))}
    </div>
  );
}

const pct = (n: number, d: number) => (d ? Math.round((100 * n) / d) : 0);
const num = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ""));

function Bars({ bars, of, caption }: { bars: { label: string; count: number; other?: boolean }[]; of: number; caption: string }) {
  const max = Math.max(1, ...bars.map((b) => b.count));
  return (
    <table className="fr-bars">
      <caption className="sr-only">{caption}</caption>
      <tbody>
        {bars.map((b, n) => (
          <tr key={n}>
            <th scope="row" className="fr-bar-label">{b.label}{b.other && <span className="muted"> (other)</span>}</th>
            <td className="fr-bar-cell">
              <span className="fr-bar-track" aria-hidden><span className="fr-bar-fill" style={{ width: `${(100 * b.count) / max}%` }} /></span>
              <span className="fr-bar-num">{b.count} <span className="muted">({pct(b.count, of)}%)</span></span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function SummaryBody({ s, total, name, onOpen }: { s: Summary; total: number; name: (qr: QuestionnaireResponse) => string; onOpen: (qr: QuestionnaireResponse) => void }) {
  const [all, setAll] = useState(false);
  const answered = <p className="muted small">{s.answered} of {total} answered</p>;
  if (!s.answered) return answered;
  switch (s.kind) {
    case "counts":
      return <>{answered}{s.multi && <p className="muted small">Several answers allowed; percentages are of responses that answered.</p>}<Bars bars={s.bars} of={s.answered} caption="Answer counts" /></>;
    case "numbers":
      return (
        <>
          {answered}
          <dl className="fr-stats"><div><dt>Min</dt><dd>{num(s.min)}</dd></div><div><dt>Mean</dt><dd>{num(s.mean)}</dd></div><div><dt>Median</dt><dd>{num(s.median)}</dd></div><div><dt>Max</dt><dd>{num(s.max)}</dd></div></dl>
          <Bars bars={s.bins} of={s.bins.reduce((a, b) => a + b.count, 0)} caption="Histogram" />
        </>
      );
    case "dates":
      return <>{answered}<p>Earliest <b>{s.first}</b>, latest <b>{s.last}</b></p></>;
    case "texts": {
      const list = all ? s.texts : s.texts.slice(0, 5);
      return (
        <>
          {answered}
          <ul className="fr-texts">
            {list.map((t, n) => <li key={n}><span className="fr-text">{t.text}</span> <button type="button" className="link-btn small" onClick={() => onOpen(t.qr)}>{name(t.qr)}</button></li>)}
          </ul>
          {s.texts.length > 5 && <button type="button" className="link-btn small" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${s.texts.length}`}</button>}
        </>
      );
    }
  }
}

function OpenResponse({ qr, form, name, onClose, badge }: { qr: QuestionnaireResponse; form: Questionnaire; name: string; onClose: () => void; badge?: (qr: QuestionnaireResponse) => React.ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const [check, setCheck] = useState<{ busy: boolean; issues?: ValidationIssue[]; error?: string }>({ busy: false });
  const fhirOn = useShowFhir();
  useEffect(() => { setCheck({ busy: false }); ref.current?.focus(); ref.current?.scrollIntoView({ block: "start", behavior: "smooth" }); }, [qr.id]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { const a = document.activeElement; if (e.key === "Escape" && (a === document.body || ref.current?.contains(a))) onClose(); };
    document.addEventListener("keydown", h);
    return () => document.removeEventListener("keydown", h);
  }, [onClose]);
  const validate = async () => {
    setCheck({ busy: true });
    try { setCheck({ busy: false, issues: await validateResponse(qr) }); } catch (e: any) { setCheck({ busy: false, error: String(e?.message ?? e) }); }
  };
  const bad = check.issues?.filter((i) => i.severity === "error" || i.severity === "fatal") ?? [];
  return (
    <section className="fr-open-panel" ref={ref} tabIndex={-1} aria-label={`Response by ${name}`}>
      <div className="fr-open-bar">
        {fhirOn ? <span className="muted small mono">QuestionnaireResponse/{qr.id}</span> : <Link to={`/responses/${qr.id}`} className="small">Response page</Link>}
        {badge?.(qr)}
        <div className="row gap-sm">
          <button type="button" className="btn btn-sm" onClick={() => !check.busy && validate()} aria-busy={check.busy || undefined}>{check.busy ? "Checking…" : fhirOn ? "Check against form ($validate)" : "Check against the form"}</button>
          <button type="button" className="btn btn-sm" onClick={onClose}>Close</button>
        </div>
      </div>
      {check.error && <p className="ff-notice error" role="alert">Could not validate: {check.error}</p>}
      {check.issues && (
        <div className={`fb-check ${bad.length ? "bad" : "good"}`} role="status">
          <b>{fhirOn ? "FHIR server check" : "Server check"} against “{formTitle(form)}” version {form.version}:</b>{" "}
          {check.issues.length === 0 ? "no problems." : <ul>{check.issues.map((i, n) => <li key={n}><b>{i.severity}</b> {i.message}{i.where && fhirOn ? <span className="muted mono small"> at {i.where}</span> : null}</li>)}</ul>}
        </div>
      )}
      <ResponseView response={qr} questionnaire={form} authorName={name} headingLevel={3} />
    </section>
  );
}
