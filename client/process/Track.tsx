import {pageUrl} from "../../src/wiki/urls";
import { useState } from "react";
import { ArrowLeft, Users, CalendarDays, ArrowUpRight, Plus } from "lucide-react";
import { all, read, write } from "../api";
import { Link, go, identify, notify, useWorkspace } from "../workspace";
import { Form } from "../issues/Form";
import { fragment } from "../wiki/prose";
import { Avatar } from "../Avatar";
import { type Page } from "../../src/wiki/model";
import { getDraft, saveDraft } from "../../src/wiki/draft";
import { getPage } from "../../src/wiki/api";
import { propsOf, parseWhen } from "../../src/blocks/properties";
import { type QuestionnaireResponse, type Questionnaire, answersByLinkId, answerText } from "../../src/forms/model";
import { eventPageOf, participantFromResponse, participantCount, groupPeople } from "../../src/connectathon/model";
import { participationId, PP } from "../../src/connectathon/questionnaires";
import { trackTemplateId } from "../../src/connectathon/pages";
import {
  directoryEntry,
  kickoffOf,
  safeMeetingLink,
  submittedSystems,
  withKickoff,
} from "../../src/connectathon/directory";
import { useData } from "../useData";
import { Wait } from "./common";

export function Track({ page }: { page: Page }) {
  const me = useWorkspace((s) => s.me);
  const event = eventPageOf(page.raw);
  if (event?.startsWith("Composition/")) return <Roster key={page.id + "-" + me} page={page} event={event.slice(12)} />;
  if (propsOf(page.raw).some((p) => p.key === "connectathon-number") && page.sections.some((s) => s.title === "Tracks"))
    return <Directory key={page.id} page={page} />;
  return null;
}

