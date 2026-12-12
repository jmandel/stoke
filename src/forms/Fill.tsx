// Renders any R4 Questionnaire for filling in: nested and repeating sections, repeating
// answers, enableWhen / enableBehavior, required checks, draft save and submit; and the SDC
// expressions (src/forms/sdc.ts) with a launch context: initialExpression (the caller passes the
// pre-filled response), calculatedExpression (kept up to date, shown read-only),
// enableWhenExpression and answerExpression. A workflow transition submits through onSubmitResponse.
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "../markdown";
import { requireAccount, setMe, useStore } from "../store";
import { Avatar } from "../ui";
import { saveResponse } from "./api";
import {
  EXT_FORM, applyCalculated, buildItems, canonicalOf, childItems, fillEnv, findItem, formTitle, helpOf, initialState, instanceCount, instancePrefix, isEnabled,
  keyOf, optionAnswer, optionLabel, optionsOf, prefillState, sameAnswer, stateFromResponse, validateState, VALUE_KEY, type FillEnv,
  walkItems, type Answer, type PrefillValues, type FillError, type FillState, type QItem, type Questionnaire, type QuestionnaireResponse,
} from "./model";
import type { LaunchContext } from "./sdc";

export interface FormFillProps {
  questionnaire: Questionnaire;
  /** A saved response to continue (in-progress) or amend (completed). */
  response?: QuestionnaireResponse;
  /** Practitioner id of the person filling it in; leave out for an anonymous response. */
  author?: string;
  /** "Task/<id>" when the form is filled because someone asked for it (stored in the form-request extension). */
  basedOn?: string;
  /** What the response is about, e.g. "Group/track-imaging" for a track page or sign-up. */
  subject?: string;
  /** Starting answers by linkId (client-side $populate); used when no saved response is given. */
  prefill?: PrefillValues;
  /** preview: answers can be entered and checked but are never saved. */
  mode?: "fill" | "preview";
  /** Called after each successful save (draft or submit). */
  onSaved?: (qr: QuestionnaireResponse) => void;
  /** Shown as a "Cancel" button when given. */
  onCancel?: () => void;
  /** Hide the title and description (when the page around the form shows them). */
  hideHeader?: boolean;
  /** Offer "Save draft" (default true; anonymous responses can only be submitted). */
  allowDraft?: boolean;
  /** SDC launch context for the form's expressions (%issue, %user, %space). */
  launchContext?: LaunchContext;
  /** Answers to start from (a $populate result): read into the form, not treated as a saved draft. */
  initial?: QuestionnaireResponse;
  /**
   * Submit somewhere other than a stored response (a workflow transition): resolves to nothing on
   * success, or to errors (per item where the server said which) to show on the form.
   */
  onSubmitResponse?: (qr: QuestionnaireResponse) => Promise<void | { errors: { linkId?: string; message: string }[] }>;
  /** The submit button's label (default Submit). */
  submitLabel?: string;
}

/** An id attribute for an instance key such as "sec#1/q2". */
export const fieldId = (key: string) => `ff-${key.replace(/#/g, "-i").replace(/[^A-Za-z0-9_-]/g, "__")}`;

interface Ctx {
  q: Questionnaire; state: FillState; errors: Map<string, string>; env: FillEnv;
  setAnswers: (key: string, a: Answer[]) => void; setCount: (key: string, n: number, removeAt?: number) => void;
}
const FillCtx = createContext<Ctx>(null as any);

