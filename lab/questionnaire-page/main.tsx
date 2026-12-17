import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  FileText,
  Check,
  CloudOff,
  LoaderCircle,
  Copy,
  CheckCheck,
  CodeXml,
  SquareTerminal,
  PanelsTopLeft,
  ChevronRight,
  Plus,
  X,
  BookOpen,
  ArrowUpRight,
  Eye,
} from "lucide-react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import diff from "fast-diff";
import { session as s, connect, subscribe, snapshot, endpoint, refresh, type User } from "./session";
import { fields, items, invalid, questionnaire, valuesOf, label, type Field } from "./model";
import { TextField, Tools } from "./editor";

function Avatar({ user }: { user: User }) {
  return (
    <span className="avatar" style={{ background: user.color + "21", color: user.color }}>
      {user.name[0].toUpperCase()}
    </span>
  );
}
function FieldControl({ f }: { f: Field }) {
  const key = f.linkId,
    old = useRef(s.typed[key]);
  const focus = () => {
    old.current = s.typed[key];
    s.focus(key);
  };
  function change(e: React.ChangeEvent<HTMLSelectElement | HTMLInputElement>) {
    const next = e.target.value;
    if (invalid(f, next)) return;
    s.change(key, old.current, next);
    old.current = next;
  }
  const pending = [...s.pending.values()].reverse().find((m) => m.key === key);
  const props = {
    id: key,
    value: pending?.value ?? s.typed[key],
    onFocus: focus,
    onChange: change,
    onPointerDown: focus,
    disabled: !s.connected,
  };
  return (
    <div className="control">
      <label htmlFor={key}>{f.text}</label>
      {f.answerOption ? (
        <select {...props}>
          {f.answerOption.map((a) => (
            <option key={a.valueReference.reference} value={a.valueReference.reference}>
              {a.valueReference.display}
            </option>
          ))}
        </select>
      ) : (
        <input {...props} type="date" />
      )}
      {s.peers
        .filter((x) => x.key === key)
        .map((x) => (
          <span className="location" style={{ background: x.user.color }} key={x.id}>
            {x.user.name}
          </span>
        ))}
    </div>
  );
}
function Section({ f }: { f: Field }) {
  return (
    <section id={"field-" + f.linkId}>
      {f.item ? (
        <div className="controls">
          {f.item.map((child) => (
            <FieldControl key={child.linkId} f={child} />
          ))}
        </div>
      ) : (
        <>
          {f.type === "text" && <h2>{f.text}</h2>}
          <TextField field={f} />
          {invalid(f, s.values[f.linkId]) && <small className="error">Required to publish</small>}
        </>
      )}
    </section>
  );
}
function Published() {
  const values = valuesOf(s.published);
  return (
    <div className="paper">
      {fields.map((f) => (
        <div key={f.linkId}>
          {f.type === "text" ? (
            <>
              <h3>{f.text}</h3>
              <div
                dangerouslySetInnerHTML={{
                  __html: DOMPurify.sanitize(marked.parse(values[f.linkId], { async: false })),
                }}
              />
            </>
          ) : f.linkId === "title" ? (
            <h2>{values.title}</h2>
          ) : (
            <p>
              {f.text} · {label(f, values[f.linkId])}
            </p>
          )}
        </div>
      ))}
    </div>
  );
}
function Review({ close }: { close: () => void }) {
  const [base, set] = useState({ rev: s.rev, v: s.values, p: valuesOf(s.published) });
  const changed = fields.filter((f) => base.v[f.linkId] !== base.p[f.linkId]);
  const missing = fields.filter((f) => invalid(f, base.v[f.linkId]));
  const stale = base.rev !== s.rev || s.dirty;
  return (
    <>
      <p>
        {changed.length
          ? changed.length +
            " changed " +
            (changed.length === 1 ? "answer" : "answers") +
            " since the last published version."
          : "This draft matches the published version."}
      </p>
      {changed.map((f) => (
        <div className="diff" key={f.linkId}>
          <strong>{f.text}</strong>
          <div>
            {diff(label(f, base.p[f.linkId]), label(f, base.v[f.linkId])).map(([op, text], i) =>
              op === 0 ? text : op === 1 ? <ins key={i}>{text}</ins> : <del key={i}>{text}</del>,
            )}
          </div>
        </div>
      ))}
      {!!missing.length && (
        <p className="error">Complete before publishing — {missing.map((f) => f.text).join(", ")}</p>
      )}
      {stale && <p role="alert">The shared draft changed during review. Your work is still in the draft.</p>}
      <footer>
        <button onClick={close}>Keep editing</button>
        {stale ? (
          <button
            className="primary"
            disabled={s.dirty}
            onClick={() => set({ rev: s.rev, v: s.values, p: valuesOf(s.published) })}
          >
            Review latest
          </button>
        ) : (
          <button
            className="primary"
            disabled={!s.connected || !!missing.length || !changed.length}
            onClick={() => {
              s.publish(base.rev);
              close();
            }}
          >
            Publish
          </button>
        )}
      </footer>
    </>
  );
}
function Fhir() {
  const [mode, set] = useState("Draft");
  const data = mode === "Template" ? questionnaire : mode === "Published" ? s.published : s.dirty ? null : s.draft;
  return (
    <>
      <div className="tabs">
        {["Draft", "Published", "Template"].map((x) => (
          <button key={x} aria-pressed={x === mode} onClick={() => set(x)}>
            {x}
          </button>
        ))}
      </div>
      <pre>{data ? JSON.stringify(data, null, 2) : "Waiting for checkpoint…"}</pre>
    </>
  );
}
function Agent({ close }: { close: () => void }) {
  const [base] = useState({ v: s.values, rev: s.rev });
  const [key, pick] = useState("scope");
  const [quote, setQ] = useState(base.v.scope.split(". ")[0]);
  const [replace, setR] = useState(
    quote.includes("a SMART app ")
      ? quote.replace("a SMART app ", "a SMART application ")
      : quote + " This includes image sharing across organizations",
  );
  const [msg, setMsg] = useState("");
  const body = {
    resourceType: "Parameters",
    parameter: Object.entries({ revision: String(base.rev), linkId: key, find: quote, replace }).map(
      ([name, valueString]) => ({ name, valueString }),
    ),
  };
  async function apply() {
    try {
      const res = await fetch(endpoint + "/$edit-draft", {
        method: "POST",
        headers: { "Content-Type": "application/fhir+json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        setMsg((await res.json()).issue[0].diagnostics);
        return;
      }
      document.getElementById("field-" + key)?.scrollIntoView({ block: "center" });
      close();
    } catch {
      setMsg("Check the draft before retrying.");
    }
  }
  return (
    <>
      <p>
        Try the draft operation with a sample edit. No AI service is connected. This updates one passage for everyone.
      </p>
      <label>
        Section
        <select
          value={key}
          onChange={(e) => {
            pick(e.target.value);
            setQ(base.v[e.target.value]);
            setR(base.v[e.target.value]);
          }}
        >
          {fields
            .filter((f) => f.type === "text")
            .map((f) => (
              <option key={f.linkId} value={f.linkId}>
                {f.text}
              </option>
            ))}
        </select>
      </label>
      <label>
        Find
        <textarea value={quote} onChange={(e) => setQ(e.target.value)} />
      </label>
      <label>
        Replace with
        <textarea value={replace} onChange={(e) => setR(e.target.value)} />
      </label>
      <details>
        <summary>FHIR request</summary>
        <pre>
          POST {endpoint}/$edit-draft{"\n"}
          {JSON.stringify(body, null, 2)}
        </pre>
      </details>
      {msg && <p role="alert">{msg}</p>}
      <footer>
        <button onClick={close}>Cancel</button>
        <button className="primary" disabled={!quote || quote === replace || !s.connected} onClick={apply}>
          Apply to draft
        </button>
      </footer>
    </>
  );
}
function Conflict() {
  const { key, value } = s.conflict!,
    field = fields.find((f) => f.linkId === key)!;
  const latest = s.typed[key];
  function resolve(mine: boolean) {
    if (mine) s.change(key, latest, value);
    s.conflict = null;
    refresh();
  }
  return (
    <>
      <p>
        Someone else changed <strong>{field.text}</strong> while you edited it. Which value should we keep?
      </p>
      <div className="choices">
        <button onClick={() => resolve(false)}>Keep current · {label(field, latest)}</button>
        <button onClick={() => resolve(true)}>Use mine · {label(field, value)}</button>
      </div>
    </>
  );
}
const titles = {
  review: "Review changes",
  fhir: "FHIR resources",
  published: "Published page",
  agent: "Agent edit",
  conflict: "Review simultaneous edits",
  people: "Edit together",
};
type Mode = keyof typeof titles;
function Modal({ mode, close }: { mode: Mode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  const [name, set] = useState(s.user.name);
  return (
    <dialog
      ref={ref}
      aria-label={titles[mode]}
      onCancel={(e) => {
        e.preventDefault();
        if (mode !== "conflict") close();
      }}
    >
      <div className="modalhead">
        <h2>{titles[mode]}</h2>
        {mode !== "conflict" && (
          <button aria-label="Close" onClick={close}>
            <X size={20} />
          </button>
        )}
      </div>
      {mode === "conflict" ? (
        <Conflict />
      ) : mode === "review" ? (
        <Review close={close} />
      ) : mode === "published" ? (
        <Published />
      ) : mode === "fhir" ? (
        <Fhir />
      ) : mode === "agent" ? (
        <Agent close={close} />
      ) : (
        <>
          <p>Anyone who can open this Woodear link can edit the sample. Use fictional information.</p>
          <label>
            Your display name
            <input value={name} onChange={(e) => set(e.target.value)} maxLength={22} />
          </label>
          <footer>
            <button onClick={copy}>
              <Copy /> Copy page link
            </button>
            <button
              className="primary"
              disabled={!name.trim()}
              onClick={() => {
                s.rename(name.trim());
                close();
              }}
            >
              Done
            </button>
          </footer>
        </>
      )}
    </dialog>
  );
}
async function copy() {
  try {
    await navigator.clipboard.writeText(location.href);
    s.notify("Page link copied");
  } catch {
    prompt("Copy page link", location.href);
  }
}
function second() {
  window.open(location.href, "_blank", "popup,width=1100,height=850,noopener");
}
const nextId = Math.random().toString(36).slice(2);
function App() {
  useSyncExternalStore(subscribe, snapshot);
  const [modal, open] = useState<Mode>();
  if (!s.published) return <p className="boot">Connecting to the shared draft…</p>;
  const peers = s.peers;
  const people = [{ id: s.doc.clientID, user: s.user, key: s.awareness.getLocalState()?.key }, ...peers];
  const active = fields.find((f) => f.linkId === people[0].key);
  const mode = s.conflict ? "conflict" : modal;
  return (
    <>
      <header>
        <div className="brand">
          <img width="29" src="/logo.svg" />
          Stoke
        </div>
        <span className="lab">Editor lab</span>
        <span className="crumb">
          <ChevronRight />
          FHIR IG proposal
        </span>
        <button className="avatarButton" title="Edit together" onClick={() => open("people")}>
          {people.map((p) => (
            <Avatar user={p.user} key={p.id} />
          ))}
          <span>{people.length} editing</span>
        </button>
        <button className="second" aria-label="Open second editor" title="Open second editor" onClick={second}>
          <PanelsTopLeft />
        </button>
        <button className="copy" onClick={copy} title="Copy page link">
          <Copy />
          <span>Copy link</span>
        </button>
      </header>
      <nav>
        <Tools enabled={active?.type === "text"} />
        <div className="state">
          {!s.connected ? (
            <>
              <CloudOff /> Reconnecting
            </>
          ) : s.dirty ? (
            <>
              <LoaderCircle /> Saving…
            </>
          ) : (
            <>
              <Check /> Draft saved
            </>
          )}
        </div>
        <button className="primary" onClick={() => open("review")} disabled={s.dirty || !s.connected}>
          <CheckCheck />
          Review changes
        </button>
      </nav>
      <main>
        <article>
          <div className="eyebrow">
            <FileText /> FHIR implementation guide <span>Draft</span>
          </div>
          {items.map((f) => (
            <Section key={f.linkId} f={f} />
          ))}
        </article>
        <aside>
          <div>
            <h3>Editing now</h3>
            {people.map((p, i) => (
              <button
                className="person"
                key={p.id}
                onClick={() => {
                  if (!i) open("people");
                  else
                    document
                      .getElementById(
                        "field-" + (fields.find((f) => f.linkId === p.key)?.type === "text" ? p.key : "project"),
                      )
                      ?.scrollIntoView({ block: "center" });
                }}
              >
                <Avatar user={p.user} />
                <span>
                  {p.user.name}
                  {i === 0 ? " (you)" : ""}
                  <small>{fields.find((f) => f.linkId === p.key)?.text ?? "On this page"}</small>
                </span>
              </button>
            ))}
            <button onClick={second}>
              <PanelsTopLeft />
              Open second editor
            </button>
            <hr />
            <h3>Inspect this page</h3>
            <button onClick={() => open("published")}>
              <Eye />
              Published page
            </button>
            <button onClick={() => open("fhir")}>
              <CodeXml />
              FHIR data
            </button>
            <button onClick={() => open("agent")}>
              <SquareTerminal />
              Try agent edit
            </button>
            <a href="/design" target="_blank">
              <BookOpen />
              Design notes
              <ArrowUpRight />
            </a>
            <hr />
            <a href={"/p/" + nextId}>
              <Plus />
              New sample page
            </a>
            <p>
              Local experiment · sample data
              <br />
              Anyone with access can edit.
            </p>
          </div>
        </aside>
      </main>
      {mode && <Modal mode={mode} close={() => open(undefined)} />}
      {(s.notice || s.error) && (
        <div className="toast" role="status">
          {s.error || s.notice}{" "}
          {s.error && (
            <button
              onClick={() => {
                s.error = "";
                refresh();
              }}
            >
              Dismiss
            </button>
          )}
        </div>
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
connect();
