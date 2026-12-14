import { prepareCompiler } from "#sdc-compiler";
import { lazy, Suspense } from "react";
import {useFeedbackOptions} from "./feedback";
import { MotionEvidence } from "./MotionEvidence";
import { taskToIssue } from "../../src/model";
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { EXT } from "../../src/model";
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
  prefillState,
  type PrefillValues,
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

/** Prior answers are context, never part of the new response unless the author explicitly copies one. */
export function PriorNote({
  response,
  current = "",
  copy,
  maxLength,
}: {
  response: QuestionnaireResponse;
  current?: string;
  copy?: (value: string) => void;
  maxLength?: number;
}) {
  const authorId = response.author?.reference?.split("/").pop();
  const author = useWorkspace((s) => (authorId && s.users.get(authorId)?.name) || response.author?.display || authorId || "Unknown author");
  const note = response.item?.find((x) => x.linkId === "note")?.answer?.[0]?.valueString;
  if (!note?.trim()) return null;
  const code = response.extension?.find((e: any) => e.url === EXT.transitionRecord)?.extension?.find((e: any) => e.url === "code")?.valueCode;
  const label = /^propose(?:-|$)/.test(code || "") ? "Proposal note" : "Previous note";
  const date = response.authored ? new Date(response.authored).toLocaleString() : undefined;
  const attribution = [author, date].filter(Boolean).join(" · ");
  const excerpt = label + " · " + attribution + "\n" + note;
  const value = current ? current + "\n\n" + excerpt : excerpt;
  const used = current.includes(excerpt);
  const tooLong = maxLength != null && value.length > maxLength;
  return (
    <aside className="iq-prior-note">
      <div>
        <span>
          <b>{label}</b> · {author}
          {date && (
            <>
              {" "}
              · <time dateTime={response.authored}>{date}</time>
            </>
          )}
        </span>
        {copy && (
          <button type="button" className="button small" disabled={used || tooLong} onClick={() => copy(value)}>
            {used ? "Added to note" : "Use as note"}
          </button>
        )}
      </div>
      <p>{note}</p>
      {copy && tooLong && !used && <small>The attributed note would exceed the character limit.</small>}
    </aside>
  );
}

export interface FormProps {
  questionnaire: Questionnaire;
  response?: QuestionnaireResponse;
  previousResponse?: QuestionnaireResponse;
  externalType?: boolean;
  feedback?: PrefillValues;
  context?: LaunchContext;
  review?: (resume: (context: LaunchContext) => void) => React.ReactNode;
  submitLabel?: string;
  onDraft?: (qr: QuestionnaireResponse) => Promise<void>;
  onSubmit: (qr: QuestionnaireResponse) => Promise<void>;
  onCancel?: () => void;
}

const ReadyForm = lazy(async () => {
  try {
    await prepareCompiler();
    return {default: LoadedForm};
  } catch {
    return {default: () => <p role="alert">Could not load the form. Check your connection and reload this page.</p>};
  }
});
export function Form(props: FormProps) {
  return <Suspense fallback={<p role="status">Loading form…</p>}><ReadyForm {...props}/></Suspense>;
}

function LoadedForm({
  questionnaire: q,
  response,
  previousResponse,
  externalType,
  feedback,
  context = {},
  review,
  submitLabel = "Submit",
  onSubmit,
  onDraft,
  onCancel,
}: FormProps) {
  // R4 cannot make "required" conditional. The two mutually exclusive
  // variants edit one Task field. Keep a shared draft, then buildItems
  // serializes only the currently enabled variant into the response.
  const descriptions =
    q.item?.filter(
      (i) =>
        i.type === "text" &&
        i.definition?.endsWith("/field/resolutiondescription") &&
        (i.linkId === "resolutiondescription" || i.linkId === "resolutiondescription-required"),
    ) ?? [];
  const paired = descriptions.length === 2 && descriptions[0].definition === descriptions[1].definition;
  const [state, setState] = useState(() => {
    const initial = response ? stateFromResponse(q, response) : populateState(q, context);
    if (paired) {
      const answers = descriptions.map((i) => initial.answers[i.linkId]).find((a) => a?.length);
      if (answers) for (const i of descriptions) initial.answers[i.linkId] = answers;
    }
    return applyCalculated(q, feedback ? prefillState(q,feedback,initial) : initial, context);
  });
  const suggestions=useFeedbackOptions(!!feedback,state.answers.specification);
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
      const bound = targetOf(item.definition);
      if (externalType && bound?.kind === "core" && bound.path === "Task.code") return null;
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
            {key==="vote" && context.issue?.resourceType==="Task" && item.item?.some(x=>x.linkId==="resolutionvote") && q.item?.some(x=>x.linkId==="note") &&
              <MotionEvidence issueKey={taskToIssue(context.issue).key} apply={(values,citation)=>{
                const answers={...state.answers};
                for(const field of childItems(item)){
                  if(!Object.hasOwn(values,field.linkId))continue;
                  const answer=toAnswer(field,values[field.linkId]);
                  const path=keyOf(instancePrefix(key,0),field.linkId);
                  if(answer) answers[path]=[answer];
                  else delete answers[path];
                }
                const note=answers.note?.[0]?.valueString??"";
                if(!note.includes(citation))answers.note=[{valueString:[note,citation].filter(Boolean).join("\n\n")}];
                update({...state,answers});
              }}/>}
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
        const answers = { ...state.answers, [key]: values };
        if (paired && descriptions.includes(item)) for (const variant of descriptions) answers[variant.linkId] = values;
        update({ ...state, answers });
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
                {suggestions(linkId,answerText(a)).map(([code,label])=>
                  <option key={code} value={code} label={label} />
                )}
                {options.map((o, i) => (
                  <option key={i}>{optionLabel(o)}</option>
                ))}
              </datalist>
            </>
          );
        if (type === "dateTime" && (!v || (typeof v==="string" && v.includes("T") && Number.isFinite(Date.parse(v))))) {
          const when=new Date(v||0);
          const local=v?new Date(when.getTime()-when.getTimezoneOffset()*60000).toISOString().slice(0,19):"";
          return <><input {...attrs} type="datetime-local" step="1" defaultValue={local}
            onChange={e=>input(e.target.value?toAnswer(item,new Date(e.target.value).toISOString()):undefined)}/>
            <small>{Intl.DateTimeFormat().resolvedOptions().timeZone}</small></>;
        }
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
          {previousResponse && linkId === "note" && type === "text" && !repeats && !readonly && (
            <PriorNote
              response={previousResponse}
              current={answers[0]?.valueString || ""}
              maxLength={item.maxLength}
              copy={(value) => {
                save([toAnswer(item, value)!]);
                requestAnimationFrame(() => {
                  const input = document.getElementById(id) as HTMLTextAreaElement | null;
                  input?.focus({ preventScroll: true });
                  input?.setSelectionRange(value.length, value.length);
                  if (input) input.scrollTop = input.scrollHeight;
                  input?.scrollIntoView({ block: "nearest" });
                });
              }}
            />
          )}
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
    if (busy || review) return;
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
      {review?.((next) => {
        setState(applyCalculated(q, state, next));
        check(false);
      })}
      <fieldset disabled={busy || !!review}>{renderQuestions(q.item)}</fieldset>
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
        <button className="button primary" disabled={busy || !!review}>
          {busy ? "Saving…" : submitLabel}
        </button>
      </footer>
    </form>
  );
}