export function FormFill({ questionnaire: q, response, author, basedOn, subject, prefill, mode = "fill", onSaved, onCancel, hideHeader, allowDraft = true, launchContext, initial, onSubmitResponse, submitLabel }: FormFillProps) {
  const lc = launchContext ?? {};
  const fresh = () => applyCalculated(q, initial ? stateFromResponse(q, initial) : prefill ? prefillState(q, prefill) : initialState(q), lc);
  const [state, setRawState] = useState<FillState>(() => (response ? stateFromResponse(q, response) : fresh()));
  // Every change re-applies the calculations (calculatedExpression), so what they show stays current.
  const setState = (f: FillState | ((s: FillState) => FillState)) => setRawState((s) => applyCalculated(q, typeof f === "function" ? f(s) : f, lc));
  const [serverErrors, setServerErrors] = useState<{ linkId?: string; message: string }[]>([]);
  const [saved, setSaved] = useState<QuestionnaireResponse | undefined>(response);
  const [showErrors, setShowErrors] = useState(false);
  const [busy, setBusy] = useState<"draft" | "submit" | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [submitted, setSubmitted] = useState<QuestionnaireResponse | null>(null);
  const summaryRef = useRef<HTMLDivElement>(null);

  const env = useMemo(() => fillEnv(q, state, lc), [q, state, launchContext]);
  const local = useMemo(() => validateState(q, state, env), [q, state, env]);
  // What the server refused (a transition's 422), shown on its item until the answers change.
  const keyOfLink = (linkId?: string) => (linkId ? [...(findItem(q, linkId)?.parents ?? []).map((p) => `${p.linkId}#0`), linkId].join("/") : "");
  const errs: FillError[] = [...local, ...serverErrors.map((e) => ({ key: keyOfLink(e.linkId), linkId: e.linkId ?? "", label: e.linkId ?? "", message: e.message }))];
  const errors = useMemo(() => new Map(showErrors ? errs.filter((e) => e.key).map((e) => [e.key, e.message] as [string, string]) : []), [local, serverErrors, showErrors]);
  useEffect(() => { setServerErrors([]); }, [state]);
  const ctx: Ctx = {
    q, state, errors, env,
    setAnswers: (key, a) => setState((s) => ({ ...s, answers: { ...s.answers, [key]: a } })),
    setCount: (key, n, removeAt) => setState((s) => {
      const answers = { ...s.answers }, groups = { ...s.groups };
      if (removeAt != null) {
        // Shift later instances down by one, so instance numbers stay 0..n-1.
        const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#(\\d+)(/.*)$`);
        const out: Record<string, Answer[]> = {};
        for (const [k, v] of Object.entries(answers)) {
          const m = re.exec(k);
          if (!m) { out[k] = v; continue; }
          const i = +m[1];
          if (i === removeAt) continue;
          out[i > removeAt ? `${key}#${i - 1}${m[2]}` : k] = v;
        }
        return { answers: out, groups: { ...groups, [key]: n } };
      }
      return { answers, groups: { ...groups, [key]: n } };
    }),
  };

  const build = (status: QuestionnaireResponse["status"]): QuestionnaireResponse => ({
    resourceType: "QuestionnaireResponse",
    ...(saved?.id ? { id: saved.id, meta: saved.meta } : {}),
    questionnaire: canonicalOf(q),
    status,
    ...(author ? { author: { reference: `Practitioner/${author}` } } : {}),
    ...(basedOn ? { extension: [{ url: EXT_FORM.request, valueReference: { reference: basedOn } }] } : saved?.extension ? { extension: saved.extension } : {}),
    ...(subject ? { subject: { reference: subject } } : saved?.subject ? { subject: saved.subject } : {}),
    item: buildItems(q, state, env),
  });

  async function save(kind: "draft" | "submit") {
    setNotice(null);
    if (kind === "submit") {
      setShowErrors(true);
      if (errs.length) { requestAnimationFrame(() => summaryRef.current?.focus()); return; }
    }
    if (mode === "preview") { setNotice({ kind: "ok", text: kind === "submit" ? "All required questions are answered. (Preview: nothing was saved.)" : "Preview: nothing was saved." }); return; }
    if (onSubmitResponse) {
      setBusy("submit");
      try {
        const { author: _a, extension: _e, ...qr } = build("completed");
        const out = await onSubmitResponse(qr as QuestionnaireResponse);
        if (out?.errors?.length) {
          setServerErrors(out.errors);
          setShowErrors(true);
          requestAnimationFrame(() => summaryRef.current?.focus());
        }
      } catch (e: any) {
        setNotice({ kind: "error", text: e?.message ?? String(e) });
      } finally { setBusy(null); }
      return;
    }
    const wasDone = saved?.status === "completed" || saved?.status === "amended";
    const status = kind === "draft" ? "in-progress" : wasDone ? "amended" : "completed";
    setBusy(kind);
    try {
      const out = await saveResponse(build(status));
      setSaved(out);
      onSaved?.(out);
      if (kind === "submit") setSubmitted(out);
      else setNotice({ kind: "ok", text: `Draft saved ${new Date().toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}. You can come back to it later.` });
    } catch (e: any) {
      setNotice({ kind: "error", text: `Could not save: ${e?.message ?? e}` });
    } finally { setBusy(null); }
  }

  if (submitted) {
    return (
      <div className="ff ff-done" role="status">
        <h2>{submitted.status === "amended" ? "Response updated" : "Response submitted"}</h2>
        <p className="muted">Thanks. Your answers to “{formTitle(q)}” were saved as <code>QuestionnaireResponse/{submitted.id}</code>.</p>
        <div className="row gap-sm">
          <button className="btn" onClick={() => { setSubmitted(null); setSaved(undefined); setState(fresh()); setShowErrors(false); }}>Fill out again</button>
          {onCancel && <button className="btn" onClick={onCancel}>Done</button>}
        </div>
      </div>
    );
  }

  const retired = q.status === "retired" && !(saved?.status === "in-progress");
  return (
    <FillCtx.Provider value={ctx}>
      <form className="ff" noValidate onSubmit={(e) => { e.preventDefault(); save("submit"); }} aria-label={formTitle(q)}>
        {!hideHeader && (
          <header className="ff-head">
            <h1 className="ff-title">{formTitle(q)}</h1>
            {q.description && <Markdown className="ff-desc" text={q.description} />}
          </header>
        )}
        {mode === "preview" && <p className="ff-banner">Preview. Answers are not saved.</p>}
        {retired && mode !== "preview" && <p className="ff-banner">This form is retired and no longer takes responses.</p>}
        {saved?.status === "in-progress" && mode !== "preview" && <p className="ff-banner">Continuing your draft from {new Date(saved.authored ?? saved.meta?.lastUpdated).toLocaleString()}.</p>}
        {hasRequired(q) && <p className="muted small">Questions marked <span className="ff-req" aria-hidden>*</span> are required.</p>}
        {showErrors && errs.length > 0 && (
          <div className="ff-errors" ref={summaryRef} tabIndex={-1} role="alert" aria-labelledby="ff-errors-h">
            <h2 id="ff-errors-h">{errs.length === 1 ? "1 answer needs attention" : `${errs.length} answers need attention`}</h2>
            <ul>{errs.map((e) => <li key={e.key + e.message}><a href={`#${fieldId(e.key)}`} onClick={(ev) => { ev.preventDefault(); focusField(e); }}>{e.message}</a></li>)}</ul>
          </div>
        )}
        <Items items={q.item} prefix="" />
        {notice && <p className={`ff-notice ${notice.kind}`} role={notice.kind === "error" ? "alert" : "status"}>{notice.text}</p>}
        {!retired && (
          <div className="ff-actions">
            <button type="submit" className="btn btn-primary" disabled={!!busy}>{busy === "submit" ? "Saving…" : mode === "preview" ? "Check answers" : submitLabel ?? (saved?.status === "completed" || saved?.status === "amended" ? "Save changes" : "Submit")}</button>
            {mode === "fill" && allowDraft && !onSubmitResponse && !(saved?.status === "completed" || saved?.status === "amended") && <button type="button" className="btn" disabled={!!busy} onClick={() => save("draft")}>{busy === "draft" ? "Saving…" : "Save draft"}</button>}
            {onCancel && <button type="button" className="btn" onClick={onCancel}>Cancel</button>}
            {mode === "fill" && !onSubmitResponse && <SubmittingAs />}
          </div>
        )}
      </form>
    </FillCtx.Provider>
  );
}

