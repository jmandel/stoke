import { useRoster } from "../wiki/Membership";
import { onDay,capacities,type Term } from "../../src/wiki/membership";
import { useState, useEffect, useRef } from "react";
import { useLive } from "../../src/live/client";
import {
  canonicalOf,
  spaceOf,
  ownerOf,
  type Questionnaire,
  type QuestionnaireResponse as Response,
} from "../../src/forms/model";
import {
  visitsOf,
  sessionsOf,
  visitResponse,
  reviewVisits,
  type Session,
  type Visits,
  type Visit,
} from "../../src/wiki/quarters";
import { marks } from "../../src/wiki/attendance";
import { AgentButton } from "../Agent";
import { formTarget } from "../../src/agent/targets";
import { all, ApiError, read, write } from "../api";
import { useData } from "../useData";
import { replaceFilters } from "../useListFilters";
import { attendanceView } from "./attendanceView";
import { identify, Link, notify, useWorkspace } from "../workspace";
import { dayLabel, rolls } from "../wiki/QuarterInsert";
import { Wait } from "../process/common";

const participant = (r: Response) => r.subject.reference.slice("Practitioner/".length);
const records = (q: Questionnaire, signal: AbortSignal) =>
  all<Response>("QuestionnaireResponse?questionnaire=" + encodeURIComponent(canonicalOf(q)) + "&_count=200", signal);
function useRoll(q: Questionnaire) {
  // One subscription shared with this tab's other object watches. Batch a burst
  // of check-ins without postponing the next update until the room is quiet.
  const [revision, bump] = useState(0);
  const pending = useRef<number | undefined>(undefined);
  const refresh = () => {
    if (pending.current != null) return;
    pending.current = window.setTimeout(() => {
      pending.current = undefined;
      bump(n => n + 1);
    }, 600);
  };
  useEffect(() => () => {
    window.clearTimeout(pending.current);
    pending.current = undefined;
  }, [q.id]);
  useLive({object: "Questionnaire/" + q.id}, refresh, refresh, 15000);
  const result = useData("attendance/" + q.id, async (s) =>
    (await records(q, s)).map((r) => ({ person: participant(r), visits: visitsOf(q, r), r })),
    String(revision),
  );
  return {...result, refresh};
}
function useGroup(q: Questionnaire) {
  const space = spaceOf(q);
  return useWorkspace((s) => s.spaces.find((g) => g.id === space)?.key || space);
}
function useName() {
  const users = useWorkspace((s) => s.users);
  return (id: string) => users.get(id)?.name || id;
}
export function QuarterSummary({ form, session }: { form: string; session: string }) {
  const { data, error } = useData("meeting/" + form, (s) => read<Questionnaire>("Questionnaire/" + form, s));
  return data ? <Summary q={data} focus={session} /> : <Wait error={error} />;
}
function Summary({ q, focus }: { q: Questionnaire; focus: string }) {
  const group = useGroup(q),
    name = useName(),
    { data, error, refresh } = useRoll(q);
  const me = useWorkspace(s => s.me);
  const sessions = sessionsOf(q).filter((s) => !focus || s.id === focus);
  const link = "/forms/" + q.id + (focus ? "?session=" + focus : "");
  return (
    <section className="wgm-panel">
      <div className="wgm-line">
        <strong>
          {group} · {q.title}
        </strong>
        <small>Live attendance</small>
      </div>
      {focus && sessions.length > 0 && <strong>{sessions[0].title}</strong>}
      {sessions.length > 0 && data && (
        me ? <Entries refresh={refresh} key={[q.id,focus,me].join("/")} q={q} person={me} response={data.find(r=>r.person===me)?.r}
          focus={focus} day={focus.slice(0,10)} embedded /> :
          <button type="button" className="button" onClick={()=>void identify()}>Sign in to check in</button>
      )}
      {!sessions.length ? (
        <p role="alert">Session unavailable</p>
      ) : !data ? (
        <Wait error={error} />
      ) : focus ? (
        <>
          {data
            .filter((row) => row.visits[focus])
            .map(({ person, visits }) => (
              <div className="wgm-line" key={person}>
                <span>{name(person)}</span>
                <strong>{marks[visits[focus].mark]}</strong>
                <span>{visits[focus].note}</span>
              </div>
            ))}
          {!data.some((row) => row.visits[focus]) && <p>No marks recorded yet.</p>}
        </>
      ) : (
        <RollTable data={data} cols={sessions} whole />
      )}
      <Link to={link}>View or update attendance →</Link>
    </section>
  );
}

