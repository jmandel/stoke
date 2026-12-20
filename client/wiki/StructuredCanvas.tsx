import { useCallback, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as Y from "yjs";
import { X, FileText } from "lucide-react";
import { usePageTools, type EditorMode } from "./PageTools";
import { type CoSession } from "../../src/wiki/coedit";
import {
  fieldRanges,
  parseStructured,
  proseField,
  readableDocument,
} from "../../src/wiki/structured";
import {
  fieldAnswers,
  hasStructuredDoc,
  readStructuredDoc,
  readableStructuredDoc,
  rowKeys,
  setAnswers,
} from "../../src/wiki/structuredDoc";
import { mergeAnswers } from "../../src/wiki/merge";
import { isProposalSource } from "../../src/wiki/igProposal";
import {
  type Answer,
  type Questionnaire,
  type QItem,
  VALUE_KEY,
  answerText,
  canonicalOf,
  formTitle,
  optionAnswer,
  optionLabel,
  valueKeyOf,
  valueOf,
  childItems,
  helpOf,
  questions,
} from "../../src/forms/model";
import { read } from "../api";
import { useData } from "../useData";
import { TitleEditor } from "./TitleEditor";
import { Document } from "./Document";
import { Passage } from "./Passage";
import { ProposalGuide } from "./Proposal";

// Concurrent replacements of one range can leave two complete arrays side
// by side. Split at array boundaries only, never at brackets inside strings.
function alternatives(raw: string): Answer[][] {
  const results: Answer[][] = [];
  let depth = 0,
    quoted = false,
    start = 0;
  try {
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (quoted && c === "\\") {
        i++;
        continue;
      }
      if (c === '"') quoted = !quoted;
      if (quoted) continue;
      if (c === "[") depth++;
      if (c === "]" && --depth === 0) {
        const list = JSON.parse(raw.slice(start, i + 1));
        if (!Array.isArray(list) || list.some((a) => !a || typeof a !== "object" || !valueKeyOf(a))) return [];
        results.push(list);
        start = i + 1;
      }
    }
  } catch {
    return [];
  }
  return raw.slice(start).trim() ? [] : results;
}
const describe = (list: Answer[]) => list.map((a) => answerText(a) || "No label").join(", ") || "Leave blank";
const labelOf = (f: QItem) => f.text?.trim() || f.linkId;

function ValueControl({
  field: f,
  value,
  label,
  id,
  change,
}: {
  field: QItem;
  value?: Answer;
  label: string;
  id: string;
  change: (a?: Answer) => void;
}) {
  const [other, custom] = useState(false);
  const options = f.answerOption ?? [];
  const actual = value && valueKeyOf(value);
  const raw = value && valueOf(value);
  const option = options.findIndex((o) => {
    if (!value || valueKeyOf(o) !== actual) return false;
    const v = valueOf(o);
    if (actual === "valueCoding") return v.code === raw?.code && v.system === raw?.system;
    if (actual === "valueReference") return v.reference === raw?.reference;
    return v === raw;
  });
  const open = f.type === "open-choice";
  const hasOptions = options.length > 0 || (open && (other || actual === "valueCoding"));
  const ownValue = open && (other || (option < 0 && actual === "valueString"));
  const bool = f.type === "boolean" && !hasOptions;
  if (bool || hasOptions) {
    const choices: Answer[] = bool ? [{ valueBoolean: true }, { valueBoolean: false }] : options;
    const selected = bool ? (raw === true ? 0 : raw === false ? 1 : -1) : option;
    return (
      <>
        <select
          id={id}
          className="input"
          aria-label={label}
          value={ownValue ? "other" : selected >= 0 ? String(selected) : value ? "prior" : ""}
          onChange={(e) => {
            const key = e.target.value;
            custom(key === "other");
            if (key !== "other" && key !== "prior") change(key === "" ? undefined : optionAnswer(choices[Number(key)]));
          }}
        >
          <option value="">Choose…</option>
          {value && selected < 0 && !ownValue && <option value="prior">{answerText(value)}</option>}
          {choices.map((o, i) => (
            <option key={i} value={i}>
              {bool ? (i ? "No" : "Yes") : optionLabel(o)}
            </option>
          ))}
          {open && <option value="other">Other…</option>}
        </select>
        {ownValue && (
          <input
            className="input"
            type="text"
            aria-label={label + " · Other"}
            placeholder={value && actual !== "valueString" ? "Replace " + answerText(value) : "Enter another value"}
            value={actual === "valueString" ? raw : ""}
            onChange={(e) => change(e.target.value ? { valueString: e.target.value } : undefined)}
          />
        )}
      </>
    );
  }
  const key = actual || (f.type === "open-choice" || f.type === "choice" ? "valueString" : VALUE_KEY[f.type]);
  if (!key || (raw && typeof raw === "object" && key !== "valueReference"))
    return <span>{answerText(value) || "No answer"}</span>;
  const reference = key === "valueReference";
  const numeric = key === "valueInteger" || key === "valueDecimal";
  const date = key === "valueDate" && (!raw || /^\d{4}-\d\d-\d\d$/.test(raw));
  return (
    <input
      id={id}
      className="input"
      type={date ? "date" : numeric ? "number" : key === "valueUri" ? "url" : "text"}
      step={numeric ? (key === "valueInteger" ? 1 : "any") : undefined}
      aria-label={label}
      placeholder={
        reference
          ? "Resource/id"
          : key === "valueUri"
            ? "https://…"
            : key === "valueDateTime"
              ? "YYYY-MM-DDThh:mm:ssZ"
              : undefined
      }
      value={(reference ? raw?.reference : raw) ?? ""}
      onChange={(e) => {
        const v = e.target.value;
        if (numeric && e.target.validity.badInput) return;
        change(v ? { [key]: reference ? { reference: v } : numeric ? Number(v) : v } : undefined);
      }}
    />
  );
}

