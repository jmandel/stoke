import { Check } from "lucide-react";
import { marks, roles, quorum, summary, type Attendance, type Attendee } from "./attendance";

export function AttendanceRead({
  value: a,
  edit,
  mark,
}: {
  value: Attendance;
  edit?: () => void;
  mark?: (index: number, status: Attendee["mark"]) => void;
}) {
  return (
    <section className="roll-read" title={edit ? "Edit Attendance" : undefined} aria-label="Attendance">
      <div className="roll-total">
        <span>{a.people.length ? summary(a) : "Attendance not recorded"}</span>
        {edit && (
          <button type="button" className="button small" onClick={edit}>
            Edit attendance
          </button>
        )}
      </div>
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
          {mark ? (
            <select
              className="roll-inline"
              data-mark={p.mark}
              aria-label={"Attendance · " + p.name}
              value={p.mark}
              onChange={(e) => mark(i, e.target.value as Attendee["mark"])}
            >
              {Object.entries(marks).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          ) : (
            <span className="roll-mark" data-mark={p.mark}>
              {p.mark === "present" && <Check size={15} />}
              {marks[p.mark]}
            </span>
          )}
          {p.note && <span className="roll-note">{p.note}</span>}
        </div>
      ))}
    </section>
  );
}