function RollTable({
  data,
  cols,
  whole = false,
  switchPerson,
  terms=[],
}: {
  terms?:Term[];
  data: { person: string; visits: Visits }[];
  cols: Session[];
  whole?: boolean;
  switchPerson?: (id: string) => void;
}) {
  const name = useName();
  const days = Array.from(new Set(cols.map((c) => c.id.slice(0, 10))));
  const expected = new Map(days.flatMap(day=>onDay(terms,day)).map(t=>[t.person,t.role]));
  const rows = [...data,...Array.from(expected.keys()).filter(person=>!data.some(row=>row.person===person)).map(person=>({person,visits:{} as Visits}))];
  return (
    <div className={whole ? "wgm-scroll wgm-whole" : "wgm-scroll"}>
      <table aria-label={whole ? "Whole meeting attendance" : "Day attendance"}>
        <thead>
          {whole && (
            <tr>
              <th>Day</th>
              {days.map((d) => (
                <th key={d} scope="colgroup" colSpan={cols.filter((c) => c.id.startsWith(d)).length}>
                  {dayLabel(d)}
                </th>
              ))}
            </tr>
          )}
          <tr>
            <th>Person</th>
            {cols.map((c) => (
              <th key={c.id} title={c.title}>
                Q{c.id.slice(12)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows
            .filter((r) => expected.has(r.person)||cols.some((c) => r.visits[c.id]))
            .sort((a, b) => name(a.person).localeCompare(name(b.person)))
            .map((r) => (
              <tr key={r.person}>
                <td>
                  {switchPerson ? (
                    <button className="button quiet" onClick={() => switchPerson(r.person)}>
                      {name(r.person)}
                    </button>
                  ) : (
                    name(r.person)
                  )}
                  {!whole&&expected.has(r.person)&&<small>{capacities[expected.get(r.person)!]}</small>}
                </td>
                {cols.map((c) => {
                  const v = r.visits[c.id];
                  return (
                    <td key={c.id} data-mark={v?.mark} title={c.title + " · " + (v ? marks[v.mark] : "Unmarked")}>
                      {v ? (
                        <>
                          <span className="wgm-word">{marks[v.mark]}</span>
                          <span className="wgm-sign" aria-label={marks[v.mark]}>
                            {symbols[v.mark]}
                          </span>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
        </tbody>
      </table>
      <small className="wgm-key">✓ Present · ◐ Partial · R Regrets · × Absent · — Unmarked</small>
      {data.flatMap((r) =>
        cols
          .filter((c) => r.visits[c.id]?.note)
          .map((c) => (
            <small key={r.person + c.id}>
              {name(r.person)} · {c.title} · {r.visits[c.id].note}
            </small>
          )),
      )}
      {expected.size>0&&<small>Includes people with terms during {whole?"the meeting":"this day"}. A dash means unmarked.</small>}
      {!data.some((r) => cols.some((c) => r.visits[c.id])) && <p>No attendance recorded yet.</p>}
    </div>
  );
}

const symbols = { present: "✓", partial: "◐", absent: "×", regrets: "R" };
export function Week({ q, params, initial }: { q: Questionnaire; params: URLSearchParams; initial?: string }) {
  const me = useWorkspace((s) => s.me),
    group = useGroup(q),
    { data, error, refresh } = useRoll(q);
  const [person, choose] = useState(initial && me === ownerOf(q) ? initial : me);
  const [dirty, warn] = useState(false);
  function switchPerson(id: string) {
    if (id !== person && (!dirty || confirm("Discard your unsaved attendance changes?"))) {
      warn(false);
      choose(id);
    }
  }
  const [search, find] = useState("");
  const users = useWorkspace((s) => s.users);
  const own = me === ownerOf(q);
  const roster=useRoster(spaceOf(q));
  const sessions = sessionsOf(q);
  // Live roll updates after midnight must not move a check-in to another day.
  const [today] = useState(() => new Date().toLocaleDateString("sv-SE"));
  const { days, focus, day, review, whole } = attendanceView(params, sessions, today);
  const showRoll = (roll: "day" | "whole" | "hidden") => replaceFilters({ day: focus ? "" : day, roll });
  const cols = sessions.filter((s) => s.id.startsWith(day));
  const row = data?.find((row) => row.person === person);
  const editable = !!me && (me === person || own);
  return (
    <>
      <div className="fm-line">
        <strong>{group} · Attendance</strong>
        <AgentButton target={formTarget({ form: q })} />
      </div>
      <h1>{q.title}</h1>
      <nav className="wgm-calendar" aria-label="Meeting days">
        {days.map((d) => (
          <button
            key={d}
            aria-pressed={day === d}
            onClick={() => replaceFilters({ session: "", day: d, roll: review ? "day" : "" })}
          >
            <span>{dayLabel(d).split(",")[0]}</span>
            {d.slice(5).replace("-", "/")}
          </button>
        ))}
      </nav>
      {!day ? (
        <p role="alert">Session unavailable. Choose a meeting day above.</p>
      ) : !data ? (
        <Wait error={error} />
      ) : (
        <>
          <section className="wgm-panel">
            <div className="wgm-line">
              <strong>Group roll</strong>
              {review && (
                <button className="button" onClick={() => showRoll(whole ? "day" : "whole")}>
                  {whole ? "Selected day" : "Whole meeting"}
                </button>
              )}
              <button className="button" onClick={() => showRoll(review ? "hidden" : "day")} aria-expanded={review}>
                {review ? "Hide roll" : "Show roll"}
              </button>
            </div>
            {review&&roster.error&&<p role="alert">{roster.error}</p>}
            {review && (
              <RollTable
                data={data}
                cols={whole ? sessions : cols}
                whole={whole}
                terms={roster.data?.terms}
                switchPerson={own ? switchPerson : undefined}
              />
            )}
          </section>
          {!me ? (
            <button className="button primary" onClick={identify}>
              Sign in to record attendance
            </button>
          ) : (
            <>
              {own && (
                <div className="wgm-line">
                  <input
                    aria-label="Find participant"
                    className="input"
                    placeholder="Record for another participant…"
                    value={search}
                    onChange={(e) => find(e.target.value)}
                  />
                  {person !== me && (
                    <button className="button" onClick={() => switchPerson(me)}>
                      My attendance
                    </button>
                  )}
                </div>
              )}
              {own && search.trim() && (
                <div className="wgm-line">
                  {Array.from(users.values())
                    .filter((u) =>
                      (u.name + " " + u.id + " " + u.login).toLowerCase().includes(search.trim().toLowerCase()),
                    )
                    .slice(0, 6)
                    .map((u) => (
                      <button
                        key={u.id}
                        className="button"
                        onClick={() => {
                          switchPerson(u.id);
                          find("");
                        }}
                      >
                        {u.name} · {u.id}
                      </button>
                    ))}
                </div>
              )}
              {editable && (
                <Entries refresh={refresh} warn={warn} key={person} q={q} person={person} response={row?.r} day={day} focus={focus} />
              )}
              <Others q={q} day={day} me={me} dirty={dirty} />
            </>
          )}
        </>
      )}
    </>
  );
}
function Entries({
  q,
  person,
  response,
  day,
  focus,
  warn,
  embedded = false,
  refresh,
}: {
  refresh: () => void;
  embedded?: boolean;
  warn?: (dirty: boolean) => void;
  q: Questionnaire;
  person: string;
  response?: Response;
  day: string;
  focus: string;
}) {
  const name = useName();
  const [expanded, expand] = useState(false);
  const days = [...new Set(sessionsOf(q).map(s => s.id.slice(0,10)))].sort();
  const [chosen, choose] = useState(() => day || days.find(d => d === new Date().toLocaleDateString("sv-SE")) || days[0]);
  if (embedded) day = chosen;
  const [draft, set] = useState<{ base: Visits; edits: Visits; conflicts: string[] }>();
  const [error, fail] = useState(""),
    [busy, lock] = useState(false);
  // Keep the saved version on screen while the live search refreshes.
  const [saved, remember] = useState<Response>();
  const latest = saved && Number(saved.meta.versionId) > Number(response?.meta?.versionId ?? 0) ? saved : response;
  const current = visitsOf(q, latest),
    edits = draft?.edits ?? current;
  function edit(id: string, v?: Visit) {
    const next = { ...edits };
    if (v) next[id] = v;
    else delete next[id];
    set({ base: draft?.base ?? current, edits: next, conflicts: draft?.conflicts ?? [] });
    fail("");
  }
  function resolve(id: string, recorded: boolean) {
    if (!draft) return;
    const next = { ...draft.edits };
    if (recorded) {
      if (draft.base[id]) next[id] = draft.base[id];
      else delete next[id];
    }
    const conflicts = draft.conflicts.filter(key => key !== id);
    set(!conflicts.length && JSON.stringify(next) === JSON.stringify(draft.base)
      ? undefined : { ...draft, edits: next, conflicts });
  }
  async function save(change = draft) {
    const draft = change;
    if (!draft || busy || draft.conflicts.length) return;
    lock(true);
    fail("");
    try {
      let prior = latest;
      for (let attempt = 0; ; attempt++) {
        const base = visitsOf(q, prior);
        const { merged, conflicts } = reviewVisits(draft.base, draft.edits, base);
        if (conflicts.length) {
          remember(prior);
          expand(true);
          set({ base, edits: merged, conflicts });
          return;
        }
        const r = await visitResponse(q, person, merged);
        const path = "QuestionnaireResponse/" + r.id;
        try {
          remember(
            await write<Response>("PUT", path, r, prior ? { "If-Match": 'W/"' + prior.meta.versionId + '"' } : {}),
          );
          set(undefined);
          refresh();
          notify("Attendance saved for " + name(person));
          break;
        } catch (e) {
          if (attempt || !(e instanceof ApiError) || ![409, 412, 428].includes(e.status)) throw e;
          prior = await read<Response>(path);
        }
      }
    } catch (e: any) {
      fail(e.message);
      refresh();
    } finally {
      lock(false);
    }
  }
  const pending = !!draft?.conflicts.length;
  const dirty = pending || (!!draft && JSON.stringify(draft.base) !== JSON.stringify(draft.edits));
  const describe = (v?: Visit) => v ? marks[v.mark] + (v.note ? " · " + v.note : "") : "Unmarked";
  useEffect(() => {
    warn?.(dirty);
    if (!dirty) return;
    const prevent = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [dirty]);
  if (embedded && !expanded) {
    const visit = current[focus];
    const count = Object.keys(current).length;
    return <div className="wgm-checkin">
      <div className="wgm-line">
        <strong>{name(person)} · {focus ? marks[visit?.mark ?? "unmarked"] : count + " of " + sessionsOf(q).length + " marked"}</strong>
        {focus && !visit && (
          <button type="button" className="button primary" disabled={busy} onClick={() => void save({
            base:current, edits:{...current,[focus]:{mark:"present"}}, conflicts:[]
          })}>Mark me present</button>
        )}
        <button type="button" className="button" disabled={busy} onClick={()=>expand(true)}>
          {focus && !visit ? "Other status" : !focus && !count ? "Check in" : "Edit my attendance"}
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>;
  }
  return (
    <section className={embedded ? "wgm-checkin" : "wgm-panel"}>
      {embedded && !focus && <nav className="wgm-calendar" aria-label="Check-in days">
        {days.map(d=><button type="button" key={d} aria-pressed={d===day} onClick={()=>choose(d)}>
          <span>{dayLabel(d).split(",")[0]}</span>{d.slice(5).replace("-","/")}
        </button>)}
      </nav>}
      <strong>
        {name(person)} · {dayLabel(day)}
      </strong>
      <small>Mark partial attendance if you moved between groups. Leave unknown quarters blank.</small>
      {sessionsOf(q)
        .filter((s) => embedded && focus ? s.id === focus : s.id.startsWith(day))
        .map((s) => {
          const v = edits[s.id];
          return (
            <div key={s.id} className="wgm-entry" data-focus={focus === s.id}>
              <label title={s.title}>
                {s.title === dayLabel(day) + " · Q" + s.id.slice(12) ? "Q" + s.id.slice(12) : s.title}
                <select
                  className="input"
                  aria-label={s.title}
                  value={v?.mark ?? "unmarked"}
                  disabled={busy}
                  onChange={(e) =>
                    edit(
                      s.id,
                      e.target.value === "unmarked" ? undefined : { ...v, mark: e.target.value as Visit["mark"] },
                    )
                  }
                >
                  {Object.entries(marks).map(([k, t]) => (
                    <option key={k} value={k}>
                      {t}
                    </option>
                  ))}
                </select>
              </label>
              <input
                className="input"
                aria-label={"Notes for " + s.title}
                disabled={!v || busy}
                value={v?.note || ""}
                placeholder="Notes"
                onChange={(e) => v && edit(s.id, { ...v, note: e.target.value })}
              />
            </div>
          );
        })}
      {pending && draft && (
        <div className="wgm-review">
          <strong role="alert">Someone else changed attendance. Choose which marks to save.</strong>
          {draft.conflicts.map(id => (
            <div key={id} role="group" aria-label={id}>
              <strong>{sessionsOf(q).find(s => s.id === id)?.title || id}</strong>
              <div><span>Recorded</span><span>{describe(draft.base[id])}</span>
                <button className="button" onClick={() => resolve(id, true)}>Use recorded</button>
              </div>
              <div><span>Yours</span><span>{describe(edits[id])}</span>
                <button className="button" onClick={() => resolve(id, false)}>Keep mine</button>
              </div>
            </div>
          ))}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="wgm-line">
        <button className="button primary" type="button" disabled={!dirty || busy || pending} onClick={()=>void save()}>
          Save attendance
        </button>
        {embedded && !dirty && <button type="button" className="button" disabled={busy} onClick={()=>expand(false)}>Done</button>}
        {dirty && (
          <button
            className="button"
            disabled={busy}
            onClick={() => {
              set(undefined);
              fail("");
              refresh();
            }}
          >
            Discard edits
          </button>
        )}
      </div>
    </section>
  );
}
function Others({ q, day, me, dirty }: { q: Questionnaire; day: string; me: string; dirty: boolean }) {
  const { data, error } = useData("same-day/" + q.id + "/" + day, async (signal) => {
    const others = (await rolls(signal)).filter((x) => x.id !== q.id && x.item?.some((i) => i.linkId.startsWith(day)));
    const results = new Map<string, Response>();
    for (let n = 0; n < others.length; n += 20) {
      const canonicals = others
        .slice(n, n + 20)
        .map((x) => encodeURIComponent(canonicalOf(x)))
        .join(",");
      const mine = await all<Response>(
        "QuestionnaireResponse?subject=Practitioner/" + me + "&questionnaire=" + canonicals,
        signal,
      );
      for (const r of mine) results.set(r.questionnaire!, r);
    }
    return others.map((x) => ({ q: x, r: results.get(canonicalOf(x)) }));
  });
  const groups = useWorkspace((s) => s.spaces);
  if (!data) return <Wait error={error} />;
  if (!data.length) return null;
  return (
    <>
      <h2>My attendance elsewhere · {dayLabel(day)}</h2>
      {data.map(({ q: x, r }) => {
        const group = groups.find((g) => g.id === spaceOf(x))?.key;
        const sessions = sessionsOf(x).filter((s) => s.id.startsWith(day));
        const visits = visitsOf(x, r);
        return (
          <Link
            key={x.id}
            className="fm-row"
            onClick={(e) => {
              if (dirty && !e.ctrlKey && !e.metaKey && !confirm("Discard your unsaved attendance changes?"))
                e.preventDefault();
            }}
            to={"/forms/" + x.id + "?session=" + sessions[0].id}
          >
            <strong>
              {group} · {x.title}
            </strong>
            {sessions
              .map((s) => "Q" + s.id.slice(12) + " " + (visits[s.id] ? marks[visits[s.id].mark] : "—"))
              .join(" · ")}
          </Link>
        );
      })}
    </>
  );
}