function Control({
  session,
  field: f,
  raw,
  nativeMode,
}: {
  session: CoSession;
  field: QItem;
  raw: string;
  nativeMode?: boolean;
}) {
  const label = labelOf(f);
  const variants = useMemo(() => alternatives(raw), [raw]);
  const [pending, keep] = useState<Answer[]>();
  const acquired = useRef<string | undefined>(undefined);
  const group = useId();
  const keys = useRef(0);
  const rows = useRef<{ key: number; json: string }[]>([]);
  const blank = useRef(0);
  function replace(next: Answer[], expected: string) {
    if (nativeMode) {
      const current = fieldAnswers(session.ydoc, f.linkId);
      const currentRaw = JSON.stringify(current);
      if (f.repeats) {
        // Answers merge one by one, so nobody has to choose between two people's lists.
        const merged = currentRaw === raw ? next : mergeAnswers(answers, current, next, true);
        if (JSON.stringify(merged) !== currentRaw) setAnswers(session.ydoc, f.linkId, merged);
        return;
      }
      if (currentRaw !== expected) {
        keep(next);
        return;
      }
      const encoded = JSON.stringify(next);
      keep(undefined);
      acquired.current = encoded;
      if (encoded === expected) return;
      setAnswers(session.ydoc, f.linkId, next);
      return;
    }
    const body = session.text.toString();
    let range;
    try {
      range = fieldRanges(body).get(f.linkId);
    } catch {
      keep(next);
      return;
    }
    if (!range || body.slice(range.from, range.to) !== expected) {
      keep(next);
      return;
    }
    const encoded = JSON.stringify(next);
    keep(undefined);
    acquired.current = encoded;
    if (encoded === expected) return;
    session.ydoc.transact(() => {
      session.text.delete(range.from, range.to - range.from);
      session.text.insert(range.from, encoded);
    });
  }
  const choice = (answers: Answer[], key: string) => (
    <button type="button" className="button small" key={key} onClick={() => replace(answers, raw)}>
      {describe(answers)}
    </button>
  );
  const answers = variants[0] ?? [];
  const multiple = f.repeats || answers.length > 1;
  const lists = Boolean(nativeMode && f.repeats);
  if (lists) rows.current = rowKeys(rows.current, answers.map((a) => JSON.stringify(a)), () => ++keys.current);
  return (
    <div
      className="sf-control"
      onFocus={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) acquired.current = raw;
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) acquired.current = undefined;
      }}
    >
      <label className="sf-name" htmlFor={group + "-0"}>
        {label}
      </label>
      {variants.length === 0 ? (
        <span role="alert">The saved answer could not be read. The original data is unchanged.</span>
      ) : pending || variants.length > 1 ? (
        <div className="sf-resolve">
          <strong role="alert">Two people changed this field. Choose the value to keep.</strong>
          {pending && choice(pending, "mine")}
          {variants.map((list, i) => choice(list, String(i)))}
        </div>
      ) : f.readOnly || String(f.type) === "attachment" ? (
        <span>{describe(answers)}</span>
      ) : (
        Array.from({ length: answers.length + (!answers.length || f.repeats ? 1 : 0) }, (_, index) => {
          const value = answers[index];
          const name = multiple ? label + " " + (index + 1) : label;
          function change(answer?: Answer) {
            const updated = answers.slice();
            if (answer) updated[index] = { ...value, ...answer };
            else updated.splice(index, 1);
            if (value && answer && valueKeyOf(value) !== valueKeyOf(answer)) delete updated[index][valueKeyOf(value)!];
            if (lists && answer) {
              // This input goes on showing the answer being typed, and a new blank one follows it.
              const json = JSON.stringify(updated[index]);
              const next = rows.current.slice();
              if (value) next[index] = { key: next[index].key, json };
              else {
                next.push({ key: blank.current, json });
                blank.current = ++keys.current;
              }
              rows.current = next;
            } else if (lists && index === answers.length - 1) {
              // Clearing the last answer leaves its own input as the blank one.
              blank.current = rows.current[index].key;
              rows.current = rows.current.slice(0, -1);
            }
            replace(updated, acquired.current ?? raw);
          }
          return (
            <div className="sf-value" key={lists ? (rows.current[index]?.key ?? blank.current) : index}>
              <ValueControl id={group + "-" + index} field={f} label={name} value={value} change={change} />
              {multiple && value && (
                <button type="button" className="icon-button" aria-label={"Remove " + name} onClick={() => change()}>
                  <X />
                </button>
              )}
            </div>
          );
        })
      )}
      {helpOf(f) && <small>{helpOf(f)}</small>}
    </div>
  );
}

