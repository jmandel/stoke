import { ballotLink } from "../../src/ballot/model";
import {publicFormSpace} from "../wiki/formChoices";
import {supportsDocument} from "../../src/wiki/structured";
import { sourcePage } from "./Documents";
import { archiveValue } from "./archiveValue";
import { FormDirectory, TemplateCollections } from "./FormDirectory";
import { Questions } from "./Questions";
import {returnPage,collectionPath,loadCollection,loadActions,loadHome} from "./collections";
import {isSharedDocument,responseCollection} from "../../src/forms/collection";
import {isPageQuestionnaire} from "../../src/forms/pageEligibility";
import {pageUrl} from "../../src/wiki/urls";
import { formRouteKey } from "./attendanceView";
import { match } from "./context";
import { Suspense, lazy, useEffect, useState, useMemo, memo } from "react";
import { ArrowLeft, Copy, Download, FileText, Settings2 } from "lucide-react";
import { Link, go, identify, notify, useWorkspace } from "../workspace";
import { all, read, write } from "../api";
import { AgentButton } from "../Agent";
import { formTarget, responseTarget } from "../../src/agent/targets";
import {useData} from "../useData";
import { ReadFailure } from "../ReadFailure";
import { Wait, date } from "../process/common";
import type { Questionnaire, QuestionnaireResponse, QRItem } from "../../src/forms/model";
import {
  answerText,
  authorOf,
  canonicalOf,
  EXT_FORM,
  formTitle,
  isPageSubmission,
  isPublic,
  ownerOf,
  spaceOf,
  versionNumber,
  issueOf,
} from "../../src/forms/model";
import { columnsFor, rowsFor, summarize, cellText, columnTitle, toCsv } from "../../src/forms/summary";
import { requestedForm, isFillForm } from "../../src/forms/requests";
import { taskToIssue } from "../../src/model";
import { canEditResponse } from "../../src/forms/responsePolicy";
import { isArchivedForm } from "../../src/forms/archive";
import { formRoleOf } from "../../src/connectathon/questionnaires";

import { NewCollection } from "./CollectionSetup";
import { CollectionDetail, ResponsePlacements } from "./CollectionDetail";
import { Week } from "./Week";
import { Answer } from "./Answer";
import { Builder } from "./Builder";

const versions = async (url: string, signal: AbortSignal) =>
  (await all<Questionnaire>("Questionnaire?url=" + encodeURIComponent(url), signal)).sort(
    (a, b) => versionNumber(b) - versionNumber(a)
  );
