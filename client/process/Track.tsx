import { pageUrl } from "../../src/wiki/urls";
import { useState } from "react";
import {
  ArrowRight,
  ChevronRight,
  ChevronDown,
  Settings2,
  Layers3,
  Users,
  CalendarDays,
  ArrowUpRight,
  Plus,
} from "lucide-react";
import { all, read, write } from "../api";
import { Link, go, identify, notify, useWorkspace } from "../workspace";
import { Form } from "../issues/Form";
import { fragment } from "../wiki/prose";
import { Avatar } from "../Avatar";
import { type Page, compositionToPage } from "../../src/wiki/model";
import { getDraft, saveDraft } from "../../src/wiki/draft";
import { getPage } from "../../src/wiki/api";
import { propsOf, parseWhen } from "../../src/blocks/properties";
import {
  type QuestionnaireResponse,
  type Questionnaire,
  answersByLinkId,
  answerText,
} from "../../src/forms/model";
import {
  TRACK_LEAD,
  participantFromResponse,
  participantCount,
  groupPeople,
} from "../../src/connectathon/model";
import { participationId, PP } from "../../src/connectathon/questionnaires";
import { trackTemplateId } from "../../src/connectathon/pages";
import {
  directoryEntry,
  directorySearch,
  trackCancelled,
  kickoffOf,
  safeMeetingLink,
  submittedSystems,
  withKickoff,
} from "../../src/connectathon/directory";
import { replaceFilters, useListFilters } from "../useListFilters";
import { useData } from "../useData";
import { Wait } from "./common";
import { type conferencePage, ConferenceNav, conferenceView, conferencePath } from "./Conference";
import { scheduleIds } from "../../src/connectathon/schedule";
import { SessionSchedules, useProgram, SessionActions, type Program } from "./Schedule";
import { Setup } from "./Setup";

// A number of early track pages put the entire kickoff invitation in this
// field. Keep that detail on the page, with just the first line in the list.
function summary(value: string, limit: number) {
  const text = value
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\*\*/g, "")
    .trim();
  return text.length > limit ? text.slice(0, limit).trimEnd() + "…" : text;
}

type Body = (trackIds?: Set<string>) => React.ReactNode;
export function Track({
  page,
  children,
  enabled,
  info,
}: {
  page: Page;
  children: Body;
  enabled: boolean;
  info: ReturnType<typeof conferencePage>;
}) {
  const me = useWorkspace((s) => s.me);

  if (!enabled) return <>{children()}</>;
  if (info?.event)
    return (
      <Roster key={page.id + "-" + me} page={page} event={info.event}>
        {children}
      </Roster>
    );
  if (info)
    return (
      <Directory key={page.id} page={page}>
        {children}
      </Directory>
    );
  if (scheduleIds(page.raw).length) return <Capture page={page}>{children}</Capture>;
  return <>{children()}</>;
}
function Capture({ page, children }: { page: Page; children: Body }) {
  const program = useProgram(page.raw);
  return (
    <>
      <SessionSchedules page={page} program={program} />
      {children()}
    </>
  );
}

async function directory(id: string, signal: AbortSignal) {
  const [rows, templates] = await Promise.all([
    all(directorySearch(id).replace("_elements=", "_elements=section,"), signal),
    all(
      "Composition?_id=" + trackTemplateId(id) + "&status=final,amended&category:not=archived&_elements=id",
      signal,
    ),
  ]);
  const entries = rows
    .flatMap((c) => {
      const t = directoryEntry(c, id);
      if (!t) return [];
      const sections = compositionToPage(c).sections;
      const intro = sections.find((s) => s.code === "summary" || !s.title)?.markdown || "";
      const description =
        sections.find((s) => s.code === "description" || s.title === "Description")?.markdown || "";
      const brief = summary(
        (intro.length > 30 ? intro : description || intro).replace(/<!--[^]*?-->/g, "").replace(/\s+/g, " "),
        210,
      );
      const leads: string[] = (c.extension ?? [])
        .filter((e: any) => e.url === TRACK_LEAD)
        .map((e: any) => e.valueReference?.reference?.split("/")[1])
        .filter(Boolean);
      return [{ ...t, brief, authors: leads, search: t.search + " " + brief.toLowerCase() }];
    })
    .sort(
      (a, b) =>
        Number(a.cancelled) - Number(b.cancelled) ||
        Number(a.example) - Number(b.example) ||
        a.title.localeCompare(b.title),
    );
  return { entries, template: templates.length > 0 };
}

type Entry = Awaited<ReturnType<typeof directory>>["entries"][number];