function Directory({ page }: { page: Page }) {
  const space = useWorkspace((s) => s.spaces.find((item) => item.id === page.space));
  const [query, setQuery] = useState("");
  const [missing, filter] = useState(false);
  const { data, error } = useData(page.id, async (signal) => {
    const template = "Composition/" + trackTemplateId(page.id) + "/_history/";
    const rows = await all(
      "Composition?category:not=archived&from-template:below=" + encodeURIComponent(template) + "&_elements=title,status,extension&_count=100",
      signal,
    );
    return rows
      .map((c) => directoryEntry(c, page.id))
      .filter((x) => !!x)
      .sort((a, b) => Number(a.example) - Number(b.example) || a.title.localeCompare(b.title));
  });
  const tracks = data?.filter((t) => !t.example) || [];
  const imported = tracks.filter((t) => t.imported).length;
  const results =
    data?.filter(
      (t) =>
        (!missing || !t.kickoff) &&
        query
          .trim()
          .toLowerCase()
          .split(/\s+/)
          .every((word) => t.search.includes(word)),
    ) || [];
  return (
    <section className="ct-panel">
      <div className="ct-bar">
        <strong>{data ? tracks.length + " tracks" : "Track directory"}</strong>
        <input
          type="search"
          className="input"
          aria-label="Find a track"
          value={query}
          placeholder="Find a track, lead or work group"
          onChange={(e) => setQuery(e.target.value)}
        />
        <button className="button small" aria-pressed={missing} onClick={() => filter(!missing)}>
          Missing kickoff {tracks.filter((t) => !t.kickoff).length}
        </button>
        {space && (
          <Link className="button small" to={"/pages/new?space=" + encodeURIComponent(space.key) + "&parent=" + page.id + "&template=" + trackTemplateId(page.id)}>
            <Plus size={14} /> New track page
          </Link>
        )}
      </div>
      {!data ? (
        <Wait error={error} />
      ) : (
        <details className="ct-directory" key={String(Boolean(query) || missing)} open={Boolean(query) || missing}>
          <summary>
            {query || missing ? results.length + " matches" : "Browse all tracks"}{" "}
            {!query && !missing && imported > 0 && " · " + imported + " imported"}
          </summary>
          {results.map((t) => (
            <Link className="ct-line" key={t.id} to={pageUrl(t)}>
              <span>
                <strong>
                  {t.example && "Example · "}
                  {t.title}
                </strong>
                <small>{[t.group, t.leads].filter(Boolean).join(" · ")}</small>
              </span>
              <span>{t.kickoff || "Date not listed"}</span>
            </Link>
          ))}
          {!results.length && <p>Try a different name or clear the kickoff filter.</p>}
        </details>
      )}
      <small>Event registration is separate from signing up a test system on a track.</small>
    </section>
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
          <input className="input" placeholder="10:30 AM ET" value={time} onChange={(e) => setTime(e.target.value)} />
        </label>
      </div>
      <label>
        Join link
        <input type="url" className="input" placeholder="https://" value={link} onChange={(e) => setLink(e.target.value)} />
      </label>
      <small>This updates the track’s shared page draft. Publishing the page also updates the event directory.</small>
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

function Roster({ page, event }: { page: Page; event: string }) {
  const me = useWorkspace((s) => s.me),
    users = useWorkspace((s) => s.users);
  const [open, toggle] = useState(false),
    [role, setRole] = useState(""),
    [kick, correct] = useState(Boolean(me && new URLSearchParams(location.search).has("kickoff")));
  const [edit, setEdit] = useState<QuestionnaireResponse | "new" | undefined>(
    me && new URLSearchParams(location.search).has("join") ? "new" : undefined,
  );
  const subject = "Composition/" + page.id;
  const eventData = useData(event, (signal) => read("Composition/" + event + "?_elements=title", signal));
  const { data, error } = useData(page.id, async (signal) => {
    const [q, rows] = await Promise.all([
      read<Questionnaire>("Questionnaire/" + participationId(page.id), signal),
      all<QuestionnaireResponse>("QuestionnaireResponse?subject=" + subject + "&_count=200", signal),
    ]);
    const responses = submittedSystems(rows, page.id);
    const people = responses.map(participantFromResponse);
    return { q: { ...q, item: q.item?.filter((i) => i.linkId !== PP.example) }, people, responses };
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
    toggle(true);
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
    toggle(true);
    setRole("");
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
      await write("DELETE", "QuestionnaireResponse/" + qr.id, undefined, { "If-Match": 'W/"' + qr.meta.versionId + '"' });
      setRole("");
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
        !!x && /^(roles|scenarios|prerequisites|test scripts|track report|testing tools|kickoff call)$/i.test(x),
    );
  const leads = propsOf(page.raw).find((p) => p.key === "leads")?.text;
  return (
    <section className="ct-panel">
      <div className="ct-bar">
        <Link to={"/pages/" + event}>
          <ArrowLeft size={15} />
          {eventData.data?.title || "Event"}
        </Link>
        {!edit && !kick && (
          <>
            <button className="button small" onClick={() => toggle(!open)} aria-expanded={open}>
              <Users size={15} /> Participants{data ? " · " + count : ""}
            </button>
            <button className="button primary small" onClick={signup}>
              {mine.length ? (
                <>
                  <Plus size={15} /> Add another system
                </>
              ) : (
                "Sign up"
              )}
            </button>
          </>
        )}
      </div>
      {leads && <small>Track leads · {leads}</small>}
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
        {!edit && !kick && (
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
      {!kick && !edit && shortcuts.length > 0 && (
        <nav aria-label="Track sections" className="ct-bar ct-links">
          {shortcuts.map((label, i) => (
            <a key={i} href={"#" + fragment(label)}>
              {label}
            </a>
          ))}
        </nav>
      )}
      {kick ? (
        <Kickoff page={page} close={() => correct(false)} />
      ) : !data ? (
        error || edit || open ? (
          <Wait error={error} />
        ) : null
      ) : edit && me ? (
        edit === "new" || existing?.author?.reference === "Practitioner/" + me ? (
          <div className="ct-form">
            <h2>{existing ? "Edit sign-up" : mine.length ? "Add another system" : "Register a system"}</h2>
            <p>
              Signing up as {name(me)}. Each system gets its own track sign-up.{" "}
              <Link to={"/pages/" + event + "#registration"} target="_blank" rel="noopener">
                Event registration
              </Link>{" "}
              is separate.
            </p>
            <small>People with access to this space can see these details. Leave out credentials.</small>
            <Form
              key={me + "-" + (existing?.id || "new")}
              questionnaire={data.q}
              response={existing}
              onCancel={() => setEdit(undefined)}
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
            {roles.length > 0 && (
              <select className="input" aria-label="Filter by role" value={role} onChange={(e) => setRole(e.target.value)}>
                <option value="">All roles</option>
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
      ) : (
        !!mine.length && (
          <button className="button small" onClick={() => toggle(true)}>
            Your systems · {mine.map((p) => p.system).join(", ")}
          </button>
        )
      )}
    </section>
  );
}
