import { useState } from "react";
import { ArrowLeft, Users } from "lucide-react";
import { all, read, write } from "../api";
import { Link, go, identify, notify, useWorkspace } from "../workspace";
import { Form } from "../issues/Form";
import type { Page } from "../../src/wiki/model";
import type { QuestionnaireResponse, Questionnaire } from "../../src/forms/model";
import { eventPageOf, participantFromResponse, participantCount } from "../../src/connectathon/model";
import { participationUrl, participationId, PP } from "../../src/connectathon/questionnaires";
import {useData} from "../useData";
import { Wait } from "./common";
export function Track({ page }: { page: Page }) {
  const event = eventPageOf(page.raw);
  return event?.startsWith("Composition/") ? <Roster key={page.id} page={page} event={event.slice(12)} /> : null;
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
      read<Questionnaire>("Questionnaire/" + participationId(page.id), signal),
      all<QuestionnaireResponse>("QuestionnaireResponse?subject=" + subject + "&_count=200", signal),
    ]);
    const responses = rows.filter(
      (x) =>
        x.questionnaire?.split("|")[0] === participationUrl(page.id) &&
        !["entered-in-error", "stopped"].includes(x.status)
    );
    const published = { ...q, item: q.item?.filter((item) => item.linkId !== PP.example) };
    const people = responses.map(participantFromResponse).filter((p) => !p.example);
    return { q: published, responses, people };
  });
  const people = data?.people || [];
  const count = participantCount(people);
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

        <button className="button small" onClick={() => toggle(!open)} aria-expanded={open}>
          <Users size={15} />
          Participants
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
              <h2>
                {count} {count === 1 ? "participant" : "participants"} · {people.length}{" "}
                {people.length === 1 ? "system" : "systems"}
              </h2>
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
                      {users.get(p.author || "")?.name} {p.org}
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
