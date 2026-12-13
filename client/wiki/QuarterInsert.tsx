import { useState } from "react";
import { spaceOf, type Questionnaire } from "../../src/forms/model";
import { scheduleCode, type Session, sessionsOf, schedule, quarterBlock } from "../../src/wiki/quarters";
import { all, write } from "../api";
import { useData, useSnapshot } from "../useData";
import { choicesFrom, patternQuery, unselectedFields, weekdays } from "../../src/wiki/quarterPattern";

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
  const patterns = useSnapshot("quarter-layouts/" + space, async (signal) =>
    choicesFrom(await all<Questionnaire>(patternQuery, signal), space),
  );
  const [layout, seed] = useState("");
  const pattern = patterns.data?.find((p) => p.page === layout);
  const [zero, includeZero] = useState(false);
  const [pick, setPick] = useState(prior?.form ?? "");
  const [start, setStart] = useState("");
  const [skip, omit] = useState(new Set<string>());
  const [days, setDays] = useState(5);
  const [count, perDay] = useState(4);
  const options = (data ?? []).filter((q) => spaceOf(q) === space);
  const selected = created ?? options.find((q) => q.id === pick);
  if (error) return <p role="alert">{error}</p>;
  if (!data || (!patterns.data && !patterns.error)) return <p>Loading group schedules…</p>;
  function applyLayout(page: string) {
    const source = patterns.data?.find((p) => p.page === page);
    seed(page);
    setDays(source?.days ?? 5);
    perDay(source ? Math.max(1, source.max) : 4);
    includeZero(source?.zero ?? false);
    omit(source ? unselectedFields(source) : new Set());
  }
  const dates = daysFrom(start, days);
  const mismatch = !!(pattern && dates.length && new Date(dates[0]).getUTCDay() !== pattern.first);
  const cells = Array.from({ length: days }, (_, d) => {
    const date = dates[d];
    const heading = date && !mismatch ? dayLabel(date) : pattern ? weekdays[(pattern.first + d) % 7] : "";
    const fields = Array.from({ length: count + Number(zero) }, (_, index) => {
      const quarter = index + Number(!zero);
      const key = d + "-q" + quarter;
      return { key, quarter, id: date + "-q" + quarter, title: heading + " · Q" + quarter, chosen: !skip.has(key) };
    });
    return { heading, fields };
  });
  const sessions: Session[] = selected
    ? sessionsOf(selected)
    : dates.length && !mismatch
      ? cells.flatMap((row) => row.fields.filter((f) => f.chosen))
      : [];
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
          {!!patterns.data?.length && (
            <label>
              Quarter layout
              <select
                className="input"
                aria-label="Quarter layout"
                value={layout}
                onChange={(e) => applyLayout(e.target.value)}
              >
                <option value="">Custom</option>
                {patterns.data.map((p) => (
                  <option key={p.page} value={p.page}>
                    {weekdays[p.first].slice(0, 3)}
                    {p.days > 1 ? "–" + weekdays[(p.first + p.days - 1) % 7].slice(0, 3) : ""} · {p.slots.length}{" "}
                    options · {p.sources} {p.sources === 1 ? "form" : "forms"}
                  </option>
                ))}
              </select>
            </label>
          )}
          {patterns.error && <small>Imported layouts unavailable. You can still choose the quarters manually.</small>}
          {pattern && (
            <p className="muted">
              Based on{" "}
              <a target="_blank" rel="noopener" href={"/pages/cf-" + pattern.page}>
                imported attendance options
              </a>
              . Check which sessions will actually meet.
            </p>
          )}
          <div className="wgm-line">
            <label>
              First day{pattern ? " · " + weekdays[pattern.first] : ""}
              <input
                type="date"
                className="input"
                required
                value={start}
                aria-invalid={mismatch}
                onChange={(e) => setStart(e.target.value)}
              />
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
              Last quarter
              <select className="input" value={count} onChange={(e) => perDay(+e.target.value)}>
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    Q{n}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <input type="checkbox" checked={zero} onChange={(e) => includeZero(e.target.checked)} /> Include Q0
            </label>
          </div>
          {mismatch && pattern && (
            <p role="alert">Choose a {weekdays[pattern.first]} to match the imported weekdays, or select Custom.</p>
          )}
          {(dates.length > 0 || pattern) && (
            <fieldset className="wgm-days">
              <legend>Sessions this group will hold</legend>
              {cells.map(({ heading, fields }, d) => (
                <div key={d} className="wgm-options">
                  <strong>{heading}</strong>
                  <div className="wgm-line">
                    {fields.map(({ key, title, quarter, chosen }) => (
                      <button
                        key={key}
                        type="button"
                        aria-label={title}
                        aria-pressed={chosen}
                        onClick={() => {
                          const next = new Set(skip);
                          if (!next.delete(key)) next.add(key);
                          omit(next);
                        }}
                      >
                        Q{quarter}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {mismatch && <input type="hidden" name="weekdayMismatch" value={weekdays[pattern!.first]} />}
            </fieldset>
          )}
          {sessions.map((s) => (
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
          {sessions.map((s) => (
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
    if (data.has("weekdayMismatch")) throw Error("Choose a " + data.get("weekdayMismatch") + " for the first day.");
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