function Tracks({ entries, program, page }: { entries: Entry[]; program: Program; page: Page }) {
  const { params, text: query, search } = useListFilters(page.id, "track");
  const missing = params.get("missingKickoff") === "1";
  const results = entries.filter(
    (t) =>
      (!missing || (!t.kickoff && !t.cancelled && !t.example)) &&
      query
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .every((word) => t.search.includes(word)),
  );
  const { data: systems } = useData(
    entries.length ? page.id + ":" + entries.map((t) => t.id).join(",") : "",
    async (signal) => {
      const totals = new Map<string, number>();
      for (let i = 0; i < entries.length; i += 30) {
        const batch = entries.slice(i, i + 30);
        const rows = await all<QuestionnaireResponse>(
          "QuestionnaireResponse?subject=" + batch.map((t) => "Composition/" + t.id).join(",") + "&_count=200",
          signal,
        );
        for (const t of batch) totals.set(t.id, submittedSystems(rows, t.id).length);
      }
      return totals;
    },
  );
  return (
    <section className="ct-directory" id="tracks">
      {(entries.length > 1 || query || missing) && (
        <div className="ct-find">
          <input
            type="search"
            className="input"
            aria-label="Find a track"
            placeholder="Find a track, lead or work group"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          {missing && (
            <button className="button small" onClick={() => replaceFilters({ missingKickoff: "" })}>
              Missing kickoff ×
            </button>
          )}
        </div>
      )}
      {results.map((t) => {
        const sessions = program.sessions?.filter((s) => s.tracks.some((x) => x.page === t.id)).length;
        const n = systems?.get(t.id);
        return (
          <Link key={t.id} className="ct-line" to={pageUrl(t)}>
            <div className="ct-line-top">
              <strong>
                {t.cancelled ? "Cancelled · " : t.example ? "Example · " : ""}
                {t.title}
              </strong>
              <ChevronRight />
            </div>
            {t.brief && <p>{t.brief}</p>}
            <div className="ct-facts">
              {t.leads && (
                <span>
                  {t.authors.slice(0, 2).map((id, i) => (
                    <Avatar key={id + i} id={id} size={21} />
                  ))}
                  {summary(t.leads, 85)}
                </span>
              )}
              {t.group && <span>{summary(t.group, 65)}</span>}
              {!!n && (
                <span>
                  <Users />
                  {n} {n === 1 ? "system" : "systems"}
                </span>
              )}
              {!!sessions && (
                <span>
                  <CalendarDays />
                  {sessions} {sessions === 1 ? "session" : "sessions"}
                </span>
              )}
              {!t.cancelled && t.kickoff && <span>Kickoff · {summary(t.kickoff, 52) || "See track page"}</span>}
            </div>
          </Link>
        );
      })}
      {!results.length && (
        <p className="muted">
          {entries.length
            ? "No tracks match. Try another name or clear the filter."
            : "Publish the first track to start planning sessions."}
        </p>
      )}
    </section>
  );
}

