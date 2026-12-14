import { useSnapshot } from "../useData";
import { read } from "../api";
import { useSearchChoices } from "./feedback";
import { memo, useId, useLayoutEffect, useMemo, useState, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X, Check, Search, ChevronRight, ChevronLeft, ArrowUp, ArrowDown, Plus, SquareTerminal, ListFilter } from "lucide-react";
import { type Issue } from "../../src/model";
import { queryFields, type Clause, type Node } from "../../src/query";
import { filterCodes, issueFields, suggest, type Suggestion } from "../../src/querySuggest";
import { useDirectory } from "./useDirectory";
import { atom, parts, render, join, compile, name } from "./query";

export function Sheet({
  title,
  close,
  children,
  width = 490,
  className = "",
}: {
  className?: string;
  title: string;
  close: () => void;
  children: ReactNode;
  width?: number;
}) {
  const el = useRef<HTMLDialogElement>(null);
  // Close before React detaches the dialog so the browser can return focus
  // to its opener. React autoFocus alone runs while the dialog is still hidden.
  useLayoutEffect(() => {
    const n = el.current!;
    n.querySelector<HTMLElement>("[data-initial-focus]")?.setAttribute("autofocus", "");
    n.showModal();
    return () => n.close();
  }, []);
  return createPortal(
    <dialog
      className={"iq-sheet " + className}
      aria-label={title}
      ref={el}
      style={{ width }}
      onCancel={(e) => {
        e.stopPropagation();
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === el.current) close();
      }}
    >
      <div>
        <header>
          <h2>{title}</h2>
          <button className="icon-button" aria-label="Close" onClick={close}>
            <X />
          </button>
        </header>
        <div className="iq-sheet-body">{children}</div>
      </div>
    </dialog>,
    document.body,
  );
}

export function Columns({
  labels,
  initial,
  defaults,
  save,
  close,
}: {
  labels: Record<string, string>;
  initial: string[];
  defaults: string[];
  save: (ids: string[]) => void;
  close: () => void;
}) {
  const [ids, set] = useState(initial);
  const [filter, find] = useState("");
  function move(i: number, delta: number) {
    const next = ids.slice();
    next.splice(i + delta, 0, ...next.splice(i, 1));
    set(next);
  }
  return (
    <Sheet className="iq-columns-sheet" title="Choose columns" close={close}>
      <input type="search" data-initial-focus className="input" placeholder="Find a column" value={filter} onChange={(e) => find(e.target.value)} />
      <div className="iq-list">
        {!filter && ids.length > 0 && (
          <>
            <p className="eyebrow">Visible · {ids.length}</p>
            {ids.map((k, i) => (
              <div className="iq-line" key={k}>
                <Check />
                <span className="iq-spacer">{labels[k]}</span>
                <button className="icon-button" disabled={!i} onClick={() => move(i, -1)} title={"Move " + k + " up"}>
                  <ArrowUp />
                </button>
                <button className="icon-button" disabled={i === ids.length - 1} onClick={() => move(i, 1)} title={"Move " + k + " down"}>
                  <ArrowDown />
                </button>
                <button
                  className="icon-button"
                  disabled={ids.length === 1}
                  onClick={() => set(ids.filter((c) => c !== k))}
                  title={"Remove " + k}
                >
                  <X />
                </button>
              </div>
            ))}
          </>
        )}
        <p className="eyebrow">Available</p>
        {Object.entries(labels)
          .filter(([k, label]) => !ids.includes(k) && label.toLowerCase().includes(filter.toLowerCase()))
          .map(([k, label]) => (
            <button
              key={k}
              className="iq-option"
              onClick={() => {
                set([...ids, k]);
                find("");
              }}
            >
              <Plus />
              {label}
            </button>
          ))}
      </div>
      <footer className="iq-actions">
        <button
          className="button quiet"
          onClick={() => {
            set(defaults);
            find("");
          }}
        >
          Restore defaults
        </button>
        <button className="button primary" onClick={() => save(ids)}>
          Apply columns
        </button>
      </footer>
    </Sheet>
  );
}

