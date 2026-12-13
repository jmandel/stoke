import { useState, useRef, useId } from "react";
import { Check, ChevronDown, Plus, Trash2 } from "lucide-react";
import { marks, roles, quorum, summary, type Attendance, type Attendee } from "../../src/wiki/attendance";
import { useWorkspace } from "../workspace";

const options = (items: Record<string, string>) =>
  Object.entries(items).map(([key, text]) => (
    <option key={key} value={key}>
      {text}
    </option>
  ));
export function AttendanceRead({ value: a }: { value: Attendance }) {
  return (
    <section className="roll-read" aria-label="Attendance">
      <div className="roll-total">{a.people.length ? summary(a) : "Attendance not recorded"}</div>
      {(a.rule || a.note || a.decision !== "unrecorded") && (
        <div className="roll-quorum">
          <b>Quorum · {quorum[a.decision]}</b>
          {a.rule && <span>{a.rule}</span>}
          {a.note && <span>{a.note}</span>}
        </div>
      )}
      {a.people.map((p, i) => (
        <div className="roll-person" key={i}>
          <div>
            <strong>{p.name}</strong>
            <small>{roles[p.role]}</small>
          </div>
          <span className="roll-mark" data-mark={p.mark}>
            {p.mark === "present" && <Check size={15} />}
            {marks[p.mark]}
          </span>
          {p.note && <span className="roll-note">{p.note}</span>}
        </div>
      ))}
    </section>
  );
}

export function AttendanceEdit({ value: a, change }: { value: Attendance; change: (a: Attendance) => void }) {
  const users = useWorkspace((s) => s.users);
  const [name, setName] = useState("");
  const [role, setRole] = useState<Attendee["role"]>("guest");
  const [expanded, expand] = useState<number>();
  const input = useRef<HTMLInputElement>(null);
  const list = useId();
  const needle = name.trim().toLowerCase();
  const candidates = needle
    ? [...users.values()].filter((u) => u.name.toLowerCase().includes(needle)).slice(0, 15)
    : [];
  function patch(index: number, update: Partial<Attendee>) {
    change({ ...a, people: a.people.map((p, i) => (i === index ? { ...p, ...update } : p)) });
  }
  function add() {
    if (!name.trim()) return;
    change({ ...a, people: [...a.people, { name: name.trim(), role, mark: "unmarked", note: "" }] });
    setName("");
    setRole("guest");
    expand(undefined);
    input.current?.focus();
  }
  return (
    <div className="roll-edit">
      <div className="roll-total" role="status">
        {summary(a)}
      </div>
      <div className="roll-scroll">
        <details className="roll-rules">
          <summary>Quorum · {quorum[a.decision]}</summary>
          <p>Record the chair’s determination. Attendance marks do not establish voting eligibility.</p>
          <label>
            Rule for this meeting series
            <input className="input" value={a.rule} onChange={(e) => change({ ...a, rule: e.target.value })} />
          </label>
          <label>
            Recorded quorum
            <select
              className="input"
              value={a.decision}
              onChange={(e) => change({ ...a, decision: e.target.value as Attendance["decision"] })}
            >
              {options(quorum)}
            </select>
          </label>
          <label>
            Quorum notes
            <input className="input" value={a.note} onChange={(e) => change({ ...a, note: e.target.value })} />
          </label>
        </details>
        {a.people.map((p, i) => (
          <div key={i} className="roll-entry">
            <div className="roll-line">
              <button
                type="button"
                className="roll-toggle"
                aria-label={"Present · " + p.name}
                aria-pressed={p.mark === "present"}
                onClick={() => patch(i, { mark: p.mark === "present" ? "unmarked" : "present" })}
              >
                {p.mark === "present" && <Check />}
              </button>
              <button
                type="button"
                aria-label={"Details · " + p.name}
                className="roll-name"
                aria-expanded={expanded === i}
                onClick={() => expand(expanded === i ? undefined : i)}
              >
                <span>
                  {p.name || "Name required"}
                  <small>
                    {roles[p.role]}
                    {p.note && " · " + p.note}
                  </small>
                </span>
                <ChevronDown />
              </button>
              <select
                className="input"
                aria-label={"Attendance · " + p.name}
                value={p.mark}
                onChange={(e) => patch(i, { mark: e.target.value as Attendee["mark"] })}
              >
                {options(marks)}
              </select>
            </div>
            {expanded === i && (
              <div className="roll-details">
                <label>
                  Name
                  <input
                    className="input"
                    required
                    value={p.name}
                    onChange={(e) => patch(i, { name: e.target.value })}
                  />
                </label>
                <label>
                  Role
                  <select
                    className="input"
                    value={p.role}
                    onChange={(e) => patch(i, { role: e.target.value as Attendee["role"] })}
                  >
                    {options(roles)}
                  </select>
                </label>
                <label>
                  Time or notes
                  <input className="input" value={p.note} onChange={(e) => patch(i, { note: e.target.value })} />
                </label>
                <button
                  type="button"
                  className="button quiet small"
                  onClick={() => {
                    change({ ...a, people: a.people.filter((_, n) => n !== i) });
                    expand(undefined);
                  }}
                >
                  <Trash2 />
                  Remove from roster
                </button>
              </div>
            )}
          </div>
        ))}
        {!a.people.length && (
          <p className="muted">
            Add the standing roster or a guest. Tap the check beside a name to mark them present. Open the name to
            record times or notes.
          </p>
        )}
        <div className="roll-add">
          <input
            ref={input}
            name="pendingParticipant"
            className="input"
            aria-label="Participant name"
            placeholder="Name or guest"
            value={name}
            list={list}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                add();
              }
            }}
          />
          <datalist id={list}>
            {candidates.map((p) => (
              <option key={p.id} value={p.name}>
                {p.id}
              </option>
            ))}
          </datalist>
          <select
            aria-label="Participant role"
            className="input"
            value={role}
            onChange={(e) => setRole(e.target.value as Attendee["role"])}
          >
            {options(roles)}
          </select>
          <button type="button" className="button" disabled={!name.trim()} aria-label="Add participant" onClick={add}>
            <Plus />
          </button>
        </div>
        <small>
          Roles describe this meeting only. Standard minutes carry forward the standing roster and quorum rule, excluding guests.
        </small>
      </div>
    </div>
  );
}