type Parsed = NonNullable<ReturnType<typeof parseStructured>>;
const name = (s: string) => s.trim().replace(/:$/, "").toLowerCase();
function Body({
  mode,
  session,
  q,
  page,
  onConvert,
  markdown,
  nativeMode,
}: {
  session: CoSession;
  q: Questionnaire;
  page: Parsed;
  onConvert: () => void;
  markdown: string;
  mode: EditorMode;
  nativeMode: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const { fields } = page;
  const items = questions(q).map((x) => x.item);
  const [folded, setFolded] = useState(() => {
    const blank = items.filter(
      (f) => !fields.get(f.linkId)?.trim() || (!proseField(f) && fields.get(f.linkId) === "[]"),
    );
    return !page.schema && items.length > 12 && blank.length < items.length
      ? new Set(blank.map((f) => f.linkId))
      : new Set<string>();
  });
  const hidden = (f: QItem) =>
    folded.has(f.linkId) && (!fields.get(f.linkId)?.trim() || (!proseField(f) && fields.get(f.linkId) === "[]"));
  const omitted = items.filter(hidden).length;
  const valid =
    canonicalOf(q) === page.canonical && fields.size === items.length && items.every((f) => fields.has(f.linkId));
  const conflict = !valid || items.some((f) => !proseField(f) && alternatives(fields.get(f.linkId) ?? "").length !== 1);
  const title = useSyncExternalStore(
    useCallback(
      (changed: () => void) => {
        const meta = session.meta;
        meta.observe(changed);
        return () => meta.unobserve(changed);
      },
      [session.meta],
    ),
    () => session.title,
  );
  const enter = (key?: string) => {
    const root = key
      ? Array.from(host.current?.querySelectorAll<HTMLElement>("[data-field]") ?? []).find(
          (e) => e.dataset.field === key,
        )
      : host.current;
    root?.scrollIntoView({ block: "nearest" });
    root?.querySelector<HTMLElement>(".cm-content,input,select")?.focus({ preventScroll: true });
  };
  function jump(key: string) {
    if (folded.has(key)) setFolded(new Set());
    requestAnimationFrame(() => enter(key));
  }
  const tools = usePageTools(session, mode, {
    fields: items.map((f) => ({ key: f.linkId, title: labelOf(f) })),
    jump,
  });
  const surrounding = (text: string) => {
    const extra = text.replace(/^\s*<!-- Ported from Confluence [^\n]+? -->/, "").trim();
    return extra ? (
      <div className="sf-surround">
        <Document page={session.page} text={extra} />
      </div>
    ) : null;
  };
  function blocks(list: QItem[]): React.ReactNode {
    return list.map((f) => {
      const key = f.linkId,
        label = labelOf(f);
      if (f.type === "display")
        return f.text ? (
          <p className="sf-caption" key={key}>
            {f.text}
          </p>
        ) : null;
      if (f.type === "group") {
        if (!questions({ ...q, item: f.item }).some(({ item }) => !hidden(item))) return null;
        return (
          <section className="sf-group" key={key}>
            {f.text && <h2>{f.text}</h2>}
            <div className="sf-fields">{blocks(f.item ?? [])}</div>
          </section>
        );
      }
      if (hidden(f)) return null;
      const prose = proseField(f);
      const nested = childItems(f);
      return (
        <section data-field={key} className={prose ? "sf-prose" : "sf-typed"} key={key}>
          {prose ? (
            <>
              <h2>{label}</h2>
              {helpOf(f) && <small>{helpOf(f)}</small>}
              {f.readOnly ? (
                <Document page={session.page} text={fields.get(key)!} />
              ) : (
                <Passage
                  session={session}
                  linkId={key}
                  label={label}
                  tools={tools}
                  ytext={nativeMode ? (session.fields.get(key) as Y.Text | undefined) : undefined}
                />
              )}
            </>
          ) : (
            <Control session={session} field={f} raw={fields.get(key)!} nativeMode={nativeMode} />
          )}
          {!!nested.length && <div className="sf-fields">{blocks(nested)}</div>}
        </section>
      );
    });
  }
  let guideText: string | undefined;
  if (isProposalSource(session.page.fromTemplate) && !conflict) {
    try {
      guideText = nativeMode ? (readableStructuredDoc(session.ydoc) ?? "") : readableDocument(markdown);
    } catch {
      return (
        <p role="alert">
          The shared draft has conflicting field boundaries. Keep it open while you review the changes.
        </p>
      );
    }
  }
  if (!valid)
    return (
      <p role="alert">
        The template or field boundaries changed. Keep the draft open while you check the latest version.
      </p>
    );
  return (
    <>
      {tools.toolbar}
      {tools.overlays}
      <div className="folio-canvas sf-scroll" data-mode={mode} {...tools.surfaceEvents}>
        <TitleEditor title={title} session={session} enter={() => enter()} />
        <div className="sf-page">
          <div className="sf-heading">
            <span>
              <FileText />
              {formTitle(q)}
            </span>
            <button type="button" className="button quiet small" disabled={conflict} onClick={onConvert}>
              Convert to freeform
            </button>
          </div>
          {guideText !== undefined && (
            <ProposalGuide
              session={session}
              markdown={guideText}
              jump={(heading) => {
                const field = items.find((f) => name(labelOf(f)) === name(heading));
                if (field) jump(field.linkId);
              }}
            />
          )}
          {surrounding(page.before)}
          {!!omitted && (
            <button className="button small" type="button" onClick={() => setFolded(new Set())}>
              Show {omitted} empty {omitted === 1 ? "field" : "fields"}
            </button>
          )}
          <div ref={host} className="sf-fields">
            {blocks(q.item ?? [])}
          </div>
          {surrounding(page.after)}
        </div>
      </div>
    </>
  );
}

export function StructuredCanvas({
  session,
  mode,
  onConvert,
}: {
  session: CoSession;
  mode: EditorMode;
  onConvert: () => void;
}) {
  const versionRef = useRef(0);
  const revision = useSyncExternalStore(
    useCallback(
      (changed: () => void) => {
        const bump = () => {
          versionRef.current++;
          changed();
        };
        const text = session.text;
        const fieldsMap = session.fields;
        const structMap = session.ydoc.getMap("structured");
        text.observe(bump);
        fieldsMap.observeDeep(bump);
        structMap.observe(bump);
        return () => {
          text.unobserve(bump);
          fieldsMap.unobserveDeep(bump);
          structMap.unobserve(bump);
        };
      },
      [session.ydoc, session.text, session.fields],
    ),
    () => versionRef.current,
  );
  const nativeMode = hasStructuredDoc(session.ydoc);
  const markdown = nativeMode ? "" : session.text.toString();
  const page = useMemo<Parsed | undefined>(() => {
    void revision;
    if (nativeMode) {
      const read = readStructuredDoc(session.ydoc);
      if (!read) return undefined;
      const fields = new Map<string, string>();
      for (const item of read.data.qr.item ?? []) {
        const isProse = Boolean(item.extension?.some((e: any) => e.url?.endsWith("/structured-prose")));
        if (isProse) fields.set(item.linkId, item.answer?.[0]?.valueString ?? "");
        else fields.set(item.linkId, JSON.stringify(item.answer ?? []));
      }
      return {
        form: read.data.form,
        canonical: read.data.qr.questionnaire,
        schema: read.data.schema,
        fields,
        before: read.before,
        after: read.after,
      };
    }
    try {
      return parseStructured(markdown);
    } catch {
      return undefined;
    }
  }, [nativeMode, markdown, revision, session.ydoc]);
  const path =
    page && !page.schema && /^[A-Za-z0-9.-]{1,64}$/.test(page.form) && !/^\.{1,2}$/.test(page.form)
      ? "Questionnaire/" + page.form
      : "";
  const { data, error, retry } = useData(path, (s) => read<Questionnaire>(path, s));
  const q = page?.schema ?? data;
  return (
    <div className="folio-desk sf-desk" hidden={mode === "Preview"}>
      {!page || (!path && !page.schema) ? (
        <p role="alert">
          The shared document has conflicting field boundaries. Keep this draft open while you compare changes.
        </p>
      ) : error ? (
        <p role="alert">
          The template could not be loaded.{" "}
          <button className="button small" onClick={retry}>
            Retry
          </button>
        </p>
      ) : !q ? (
        <p className="sf-page" role="status">
          Loading template…
        </p>
      ) : (
        <Body
          mode={mode}
          key={page.canonical}
          q={q}
          page={page}
          markdown={markdown}
          nativeMode={nativeMode}
          session={session}
          onConvert={onConvert}
        />
      )}
    </div>
  );
}