export const Filters = memo(function Filters({
  fixedSpace,
  query,
  rows,
  run,
  advanced,
  toggle,
}: {
  fixedSpace?: boolean;
  query: string;
  rows: Issue[];
  run: (q: string) => void;
  advanced: boolean;
  toggle: () => void;
}) {
  const d = useDirectory();
  const [draft, set] = useState(query);
  const [needle, find] = useState("");
  const [edit, pick] = useState<{ field: string; index?: number }>();
  const [error, fail] = useState("");
  const [cursor, at] = useState(-1);
  const [idx, hot] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const parsed = useMemo(() => {
    try {
      return parts(query);
    } catch {
      return null;
    }
  }, [query]);
  const { terms, order } = parsed || { terms: [], order: [] };
  const text = advanced || !parsed;
  const fields = useMemo(() => queryFields(d.trackers), [d.trackers]);
  const label = (k: string) => fields.get(k)?.name || name(k);
  // Avoid mapping every practitioner and ranking all of their handles per keystroke.
  const people = useMemo(
    () => Array.from(d.users.values(), (u) => ({ label: u.login || u.id, hint: u.name, key: (u.name + " " + (u.login || u.id)).toLowerCase() })),
    [d.users],
  );
  const vocab = useMemo(() => {
    const trackers = terms.flatMap((n) =>
      n.kind === "clause" && n.field === "tracker" && n.op === "=" ? d.trackers.filter((t) => t.key === n.values[0]) : [],
    );
    return {
      spaces: d.spaces,
      trackers: trackers.length ? trackers : d.trackers,
      users: [],
      labels: [...new Set(rows.flatMap((i) => i.labels))],
      epics: rows,
    };
  }, [terms, d.spaces, d.trackers, rows]);
  const fieldsFor = useMemo(() => issueFields(d.trackers).filter(f=>!fixedSpace||f.name!=="space"), [d.trackers,fixedSpace]);
  const source=text?draft:query;
  const context=cursor<0?"":suggest(draft,cursor,vocab,{fields:fieldsFor,values:()=>[]}).context;
  const activeField=edit?.field||(context.startsWith("value for ")?context.slice(10):"");
  const specs=filterCodes(source,"specification");
  const options=useSearchChoices(activeField,specs);
  const {data:labels}=useSnapshot(activeField==="labels"?"CodeSystem/label":"",signal=>read("CodeSystem/label",signal));
  const samples=useMemo(()=>{
    if(!fields.has(activeField))return [];
    return [...new Set(rows.flatMap(i=>i.fields[activeField]??[]))];
  },[rows,activeField,fields]);
  const optionsFor = (q: string, at: number) =>
    suggest(q, at, vocab, {
      fields: fieldsFor,
      values: (field) => {
        const value=(label:string,hint?:string):Suggestion=>({kind:"value",label,hint,insert:atom(label)});
        if(field==="labels")return [...new Set([...vocab.labels,...(labels?.concept??[]).map((x:{code:string})=>x.code)])].map(x=>value(x));
        if(field===activeField&&options.length)return options.map(([code,display])=>value(code,display));
        if(field===activeField&&samples.length&&!fields.get(field)?.options?.length&&fields.get(field)?.type!=="date"&&!specs.size)return samples.map(x=>value(x));
        if (!["assignee", "reporter", "involves", "commenter", "mentioned"].includes(field)) return;
        const term = (q.slice(0, at).match(/(?:^|[=!,<(])\s*["']?([^"',()]*)$/)?.[1] || "").toLowerCase();
        const matches: Suggestion[] = [{ kind: "function", insert: "currentUser()", label: "currentUser()", hint: "you" }];
        for (const p of people) {
          if (!term || p.key.includes(term)) matches.push({ kind: "value", insert: atom(p.label), label: p.label, hint: p.hint });
          if (matches.length >= 40) break;
        }
        return matches;
      },
    });
  const suggestions = cursor < 0 ? null : optionsFor(draft, cursor);
  const optionsId = useId();
  const optionId = suggestions?.items[idx] ? optionsId + "-" + idx : undefined;
  useLayoutEffect(() => {
    // Move only the listbox. Scrolling the whole page can hide the query
    // behind an on-screen keyboard when the user arrows through options.
    const option = optionId ? document.getElementById(optionId) : null;
    const list = option?.parentElement;
    if (!option || !list) return;
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    else if (option.offsetTop + option.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = option.offsetTop + option.offsetHeight - list.clientHeight;
  }, [optionId]);
  const visible = !!suggestions?.items.length;
  useLayoutEffect(() => {
    if (!visible) return;
    const menu = document.getElementById(optionsId);
    const viewport = window.visualViewport;
    if (!menu || !viewport) return;
    function place() {
      const box = input.current?.getBoundingClientRect();
      if (!box || !viewport || !menu) return;
      const above = box.top - viewport.offsetTop - 8;
      const below = viewport.offsetTop + viewport.height - box.bottom - 8;
      const flip = below < 180 && above > below;
      menu.style.top = flip ? "auto" : "100%";
      menu.style.bottom = flip ? "100%" : "auto";
      menu.style.maxHeight = Math.max(44, Math.min(260, flip ? above : below)) + "px";
    }
    place();
    viewport.addEventListener("resize", place);
    viewport.addEventListener("scroll", place);
    return () => {
      viewport.removeEventListener("resize", place);
      viewport.removeEventListener("scroll", place);
    };
  }, [visible, optionsId]);
  const complete = (i: number) => {
    if (!suggestions?.items[i]) return;
    const insertion = suggestions.items[i].insert;
    let rest = draft.slice(suggestions.to);
    if (/["']/.test(draft[suggestions.from]) && rest.startsWith(draft[suggestions.from])) rest = rest.slice(1);
    const entry = insertion + (!/^[\s,)]/.test(rest) ? " " : "");
    const end = suggestions.from + entry.length;
    set(draft.slice(0, suggestions.from) + entry + rest);
    at(-1);
    hot(0);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(end, end);
    });
  };
  function apply(next: string) {
    try {
      compile(next, d);
      fail("");
      find("");
      pick(undefined);
      set(next);
      run(next);
      return true;
    } catch (e: any) {
      fail(e.message);
      return false;
    }
  }
  function change(c?: Clause, i?: number) {
    let copy = terms.slice();
    if (i != null) copy.splice(i, 1, ...(c ? [c] : []));
    else if (c) {
      if (c.field === "status" || c.field === "key") copy = copy.filter((n) => n.kind !== "clause" || n.field !== "done");
      copy.push(c);
    }
    apply(join(copy, order));
  }
  const f = edit && fieldsFor.find((x) => x.name === edit.field);
  const existing = edit?.index != null ? terms[edit.index] : undefined;
  const tab = () => {
    if (!text || draft === query || apply(draft)) toggle();
  };
  return (
    <div className="iq-filter">
      <div className="iq-filter-head">
        <div className="iq-mode">
          <button aria-pressed={!text} onClick={() => text && tab()}>
            <ListFilter />
            Filters
          </button>
          <button aria-pressed={text} onClick={() => !text && tab()}>
            <SquareTerminal />
            Query
          </button>
        </div>
        {text ? (
          <div className="iq-advanced">
            <div className="iq-expression">
              <textarea
                ref={input}
                className="input"
                autoFocus
                aria-label="Issue query"
                aria-autocomplete="list"
                aria-controls={suggestions?.items.length ? optionsId : undefined}
                aria-activedescendant={optionId}
                spellCheck={false}
                value={draft}
                onChange={(e) => {
                  set(e.target.value);
                  at(e.target.selectionStart);
                  hot(0);
                  fail("");
                }}
                onBlur={() => at(-1)}
                onPointerDown={() => at(-1)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (["ArrowLeft", "ArrowRight", "Home", "End", "PageDown", "PageUp"].includes(e.key)) at(-1);
                  if (e.key === "Escape") {
                    at(-1);
                    return;
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    if (!e.metaKey && !e.ctrlKey && suggestions?.items[idx]) complete(idx);
                    else {
                      at(-1);
                      apply(draft);
                    }
                    return;
                  }
                  if (e.ctrlKey && e.key === " ") {
                    e.preventDefault();
                    hot(0);
                    at(e.currentTarget.selectionStart);
                    return;
                  }
                  if (!suggestions?.items.length) return;
                  if (e.key === "Tab" && !e.shiftKey) {
                    e.preventDefault();
                    complete(idx);
                  }
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    hot(
                      (idx + (e.key === "ArrowDown" ? 1 : -1) + Math.min(8, suggestions.items.length)) % Math.min(8, suggestions.items.length),
                    );
                  }
                }}
              />
              {suggestions?.items.length ? (
                <div className="iq-complete" role="listbox" id={optionsId} aria-label="Query suggestions">
                  {suggestions.items.slice(0, 8).map((o, i) => (
                    <button
                      className="iq-option"
                      role="option"
                      tabIndex={-1}
                      id={optionsId + "-" + i}
                      aria-selected={i === idx}
                      key={i}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => complete(i)}
                    >
                      {o.label}
                      <small>{o.hint}</small>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
            <button
              className="button primary"
              title="Run query (Ctrl or ⌘ + Enter)"
              onClick={() => {
                at(-1);
                apply(draft);
              }}
            >
              Run query
            </button>
          </div>
        ) : (
          <>
            <form
              className="iq-search"
              onSubmit={(e) => {
                e.preventDefault();
                const s = needle.trim();
                if (!s) return;
                const keys = s.toUpperCase().split(/[\s,;]+/);
                change(
                  keys.every((k) => /^[A-Z][A-Z0-9_]*-\d+$/.test(k))
                    ? { kind: "clause", field: "key", op: keys.length > 1 ? "in" : "=", values: keys }
                    : { kind: "clause", field: "text", op: "~", values: [s] },
                );
              }}
            >
              <Search />
              <input type="search" placeholder="Search text or paste issue keys" value={needle} onChange={(e) => find(e.target.value)} />
              {needle && <button className="button quiet small">Search</button>}
            </form>
            {["status", "assignee", "workgroup"]
              .filter((k) => fieldsFor.some((f) => f.name === k))
              .map((k) => (
                <button className="button small quiet iq-short" key={k} onClick={() => pick({ field: k })}>
                  {label(k)}
                </button>
              ))}
            <button className="button small" onClick={() => pick({ field: "" })}>
              <Plus />
              Add filter
            </button>
          </>
        )}
      </div>
      {text && query !== draft && (
        <small className="muted iq-hint">
          Enter or Tab accepts a suggestion. Ctrl / ⌘ Enter runs the query.{" "}
          <button
            className="button quiet small"
            onClick={() => {
              at(-1);
              set(query);
              fail("");
            }}
          >
            Discard
          </button>
        </small>
      )}
      {!text && terms.length > 0 && (
        <div className="iq-chips">
          {terms.map((n, i) => {
            const simple = n.kind === "clause" && fieldsFor.some((x) => x.name === n.field);
            const title = render(n);
            return (
              <div key={i} className="iq-chip">
                <button title={title} onClick={() => (simple && n.kind === "clause" ? pick({ field: n.field, index: i }) : toggle())}>
                  {n.kind === "clause" && simple ? (
                    n.field === "done" && n.op === "=" ? (
                      n.values[0] === "false" ? (
                        "Open"
                      ) : (
                        "Done"
                      )
                    ) : (
                      <>
                        {label(n.field)} <span>{n.op === "=" ? "is" : n.op}</span>{" "}
                        {n.values.map((x) => (x === "currentUser()" ? "Me" : x)).join(", ")}
                      </>
                    )
                  ) : (
                    title
                  )}
                </button>
                <button aria-label={"Remove " + title} onClick={() => change(undefined, i)}>
                  <X />
                </button>
              </div>
            );
          })}
          <button className="button quiet small" onClick={() => apply(join([], order))}>
            Clear
          </button>
        </div>
      )}
      {error && !edit && <p role="alert">{error} · Last run still shown.</p>}
      {edit && (
        <Sheet
          className="iq-filter-sheet"
          title={f ? label(f.name) : "Add filter"}
          close={() => {
            pick(undefined);
            fail("");
          }}
        >
          {f ? (
            <ClausePicker
              key={f.name}
              field={f.name}
              ops={f.ops}
              clause={existing?.kind === "clause" ? existing : undefined}
              back={edit.index == null ? () => pick({ field: "" }) : undefined}
              sample={rows.flatMap((i) => i.fields[f.name] || [])}
              options={(s) => {
                const q = f.name + " " + f.ops[0] + " " + s;
                return optionsFor(q, q.length).items.filter((o) => ["value", "function"].includes(o.kind) && o.label !== '"…"');
              }}
              submit={(n) => change(n, edit.index)}
            />
          ) : (
            <FieldSearch labels={fieldsFor.map((f) => [f.name, label(f.name)])} choose={(field) => pick({ field })} />
          )}
          {error && <p role="alert">{error}</p>}
        </Sheet>
      )}
    </div>
  );
});

function FieldSearch({ labels, choose }: { labels: string[][]; choose: (k: string) => void }) {
  const [q, set] = useState("");
  const hits = labels.filter((pair) => pair.join(" ").toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <>
      <input
        autoFocus
        data-initial-focus
        aria-label="Filter fields"
        className="input"
        placeholder="Filter fields…"
        value={q}
        onChange={(e) => set(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && hits[0]) choose(hits[0][0]);
        }}
      />
      <div className="iq-list">
        {hits.map(([k, v]) => (
          <button className="iq-option" key={k} onClick={() => choose(k)}>
            {v}
            <ChevronRight />
          </button>
        ))}
      </div>
    </>
  );
}
function ClausePicker({
  field,
  ops,
  clause,
  options,
  sample,
  submit,
  back,
}: {
  field: string;
  ops: string[];
  clause?: Clause;
  options: (s: string) => { label: string; hint?: string }[];
  sample: string[];
  submit: (n: Clause) => void;
  back?(): void;
}) {
  const [op, operator] = useState(clause?.op || ops[0]);
  const [values, set] = useState(clause?.values || []);
  const [q, find] = useState("");
  const empty = op.endsWith("empty"),
    multi = op.endsWith("in");
  function select(v: string) {
    if (!v) return;
    if (multi) set(values.includes(v) ? values.filter((x) => x !== v) : [...values, v]);
    else set([v]);
    find("");
  }
  const choices = new Map(options(q).map((o) => [o.label, o.hint]));
  for (const v of sample) if (v.toLowerCase().includes(q.toLowerCase()) && !choices.has(v)) choices.set(v, undefined);
  return (
    <form
      className="iq-editor"
      onSubmit={(e) => {
        e.preventDefault();
        submit({ kind: "clause", field, op, values: empty ? [] : q.trim() ? (multi ? [...values, q.trim()] : [q.trim()]) : values });
      }}
    >
      <select
        className="input"
        aria-label="Operator"
        value={op}
        onChange={(e) => {
          const o = e.target.value;
          operator(o);
          if (!o.endsWith("in")) set(values.slice(0, 1));
        }}
      >
        {ops.map((o) => (
          <option key={o} value={o.toLowerCase()}>
            {o.toUpperCase()}
          </option>
        ))}
      </select>
      {!empty && (
        <>
          {values.length > 0 && (
            <div className="iq-chips">
              {values.map((x, i) => (
                <button type="button" key={i} className="button small" onClick={() => set(values.filter((y) => x !== y))}>
                  {x}
                  <X />
                </button>
              ))}
            </div>
          )}
          <input autoFocus data-initial-focus className="input" placeholder="Find or type a value…" value={q} onChange={(e) => find(e.target.value)} />
          <div className="iq-list">
            {q.trim() && !choices.has(q.trim()) && (
              <button type="button" className="iq-option" onClick={() => select(q.trim())}>
                <Plus />
                Use “{q}”
              </button>
            )}
            {[...choices].slice(0, 50).map(([k, h]) => (
              <button type="button" key={k} className="iq-option" aria-selected={values.includes(k)} onClick={() => select(k)}>
                {k}
                <small>{h}</small>
                {values.includes(k) && <Check />}
              </button>
            ))}
          </div>
        </>
      )}
      <footer className="iq-actions">
        {back && (
          <button type="button" className="button quiet" onClick={back}>
            <ChevronLeft />
            Fields
          </button>
        )}
        <button className="button primary" disabled={!empty && !values.length && !q.trim()}>
          Apply filter
        </button>
      </footer>
    </form>
  );
}