function Directory({ page, children }: { page: Page; children: Body }) {
  const space = useWorkspace((s) => s.spaces.find((x) => x.id === page.space));
  const { params } = useListFilters(page.id);
  const program = useProgram(page.raw);
  const { data, error } = useData(page.id, (signal) => directory(page.id, signal));
  const active = data?.entries.filter((t) => !t.cancelled && !t.example);
  const view = conferenceView(params, false);
  const newTrack = space && data?.template && (
    <Link
      className="button primary small"
      to={
        "/pages/new?" +
        new URLSearchParams({ space: space.key, parent: page.id, template: trackTemplateId(page.id) })
      }
    >
      <Plus />
      Propose a track
    </Link>
  );
  const manager = program.data?.some((d) => d.actions.manage);
  const missing = active?.filter((t) => !t.kickoff).length;
  const first = active?.[0];
  const session = program.sessions?.[0];
  return (
    <div className="ct-hub ct-event">
      <ConferenceNav
        view={view}
        count={active?.length}
        sessions={program.count}
        actions={
          page.parent || manager ? (
            <details className="ct-tools" key={view} open={params.has("setupConnectathon") || undefined}>
              <summary title={manager ? "Manage event" : "Event tools"}>
                <Settings2 />
                {manager ? "Manage event" : "Event tools"}
                <ChevronDown />
              </summary>
              <div>
                {manager && (
                  <>
                    <SessionActions program={program} page={page} manage />
                    <Link replace to={conferencePath("tracks", { missingKickoff: "1", track: "" })}>
                      Missing kickoff{missing != null ? " · " + missing : ""}
                    </Link>
                  </>
                )}
                {page.parent && <Setup page={page} parent={page.parent} params={params} />}
              </div>
            </details>
          ) : undefined
        }
      />
      {view === "tracks" ? (
        <>
          <div className="ct-heading">
            <h2>Track directory</h2>
            {newTrack}
          </div>
          {data ? <Tracks entries={data.entries} program={program} page={page} /> : <Wait error={error} />}
        </>
      ) : view === "schedule" && program.ids.length ? (
        <SessionSchedules page={page} program={program} />
      ) : (
        <>
          <div className="ct-explore">
            <Link replace to={conferencePath("tracks", { track: "", missingKickoff: "" })}>
              <span>
                <Layers3 />
              </span>
              <div>
                <strong>Explore tracks</strong>
                <small>
                  {first && active?.length === 1 ? first.title : "Find a topic and sign up a test system"}
                </small>
              </div>
              <ArrowRight />
            </Link>
            {!!program.ids.length && (
              <Link replace to={conferencePath("schedule")}>
                <span>
                  <CalendarDays />
                </span>
                <div>
                  <strong>View schedule</strong>
                  <small>
                    {session && program.count === 1 ? session.title : "Browse sessions by day or track"}
                  </small>
                </div>
                <ArrowRight />
              </Link>
            )}
          </div>
          <div className="ct-contribute">
            {newTrack}
            {!!active?.length && <SessionActions program={program} page={page} />}
          </div>
          {children(new Set(data?.entries.map((t) => t.id)))}
        </>
      )}
    </div>
  );
}

