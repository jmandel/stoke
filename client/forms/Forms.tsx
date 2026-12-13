import {Week} from "./Week";
import {protectedBallot} from "../../src/ballot/model";
import { launch, match } from "./context";
import { useState, useMemo, memo } from "react";
import { ArrowLeft, ClipboardList, Copy, Download, Plus, Settings2 } from "lucide-react";
import { Link, go, identify, notify, useWorkspace } from "../workspace";
import { all, read, write } from "../api";
import { AgentButton } from "../Agent";
import { formTarget, responseTarget } from "../../src/agent/targets";
import { Form } from "../issues/Form";
import {useData} from "../useData";
import { Wait, date } from "../process/common";
import type { Questionnaire, QuestionnaireResponse, QRItem } from "../../src/forms/model";
import {
  answerText,
  authorOf,
  canonicalOf,
  EXT_FORM,
  formTitle,
  isPublic,
  ownerOf,
  spaceOf,
  versionNumber,
  issueOf,
  requestOf,
  setExtension,
} from "../../src/forms/model";
import { columnsFor, rowsFor, summarize, cellText, columnTitle, toCsv } from "../../src/forms/summary";
import { requestedForm, isFillForm } from "../../src/forms/requests";
import { readMapping } from "../../src/forms/extract";
import { taskToIssue, EXT, NS } from "../../src/model";
import { Builder } from "./Builder";
import { formRoleOf } from "../../src/connectathon/questionnaires";

const versions = async (url: string, signal: AbortSignal) =>
  (await all<Questionnaire>("Questionnaire?url=" + encodeURIComponent(url), signal)).sort(
    (a, b) => versionNumber(b) - versionNumber(a)
  );
