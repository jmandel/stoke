import { useState } from "react";
import { spaceOf, type Questionnaire } from "../../src/forms/model";
import { scheduleCode, type Session, sessionsOf, schedule, quarterBlock } from "../../src/wiki/quarters";
import { all, write } from "../api";
import { useData } from "../useData";

export const rolls = (signal: AbortSignal) =>
  all<Questionnaire>(
    "Questionnaire?code=" +
      encodeURIComponent(scheduleCode.system + "|" + scheduleCode.code) +
      "&_sort=-_lastUpdated&_count=100",
    signal,
  );
export function daysFrom(first: string, count: number) {
  if (!first || !Number.isFinite(Date.parse(first))) return [];
  return Array.from({ length: count }, (_, d) => new Date(Date.parse(first) + 86400000 * d).toISOString().slice(0, 10));
}
export function dayLabel(day: string) {
  return new Date(day).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}
export function QuarterInsert({
  space,
  prior,
  created,
}: {
  space: string;
  prior?: { form: string; session: string };
  created?: Questionnaire;
}) {
  const { data, error } = useData("rolls", rolls);
  const [pick, setPick] = useState(prior?.form ?? "");
  const [start, setStart] = useState("");
  const [skip, omit] = useState(new Set<string>());
  const [days, setDays] = useState(5);
  const [count, perDay] = useState(4);
  const options = (data ?? []).filter((q) => spaceOf(q) === space);
  const selected = created ?? options.find((q) => q.id === pick);
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p>Loading group schedules…</p>;
  const sessions: Session[] = selected
    ? sessionsOf(selected)
    : daysFrom(start, days).flatMap((day) =>
        Array.from({ length: count }, (_, i) => ({
          id: day + "-q" + (i + 1),
          title: dayLabel(day) + " · Q" + (i + 1),
        })),
      );
  return (
    <>
      {!created && (
        <label>
          Group schedule
          <select className="input" name="schedule" value={pick} onChange={(e) => setPick(e.target.value)}>
            {options.map((q) => (
              <option key={q.id} value={q.id}>
                {q.title}
              </option>
            ))}
            <option value="">Create a schedule</option>
          </select>
        </label>
      )}
      {!selected && (
        <>
          <label>
            Meeting name
            <input className="input" name="meeting" required placeholder="Working group meeting" />
          </label>
          <div className="wgm-line">
            <label>
              First day
              <input type="date" className="input" required value={start} onChange={(e) => setStart(e.target.value)} />
            </label>
            <label>
              Days
              <select className="input" value={days} onChange={(e) => setDays(+e.target.value)}>
                {[1, 2, 3, 4, 5, 6, 7].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <label>
              Quarters per day
              <select className="input" value={count} onChange={(e) => perDay(+e.target.value)}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
          </div>
          {start && (
            <fieldset className="wgm-days">
              <legend>Sessions this group will hold</legend>
              {daysFrom(start, days).map((day) => (
                <div className="wgm-line" key={day}>
                  <strong>{dayLabel(day)}</strong>
                  {sessions
                    .filter((s) => s.id.startsWith(day))
                    .map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        aria-label={s.title}
                        aria-pressed={!skip.has(s.id)}
                        onClick={() => {
                          const next = new Set(skip);
                          if (!next.delete(s.id)) next.add(s.id);
                          omit(next);
                        }}
                      >
                        Q{s.id.slice(12)}
                      </button>
                    ))}
                </div>
              ))}
            </fieldset>
          )}
          {sessions
            .filter((s) => !skip.has(s.id))
            .map((s) => (
              <input key={s.id} type="hidden" name="session" value={s.id} />
            ))}
          <small>
            Creating a schedule makes it available immediately to other pages in this group. Attendance is live,
            including after publication.
          </small>
        </>
      )}
      <label>
        Show on this page
        <select key={selected?.id ?? "new"} name="focus" className="input" defaultValue={prior?.session ?? ""}>
          <option value="">Whole meeting</option>
          {sessions
            .filter((s) => selected || !skip.has(s.id))
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
        </select>
      </label>
    </>
  );
}
export async function insertRoll(
  data: FormData,
  space: string,
  created: Questionnaire | undefined,
  remember: (q: Questionnaire) => void,
) {
  let id = created?.id || String(data.get("schedule") || "");
  if (!id) {
    const sessions = data
      .getAll("session")
      .map(String)
      .map((id) => ({ id, title: dayLabel(id.slice(0, 10)) + " · Q" + id.slice(12) }));
    if (!sessions.length) throw Error("Select at least one session.");
    id = "wgm-" + crypto.randomUUID();
    const q = schedule(id, space, String(data.get("meeting") || "").trim(), sessions);
    sessionsOf(q);
    await write("PUT", "Questionnaire/" + id, q);
    remember(q);
  }
  return quarterBlock(id, String(data.get("focus") || ""));
}