function hasRequired(q: Questionnaire) { let r = false; walkItems(q.item, (i) => { if (i.required) r = true; }); return r; }

function focusField(e: FillError) {
  const el = document.getElementById(fieldId(e.key));
  if (!el) return;
  const target = el.matches("input, select, textarea") ? el : el.querySelector<HTMLElement>("input, select, textarea, button") ?? el;
  el.scrollIntoView({ block: "center" });
  target.focus();
}

function Items({ items, prefix }: { items?: QItem[]; prefix: string }) {
  return <>{(items || []).map((i) => <ItemView key={i.linkId} item={i} prefix={prefix} />)}</>;
}

function ItemView({ item, prefix }: { item: QItem; prefix: string }) {
  const { q, state, env } = useContext(FillCtx);
  const key = keyOf(prefix, item.linkId);
  if (!isEnabled(q, item, key, state, new Set(), env)) return null;
  if (item.type === "display") return <div className="ff-display"><Markdown text={item.text ?? ""} /></div>;
  if (item.type === "group") return <Group item={item} k={key} />;
  return <Question item={item} k={key} />;
}

function Group({ item, k }: { item: QItem; k: string }) {
  const { state, setCount, errors } = useContext(FillCtx);
  const n = item.repeats ? instanceCount(state, k) : 1;
  const err = errors.get(k);
  return (
    <fieldset className={`ff-group ${err ? "has-error" : ""}`} id={fieldId(k)} data-key={k} aria-describedby={err ? `${fieldId(k)}-err` : undefined}>
      <legend className="ff-group-title">{item.text}{item.required && <Req />}</legend>
      {err && <p className="ff-error" id={`${fieldId(k)}-err`}>{err}</p>}
      {Array.from({ length: n }, (_, i) => (
        <div className={item.repeats ? "ff-instance" : "ff-group-body"} key={i} role={item.repeats ? "group" : undefined} aria-label={item.repeats ? `${item.text ?? "Section"} ${i + 1}` : undefined}>
          {item.repeats && n > 1 && (
            <div className="ff-instance-head">
              <span className="muted small">{item.text} {i + 1}</span>
              <button type="button" className="btn btn-sm" onClick={() => setCount(k, n - 1, i)}>Remove {item.text ? `“${item.text}” ${i + 1}` : `entry ${i + 1}`}</button>
            </div>
          )}
          <Items items={item.item} prefix={instancePrefix(k, i)} />
        </div>
      ))}
      {item.repeats && <button type="button" className="btn btn-sm ff-add" onClick={() => setCount(k, n + 1)}>+ Add another{item.text ? ` “${item.text}”` : ""}</button>}
    </fieldset>
  );
}