const path = (q: Questionnaire) => "/forms/" + q.id;
const response = (x: QuestionnaireResponse) => "/responses/" + x.id;
const valid = (id: string) => /^[a-zA-Z0-9.-]{1,64}$/.test(id) && id !== "." && id !== "..";
const workflow = (q: Questionnaire) => q.extension?.some((e) => e.url === EXT_FORM.workflow);
export default function Forms() {
  const href = useWorkspace((s) => s.href.replace(/^(\/forms\/[^/?]+)\/responses$/, "$1"));
  const me = useWorkspace((s) => s.me);
  return (
    <article className="fm">
      <Route key={me + "|" + href} />
    </article>
  );
}
function Route() {
  const route = useWorkspace((s) => s.path),
    href = useWorkspace((s) => s.href),
    me = useWorkspace((s) => s.me);
  const [, kind, id, mode] = route.split("/");
  const params = new URL(href, location.origin).searchParams;
  const request = params.get("request");
  const { data, error } = useData(id && id !== "new" ? kind + "/" + id + "?" + params : "", async (signal) => {
    if (!valid(id) || (request && !valid(request))) throw Error("Invalid identifier");
    const qr =
      kind === "responses" ? await read<QuestionnaireResponse>("QuestionnaireResponse/" + id, signal) : undefined;
    let q: Questionnaire | undefined,
      list: Questionnaire[] = [];
    if (qr) {
      if (qr.questionnaire) list = await versions(qr.questionnaire.split("|")[0], signal);
      q = list.find((x) => canonicalOf(x) === qr.questionnaire);
    } else {
      q = await read<Questionnaire>("Questionnaire/" + id, signal);
      list = q.url ? await versions(q.url, signal) : [q];
    }
    if (request) {
      const t = await read("Task/" + request, signal);
      if (
        !q ||
        !isFillForm(t) ||
        requestedForm(t) !== canonicalOf(q) ||
        ["completed", "cancelled"].includes(t.status)
      )
        throw Error("This request is closed or refers to another form.");
      if (me && t.owner?.reference !== "Practitioner/" + me)
        throw Error("Choose the person assigned to this request.");
    }
    return { q, list, qr };
  });
  if (!id) return <Directory />;
  if (id === "new" && kind === "forms") return me ? <Builder space={params.get("space") || ""} /> : <SignIn />;
  if (!data) return <Wait error={error} />;
  const { q, list, qr } = data;
  if(q?.id?.startsWith("wgm-"))return <Week q={q} focus={params.get("session")||""} initial={qr?.subject?.reference?.slice(13)}/>;
  if (qr) return <Submission key={qr.meta?.versionId} qr={qr} q={q} />;
  if (!q) return <p>Form unavailable</p>;
  const own = !!me && me === ownerOf(q) && !workflow(q) && !formRoleOf(q);
  if (own && mode === "edit") return <Builder source={q} next={versionNumber(list[0] || q) + 1} />;
  return (
    <>
      <div className="fm-line">
        <Link to="/forms">
          <ArrowLeft size={15} /> Forms
        </Link>
        <div className="fm-tools">
          <button
            className="button small"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(location.origin + path(q));
                notify("Form link copied");
              } catch {
                notify("Unable to copy link", "error");
              }
            }}
          >
            <Copy size={14} />
            Share
          </button>
          <AgentButton target={formTarget({ form: q })} />
        </div>
      </div>
      <h1>{formTitle(q)}</h1>
      <div className="fm-line">
        <div className="fm-tools">
          <span className="muted">
            {q.publisher} · {q.status}
          </span>
          <select
            className="input"
            aria-label="Version"
            value={id}
            onChange={(e) => go("/forms/" + e.target.value + (mode === "responses" ? "/responses" : ""))}
          >
            {list.map((v) => (
              <option key={v.id} value={v.id}>
                Version {v.version || "1"}
              </option>
            ))}
          </select>
        </div>
        {own && (
          <div className="fm-tools">
            {q.status === "active" && (
              <button
                className="button quiet small"
                onClick={async () => {
                  if (!confirm("Close this version to new responses? Existing answers stay available.")) return;
                  try {
                    await write("PUT", "Questionnaire/" + q.id, { ...q, status: "retired" }, match(q));
                    notify("Version retired");
                    useWorkspace.getState().refresh();
                  } catch (e: any) {
                    notify(e.message, "error");
                  }
                }}
              >
                Retire version
              </button>
            )}
            <Link className="button small" to={path(q) + "/edit"}>
              <Settings2 size={15} />
              {q.status === "draft" ? "Edit draft" : "New version"}
            </Link>
          </div>
        )}
      </div>
      {own && q.status === "active" && spaceOf(q) && <Ask q={q} />}
      {own && (
        <div className="fm-tabs">
          <Link aria-current={mode !== "responses" ? "page" : undefined} to={path(q)}>
            Form
          </Link>
          <Link aria-current={mode === "responses" ? "page" : undefined} to={path(q) + "/responses"}>
            Responses
          </Link>
        </div>
      )}
      {mode === "responses" ? own ? <Results q={q} /> : <p>Choose the owner’s account to browse results.</p> : null}
      <div hidden={mode === "responses"}>
        {workflow(q) ? (
          <p>Open this form through its issue transition.</p>
        ) : formRoleOf(q) ? (
          <p>Sign up from the associated track page.</p>
        ) : q.status !== "active" ? (
          <p>This version is {q.status} and closed to new responses.</p>
        ) : !me && (!isPublic(q) || request) ? (
          <SignIn />
        ) : (
          <Answer q={q} request={request || undefined} />
        )}
      </div>
    </>
  );
}
function SignIn() {
  return (
    <button className="button primary" onClick={identify}>
      Choose an account
    </button>
  );
}
function Directory() {
  const [search, set] = useState("");
  const spaces = useWorkspace((s) => s.spaces),
    me = useWorkspace((s) => s.me);
  const [mine, toggle] = useState(false);
  const { data, error } = useData("forms", async (signal) =>
    (
      await all<Questionnaire>(
        "Questionnaire?_count=200&_sort=_id&_elements=url,meta,title,publisher,extension,status,version,useContext,date",
        signal
      )
    )
      .filter((q) => !protectedBallot(q) && !workflow(q) && ownerOf(q) && !formRoleOf(q))
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""))
  );
  const list = data?.filter(
    (q) =>
      (!mine || ownerOf(q) === me) &&
      (ownerOf(q) === me || q.status === "active") &&
      [formTitle(q), q.publisher].join(" ").toLowerCase().includes(search.toLowerCase())
  );
  return (
    <>
      <div className="fm-line">
        <h1>Forms</h1>
        <Link className="button primary" to="/forms/new">
          <Plus size={15} />
          New form
        </Link>
      </div>
      <div className="fm-line">
        <input
          className="input"
          type="search"
          aria-label="Find forms"
          value={search}
          onChange={(e) => set(e.target.value)}
          placeholder="Find by form or publisher"
        />
        {me && (
          <label>
            <input type="checkbox" checked={mine} onChange={(e) => toggle(e.target.checked)} /> My forms
          </label>
        )}
      </div>
      {!list ? (
        <Wait error={error} />
      ) : !list.length ? (
        <p>No matching forms.</p>
      ) : (
        list.map((q) => (
          <Link key={q.id} className="fm-row" to={path(q)}>
            <ClipboardList size={17} />
            <div>
              <strong>{formTitle(q)}</strong>
              <small>
                {spaces.find((x) => x.id === spaceOf(q))?.name} · {q.publisher}
              </small>
            </div>
            <span className="mono">
              v{q.version} · {q.status}
            </span>
          </Link>
        ))
      )}
    </>
  );
}
function Answer({ q, qr, request }: { q: Questionnaire; qr?: QuestionnaireResponse; request?: string }) {
  const me = useWorkspace((s) => s.me);
  const amend = !!qr && qr.status !== "in-progress";
  const [nonce] = useState(() => crypto.randomUUID());
  const { data: drafts } = useData(!qr && me ? "drafts" + q.id : "", async (signal) => {
    const query = new URLSearchParams({
      author: "Practitioner/" + me,
      questionnaire: canonicalOf(q),
      status: "in-progress",
    });
    return (await all<QuestionnaireResponse>("QuestionnaireResponse?" + query, signal)).filter(
      (x) =>
        authorOf(x) === me &&
        x.questionnaire === canonicalOf(q) &&
        requestOf(x) === (request ? "Task/" + request : undefined)
    );
  });
  async function save(next: QuestionnaireResponse) {
    let body = amend ? { ...next, status: "amended" } : next;
    if (request) body = setExtension(body, EXT_FORM.request, { valueReference: { reference: "Task/" + request } });
    const identifier = { system: NS + "/identifier/form-submission", value: nonce };
    const token = "identifier=" + encodeURIComponent(identifier.system + "|" + nonce);
    let out;
    try {
      out = qr
        ? await write("PUT", "QuestionnaireResponse/" + qr.id, body, match(qr))
        : await write("POST", "QuestionnaireResponse", { ...body, identifier }, { "If-None-Exist": token });
    } catch (e: any) {
      if (qr || e.status !== 409) throw e;
      out = (await read("QuestionnaireResponse?" + token)).entry?.[0]?.resource;
      if (!out || out.questionnaire !== canonicalOf(q) || (authorOf(out) || "") !== me) throw e;
    }
    notify(out.status === "in-progress" ? "Draft saved" : amend ? "Changes saved" : "Response submitted");
    useWorkspace.getState().refresh();
    go("/responses/" + out.id);
  }
  return (
    <>
      {drafts?.map((x) => (
        <Link className="fm-row" key={x.id} to={response(x)}>
          Resume draft · {date(x.authored || "")}
        </Link>
      ))}
      <div className="fm-notice">
        {me ? "Your account is recorded with your answers." : "You are submitting anonymously."} People with
        workspace access can read responses{me ? ", including drafts" : ""}. Keep sensitive details out.
        {readMapping(q) && !amend && <strong> Submitting also creates an issue from your answers.</strong>}
      </div>
      <Form
        questionnaire={q}
        context={launch(me)}
        response={qr}
        submitLabel={amend ? "Save amendment" : "Submit response"}
        onSubmit={save}
        onDraft={me && !amend ? save : undefined}
      />
    </>
  );
}
function Answers({ items }: { items?: QRItem[] }) {
  return (
    <>
      {items?.map((i, n) => (
        <div className="fm-read" key={n}>
          <strong>{i.text || i.linkId}</strong>
          {i.answer?.map((a, j) => (
            <div key={j}>
              {answerText(a)}
              {a.item && <Answers items={a.item} />}
            </div>
          ))}
          {i.item && <Answers items={i.item} />}
        </div>
      ))}
    </>
  );
}
function Submission({ qr, q }: { qr: QuestionnaireResponse; q?: Questionnaire }) {
  const users = useWorkspace((s) => s.users),
    me = useWorkspace((s) => s.me);
  const [edit, toggle] = useState(qr.status === "in-progress" && authorOf(qr) === me);
  const can =
    !!q &&
    !!me &&
    me === authorOf(qr) &&
    !qr.extension?.some((e: any) => e.url === EXT.transitionRecord) &&
    !workflow(q) &&
    !formRoleOf(q) &&
    ["completed", "amended", "in-progress"].includes(qr.status);
  const issue = issueOf(qr);
  const { data } = useData(issue || "", async (s) => taskToIssue(await read(issue!, s)));
  return (
    <>
      <div className="fm-line">
        {q ? (
          <Link to={path(q)}>
            <ArrowLeft size={14} /> Form · v{q.version}
          </Link>
        ) : (
          <Link to="/forms">Forms</Link>
        )}
        <AgentButton target={responseTarget({ response: qr, form: q })} />
      </div>
      <h1>{q ? formTitle(q) : "Response"}</h1>
      <div className="fm-line">
        <span>
          {users.get(authorOf(qr) || "")?.name || qr.author?.display || authorOf(qr) || "Anonymous"} · {qr.status} ·{" "}
          {date(qr.authored || "")}
        </span>
        {can && (
          <button className="button" onClick={() => toggle(!edit)}>
            {edit ? "Cancel" : qr.status === "in-progress" ? "Resume draft" : "Amend response"}
          </button>
        )}
      </div>
      {data && (
        <Link to={"/browse/" + data.key}>
          {data.key} · {data.summary}
        </Link>
      )}
      {edit && can && q ? <Answer q={q} qr={qr} /> : <Answers items={qr.item} />}
    </>
  );
}
function Results({ q }: { q: Questionnaire }) {
  const [show, setShow] = useState(false),
    [limit, more] = useState(50);
  const users = useWorkspace((s) => s.users);
  const { data, error } = useData("results" + q.id, async (signal) =>
    (
      await all<QuestionnaireResponse>(
        "QuestionnaireResponse?questionnaire=" + encodeURIComponent(canonicalOf(q)) + "&_count=100",
        signal
      )
    ).filter((r) => r.questionnaire === canonicalOf(q) && ["completed", "amended"].includes(r.status))
  );
  const columns = useMemo(() => columnsFor([q]), [q]);
  const rows = useMemo(() => rowsFor(data || []), [data]);
  const author = (qr: QuestionnaireResponse) => users.get(authorOf(qr) || "")?.name || authorOf(qr) || "Anonymous";
  if (!data) return <Wait error={error} />;

  function download() {
    const url = URL.createObjectURL(new Blob([toCsv(columns, rows, author)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = q.id + "-responses.csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <>
      <div className="fm-line">
        <h2>
          {data.length} {data.length === 1 ? "submission" : "submissions"} · v{q.version}
        </h2>
        <button className="button small" disabled={!rows.length} onClick={download}>
          <Download size={14} />
          CSV
        </button>
      </div>
      {!!rows.length && (
        <>
          <details onToggle={(e) => setShow(e.currentTarget.open)}>
            <summary>Summary by question</summary>
            {show &&
              columns.map((c) => {
                const s = summarize(c.item, rows);
                return (
                  <div className="fm-read" key={c.linkId}>
                    <strong>
                      {c.label} · {s.answered} answered
                    </strong>
                    {s.kind === "counts" ? (
                      s.bars.map((b) => (
                        <div key={b.label}>
                          {b.label} · {b.count}
                        </div>
                      ))
                    ) : s.kind === "numbers" ? (
                      <p>
                        Mean {s.mean} · Median {s.median}
                      </p>
                    ) : s.kind === "dates" ? (
                      <p>
                        {s.first} – {s.last}
                      </p>
                    ) : (
                      s.texts.slice(0, 5).map((t, n) => <p key={n}>{t.text}</p>)
                    )}
                  </div>
                );
              })}
          </details>
          <div className="fm-grid">
            <table>
              <thead>
                <tr>
                  <th>Author</th>
                  <th>Submitted</th>
                  {columns.map((c) => (
                    <th key={c.linkId}>{columnTitle(c)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, limit).map((r) => (
                  <tr key={r.qr.id}>
                    <td>
                      <Link to={response(r.qr)}>{author(r.qr)}</Link>
                    </td>
                    <td>{date(r.qr.authored || "")}</td>
                    {columns.map((c) => (
                      <td key={c.linkId}>{cellText(r.cells.get(c.linkId))}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {limit < rows.length && (
            <button className="button" onClick={() => more(limit + 50)}>
              Show more responses
            </button>
          )}
        </>
      )}
    </>
  );
}

export function FormRequest({ issue }: { issue: import("../../src/model").Issue }) {
  const me = useWorkspace((s) => s.me);
  const canonical = issue.raw && isFillForm(issue.raw) ? requestedForm(issue.raw) : undefined;
  const { data, error } = useData(issue.done ? "" : canonical || "", async (signal) => {
    const list = await versions(canonical!.split("|")[0], signal);
    return list.find((q) => canonicalOf(q) === canonical);
  });
  if (!canonical) return null;
  const completed = issue.raw.output?.find((o: any) =>
    o.valueReference?.reference?.startsWith("QuestionnaireResponse/")
  )?.valueReference.reference;
  if (completed)
    return (
      <Link className="button" to={"/responses/" + completed.split("/")[1]}>
        Submitted response
      </Link>
    );
  if (error) return <Wait error={error} />;
  if (!data || issue.done) return null;
  return me === issue.assignee ? (
    <Link className="button primary" to={path(data) + "?request=" + issue.id}>
      Complete {formTitle(data)}
    </Link>
  ) : (
    <p className="muted">
      Requested form · {formTitle(data)} · v{data.version}
    </p>
  );
}
const Ask = memo(function Ask({ q }: { q: Questionnaire }) {
  const users = useWorkspace((s) => s.users);
  const [due, setDue] = useState("");
  const [person, pick] = useState(""),
    [busy, wait] = useState(false),
    [failure, fail] = useState("");
  const label = (u: { id: string; name: string }) => u.name + " · " + u.id;
  const directory = useMemo(
    () => Array.from(users.values(), (u) => ({ u, search: label(u).toLowerCase() })),
    [users]
  );
  const needle = person.toLowerCase();
  const list: { id: string; name: string }[] = [];
  for (const { u, search } of directory)
    if (search.includes(needle)) {
      list.push(u);
      if (list.length === 40) break;
    }
  async function send() {
    const id = list.find((u) => label(u) === person)?.id;
    if (!id) return fail("Select a person from the list.");
    wait(true);
    fail("");
    try {
      const out = await write("POST", "Task/$request-form", { form: q.id, assignee: id, due: due || undefined });
      const task =
        out.resourceType === "Task"
          ? out
          : out.entry?.[0]?.resource || (await read("Task/" + out.entry[0].response.location.split("/")[1]));
      notify("Form requested");
      useWorkspace.getState().refresh();
      go("/browse/" + taskToIssue(task).key);
    } catch (e: any) {
      fail(e.message);
    } finally {
      wait(false);
    }
  }
  return (
    <details>
      <summary>Request a response</summary>
      <div className="fm-tools">
        <input
          list="fm-people"
          className="input"
          value={person}
          onChange={(e) => pick(e.target.value)}
          placeholder="Find a person"
          aria-label="Requested person"
        />
        <datalist id="fm-people">
          {list.map((u) => (
            <option key={u.id} value={label(u)} />
          ))}
        </datalist>
        <label>Due date (optional) <input className="input" type="date" value={due} onChange={e=>setDue(e.target.value)} disabled={busy}/></label>
        <button className="button" disabled={busy} onClick={send}>
          Send request
        </button>
      </div>
      {failure && <p role="alert">{failure}</p>}
    </details>
  );
});