function Kickoff({ page, close }: { page: Page; close: () => void }) {
  const [initial] = useState(page);
  const prior = kickoffOf(initial);
  const [day, setDay] = useState(prior.day),
    [time, setTime] = useState(prior.time),
    [link, setLink] = useState(prior.link);
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !(await identify())) return;
    wait(true);
    fail("");
    try {
      const [latest, draft] = await Promise.all([getPage(initial.id), getDraft(initial.id)]);
      const base = draft || latest;
      const before = kickoffOf(base);
      if (latest.versionId !== initial.versionId || before.when !== prior.when || before.link !== prior.link)
        throw Error("The page or kickoff has changed. Check the shared draft before editing.");
      const content = withKickoff(base, day, time, link.trim());
      await saveDraft(latest, content, draft);
      useWorkspace.getState().refresh();
      go("/pages/" + initial.id + "/edit");
      notify("Kickoff saved to the shared draft. Review all changes before publishing.");
    } catch (e) {
      fail((e as Error).message);
      wait(false);
    }
  }
  return (
    <form onSubmit={submit} className="ct-kick">
      <h2>Edit kickoff</h2>
      <p>Current date and time · {prior.when || "Not listed"}</p>
      <div className="ct-bar">
        <label>
          Date
          <input required className="input" type="date" value={day} onChange={(e) => setDay(e.target.value)} />
        </label>
        <label>
          Time and zone
          <input
            className="input"
            placeholder="10:30 AM ET"
            value={time}
            onChange={(e) => setTime(e.target.value)}
          />
        </label>
      </div>
      <label>
        Join link
        <input
          type="url"
          className="input"
          placeholder="https://"
          value={link}
          onChange={(e) => setLink(e.target.value)}
        />
      </label>
      <small>
        This updates the track’s shared page draft. Publishing the page also updates the event directory.
      </small>
      {error && (
        <p role="alert">
          {error} <Link to={pageUrl(page) + "/edit"}>Open draft</Link>
        </p>
      )}
      <div className="ct-bar">
        <button disabled={busy} className="button primary">
          Save to draft and review
        </button>
        <button type="button" disabled={busy} className="button" onClick={close}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Roster({ page, event, children }: { page: Page; event: string; children: Body }) {
  const parent = useData(event, (signal) =>
    read("Composition/" + event + "?_elements=title,extension", signal),
  );
  const program = useProgram(parent.data || {}, page.id);
  const me = useWorkspace((s) => s.me),
    users = useWorkspace((s) => s.users);
  const { params, text: role, search: setRole } = useListFilters(page.id, "trackRole");
  const view = conferenceView(params, true);
  const open = view === "participants";
  const [kick, correct] = useState(Boolean(me && new URLSearchParams(location.search).has("kickoff")));
  const [edit, setEdit] = useState<QuestionnaireResponse | "new" | undefined>(
    me && new URLSearchParams(location.search).has("join") ? "new" : undefined,
  );
  const subject = "Composition/" + page.id;
  const cancelled = trackCancelled(page.raw);
  const { data, error } = useData(page.id, async (signal) => {
    const [q] = await all<Questionnaire>("Questionnaire?_id=" + participationId(page.id), signal);
    const rows = q
      ? await all<QuestionnaireResponse>("QuestionnaireResponse?subject=" + subject + "&_count=200", signal)
      : [];
    const responses = submittedSystems(rows, page.id);
    const people = responses.map(participantFromResponse);
    return { q: q && { ...q, item: q.item?.filter((i) => i.linkId !== PP.example) }, people, responses };
  });
  const people = data?.people || [];
  const mine = people.filter((p) => p.author === me);
  const count = participantCount(people);
  const roles = [...new Set(people.flatMap((p) => p.roles.map((r) => r.label)))].sort();
  const filtered = people.filter((p) => !role || p.roles.some((r) => r.label === role));
  const name = (id?: string) => (id ? users.get(id)?.name || id : "Participant");
  const entries = groupPeople(filtered, name)
    .flatMap((r) => (r.kind === "org" ? r.people : [r.person]))
    .sort((a, b) => Number(b.author === me) - Number(a.author === me));
  const existing = edit === "new" ? undefined : edit;
  const signup = async () => {
    if (!me) {
      if (await identify()) go(pageUrl(page) + "?join");
      return;
    }
    correct(false);
    replaceFilters({ ct: "participants", join: "" });
    setEdit("new");
  };
  async function save(qr: QuestionnaireResponse) {
    if (!me || (existing && existing.author?.reference !== "Practitioner/" + me))
      throw Error("Use the account that signed up.");
    const body = {
      ...qr,
      ...(existing ? { status: "amended", questionnaire: existing.questionnaire } : {}),
      subject: { reference: subject },
      author: { reference: "Practitioner/" + me },
    };
    await write(
      existing ? "PUT" : "POST",
      "QuestionnaireResponse" + (existing ? "/" + existing.id : ""),
      body,
      existing ? { "If-Match": 'W/"' + existing.meta.versionId + '"' } : {},
    );
    setEdit(undefined);
    if (useWorkspace.getState().path === "/pages/" + page.id) setRole("", { ct: "participants", join: "" });
    useWorkspace.getState().refresh();
    notify("Sign-up saved");
  }
  async function withdraw(qr: QuestionnaireResponse) {
    if (
      qr.author?.reference !== "Practitioner/" + me ||
      !confirm("Withdraw " + participantFromResponse(qr).system + " from this track?")
    )
      return;
    try {
      await write("DELETE", "QuestionnaireResponse/" + qr.id, undefined, {
        "If-Match": 'W/"' + qr.meta.versionId + '"',
      });
      if (useWorkspace.getState().path === "/pages/" + page.id) setRole("");
      useWorkspace.getState().refresh();
      notify("Sign-up withdrawn");
    } catch (e) {
      notify((e as Error).message, "error");
    }
  }
  const kickoff = kickoffOf(page);
  const stamp = parseWhen(kickoff.when)?.dateTime;
  const shortcuts = page.sections
    .map((s) => s.title)
    .filter(
      (x): x is string =>
        !!x &&
        /^(roles|scenarios|prerequisites|test scripts|track report|testing tools|kickoff call)$/i.test(x),
    );
  const leads = propsOf(page.raw).find((p) => p.key === "leads")?.text;
  return (
    <div className="ct-hub">
      {!edit && !kick && (
        <ConferenceNav
          view={view}
          track
          count={data ? count : undefined}
          sessions={!parent.data ? undefined : program.count}
        />
      )}
      {cancelled && <strong>Track cancelled</strong>}
      {view === "schedule" && !edit && !kick ? (
        !parent.data ? (
          <Wait error={parent.error} />
        ) : (
          <SessionSchedules page={page} program={program} />
        )
      ) : (
        <>
          <section className="ct-panel">
            {!edit && !kick && (
              <div className="ct-actions">
                <Link to={"/pages/" + event + "?ct=tracks"}>← {parent.data?.title || "Event tracks"}</Link>
                {data?.q && !cancelled && (
                  <button className="button primary small" onClick={signup}>
                    {mine.length ? "Add another system" : "Sign up"}
                  </button>
                )}
                {!open && <SessionActions page={page} program={program} />}
              </div>
            )}
            {!open && !edit && !kick && (
              <>
                {leads && <small>Track leads · {leads}</small>}
                {data?.q && !cancelled && (
                  <div className="ct-bar ct-time">
                    <CalendarDays size={16} /> Kickoff · {kickoff.when || "Date not listed"}
                    {stamp && (
                      <small>
                        {new Date(stamp).toLocaleString(undefined, {
                          month: "short",
                          day: "numeric",
                          hour: "numeric",
                          minute: "2-digit",
                          timeZoneName: "short",
                        })}{" "}
                        your time
                      </small>
                    )}
                    {safeMeetingLink(kickoff.link) && (
                      <a href={kickoff.link} target="_blank" rel="noreferrer">
                        Join call <ArrowUpRight size={14} />
                      </a>
                    )}
                    {!edit && !kick && data?.q && !cancelled && (
                      <button
                        className="button small quiet"
                        onClick={async () => {
                          if (me) correct(true);
                          else if (await identify()) go(pageUrl(page) + "?kickoff");
                        }}
                      >
                        {kickoff.when ? "Edit kickoff" : "Add kickoff"}
                      </button>
                    )}
                  </div>
                )}
                {!kick && !edit && shortcuts.length > 0 && (
                  <nav aria-label="Track sections" className="ct-bar ct-links">
                    {shortcuts.map((label, i) => (
                      <a key={i} href={"#" + fragment(label)}>
                        {label}
                      </a>
                    ))}
                  </nav>
                )}
              </>
            )}
            {cancelled ? null : kick ? (
              <Kickoff
                page={page}
                close={() => {
                  correct(false);
                  replaceFilters({ kickoff: "" });
                }}
              />
            ) : !data ? (
              error || edit || open ? (
                <Wait error={error} />
              ) : null
            ) : !data.q ? null : edit && me ? (
              edit === "new" || existing?.author?.reference === "Practitioner/" + me ? (
                <div className="ct-form">
                  <h2>
                    {existing ? "Edit sign-up" : mine.length ? "Add another system" : "Register a system"}
                  </h2>
                  <p>
                    Signing up as {name(me)}. Each system gets its own track sign-up. Event registration is
                    separate.
                  </p>
                  <small>People with access to this space can see these details. Leave out credentials.</small>
                  <Form
                    key={me + "-" + (existing?.id || "new")}
                    questionnaire={data.q}
                    response={existing}
                    onCancel={() => {
                      setEdit(undefined);
                      replaceFilters({ join: "" });
                    }}
                    onSubmit={save}
                    submitLabel="Save sign-up"
                  />
                </div>
              ) : (
                <button className="button" onClick={() => setEdit(undefined)}>
                  Return to participants
                </button>
              )
            ) : open ? (
              <>
                <div className="ct-bar ct-members">
                  <strong>
                    {count} {count === 1 ? "participant" : "participants"} · {people.length}{" "}
                    {people.length === 1 ? "system" : "systems"}
                  </strong>
                  {(roles.length > 0 || role) && (
                    <select
                      className="input"
                      aria-label="Filter by role"
                      value={role}
                      onChange={(e) => setRole(e.target.value)}
                    >
                      <option value="">All roles</option>
                      {role && !roles.includes(role) && <option value={role}>Role unavailable</option>}
                      {roles.map((r) => (
                        <option key={r}>{r}</option>
                      ))}
                    </select>
                  )}
                </div>
                {!entries.length && <p>{role ? "No matching systems." : "No systems signed up yet."}</p>}
                {entries.map((person) => (
                  <div key={person.key} className="ct-person">
                    <div className="ct-bar">
                      {person.author && <Avatar id={person.author} size={22} />}
                      <strong>{name(person.author)}</strong>
                      {person.author === me && <small>You</small>}
                    </div>
                    {person.systems.map((p) => {
                      const qr = data.responses.find((x) => x.id === p.id)!;
                      const answers = answersByLinkId(qr);
                      const scenarios = answers.get(PP.scenarios)?.map(answerText).join(", ");
                      return (
                        <div key={p.id} className="ct-line">
                          <div>
                            <strong>
                              {p.system} {p.version}
                            </strong>{" "}
                            · {p.org}
                            <small>{p.roles.map((r) => r.label).join(", ") || "Roles not listed"}</small>
                            {scenarios && <small>Scenarios · {scenarios}</small>}
                          </div>
                          {me && p.author === me && (
                            <div className="ct-bar">
                              <button className="button small" onClick={() => setEdit(qr)}>
                                Edit sign-up
                              </button>
                              <button className="button small quiet" onClick={() => withdraw(qr)}>
                                Withdraw
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ))}
              </>
            ) : null}
          </section>
          {!open && !edit && !kick && children()}
        </>
      )}
    </div>
  );
}