const Req = () => <><span className="ff-req" aria-hidden> *</span><span className="sr-only"> (required)</span></>;

function Question({ item, k }: { item: QItem; k: string }) {
  const { state, errors, setAnswers } = useContext(FillCtx);
  const id = fieldId(k);
  const err = errors.get(k);
  const help = helpOf(item);
  const describedBy = [help ? `${id}-help` : "", err ? `${id}-err` : ""].filter(Boolean).join(" ") || undefined;
  const answers = state.answers[k] || [];
  const set = (a: Answer[]) => setAnswers(k, a);
  const { q, env } = useContext(FillCtx);
  const asGroup = item.type === "boolean" || ((item.type === "choice" || item.type === "open-choice") && (item.repeats || optionsOf(q, item, env).length <= 6));
  const label = <>{item.text || item.linkId}{item.required && <Req />}</>;
  const extra = (
    <>
      {help && <p className="ff-help" id={`${id}-help`}>{help}</p>}
      {err && <p className="ff-error" id={`${id}-err`}>{err}</p>}
    </>
  );
  const children = childItems(item);
  const body = asGroup ? (
    <fieldset className="ff-q ff-q-set" id={id} aria-describedby={describedBy} aria-invalid={err ? true : undefined}>
      <legend className="ff-label">{label}</legend>
      {extra}
      <Control item={item} id={id} answers={answers} set={set} describedBy={describedBy} invalid={!!err} />
    </fieldset>
  ) : (
    <div className="ff-q">
      <label className="ff-label" htmlFor={id}>{label}</label>
      {extra}
      <Control item={item} id={id} answers={answers} set={set} describedBy={describedBy} invalid={!!err} />
    </div>
  );
  return (
    <div className={`ff-item ${err ? "has-error" : ""}`} data-key={k}>
      {body}
      {children.length > 0 && <div className="ff-nested"><Items items={children} prefix={instancePrefix(k, 0)} /></div>}
    </div>
  );
}

