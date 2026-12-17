import { useState, useMemo, memo } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2, Eye, ArrowLeft } from "lucide-react";
import { NS } from "../../src/model";
import type { QItem, Questionnaire, EnableWhen } from "../../src/forms/model";
import {
  ITEM_TYPES,
  EXT_FORM,
  spaceOf,
  withSpace,
  isPublic,
  setExtension,
  computerName,
  questions,
  findItem,
  helpOf,
  withHelp,
  isQuestion,
  optionLabel,
  valueOf,
  childItems,
} from "../../src/forms/model";
import {
  checkForm,
  insertItem,
  moveItem,
  removeItem,
  updateItem,
  uniqueLinkId,
  answerKeyFor,
} from "../../src/forms/tree";
import { itemExpression, SDC } from "../../src/forms/sdc";
import { readMapping, withMapping, checkMapping, formIssueRoute } from "../../src/forms/extract";
import { Form } from "../issues/Form";
import { go, notify, useWorkspace, Link } from "../workspace";
import { scopedWorkspace, write } from "../api";
import { match, launch } from "./context";

function fresh(space?: string): Questionnaire {
  const url = NS + "/Questionnaire/" + crypto.randomUUID();
  return withSpace(
    {
      resourceType: "Questionnaire",
      url,
      status: "draft",
      version: "1",
      title: "",
      item: [{ type: "string", linkId: "q1", text: "" }],
    },
    space
  );
}
export function Builder({ source, space, next }: { source?: Questionnaire; space?: string; next?: number }) {
  const allSpaces = useWorkspace((s) => s.spaces),
    spaces = allSpaces.filter(s => !s.restricted),
    me = useWorkspace((s) => s.me),
    trackers = useWorkspace((s) => s.trackers);
  const draft = source?.status === "draft";
  const [q, set] = useState<Questionnaire>(() => {
    if (!source) return fresh(spaces.find((s) => s.id === space || s.key === space)?.id);
    if (draft) return source;
    const { id, meta, text, publisher, ...rest } = source;
    return { ...rest, status: "draft", version: String(next) };
  });
  const [focus, select] = useState(q.item?.[0]?.linkId || ""),
    [preview, view] = useState(false),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  const mapping = readMapping(q);
  const route = formIssueRoute(scopedWorkspace, spaces.filter(s =>
    mapping?.space ? s.key === mapping.space : s.id === spaceOf(q)));
  const tr = trackers.find(t => t.id === route.trackerId);
  const unavailable = route.error || (!tr ? "The destination tracker is unavailable."
    : tr.requiresPage ? "This tracker requires a page. File issues from the page instead." : "");
  const problems = (publish = false) => [
    ...checkForm(q),
    ...(!questions(q).length ? ["Add at least one question."] : []),
    ...(mapping ? checkMapping(q, mapping, tr?.types) : []),
    ...(publish && mapping && unavailable ? [unavailable] : []),
  ];
  async function save(status: "draft" | "active") {
    const problemsNow = problems(status === "active");
    if (problemsNow.length) return fail(problemsNow.join(" · "));
    wait(true);
    fail("");
    try {
      const body = {
        ...q,
        title: q.title!.trim(),
        name: computerName(q.title!),
        status,
        date: new Date().toISOString(),
      };
      const result = await write(
        draft ? "PUT" : "POST",
        "Questionnaire" + (draft ? "/" + source.id : ""),
        body,
        draft ? match(source) : {}
      );
      notify(status === "active" ? "Form published" : "Draft saved");
      useWorkspace.getState().refresh();
      const params = new URLSearchParams(location.search);
      const wiki = params.get("from")==="wiki";
      if(params.get("from")==="collection"&&status==="active"&&!mapping) {
        params.delete("from");
        params.set("template",result.id);
        go("/forms/collections/new?"+params);
        return;
      }
      if (wiki && status === "active")
        window.opener?.postMessage({ type: "stoke-template-published", id: result.id }, location.origin);
      go("/forms/" + result.id + (status === "draft" && params.has("from") ? "?"+params : ""));
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  function add(intoGroup?: string) {
    const linkId = uniqueLinkId(q, "q" + (questions(q).length + 1));
    set((prev) => insertItem(prev, { type: "string", linkId, text: "" }, { intoGroup }));
    select(linkId);
    view(false);
  }
  function fields(items?: QItem[]): React.ReactNode {
    return items?.map((i, n) => (
      <section className={"fm-item" + (focus === i.linkId ? " chosen" : "")} key={i.linkId}>
        <ItemTools
          linkId={i.linkId}
          text={i.text}
          required={i.required}
          first={n === 0}
          last={n === items.length - 1}
          set={set}
          select={select}
        />
        {focus === i.linkId && (
          <Field q={q} i={i} change={(x) => set((prev) => updateItem(prev, i.linkId, () => x))} />
        )}
        {fields(childItems(i))}
        {i.type === "group" && (
          <button className="button small" onClick={() => add(i.linkId)}>
            Add to section
          </button>
        )}
      </section>
    ));
  }
  const rendered = useMemo(() => fields(q.item), [q.item, focus]);
  if (allSpaces.some(s => s.restricted && (s.id === spaceOf(q) || s.key === space || s.id === space))) return (
    <>
      <h1>Forms require a public space</h1>
      <p>You can also create a form without assigning it to a space.</p>
      <Link className="button" to="/forms/new">Create a form</Link>
    </>
  );
  return (
    <>
      <div className="fm-line">
        <Link to={source ? "/forms/" + source.id : "/forms"}>
          <ArrowLeft size={15} />
          Forms
        </Link>
        <span className="mono">Version {q.version}</span>
      </div>
      <div className="fm-line">
        <h1>{source ? "Edit form" : "New form"}</h1>
        <button
          className="button"
          onClick={() => {
            if (!preview && problems().length) return fail(problems().join(" · "));
            fail("");
            view(!preview);
          }}
        >
          <Eye size={16} />
          {preview ? "Back to editor" : "Preview"}
        </button>
      </div>
      {preview ? (
        <>
          <h2>{q.title}</h2>
          <Form
            questionnaire={q}
            context={launch(me)}
            submitLabel="Check answers"
            onSubmit={async () => notify("Preview passed. No answers saved.")}
          />
        </>
      ) : (
        <>
          <label className="fm-field">
            Title
            <input
              autoFocus
              className="input"
              placeholder="What are you asking for?"
              value={q.title || ""}
              onChange={(e) => set({ ...q, title: e.target.value })}
            />
          </label>
          <label className="fm-field">
            Instructions
            <textarea
              className="input"
              rows={2}
              value={q.description || ""}
              onChange={(e) => set({ ...q, description: e.target.value || undefined })}
            />
          </label>
          <label className="fm-field">
            Space
            <select
              className="input"
              value={spaceOf(q) || ""}
              onChange={(e) => set(withSpace(q, e.target.value || undefined))}
            >
              <option value="">No space</option>
              {spaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          <div className="fm-line">
            <h2>Questions</h2>
            <span className="muted">
              {questions(q).length} {questions(q).length === 1 ? "field" : "fields"}
            </span>
          </div>
          {rendered}
          <button className="button" onClick={() => add()}>
            <Plus size={16} />
            Add question
          </button>
          <h2>Submission settings</h2>
          {!mapping && <p className="muted">Publish this version to use it in a collection. Choose who can submit and read answers when you create the collection.</p>}
          {mapping && <label className="fm-check">
            <input
              type="checkbox"
              checked={isPublic(q)}
              onChange={(e) =>
                set(setExtension(q, EXT_FORM.public, e.target.checked ? { valueBoolean: true } : undefined))
              }
            />
            Accept anonymous responses
          </label>}
          {unavailable ? (
            <div className="muted">
              <p>{unavailable}</p>
              {mapping && <>
                <p>Remove automatic issue creation before publishing this version.</p>
                <button className="button small" type="button" onClick={() => { set(withMapping(q)); fail(""); }}>
                  Remove automatic issue creation
                </button>
              </>}
            </div>
          ) : <label className="fm-check">
            <input
              type="checkbox"
              checked={!!mapping}
              onChange={(e) =>
                set(
                  withMapping(
                    q,
                    e.target.checked
                      ? {
                          fields: [{ target: "summary", linkId: questions(q)[0]?.item.linkId }],
                          appendAnswers: true,
                        }
                      : undefined
                  )
                )
              }
            />
            Create an issue on submission in {tr?.key}
          </label>}
          {mapping && !unavailable && (
            <label className="fm-field">
              Issue summary from
              <select
                className="input"
                value={mapping.fields.find((f) => f.target === "summary")?.linkId || ""}
                onChange={(e) =>
                  set(
                    withMapping(q, {
                      ...mapping,
                      fields: [
                        ...mapping.fields.filter((f) => f.target !== "summary"),
                        { target: "summary", linkId: e.target.value },
                      ],
                    })
                  )
                }
              >
                <option disabled value="">
                  Select a question
                </option>
                {questions(q).map(({ item }) => (
                  <option key={item.linkId} value={item.linkId}>
                    {item.text}
                  </option>
                ))}
              </select>
            </label>
          )}
          <p className="muted">
            The form owner can browse and export results. Anyone with workspace access can read response records.
          </p>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <footer className="fm-tools">
        <button className="button" disabled={busy} onClick={() => save("draft")}>
          Save draft
        </button>
        <button className="button primary" disabled={busy} onClick={() => save("active")}>
          Publish form
        </button>
      </footer>
    </>
  );
}
function Field({ q, i, change }: { q: Questionnaire; i: QItem; change: (i: QItem) => void }) {
  const choice = i.type === "choice" || i.type === "open-choice";
  const prior: QItem[] = [];
  for (const x of questions(q)) {
    if (x.item.linkId === i.linkId) break;
    prior.push(x.item);
  }
  const cond = i.enableWhen?.[0];
  const target = cond && findItem(q, cond.question)?.item;
  function condition(next?: EnableWhen) {
    change({ ...i, enableWhen: next ? [next] : undefined, enableBehavior: undefined });
  }
  return (
    <div className="fm-settings">
      <div className="fm-line">
        <label className="fm-field">
          Question or heading
          <input
            autoFocus
            className="input"
            value={i.text || ""}
            onChange={(e) => change({ ...i, text: e.target.value })}
          />
        </label>
        <label className="fm-field">
          Type
          <select
            className="input"
            value={i.type}
            disabled={!!childItems(i).length}
            onChange={(e) =>
              change({
                linkId: i.linkId,
                text: i.text,
                type: e.target.value as QItem["type"],
                enableWhen: i.enableWhen,
              })
            }
          >
            {ITEM_TYPES.map((t) => (
              <option value={t.id} key={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {choice && (
        <label className="fm-field">
          Choices · one per line
          <textarea
            rows={3}
            className="input"
            value={i.answerOption?.map(optionLabel).join("\n") || ""}
            onChange={(e) =>
              change({ ...i, answerOption: e.target.value.split("\n").map((valueString) => ({ valueString })) })
            }
          />
        </label>
      )}
      {isQuestion(i) && (
        <label className="fm-field">
          Help text
          <input className="input" value={helpOf(i) || ""} onChange={(e) => change(withHelp(i, e.target.value))} />
        </label>
      )}
      {i.type !== "display" && (
        <div className="fm-tools">
          {(["required", "repeats"] as const).map((k, n) => (
            <label className="fm-check" key={k}>
              <input
                type="checkbox"
                checked={!!i[k]}
                onChange={(e) => change({ ...i, [k]: e.target.checked || undefined })}
              />
              {n ? "Allow multiple" : "Required"}
            </label>
          ))}
        </div>
      )}
      {!!prior.length && isQuestion(i) && (
        <div className="fm-tools">
          <label className="fm-field">
            Show when
            <select
              className="input"
              value={cond?.question || ""}
              onChange={(e) =>
                condition(
                  e.target.value ? { question: e.target.value, operator: "exists", answerBoolean: true } : undefined
                )
              }
            >
              <option value="">Always</option>
              {prior.map((t) => (
                <option key={t.linkId} value={t.linkId}>
                  {t.text || t.linkId}
                </option>
              ))}
            </select>
          </label>
          {cond && target && (
            <>
              <select
                className="input"
                aria-label="Condition"
                value={cond.operator}
                onChange={(e) =>
                  condition(
                    e.target.value === "exists"
                      ? { question: target.linkId, operator: "exists", answerBoolean: true }
                      : {
                          question: target.linkId,
                          operator: "=",
                          ...(target.type === "boolean" ? { answerBoolean: true } : {}),
                        }
                  )
                }
              >
                <option value="exists">has an answer</option>
                <option value="=">equals</option>
              </select>
              {cond.operator === "=" && <Condition i={target} c={cond} change={condition} />}
            </>
          )}
        </div>
      )}
      {isQuestion(i) && (
        <details>
          <summary>Prefill and calculations</summary>
          <p>
            Use FHIRPath. For example, <code>%user.name.text</code> or{" "}
            <code>%resource.item.where(linkId='q1').answer.value.count()</code>.
          </p>
          {(["initialExpression", "calculatedExpression"] as const).map((key, n) => (
            <label className="fm-field" key={key}>
              {n ? "Calculated answer" : "Initial answer"}
              <input
                className="input mono"
                value={itemExpression(i, key) || ""}
                onChange={(e) =>
                  change(
                    setExtension(
                      i,
                      SDC[key],
                      e.target.value
                        ? { valueExpression: { language: "text/fhirpath", expression: e.target.value } }
                        : undefined
                    )
                  )
                }
              />
            </label>
          ))}
        </details>
      )}
    </div>
  );
}
function Condition({ i, c, change }: { i: QItem; c: EnableWhen; change: (e: EnableWhen) => void }) {
  const key = answerKeyFor(i) || "answerString";
  const value = (c as any)[key];
  const set = (v: any) => change({ question: i.linkId, operator: "=", ...(v === undefined ? {} : { [key]: v }) });
  if (i.type === "boolean")
    return (
      <select
        aria-label="Value"
        className="input"
        value={String(value)}
        onChange={(e) => set(e.target.value === "true")}
      >
        <option value="true">Yes</option>
        <option value="false">No</option>
      </select>
    );
  if (i.answerOption)
    return (
      <select
        className="input"
        aria-label="Value"
        value={i.answerOption.findIndex((o) => JSON.stringify(valueOf(o)) === JSON.stringify(value))}
        onChange={(e) => set(valueOf(i.answerOption![+e.target.value]))}
      >
        <option disabled value={-1}>
          Select…
        </option>
        {i.answerOption.map((o, n) => (
          <option key={n} value={n}>
            {optionLabel(o)}
          </option>
        ))}
      </select>
    );
  const numeric = i.type === "integer" || i.type === "decimal";
  return (
    <input
      aria-label="Value"
      className="input"
      type={numeric ? "number" : i.type === "date" ? "date" : "text"}
      value={value ?? ""}
      onChange={(e) => set(!e.target.value ? undefined : numeric ? Number(e.target.value) : e.target.value)}
    />
  );
}

const ItemTools = memo(function ItemTools({
  linkId,
  text,
  required,
  first,
  last,
  set,
  select,
}: {
  linkId: string;
  text?: string;
  required?: boolean;
  first: boolean;
  last: boolean;
  set: React.Dispatch<React.SetStateAction<Questionnaire>>;
  select: (id: string) => void;
}) {
  return (
    <div className="fm-tools">
      <button className="fm-select" onClick={() => select(linkId)}>
        <span className="mono">{linkId}</span>
        <span>
          {text || "Untitled question"}
          {required ? " *" : ""}
        </span>
      </button>
      <button
        className="icon-button"
        disabled={first}
        aria-label="Move up"
        onClick={() => set((prev) => moveItem(prev, linkId, -1))}
      >
        <ArrowUp size={15} />
      </button>
      <button
        className="icon-button"
        disabled={last}
        aria-label="Move down"
        onClick={() => set((prev) => moveItem(prev, linkId, 1))}
      >
        <ArrowDown size={15} />
      </button>
      <button
        className="icon-button"
        aria-label="Delete field"
        onClick={() => {
          if (!text || confirm("Remove this item and its dependent conditions?"))
            set((prev) => removeItem(prev, linkId).q);
        }}
      >
        <Trash2 size={15} />
      </button>
    </div>
  );
});
