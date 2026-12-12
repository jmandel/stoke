import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { targetOf } from "../../src/workflow/engine";
import { Plus, X } from "lucide-react";
import {
  answerText,
  applyCalculated,
  buildItems,
  canonicalOf,
  childItems,
  fillEnv,
  helpOf,
  instanceCount,
  instancePrefix,
  isEnabled,
  keyOf,
  optionsOf,
  optionAnswer,
  optionLabel,
  populateState,
  sameAnswer,
  stateFromResponse,
  toAnswer,
  validateState,
  valueOf,
  type Questionnaire,
  type QuestionnaireResponse,
  type Answer,
  type FillState,
  type QItem,
} from "../../src/forms/model";
import { itemExpression, type LaunchContext } from "../../src/forms/sdc";
import { useWorkspace } from "../workspace";
import { Markdown } from "../Markdown";

export interface FormProps {
  questionnaire: Questionnaire;
  response?: QuestionnaireResponse;
  context?: LaunchContext;
  submitLabel?: string;
  onDraft?: (qr: QuestionnaireResponse) => Promise<void>;
  onSubmit: (qr: QuestionnaireResponse) => Promise<void>;
  onCancel?: () => void;
}

export function Form({ questionnaire: q, response, context = {}, submitLabel = "Submit", onSubmit, onDraft, onCancel }: FormProps) {
  const [state, setState] = useState(() => applyCalculated(q, response ? stateFromResponse(q, response) : populateState(q, context), context));
  const [checking, check] = useState(false),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const users = useWorkspace((s) => s.users);
  const prefix = useId();
  const env = fillEnv(q, state, context);
  const errors = checking ? validateState(q, state, env) : [];
  // A conditional section can disappear above the focused choice or shrink
  // the available scroll range. Preserve the control's screen coordinates.
  const anchor = useRef<{ box: HTMLElement; input: HTMLSelectElement; top: number } | undefined>(undefined);
  function update(s: FillState) {
    const input = document.activeElement;
    const box = input?.closest<HTMLElement>(".iq-form-sheet .iq-sheet-body");
    if (box && input instanceof HTMLSelectElement) {
      anchor.current = { box, input, top: input.getBoundingClientRect().top };
    }
    fail("");
    setState(applyCalculated(q, s, context));
  }
  useLayoutEffect(() => {
    const saved = anchor.current;
    anchor.current = undefined;
    if (!saved || !saved.input.isConnected) return;
    const { box, input, top } = saved;
    const target = box.scrollTop + input.getBoundingClientRect().top - top;
    const form = input.form;
    if (form && target + box.clientHeight > box.scrollHeight) {
      form.style.minHeight = form.offsetHeight + Math.ceil(target + box.clientHeight - box.scrollHeight) + "px";
    }
    box.scrollTop = target;
  }, [state]);
  function renderQuestions(items: QItem[] | undefined, path = ""): React.ReactNode {
    return items?.map((item) => {
      const { linkId, type, repeats } = item,
        key = keyOf(path, linkId),
        id = prefix + key;
      if (!isEnabled(q, item, key, state, new Set(), env)) return null;
      if (type === "display") return <Markdown key={key} text={item.text || ""} />;
      if (type === "group") {
        const n = repeats ? instanceCount(state, key) : 1;
        function count(next: number) {
          const active = instancePrefix(key, next) + "/";
          const answers = Object.fromEntries(Object.entries(state.answers).filter(([k]) => !k.startsWith(active)));
          update({ groups: { ...state.groups, [key]: next }, answers });
        }
        return (
          <section className="iq-group" key={key}>
            <h3>{item.text}</h3>
            {Array.from({ length: n }, (_, i) => (
              <div key={i}>{renderQuestions(childItems(item), instancePrefix(key, i))}</div>
            ))}
            {repeats && (
              <div className="iq-actions">
                <button type="button" className="button small" onClick={() => count(n + 1)}>
                  <Plus /> Add another
                </button>
                {n > 1 && (
                  <button type="button" className="button quiet" onClick={() => count(n - 1)}>
                    Remove last
                  </button>
                )}
              </div>
            )}
          </section>
        );
      }
      const answers = state.answers[key] || [],
        options = optionsOf(q, item, env);
      function save(values: Answer[]) {
        update({ ...state, answers: { ...state.answers, [key]: values } });
      }
      const readonly = item.readOnly || !!itemExpression(item, "calculatedExpression");
      const issue = errors.find((e) => e.key === key);
      const editable = (a: Answer | undefined, index: number) => {
        const v = a ? valueOf(a) : "";
        function input(b?: Answer) {
          const values = answers.slice();
          if (!b) values.splice(index, 1);
          else values[index] = b;
          save(values);
        }
        const attrs = { id: index ? id + "-" + index : id, "aria-label": item.text || linkId, "aria-invalid": !!issue, className: "input" };
        const opt = options.findIndex((o) => a && sameAnswer(a, optionAnswer(o)));
        if (type === "choice" || type === "boolean")
          return (
            <select
              {...attrs}
              value={type === "boolean" ? String(v) : opt}
              onChange={(e) =>
                input(
                  type === "boolean"
                    ? toAnswer(item, e.target.value)
                    : options[+e.target.value]
                      ? optionAnswer(options[+e.target.value])
                      : undefined,
                )
              }
            >
              <option value={type === "boolean" ? "" : -1}>Select…</option>
              {type === "boolean" ? (
                <>
                  <option value="true">Yes</option>
                  <option value="false">No</option>
                </>
              ) : (
                options.map((o, i) => (
                  <option key={i} value={i}>
                    {optionLabel(o)}
                  </option>
                ))
              )}
            </select>
          );
        const target = targetOf(item.definition);
        if (type === "reference" && target?.kind === "core" && target.path === "Task.extension:issueLink")
          return (
            <input
              {...attrs}
              placeholder="Issue key, e.g. FHIR-12345"
              value={v?.display ?? v?.reference ?? ""}
              onChange={(e) => input(e.target.value ? { valueReference: { display: e.target.value.toUpperCase() } } : undefined)}
            />
          );
        if (type === "reference")
          return (
            <>
              <input
                {...attrs}
                list={attrs.id + "-choices"}
                value={v?.reference || ""}
                placeholder="Practitioner/id"
                onChange={(e) => input(e.target.value ? { valueReference: { reference: e.target.value } } : undefined)}
              />
              <datalist id={attrs.id + "-choices"}>
                {Array.from(users.values())
                  .filter((u) => !v || ("Practitioner/" + u.id + " " + u.name).toLowerCase().includes(v.reference?.toLowerCase()))
                  .slice(0, 100)
                  .map((u) => (
                    <option key={u.id} value={"Practitioner/" + u.id}>
                      {u.name}
                    </option>
                  ))}
              </datalist>
            </>
          );
        if (type === "open-choice")
          return (
            <>
              <input
                {...attrs}
                list={attrs.id + "-choices"}
                value={opt >= 0 ? optionLabel(options[opt]) : answerText(a)}
                onChange={(e) => input(toAnswer({ ...item, answerOption: options }, e.target.value))}
              />
              <datalist id={attrs.id + "-choices"}>
                {options.map((o, i) => (
                  <option key={i}>{optionLabel(o)}</option>
                ))}
              </datalist>
            </>
          );
        if (type === "text")
          return <textarea {...attrs} maxLength={item.maxLength} rows={4} value={v} onChange={(e) => input(toAnswer(item, e.target.value))} />;
        return (
          <input
            {...attrs}
            maxLength={item.maxLength}
            type={type === "decimal" || type === "integer" ? "number" : type === "date" || type === "url" ? type : "text"}
            placeholder={type === "dateTime" ? "YYYY-MM-DDThh:mm:ssZ" : undefined}
            step={type === "decimal" ? "any" : undefined}
            value={v}
            onChange={(e) => input(toAnswer(item, e.target.value))}
          />
        );
      };
      return (
        <div className="iq-question" key={key}>
          <label htmlFor={id}>
            {item.text || linkId}
            {item.required && <span> *</span>}
          </label>
          {helpOf(item) && <small className="muted">{helpOf(item)}</small>}
          {readonly ? (
            <output>{answers.map(answerText).join(", ") || "—"}</output>
          ) : repeats && type === "choice" ? (
            options.map((o, i) => {
              const answer = optionAnswer(o),
                has = answers.some((a) => sameAnswer(a, answer));
              return (
                <label className="iq-check" key={i}>
                  <input
                    type="checkbox"
                    checked={has}
                    onChange={() => save(has ? answers.filter((a) => !sameAnswer(a, answer)) : [...answers, answer])}
                  />
                  {optionLabel(o)}
                </label>
              );
            })
          ) : (
            Array.from({ length: repeats ? answers.length + 1 : 1 }, (_, i) => (
              <div key={i} className="iq-control">
                {editable(answers[i], i)}
                {repeats && answers[i] && (
                  <button type="button" className="icon-button" title="Remove answer" onClick={() => save(answers.filter((_, j) => i !== j))}>
                    <X />
                  </button>
                )}
              </div>
            ))
          )}
          {issue && <small role="alert">{issue.message}</small>}
          {renderQuestions(childItems(item), instancePrefix(key, 0))}
        </div>
      );
    });
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    check(true);
    if (validateState(q, state, env).length) return;
    wait(true);
    fail("");
    try {
      await onSubmit({
        ...response,
        resourceType: "QuestionnaireResponse",
        questionnaire: canonicalOf(q) || response?.questionnaire,
        status: "completed",
        authored: new Date().toISOString(),
        item: buildItems(q, state, env),
      });
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  return (
    <form className="iq-form" onSubmit={submit}>
      {q.description && <Markdown text={q.description} />}
      <fieldset disabled={busy}>{renderQuestions(q.item)}</fieldset>
      {!!errors.length && <p role="alert">Check {errors.map((e) => e.label).join(", ")}</p>}
      {error && <p role="alert">{error}</p>}
      <footer className="iq-actions">
        {onDraft && (
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={async () => {
              wait(true);
              fail("");
              try {
                await onDraft({
                  ...response,
                  resourceType: "QuestionnaireResponse",
                  questionnaire: canonicalOf(q) || response?.questionnaire,
                  status: "in-progress",
                  authored: new Date().toISOString(),
                  item: buildItems(q, state, env),
                });
              } catch (e: any) {
                fail(e.message);
              } finally {
                wait(false);
              }
            }}
          >
            Save draft
          </button>
        )}
        {onCancel && (
          <button type="button" className="button quiet" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
        )}
        <button className="button primary" disabled={busy}>
          {busy ? "Saving…" : submitLabel}
        </button>
      </footer>
    </form>
  );
}