interface ControlProps { item: QItem; id: string; answers: Answer[]; set: (a: Answer[]) => void; describedBy?: string; invalid: boolean }

function Control(p: ControlProps) {
  const { item } = p;
  const { q, env } = useContext(FillCtx);
  if (item.type === "boolean") return <BooleanControl {...p} />;
  if (item.type === "open-choice" && !optionsOf(q, item, env).length) {
    // "Choice or other" with no choices (a free list of versions, artifacts): text answers.
    const asText = { ...item, type: "string" as const };
    return item.repeats ? <RepeatingInputs {...p} item={asText} /> : <SingleInput {...p} item={asText} value={p.answers[0]} onChange={(a) => p.set(a ? [a] : [])} />;
  }
  if (item.type === "choice" || item.type === "open-choice") return <ChoiceControl {...p} />;
  if (item.type === "reference") return <ReferenceInput {...p} />;
  if (item.repeats) return <RepeatingInputs {...p} />;
  return <SingleInput {...p} value={p.answers[0]} onChange={(a) => p.set(a ? [a] : [])} />;
}

function BooleanControl({ item, id, answers, set, invalid }: ControlProps) {
  const v = answers[0]?.valueBoolean;
  return (
    <div className="ff-options ff-inline" role="radiogroup" aria-required={item.required || undefined} aria-invalid={invalid || undefined}>
      {[true, false].map((b) => (
        <label className="ff-option" key={String(b)}>
          <input type="radio" name={id} id={b ? id + "-yes" : undefined} checked={v === b} onChange={() => set([{ valueBoolean: b }])} />
          <span>{b ? "Yes" : "No"}</span>
        </label>
      ))}
      {v != null && !item.required && <button type="button" className="link-btn small" onClick={() => set([])}>Clear</button>}
    </div>
  );
}