const path = (q: Questionnaire) => "/forms/" + q.id;
const response = (x: QuestionnaireResponse) => "/responses/" + x.id;
const valid = (id: string) => /^[a-zA-Z0-9.-]{1,64}$/.test(id) && id !== "." && id !== "..";
const workflow = (q: Questionnaire) => q.extension?.some((e) => e.url === EXT_FORM.workflow);
export default function Forms({ spaceKey }: { spaceKey?: string } = {}) {
  // Directory filters are client-side. Only a change of form, identity or
  // launch context should reset an editor or repeat its FHIR reads.
  const context = useWorkspace(s => formRouteKey(s.href));
  const me = useWorkspace((s) => s.me);
  const isDirectory = context === "/forms" || /^\/s\/[^/]+\/forms$/.test(context);
  return (
    <article className={isDirectory || context.startsWith("/forms/collections/") ? "fm fc-area" : "fm"}>
      <Suspense fallback={<Wait />}>
        <Route key={me + "|" + context} context={context} spaceKey={spaceKey} />
      </Suspense>
    </article>
  );
}
function Route({ context, spaceKey }: { context: string; spaceKey?: string }) {
  const spaces = useWorkspace(s=>s.spaces);
  const route = useWorkspace((s) => s.path),
    href = useWorkspace((s) => s.href),
    me = useWorkspace((s) => s.me);
  const [, kind, id, mode] = route.split("/");
  const isSpaceForms = !!spaceKey;
  const params = new URL(href, location.origin).searchParams;
  const request = params.get("request");
  const { data, error } = useData(!isSpaceForms && id && id !== "new" && id !== "collections" ? context : "", async (signal) => {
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
  if (isSpaceForms || !id) return <FormDirectory spaceKey={spaceKey} />;
  if (id === "collections" && kind === "forms") {
    if (mode === "new") return me ? <NewCollection params={params}/> : <SignIn/>;
    return valid(mode) ? <CollectionDetail id={mode} params={params} /> : <p>Collection unavailable</p>;
  }
  if (id === "new" && kind === "forms") return me ? <Builder space={params.get("space") || ""} /> : <SignIn />;
  if (!data) return <Wait error={error} />;
  const { q, list, qr } = data;
  if (q?.id?.startsWith("wgm-")) return <Week q={q} params={params} initial={qr?.subject?.reference?.slice(13)} />;
  if (qr) return <Submission key={responseCollection(qr)||qr.meta?.versionId} qr={qr} q={q} openEditor={params.get("edit") === "1"} />;
  if (!q) return <p>Form unavailable</p>;
  const ballot = ballotLink(q);
  const own = !ballot && !!me && me === ownerOf(q) && !isArchivedForm(q) && !workflow(q) && !formRoleOf(q);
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
            {isArchivedForm(q) ? "Archived · Read only" : [q.publisher, q.status].filter(Boolean).join(" · ")}
          </span>
          {(!isArchivedForm(q) || list.length > 1) && <select
            className="input"
            aria-label="Version"
            value={id}
            onChange={(e) => go("/forms/" + e.target.value + (mode === "responses" ? "/responses" : ""))}
          >
            {list.map((v) => (
              <option key={v.id} value={v.id}>
                Version {isArchivedForm(v) ? v.version?.slice(0, 8) : v.version || "1"}
              </option>
            ))}
          </select>}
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
            <Link className="button small" to={path(q) + "/edit" + (params.has("from")?"?"+params:"")}>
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
            Standalone responses
          </Link>
        </div>
      )}
      {mode === "responses" ? own ? <Results q={q} /> : <p>Choose the owner’s account to browse results.</p> : null}
      <div hidden={mode === "responses"}>
        {ballot ? (
          <p>This form is managed through its ballot. <Link to={ballot}>View ballot</Link></p>
        ) : isPageQuestionnaire(q)&&!request||isArchivedForm(q) ? (
          <>
            {isArchivedForm(q)&&<p>This form was imported from Confluence and is closed to new responses.</p>}
            {isPageQuestionnaire(q) && publicFormSpace(q,spaces) && supportsDocument(q) && <Link className="button" to={"/pages/new?questionnaire="+q.id}>Create a structured page</Link>}
            <TemplateCollections q={q}/>
            <h2>Questions</h2>
            <Questions items={q.item}/>
          </>
        ) : workflow(q) ? (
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
function Answers({ items, archived }: { items?: QRItem[]; archived: boolean }) {
  return (
    <>
      {items?.map((i, n) => (
        <div className="fm-read" key={n}>
          <strong>{i.text || i.linkId}</strong>
          {i.answer?.map((a, j) => (
            <div key={j}>
              {archived ? archiveValue(answerText(a)) : answerText(a)}
              {a.item && <Answers archived={archived} items={a.item} />}
            </div>
          ))}
          {i.item && <Answers archived={archived} items={i.item} />}
        </div>
      ))}
    </>
  );
}
function Submission({ qr, q, openEditor }: { qr: QuestionnaireResponse; q?: Questionnaire; openEditor: boolean }) {
  const users = useWorkspace((s) => s.users),
    me = useWorkspace((s) => s.me);
  const id=responseCollection(qr);
  const access=useData(id||"",async signal=>{
    const [{c},actions]=await Promise.all([loadCollection(id!,signal),loadActions(id!,signal)]);
    return {c,actions,home:await loadHome(c.home,signal)};
  });
  const shared=isSharedDocument(access.data?.c);
  const can = canEditResponse(q, qr, me,access.data?.c)&&(!id||access.data?.actions.amend);
  const back=returnPage();
  const [edit, toggle] = useState(openEditor || (!id&&qr.status === "in-progress"));
  const [busy,wait] = useState(false);
  // If the collection closes while an editor is open, keep the entered
  // answers on screen. Access to the response itself is still required.
  const [opened,keep]=useState(false);
  useEffect(()=>{
    if(!edit)keep(false);
    else if(can)keep(true);
  },[edit,can]);
  const editing=edit&&(opened||can);
  const archived = isArchivedForm(qr);
  const source = sourcePage(qr);
  const page=source?.id;
  const issue = issueOf(qr);
  const { data, error, retry } = useData(issue || "", async (s) => taskToIssue(await read(issue!, s)));
  return (
    <>
      <div className="fm-line">
        {q ? (
          <Link to={path(q)}>
            <ArrowLeft size={14} /> {archived ? "View form" : "Form · v" + q.version}
          </Link>
        ) : (
          <Link to="/forms">Forms</Link>
        )}
        <AgentButton target={responseTarget({ response: qr, form: q })} />
      </div>
      {back&&<Link to={back}>Return to page</Link>}
      {id && (access.data ? (
        <div className="fm-tools">
          <Link to={collectionPath(id)}>{access.data.c.title}</Link> ·
          <Link to={pageUrl(access.data.home)}>{access.data.home.title}</Link>
          {shared && access.data.actions.manage && <Link className="button small" to={collectionPath(id)+"?tab=settings"}>Settings</Link>}
        </div>
      ) : <Wait error={access.error}/>)}
      <h1>{archived&&source?source.title:q ? formTitle(q) : "Response"}</h1>
      {archived && source && (
        <div className="fm-line">
          <span className="muted">{q && source.title !== formTitle(q) && formTitle(q)}</span>
          <Link className="button small" to={"/pages/" + source.id}><FileText size={15}/>View original page</Link>
        </div>
      )}
      {id&&<ResponsePlacements id={id} qr={qr}/>}
      {id&&q?.status==="retired"&&access.data?.actions.submit&&<Link className="button" to={collectionPath(id)+"?fill=1"}>Start a new response</Link>}
      {archived && (
        <p className="fm-notice">
          This archived response is read-only.
        </p>
      )}
      {id && access.data && <p className="muted">{shared?"Shared document. Anyone can read saved changes. Page editors can continue editing while open.":access.data.c.visibility==="readers"?"Readers of the owning space can read this response.":"Only the author and collection managers can read this response."} {shared&&access.data.actions.status==="open"?"":access.data.actions.reason}</p>}
      {!id && isPageSubmission(qr) && page && (
        <p>Anyone who can read the <Link to={"/pages/" + page}>original page</Link> can read this response.</p>
      )}
      <div className="fm-line">
        <span>
          {[users.get(authorOf(qr) || "")?.name || qr.author?.display || authorOf(qr) || (archived ? "Imported" : "Anonymous"),
            !archived && !shared && qr.status, qr.authored && date(qr.authored)].filter(Boolean).join(" · ")}
        </span>
        {(can||editing) && (
          <button className="button" disabled={busy} onClick={() => openEditor && edit ? go(response(qr)+(back?"?returnTo="+encodeURIComponent(back):""), true) : toggle(!edit)}>
            {edit ? "Cancel" : shared?"Edit document":qr.status === "in-progress" ? "Resume draft" : "Amend response"}
          </button>
        )}
      </div>
      {error && <ReadFailure retry={retry}>Couldn’t load the linked issue.</ReadFailure>}
      {data && (
        <Link to={"/browse/" + data.key}>
          {data.key} · {data.summary}
        </Link>
      )}
      {editing && q ? (
        <Answer paused={!can} q={q} qr={qr} collection={access.data?.c} onBusyChange={wait}
          onSaved={!id?undefined:saved=>{
            toggle(false);
            go(response(saved)+(back?"?returnTo="+encodeURIComponent(back):""),true);
          }}/>
      ) : shared&&!qr.item?.length?(
        <p className="fm-notice">This document is blank.{can?" Choose Edit document to start filling it in.":""}</p>
      ):<Answers archived={archived} items={qr.item} />}
    </>
  );
}
function Results({ q }: { q: Questionnaire }) {
  const [show, setShow] = useState(false),
    [limit, more] = useState(50);
  const users = useWorkspace((s) => s.users);
  const { data, error, retry } = useData("results" + q.id, async (signal) =>
    (
      await all<QuestionnaireResponse>(
        "QuestionnaireResponse?questionnaire=" + encodeURIComponent(canonicalOf(q)) + "&_count=100",
        signal
      )
    ).filter((r) => !responseCollection(r) && r.questionnaire === canonicalOf(q) && ["completed", "amended"].includes(r.status))
  );
  const columns = useMemo(() => columnsFor([q]), [q]);
  const rows = useMemo(() => rowsFor(data || []), [data]);
  const author = (qr: QuestionnaireResponse) => users.get(authorOf(qr) || "")?.name || authorOf(qr) || "Anonymous";
  if (error) return <ReadFailure retry={retry}>Couldn’t load responses. {error}</ReadFailure>;
  if (!data) return <Wait />;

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
                      <td key={c.linkId}>{isArchivedForm(q) ? archiveValue(cellText(r.cells.get(c.linkId))) : cellText(r.cells.get(c.linkId))}</td>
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
