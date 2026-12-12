import { useState } from "react";
import { ArrowLeft, Plus, Users } from "lucide-react";
import { all, read, write } from "../api";
import { Link, go, identify, notify, useWorkspace } from "../workspace";
import { Form } from "../issues/Form";
import { EVENT } from "../../src/review/track";
import { REVIEW, reviewSearch, pageIdOf, stages } from "../../src/review/model";
import { taskToIssue } from "../../src/model";
import type { Page } from "../../src/wiki/model";
import type { QuestionnaireResponse } from "../../src/forms/model";
import { eventPageOf, participantFromResponse, participantCount } from "../../src/connectathon/model";
import { participationUrl, participationId } from "../../src/connectathon/questionnaires";
import { Field, useData, Wait } from "./common";
export function Track({ page }: { page: Page }) {
  const enabled = useWorkspace((s) => s.trackers.some((t) => t.id === REVIEW));
  if (page.id === EVENT && enabled) return <Event />;
  const event = eventPageOf(page.raw);
  return event?.startsWith("Composition/") ? <Roster key={page.id} page={page} event={event.slice(12)} /> : null;
}
function Event() {
  const me = useWorkspace((s) => s.me);
  const [show, toggle] = useState(!!me && new URLSearchParams(location.search).has("propose")),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const { data } = useData("event", async (signal) =>
    (await all(reviewSearch + "&_elements=identifier,code,businessStatus,focus,lastModified,description", signal))
      .map(taskToIssue)
      .filter((i) => i.type === "track" || i.type === "report")
      .sort((a, b) => b.updated.localeCompare(a.updated))
      .filter((r, i, list) => list.findIndex((x) => x.type === r.type && pageIdOf(x) === pageIdOf(r)) === i)
  );
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fields = Object.fromEntries(new FormData(e.currentTarget));
    wait(true);
    fail("");
    try {
      const result = await write("POST", "Task/$review", { action: "track", ...fields });
      const id = result.entry[0].resource?.id || result.entry[0].response.location.split("/")[1];
      useWorkspace.getState().refresh();
      go("/pages/" + id);
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  return (
    <section className="pc-panel">
      <div className="pc-strip">
        <button
          className="button primary small"
          onClick={async () => {
            if (me) toggle(!show);
            else if (await identify()) go("/pages/" + EVENT + "?propose");
          }}
        >
          <Plus size={15} />
          Propose a track
        </button>
        <Link to="/reviews">Review queue</Link>
        <span className="muted">Local exercise</span>
      </div>
      {show && (
        <form className="pc-compose" onSubmit={submit}>
          <h2>Create a track page</h2>
          <p>
            You’ll lead the track. After creating its page and sign-up form, send the proposal to event staff for
            review.
          </p>
          <Field title="Track name" name="title" short max={200} />
          <Field title="Sponsoring work group" name="sponsor" short max={200} />
          <Field title="Specification" name="spec" short max={200} />
          <Field title="Kickoff date, time and zone" name="kickoff" short max={200} />
          <Field title="Scenario" name="scenario" short max={200} />
          <Field title="What should participants test?" name="goal" />
          <Field title="System roles" name="roles" hint="One role per line" max={1000} />
          {error && <p role="alert">{error}</p>}
          <button className="button primary" disabled={busy}>
            Create track
          </button>{" "}
          <button type="button" className="button quiet" onClick={() => toggle(false)}>
            Cancel
          </button>
        </form>
      )}
      {!!data?.length && (
        <details>
          <summary>Track proposals and reports · {data.length}</summary>
          {data.map((r) => (
            <div className="pc-entry" key={r.id}>
              <Link to={"/pages/" + pageIdOf(r)}>{r.summary}</Link>
              <Link to={"/reviews?key=" + r.key}>{stages[r.status]}</Link>
            </div>
          ))}
        </details>
      )}
    </section>
  );
}
function Roster({ page, event }: { page: Page; event: string }) {
  const me = useWorkspace((s) => s.me),
    users = useWorkspace((s) => s.users);
  const [open, toggle] = useState(false),
    [edit, setEdit] = useState<string>(me && new URLSearchParams(location.search).has("join") ? "new" : ""),
    [role, setRole] = useState("");
  const subject = "Composition/" + page.id;
  const { data, error } = useData(open || edit ? page.id + "-" + page.versionId : "", async (signal) => {
    const [q, rows] = await Promise.all([
      read("Questionnaire/" + participationId(page.id), signal),
      all<QuestionnaireResponse>("QuestionnaireResponse?subject=" + subject + "&_count=200", signal),
    ]);
    const responses = rows.filter(
      (x) =>
        x.questionnaire?.split("|")[0] === participationUrl(page.id) &&
        !["entered-in-error", "stopped"].includes(x.status)
    );
    return { q, responses, people: responses.map(participantFromResponse) };
  });
  const people = data?.people || [];
  const roles = Array.from(new Set(people.flatMap((p) => p.roles.map((r) => r.label))));
  const existing = data?.responses.find((r) => r.id === edit);
  async function save(qr: QuestionnaireResponse) {
    if (!me || (existing && existing.author?.reference !== "Practitioner/" + me))
      throw Error("Use the account that signed up.");
    const body = {
      ...qr,
      ...(existing ? { status: "amended" } : {}),
      subject: { reference: subject },
      author: { reference: "Practitioner/" + me },
    };
    await write(
      existing ? "PUT" : "POST",
      "QuestionnaireResponse" + (existing ? "/" + existing.id : ""),
      body,
      existing ? { "If-Match": 'W/"' + existing.meta.versionId + '"' } : {}
    );
    setEdit("");
    toggle(true);
    useWorkspace.getState().refresh();
    notify("Sign-up saved");
  }
  async function withdraw(id: string) {
    if (!confirm("Withdraw this system from the track?")) return;
    try {
      const qr = data?.responses.find((r) => r.id === id);
      await write("DELETE", "QuestionnaireResponse/" + id, undefined, {
        "If-Match": 'W/"' + qr?.meta.versionId + '"',
      });
      setEdit("");
      useWorkspace.getState().refresh();
      notify("Sign-up withdrawn");
    } catch (e: any) {
      notify(e.message, "error");
    }
  }
  return (
    <section className="pc-panel">
      <div className="pc-strip">
        <Link to={"/pages/" + event}>
          <ArrowLeft size={14} /> Event
        </Link>
        {page.id === "smart-imaging-2027-01-track" && <Link to="/t/SIA">Track issues</Link>}
        <button className="button small" onClick={() => toggle(!open)} aria-expanded={open}>
          <Users size={15} />
          Participants {data && participantCount(people)}
        </button>
        <button
          className="button primary small"
          onClick={async () => {
            if (me) setEdit("new");
            else if (await identify()) go("/pages/" + page.id + "?join");
          }}
        >
          Sign up
        </button>
      </div>
      {(open || edit) &&
        (!data ? (
          <Wait error={error} />
        ) : edit && me ? (
          edit === "new" || existing?.author?.reference === "Practitioner/" + me ? (
            <div className="pc-box">
              <h2>{existing ? "Edit sign-up" : "Register a system"}</h2>
              <p>Everyone in this space can see your response. Leave out credentials.</p>
              <Form
                key={edit + me}
                questionnaire={data.q}
                response={existing}
                onCancel={() => setEdit("")}
                onSubmit={save}
                submitLabel="Save sign-up"
              />
            </div>
          ) : (
            <button className="button" onClick={() => setEdit("")}>
              Return to participants
            </button>
          )
        ) : (
          <>
            <div className="pc-top">
              <h2>Systems · {people.length}</h2>
              {!!roles.length && (
                <select className="input" value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
                  <option value="">All roles</option>
                  {roles.map((r) => (
                    <option key={r}>{r}</option>
                  ))}
                </select>
              )}
            </div>
            {people
              .filter((p) => !role || p.roles.some((r) => r.label === role))
              .map((p) => (
                <div key={p.id} className="pc-entry">
                  <div>
                    <strong>
                      {p.system} {p.version}
                    </strong>{" "}
                    · {p.roles.map((r) => r.label).join(", ")}
                    <small>
                      {users.get(p.author || "")?.name} {p.org} {p.example && " · Example"}
                    </small>
                  </div>
                  {p.author === me && (
                    <div>
                      <button className="button small" onClick={() => setEdit(p.id)}>
                        Edit
                      </button>{" "}
                      <button className="button small quiet" onClick={() => withdraw(p.id)}>
                        Withdraw
                      </button>
                    </div>
                  )}
                </div>
              ))}
          </>
        ))}
    </section>
  );
}