function ChoiceControl({ item, id, answers, set, describedBy, invalid }: ControlProps) {
  const { q, env } = useContext(FillCtx);
  const opts = optionsOf(q, item, env);
  const open = item.type === "open-choice";
  const optAnswers = opts.map(optionAnswer);
  const isOther = (a: Answer) => !optAnswers.some((o) => sameAnswer(o, a));
  const other = answers.find(isOther);
  const [otherText, setOtherText] = useState(other ? String(other.valueString ?? other.valueCoding?.display ?? "") : "");
  const [otherOn, setOtherOn] = useState(Boolean(other));
  useEffect(() => { if (other) { setOtherOn(true); setOtherText(String(other.valueString ?? other.valueCoding?.display ?? "")); } }, [other?.valueString]);
  const picked = (o: Answer) => answers.some((a) => sameAnswer(a, o));
  const withOther = (base: Answer[], on: boolean, text: string) => [...base, ...(on && text.trim() ? [{ valueString: text }] : [])];

  if (!item.repeats && opts.length > 6) {
    const idx = optAnswers.findIndex(picked);
    return (
      <div className="ff-select-wrap">
        <select className="select ff-select" id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} aria-required={item.required || undefined}
          value={otherOn ? "__other" : idx >= 0 ? String(idx) : ""}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "__other") { setOtherOn(true); set(withOther([], true, otherText)); }
            else { setOtherOn(false); set(v === "" ? [] : [optAnswers[+v]]); }
          }}>
          <option value="">Choose…</option>
          {opts.map((o, n) => <option key={n} value={n}>{optionLabel(o)}</option>)}
          {open && <option value="__other">Other…</option>}
        </select>
        {open && otherOn && <input className="input ff-other" aria-label={`${item.text ?? "Answer"}: other`} value={otherText} onChange={(e) => { setOtherText(e.target.value); set(withOther([], true, e.target.value)); }} />}
      </div>
    );
  }
  const kind = item.repeats ? "checkbox" : "radio";
  const chosen = optAnswers.filter(picked);
  return (
    <div className="ff-options" role={item.repeats ? undefined : "radiogroup"} aria-required={(!item.repeats && item.required) || undefined} aria-invalid={(!item.repeats && invalid) || undefined}>
      {opts.map((o, n) => (
        <label className="ff-option" key={n}>
          <input type={kind} name={id} id={n === 0 ? id + "-0" : undefined} checked={picked(optAnswers[n])}
            onChange={(e) => {
              if (item.repeats) set(withOther(e.target.checked ? [...chosen, optAnswers[n]] : chosen.filter((a) => !sameAnswer(a, optAnswers[n])), otherOn, otherText));
              else { setOtherOn(false); set([optAnswers[n]]); }
            }} />
          <span>{optionLabel(o)}</span>
        </label>
      ))}
      {open && (
        <div className="ff-option ff-other-row">
          <label className="ff-option">
            <input type={kind} name={id} checked={otherOn} onChange={(e) => {
              const on = item.repeats ? e.target.checked : true;
              setOtherOn(on);
              set(withOther(item.repeats ? chosen : [], on, otherText));
            }} />
            <span>Other</span>
          </label>
          <input className="input ff-other" aria-label={`${item.text ?? "Answer"}: other answer`} value={otherText} disabled={!otherOn}
            onChange={(e) => { setOtherText(e.target.value); set(withOther(item.repeats ? chosen : [], true, e.target.value)); }} />
        </div>
      )}
    </div>
  );
}

/** A reference to an issue, typed as its key (FHIR-123); the server resolves the key to the Task. */
function ReferenceInput({ item, id, answers, set, describedBy, invalid }: ControlProps) {
  const ref = answers[0]?.valueReference;
  const [text, setText] = useState(ref?.display ?? ref?.reference ?? "");
  return <input type="text" className="input ff-input ff-narrow" id={id} aria-describedby={describedBy} aria-invalid={invalid || undefined} aria-required={item.required || undefined}
    placeholder="Issue key, e.g. FHIR-12345" value={text} readOnly={item.readOnly}
    onChange={(e) => { const t = e.target.value; setText(t); set(t.trim() ? [{ valueReference: { display: t.trim().toUpperCase() } }] : []); }} />;
}

function RepeatingInputs(p: ControlProps) {
  const rows = p.answers.length ? p.answers : [undefined];
  return (
    <div className="ff-repeats">
      {rows.map((a, n) => (
        <div className="ff-repeat-row" key={n}>
          <SingleInput {...p} id={n === 0 ? p.id : `${p.id}-${n}`} label={n ? `${p.item.text ?? "Answer"} ${n + 1}` : undefined} value={a}
            onChange={(v) => { const next = [...rows]; next[n] = v; p.set(next.filter(Boolean) as Answer[]); }} />
          {rows.length > 1 && <button type="button" className="btn btn-sm" aria-label={`Remove answer ${n + 1}`} onClick={() => p.set(rows.filter((_, i) => i !== n).filter(Boolean) as Answer[])}>Remove</button>}
        </div>
      ))}
      <button type="button" className="btn btn-sm ff-add" onClick={() => p.set([...(p.answers.length ? p.answers : []), { [VALUE_KEY[p.item.type]]: "" }])}>+ Add another</button>
    </div>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
/** FHIR dateTime (with zone) to the value of <input type="datetime-local">, in local time. */
function toLocalInput(iso?: string) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/** <input type="datetime-local"> value to a FHIR dateTime with the local offset, e.g. 2026-12-11T09:30:00-05:00. */
function fromLocalInput(v: string) {
  if (!v) return "";
  const d = new Date(v);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${v.length === 16 ? `${v}:00` : v}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

function SingleInput({ item, id, value, onChange, describedBy, invalid, label }: ControlProps & { value?: Answer; onChange: (a: Answer | undefined) => void; label?: string }) {
  const key = VALUE_KEY[item.type] ?? "valueString";
  const v = value?.[key];
  const common = {
    id, "aria-describedby": describedBy, "aria-invalid": invalid || undefined, "aria-required": item.required || undefined,
    ...(label ? { "aria-label": label } : {}), readOnly: item.readOnly,
  };
  const str = (s: string) => onChange(s === "" ? undefined : { [key]: s });
  switch (item.type) {
    case "text":
      return <textarea className="input ff-input" rows={4} {...common} value={v ?? ""} maxLength={item.maxLength} onChange={(e) => str(e.target.value)} />;
    case "integer":
    case "decimal":
      return <NumberInput item={item} common={common} value={v} onChange={(n) => onChange(n == null ? undefined : { [key]: n })} />;
    case "date":
      return <input type="date" className="input ff-input ff-narrow" {...common} value={v ?? ""} onChange={(e) => str(e.target.value)} />;
    case "dateTime":
      return <input type="datetime-local" className="input ff-input ff-narrow" {...common} value={toLocalInput(v)} onChange={(e) => str(fromLocalInput(e.target.value))} />;
    case "url":
      return <input type="url" inputMode="url" className="input ff-input" placeholder="https://" {...common} value={v ?? ""} onChange={(e) => str(e.target.value.trim() === "" ? "" : e.target.value)} />;
    default:
      return <input type="text" className="input ff-input" {...common} value={v ?? ""} maxLength={item.maxLength} onChange={(e) => str(e.target.value)} />;
  }
}

/** A number field that keeps what you type ("1.", "-") while the stored answer stays a number. */
function NumberInput({ item, common, value, onChange }: { item: QItem; common: any; value?: number; onChange: (n: number | undefined) => void }) {
  const [text, setText] = useState(value == null ? "" : String(value));
  useEffect(() => { if (value == null ? text !== "" && !Number.isNaN(Number(text)) : Number(text) !== value) setText(value == null ? "" : String(value)); }, [value]);
  const int = item.type === "integer";
  return (
    <input type="text" inputMode={int ? "numeric" : "decimal"} className="input ff-input ff-narrow" {...common} value={text}
      onChange={(e) => {
        const t = e.target.value;
        setText(t);
        const n = t.trim() === "" ? undefined : Number(t);
        onChange(n == null || Number.isNaN(n) ? (t.trim() === "" ? undefined : NaN) : n);
      }} />
  );
}

/** True when the item at this key is shown with the current answers (for callers that render their own views). */

/** Who a response will be recorded as, next to Submit, with a way to change it. */
function SubmittingAs() {
  const me = useStore((s) => s.me);
  const name = useStore((s) => s.users.get(s.me)?.name ?? s.me);
  if (!me) return <span className="ff-as muted small">Submitting anonymously · <button type="button" className="link-btn" onClick={() => requireAccount()}>Choose account</button></span>;
  return (
    <span className="ff-as muted small">
      as <Avatar id={me} size={18} title={false} /> <b>{name}</b> · <button type="button" className="link-btn" onClick={() => { setMe(""); requireAccount(); }}>Change</button>
    </span>
  );
}
