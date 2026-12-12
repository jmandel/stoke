// The Forms app in the workspace shell:
//   /s/<KEY>/forms        a space's forms (gallery or list) with response counts, open requests, "New form"
//   /forms/<id>           a form: Build (owner) / Fill in / Responses / Response page, Details, Comments, History, FHIR
//   /forms/<id>/fill      the fill page on its own (public links; ?request=<Task id>, ?response=<id> to continue or amend)
//   /responses/<id>       one response, with its form, request, the issue it became, comments and history
// plus the "Ask someone to fill this" dialog, the request panel on a form-request issue and the Inbox list.
import { SpaceSelect } from "../views/CreateMenu";
import React, { useEffect, useMemo, useState } from "react";
import { fhir, searchAll } from "../fhir";
import { CS_ISSUE_TYPE, taskToIssue, type Issue } from "../model";
import { Link, navigate, setQuery, useLocation } from "../router";
import { attempt, canWrite, createIssue, getState, loadSpace, requireAccount, setPageSpace, spaceDataOf, toast, useStore } from "../store";
import { Avatar, Icon, Markdown, Modal, Picker, Spinner, StatusLozenge, TypeIcon, UserName, fmtDate, timeAgo, useUserOptions } from "../ui";
import { Activity } from "../views/kit/Activity";
import { DetailLayout, Field } from "../views/kit/Detail";
import { LinkedItems } from "../views/kit/Links";
import { ListView, type Column } from "../views/kit/ListView";
import { spaceHome, SpaceHead, SpacePath } from "../views/common";
import { countResponses, createForm, findDraft, getForm, getResponse, listForms, listResponses, resolveForm } from "./api";
import { FormBuilder } from "./Builder";
import { readMapping } from "./extract";
import { FormFill } from "./Fill";
import { FORM_KIND, FORM_RESPONSE_KIND, formLozenge, formSpaceKey, responseAuthorName, responseLozenge } from "./kinds";
import { EXT_FORM, authorOf, canonicalOf, findItem, formTitle, isPublic, issueOf, ownerOf, requestOf, spaceOf, type Questionnaire, type QuestionnaireResponse } from "./model";
import { requestInput, requestResponses, requestedForm } from "./requests";
import { FormResponses } from "./Responses";
import { ResponseView } from "./ResponseView";
import { formTarget, responseTarget } from "../agent/AgentMenu";
import { PageHeader, fhirPageUrl } from "../views/kit/PageHeader";
import { FhirOnly, useShowFhir } from "../settings";
import { useEditing, useHere } from "../live/presenceClient";
import { EditingMarker } from "../views/kit/Presence";

export const spaceFormsUrl = (key: string) => `/s/${key}/forms`;
/** While a form or response page is open, the sidebar shows its space. */
export function usePageSpace(key: string | undefined) {
  useEffect(() => { setPageSpace(key); }, [key]);
  useEffect(() => () => setPageSpace(undefined), []);
}
export const fillUrl = (q: Questionnaire, opts: { request?: string; response?: string } = {}) => {
  const u = new URLSearchParams();
  if (opts.request) u.set("request", opts.request.replace(/^Task\//, ""));
  if (opts.response) u.set("response", opts.response);
  return `/forms/${q.id}/fill${u.size ? `?${u}` : ""}`;
};
const isDone = (qr: QuestionnaireResponse) => qr.status === "completed" || qr.status === "amended";

/** Issue keys for "Task/<id>" references (the issues responses became, requests). */
async function issueKeys(refs: string[]): Promise<Map<string, Issue>> {
  const ids = [...new Set(refs.map((r) => r.replace(/^Task\//, "")))];
  if (!ids.length) return new Map();
  const ts = await searchAll(`Task?_id=${ids.join(",")}&_count=${ids.length}`, true);
  return new Map(ts.map((t) => [`Task/${t.id}`, taskToIssue(t)]));
}

/** Delete a resource with its comments in one transaction (the proxy drops their Provenance too). */
async function deleteWithComments(ref: string) {
  const comms = await searchAll(`Communication?part-of=${ref}&_elements=id&_count=500`, true);
  await fhir("POST", "", {
    resourceType: "Bundle", type: "transaction",
    entry: [...comms.map((c) => ({ request: { method: "DELETE", url: `Communication/${c.id}` } })), { request: { method: "DELETE", url: ref } }],
  });
}

// ---------- a space's forms ----------
export function SpaceForms({ spaceKey }: { spaceKey: string }) {
  const space = useStore((s) => s.spaces.find((p) => p.key === spaceKey));
  const data = useStore((s) => spaceDataOf(s, spaceKey));
  const [forms, setForms] = useState<Questionnaire[] | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  const [retired, setRetired] = useState(false);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    if (!space) return;
    let live = true;
    setForms(null); setError(null);
    listForms({ space: space.id }).then((fs) => {
      if (!live) return;
      setForms(fs);
      for (const f of fs) if (f.url) countResponses(f.url, ["completed", "amended"]).then((n) => live && setCounts((c) => ({ ...c, [f.url!]: n }))).catch(() => {});
    }).catch((e) => live && setError(String(e?.message ?? e)));
    return () => { live = false; };
  }, [space?.id]);
  useEffect(() => { loadSpace(spaceKey); }, [spaceKey]);
  if (!space) return null;
  const shown = (forms ?? []).filter((f) => retired || f.status !== "retired");
  const nRetired = (forms ?? []).filter((f) => f.status === "retired").length;
  const requests = data ? [...data.issues.values()].filter((i) => i.type === "fill-form" && !i.done) : [];
  const formByUrl = new Map((forms ?? []).map((f) => [f.url, f]));
  const columns: Column<Questionnaire>[] = [
    { id: "title", label: "Form", name: "Form", cell: (f) => <td className="ellipsis-cell"><Icon name="form" /> {formTitle(f)}</td> },
    { id: "fill", label: "", name: "Fill out", cell: (f) => <td className="nowrap">{f.status === "active" && <button className="btn btn-sm" onClick={(e) => { e.stopPropagation(); navigate(`/forms/${f.id}?tab=fill`); }}>Fill out</button>}</td> },
    { id: "status", label: "Status", name: "Status", cell: (f) => <td>{formLozenge(f.status)}</td> },
    { id: "responses", label: "Responses", name: "Responses", cell: (f) => <td className="num">{counts[f.url!] ?? "…"}</td> },
    { id: "owner", label: "Owner", name: "Owner", cell: (f) => <td className="nowrap"><Avatar id={ownerOf(f)} size={20} /> <UserName id={ownerOf(f)} /></td> },
    { id: "version", label: "Version", name: "Version", cell: (f) => <td>v{f.version}</td> },
    { id: "updated", label: "Changed", name: "Changed", cell: (f) => <td className="nowrap muted">{timeAgo(f.meta?.lastUpdated)}</td> },
  ];
  return (
    <div className="page w-list forms-page">
      <SpaceHead space={space} current="forms" fhir={`Questionnaire?context=Group/${space.id}&_sort=-_lastUpdated`}
        actions={<button className="btn btn-primary" onClick={() => requireAccount().then((ok) => ok && setCreating(true))}><Icon name="plus" /> New form</button>} />
      {error && <p className="ff-notice error" role="alert">Could not load forms: {error}</p>}
      {!forms ? <Spinner /> : !shown.length ? (
        <div className="empty-state small"><p className="muted">No forms in {space.name} yet.</p></div>
      ) : (
        <ListView rows={shown} columns={columns} rowId={(f) => f.id!} rowLabel={formTitle} onOpen={(f) => navigate(`/forms/${f.id}`)} className="forms-list" />
      )}
      {nRetired > 0 && <label className="check-label forms-retired"><input type="checkbox" checked={retired} onChange={(e) => setRetired(e.target.checked)} /> Show {nRetired} retired form{nRetired === 1 ? "" : "s"}</label>}
      {requests.length > 0 && <>
        <h2 className="section-h">Open form requests <span className="count">{requests.length}</span></h2>
        <div className="work-list">
          {requests.map((i) => {
            const f = formByUrl.get(requestedForm(i.raw)?.split("|")[0]);
            return (
              <div key={i.id} className="work-row" role="button" tabIndex={0} onClick={() => setQuery("selectedIssue", i.key, false)} onKeyDown={(e) => e.key === "Enter" && setQuery("selectedIssue", i.key, false)}>
                <TypeIcon type={i.type} tracker={i.tracker} />
                <div className="grow min0"><div className="ellipsis">{f ? formTitle(f) : i.summary}</div><div className="muted small">{i.key} · asked {timeAgo(i.created)}{i.due ? ` · due ${fmtDate(i.due)}` : ""}</div></div>
                <StatusLozenge issue={i} />
                <Avatar id={i.assignee} size={24} />
              </div>
            );
          })}
        </div>
      </>}
      {creating && <NewFormDialog spaceId={space.id} onClose={() => setCreating(false)} />}
    </div>
  );
}

export function NewFormDialog({ spaceId: initialSpaceId, onClose }: { spaceId: string; onClose: () => void }) {
  const me = useStore((s) => s.me);
  const spaces = useStore((s) => s.spaces);
  const [spaceKey, setSpaceKey] = useState(() => spaces.find((x) => x.id === initialSpaceId)?.key ?? "");
  const spaceId = spaces.find((x) => x.key === spaceKey)?.id ?? initialSpaceId;
  const myName = useStore((s) => s.users.get(s.me)?.name);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [pub, setPub] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const q = await attempt("Could not create the form", () => createForm({ title: title.trim(), description: description.trim() || undefined, space: spaceId, owner: me, ownerName: myName, public: pub }));
    setBusy(false);
    if (q) { onClose(); navigate(`/forms/${q.id}?tab=build`); }
  };
  return (
    <Modal onClose={onClose} label="New form" width={560}>
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div className="modal-head"><h2>New form</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
        <div className="modal-body">
          <div className="form-grid">
            <label htmlFor="nf-space">Space</label>
            <SpaceSelect id="nf-space" value={spaceKey} onChange={setSpaceKey} />
            <label htmlFor="nf-title">Title <span className="req">*</span></label>
            <input id="nf-title" autoFocus className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="e.g. Connectathon sign-up" />
            <label htmlFor="nf-desc">Description</label>
            <textarea id="nf-desc" className="input" rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Shown above the questions (Markdown)" />
            <span />
            <label className="check-label"><input type="checkbox" checked={pub} onChange={(e) => setPub(e.target.checked)} /> Anyone with the link can answer, without an account</label>
          </div>
          <p className="muted small">It starts as a draft (version 1) that only you can edit. Add questions, then publish it.</p>
        </div>
        <div className="modal-foot">
          <div className="grow" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={!title.trim() || busy}>{busy ? "Creating…" : "Create form"}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---------- one form ----------
type Tab = "build" | "fill" | "responses" | "page";

export function FormPage({ id }: { id: string }) {
  const { query } = useLocation();
  const fhirOn = useShowFhir();
  const [q, setQ] = useState<Questionnaire | null>(null);
  const [missing, setMissing] = useState(false);
  const [qrs, setQrs] = useState<QuestionnaireResponse[] | null>(null);
  const [issues, setIssues] = useState<Map<string, Issue>>(new Map());
  const [tick, setTick] = useState(0);
  const [asking, setAsking] = useState(false);
  const me = useStore((s) => s.me);
  const writable = useStore(canWrite);
  const spaces = useStore((s) => s.spaces);
  const workflows = useStore((s) => s.workflows);
  const spaceKey = q ? formSpaceKey(q) : undefined;
  const spaceData = useStore((s) => spaceDataOf(s, spaceKey));
  useEffect(() => {
    setMissing(false);
    getForm(id).then(setQ).catch(() => setMissing(true));
  }, [id]);
  useEffect(() => {
    if (!q?.url) return;
    let live = true;
    listResponses(q.url).then(async (rs) => {
      if (!live) return;
      setQrs(rs);
      setIssues(await issueKeys(rs.map(issueOf).filter(Boolean) as string[]));
    }).catch(() => live && setQrs([]));
    return () => { live = false; };
  }, [q?.url, tick]);
  useEffect(() => { if (spaceKey) loadSpace(spaceKey); }, [spaceKey]);
  usePageSpace(spaceKey);
  if (missing) return <div className="empty-state"><h2>Form not found</h2><p className="muted">It may have been deleted.<FhirOnly> There is no <code>Questionnaire/{id}</code>.</FhirOnly></p><Link to="/">Go home</Link></div>;
  if (!q) return <div className="center-fill"><Spinner /></div>;

  const owner = ownerOf(q);
  // A workflow transition's form belongs to its workflow: anyone may edit it unless the workflow is mirrored (its import maintains it).
  const wfId = q.extension?.find((e: any) => e.url === EXT_FORM.workflow)?.valueReference?.reference?.replace("Basic/", "");
  const workflow = wfId ? workflows.find((w) => w.id === wfId) : undefined;
  const isOwner = Boolean(me && (wfId ? workflow && !workflow.source : owner === me));
  const tabs: { id: Tab; name: string }[] = [
    ...(isOwner ? [{ id: "build" as Tab, name: "Build" }] : []),
    { id: "fill", name: "Fill out" },
    { id: "responses", name: `Responses${qrs ? ` (${qrs.filter(isDone).length})` : ""}` },
    { id: "page", name: "Response page" },
  ];
  const want = query.get("tab") as Tab | null;
  const tab: Tab = want && tabs.some((t) => t.id === want) ? want : isOwner && q.status === "draft" ? "build" : q.status === "active" && !isOwner ? "fill" : "responses";
  const space = spaces.find((s) => s.key === spaceKey);
  const mapping = readMapping(q);
  const done = (qrs ?? []).filter(isDone);
  const becameIssues = done.filter((r) => issueOf(r)).length;
  const requests = spaceData ? [...spaceData.issues.values()].filter((i) => i.type === "fill-form" && requestedForm(i.raw)?.split("|")[0] === q.url) : [];
  const reload = () => { getForm(q.id!).then(setQ).catch(() => {}); setTick((t) => t + 1); };
  const badge = (qr: QuestionnaireResponse) => {
    const ref = issueOf(qr);
    const i = ref ? issues.get(ref) : undefined;
    if (!ref) return null;
    // An issue that is not in the space's loaded data (deleted, or moved): its reference, on the FHIR page.
    return i ? <Link to={`/browse/${i.key}`} className="fr-issue" title="The issue this response created">→ {i.key}</Link>
      : fhirOn ? <Link to={fhirPageUrl(ref)} className="fr-issue fhir-link" title="The issue this response created, as FHIR"><Icon name="fhir" size={12} /> {ref}</Link>
      : <span className="fr-issue muted" title="The issue this response created is no longer in this space">→ issue</span>;
  };
  const canDelete = isOwner && qrs !== null && qrs.length === 0;
  const remove = async () => {
    if (!confirm(`Delete “${formTitle(q)}” version ${q.version}? This cannot be undone.`)) return;
    if (await attempt("Could not delete the form", () => deleteWithComments(`Questionnaire/${q.id}`).then(() => true))) {
      toast(`Deleted ${formTitle(q)}`, "success");
      navigate(spaceKey ? spaceFormsUrl(spaceKey) : "/");
    }
  };

  const crumbs = <>
    {workflow ? <><Link to="/workflows">Workflows</Link><span className="crumb-sep" aria-hidden>›</span><Link to={`/workflows/${workflow.key}`}>{workflow.name}</Link><span className="crumb-sep" aria-hidden>›</span></>
      : space ? <><SpacePath space={space} /><Link to={spaceFormsUrl(space.key)}>Forms</Link><span className="crumb-sep" aria-hidden>›</span></> : <>Forms<span className="crumb-sep" aria-hidden>›</span></>}
    <span>{formTitle(q)}</span>
  </>;
  const title = <div className="row wrap gap-sm form-title-row"><h1 className="issue-title form-title">{formTitle(q)}</h1>{formLozenge(q.status)}</div>;
  const main = <>
    <div className="fb-tabs form-tabs" role="tablist" aria-label="Form">
      {tabs.map((t) => <button key={t.id} role="tab" aria-selected={tab === t.id} className={`fb-tab ${tab === t.id ? "on" : ""}`} onClick={() => setQuery("tab", t.id)}>{t.name}</button>)}
    </div>
    <div className="form-tab-body">
      {tab === "build" && <FormBuilder key={q.id} questionnaire={q} canEdit={isOwner} workflowForm={Boolean(wfId)} spaces={spaces.map((s) => ({ id: s.id, key: s.key, name: s.name }))}
        onSaved={(nq, info) => { if (info.newVersion) { toast(`Saved as version ${nq.version}; the old version was retired`, "success"); navigate(`/forms/${nq.id}?tab=build`); } else setQ(nq); }}
        onDeleted={() => navigate(spaceKey ? spaceFormsUrl(spaceKey) : "/")} />}
      {tab === "fill" && <FillPanel key={`${q.id}-${me}`} q={q} onSubmitted={reload} inline />}
      {tab === "responses" && (qrs ? <FormResponses key={`${q.url}-${tick}`} questionnaire={q} responses={qrs} authorName={(_, qr) => responseAuthorName(qr)} badge={mapping ? badge : undefined}
        note={mapping ? <p className="fr-issues-note"><b>{becameIssues}</b> of {done.length} response{done.length === 1 ? "" : "s"} became issues in {mapping.space ?? spaceKey ?? "the form's space"}.</p> : undefined} /> : <Spinner />)}
      {tab === "page" && (qrs ? <PageTab q={q} qrs={done} /> : <Spinner />)}
    </div>
    <LinkedItems target={`Questionnaire/${q.id}`} writable={writable} />
    <Activity kind={FORM_KIND} target={`Questionnaire/${q.id}`} version={q.meta?.versionId} space={spaceKey} writable={writable} />
  </>;
  const actions = q.status === "active" && !wfId && <button className="btn btn-sm" onClick={() => requireAccount().then((ok) => ok && setAsking(true))}>Ask someone to fill this</button>;
  const side = <>
    <div className="details">
      <div className="details-head">Details</div>
      {q.status === "draft" && isOwner && <Field label="Status"><span className="field-static">{formLozenge(q.status)} <span className="muted small">Publish it in Build</span></span></Field>}
      {workflow && <Field label="Workflow"><Link to={`/workflows/${workflow.key}`} className="field-static">{workflow.name}</Link></Field>}
      {!wfId && <><Field label="Space">{space ? <Link to={spaceFormsUrl(space.key)} className="field-static"><span className="proj-avatar sm" style={{ background: space.color }}>{space.key.slice(0, 2)}</span> {space.name}</Link> : <span className="field-static muted">None</span>}</Field>
      <Field label="Owner"><span className="field-static"><Avatar id={owner} size={24} /> <UserName id={owner} /></span></Field></>}
      <Field label="Version"><span className="field-static">v{q.version} <VersionLinks q={q} /></span></Field>
      {mapping && <Field label="Creates issues"><span className="field-static">in {mapping.space ?? spaceKey ?? "this space"} · {becameIssues} so far</span></Field>}
      {!wfId && <Field label="Public link">
        <span className="field-static">{isPublic(q) ? <>
          Yes · <button className="link-btn small" onClick={() => { navigator.clipboard.writeText(`${location.origin}${fillUrl(q)}`); toast("Fill link copied", "success"); }}>Copy link</button>
        </> : <span className="muted">Account needed</span>}</span>
      </Field>}
      <Field label="Changed"><span className="field-static">{fmtDate(q.date ?? q.meta?.lastUpdated)}</span></Field>
    </div>
    {requests.length > 0 && <div>
      <h3 className="section-h">Requests <span className="count">{requests.length}</span></h3>
      {(
        <div className="child-list">
          {requests.map((i) => (
            <div key={i.id} className="child-row" onClick={() => setQuery("selectedIssue", i.key, false)}>
              <Avatar id={i.assignee} size={20} /><span className={`mono small ${i.done ? "struck" : ""}`}>{i.key}</span>
              <span className="ellipsis grow"><UserName id={i.assignee} /></span><StatusLozenge issue={i} />
            </div>
          ))}
        </div>
      )}
    </div>}
  </>;
  return (
    <div className="page issue-page form-page">
      <DetailLayout kind={FORM_KIND} item={q} crumbs={crumbs} title={title} actions={actions} main={main} side={side} onDelete={canDelete && !wfId ? remove : undefined} space={spaceKey}
        onEdit={isOwner && tab !== "build" ? () => setQuery("tab", "build") : undefined}
        agent={formTarget({ form: q, space: spaceKey ? { key: spaceKey, name: spaces.find((s) => s.key === spaceKey)?.name ?? spaceKey } : undefined })} />
      {asking && <RequestDialog q={q} onClose={() => setAsking(false)} onDone={() => setTick((t) => t + 1)} />}
    </div>
  );
}

function VersionLinks({ q }: { q: Questionnaire }) {
  const [vs, setVs] = useState<Questionnaire[]>([]);
  useEffect(() => { if (q.url) searchAll(`Questionnaire?url=${encodeURIComponent(q.url)}&_elements=id,version,status&_count=50`, true).then(setVs).catch(() => {}); }, [q.url, q.meta?.versionId]);
  const others = vs.filter((v) => v.id !== q.id).sort((a, b) => Number(a.version) - Number(b.version));
  if (!others.length) return null;
  return <span className="muted small">· also {others.map((v, k) => <React.Fragment key={v.id}>{k ? ", " : ""}<Link to={`/forms/${v.id}`}>v{v.version}</Link>{v.status === "retired" ? " (retired)" : ""}</React.Fragment>)}</span>;
}

/** The "Response page" tab: one submitted response rendered as a readable page. */
function PageTab({ q, qrs }: { q: Questionnaire; qrs: QuestionnaireResponse[] }) {
  const [pick, setPick] = useState(qrs[0]?.id ?? "");
  const [form, setForm] = useState<Questionnaire | undefined>();
  const qr = qrs.find((r) => r.id === pick);
  useEffect(() => { if (qr?.questionnaire) resolveForm(qr.questionnaire).then(setForm).catch(() => setForm(q)); }, [qr?.id]);
  if (!qrs.length) return <p className="muted">No submitted responses yet.</p>;
  return (
    <div className="form-pagetab">
      <div className="row wrap gap-sm">
        <label className="fb-field fb-inline"><span className="fb-label">Response</span>
          <select className="select" aria-label="Response" value={pick} onChange={(e) => setPick(e.target.value)}>
            {qrs.map((r) => <option key={r.id} value={r.id}>{responseAuthorName(r)} · {r.authored?.slice(0, 10)}</option>)}
          </select>
        </label>
        {qr && <Link to={`/responses/${qr.id}`} className="btn btn-sm">Open response</Link>}
      </div>
      {qr && <ResponseView response={qr} questionnaire={form ?? q} authorName={responseAuthorName(qr)} />}
    </div>
  );
}

// ---------- filling in ----------
/**
 * Fill in a form as the current account (resuming a draft), anonymously for a public form,
 * or not at all (asks for an account). After submitting, says which issue the response
 * became and which request it answered.
 */
function FillPanel({ q, request, response, onSubmitted, inline = false }: { q: Questionnaire; request?: string; response?: QuestionnaireResponse; onSubmitted?: (qr: QuestionnaireResponse) => void; inline?: boolean }) {
  const me = useStore((s) => s.me);
  const myName = useStore((s) => s.users.get(s.me)?.name ?? s.me);
  // Changing a saved response (a shared page, or your own): others see you editing it, and which question.
  const editingRef = response?.id && me ? `QuestionnaireResponse/${response.id}` : undefined;
  const [section, setSection] = useState<string | undefined>();
  useEditing(editingRef, section, Boolean(editingRef));
  const spaceKey = useStore((s) => s.spaces.find((x) => x.id === spaceOf(q))?.key);
  const [draft, setDraft] = useState<QuestionnaireResponse | null | undefined>(response ?? (me ? undefined : null));
  const [result, setResult] = useState<{ qr: QuestionnaireResponse; issue?: Issue; request?: Issue } | null>(null);
  useEffect(() => {
    if (response || !me || q.status !== "active") { setDraft(response ?? null); return; }
    findDraft(q, me).then((d) => setDraft(d ?? null)).catch(() => setDraft(null));
  }, [q.id, me, response?.id]);
  const open = q.status === "active" || (response && response.status === "in-progress");
  if (!open && !response) return (
    <div className="empty-state small fill-closed"><p>“{formTitle(q)}” is {q.status === "draft" ? "a draft and not open for responses yet" : "retired and no longer takes responses"}.</p>
      {q.status === "draft" && <p className="muted small">Its owner can try it out with Preview in Build, then publish it.</p>}</div>
  );
  if (!me && !isPublic(q)) return (
    <div className="empty-state small fill-closed"><p>Choose an account to fill in “{formTitle(q)}”.</p><p className="muted small">This form is not public, so answers carry the name of the person who gave them.</p>
      <button className="btn btn-primary" onClick={() => requireAccount()}><Icon name="user" /> Choose account</button></div>
  );
  if (response && authorOf(response) !== me) return <p className="ff-notice error" role="alert">Only the person who wrote this response can change it.</p>;
  if (draft === undefined) return <Spinner />;
  const submitted = async (qr: QuestionnaireResponse) => {
    onSubmitted?.(qr);
    if (!isDone(qr)) return;
    const refs = [issueOf(qr), requestOf(qr)].filter(Boolean) as string[];
    const keys = await issueKeys(refs).catch(() => new Map<string, Issue>());
    setResult({ qr, issue: issueOf(qr) ? keys.get(issueOf(qr)!) : undefined, request: requestOf(qr) ? keys.get(requestOf(qr)!) : undefined });
  };
  return (
    <div className={`fill-panel ${inline ? "inline" : ""}`} onFocusCapture={(e) => {
      // The question (top-level item) being answered: the outermost [data-key] around the focus.
      const els = [] as HTMLElement[];
      for (let el = (e.target as HTMLElement).closest<HTMLElement>("[data-key]"); el; el = el.parentElement?.closest<HTMLElement>("[data-key]") ?? null) els.push(el);
      const key = els.pop()?.dataset.key;
      if (key) setSection(key.split("/")[0].split("#")[0]);
    }}>
      {editingRef && <EditingMarker subject={editingRef} space={spaceKey} />}
      <p className="fill-who muted small">
        {me ? <>Answering as <Avatar id={me} size={18} /> <b>{myName}</b> (your name is stored on the response).</>
          : <>Answering anonymously; the response is recorded as “Anonymous”. <button className="link-btn small" onClick={() => requireAccount()}>Choose an account</button> to put your name on it.</>}
      </p>
      {result && (
        <div className="ff-notice ok fill-result" role="status">
          {result.issue ? <>Your response became issue <Link to={`/browse/${result.issue.key}`}>{result.issue.key}</Link> in {getState().spaces.find((p) => p.id === result.issue?.space)?.name ?? "its space"}. </> : null}
          {result.request ? <>Request <Link to={`/browse/${result.request.key}`}>{result.request.key}</Link> is now done. </> : null}
          <Link to={`/responses/${result.qr.id}`}>See your response</Link>
        </div>
      )}
      <FormFill key={`${draft?.id ?? "new"}-${me}`} questionnaire={q} response={draft ?? undefined} author={me || undefined} basedOn={request ? `Task/${request}` : undefined} onSaved={submitted} hideHeader allowDraft={Boolean(me)} />
    </div>
  );
}

/** /forms/<id>/fill: the fill page on its own, for links people are sent. */
export function FormFillPage({ id }: { id: string }) {
  const { query } = useLocation();
  const request = query.get("request") ?? undefined;
  const responseId = query.get("response") ?? undefined;
  const [q, setQ] = useState<Questionnaire | null>(null);
  const [response, setResponse] = useState<QuestionnaireResponse | undefined>();
  const [error, setError] = useState<string | null>(null);
  const [ask, setAsk] = useState<Issue | null>(null);
  const space = useStore((s) => (q ? s.spaces.find((x) => x.id === spaceOf(q)) : undefined));
  useEffect(() => {
    setQ(null); setError(null);
    (async () => {
      // Continuing or amending a response fills in the exact version it answers.
      if (responseId) {
        const r = await getResponse(responseId);
        setResponse(r);
        setQ((await resolveForm(r.questionnaire!)) ?? (await getForm(id)));
      } else setQ(await getForm(id));
      if (request) fhir("GET", `Task/${request}`, undefined, {}, true).then((t) => setAsk(taskToIssue(t))).catch(() => {});
    })().catch((e) => setError(e?.status === 404 ? "This form does not exist." : String(e?.message ?? e)));
  }, [id, responseId, request]);
  if (error) return <div className="empty-state"><h2>Could not open the form</h2><p className="muted">{error}</p></div>;
  return <FillPageBody q={q} request={request} response={response} ask={ask} space={space} />;
}
function FillPageBody({ q, request, response, ask, space }: { q: Questionnaire | null; request?: string; response?: QuestionnaireResponse; ask: Issue | null; space?: { key: string; name: string } }) {
  useHere(q ? (response?.id ? `QuestionnaireResponse/${response.id}` : `Questionnaire/${q.id}`) : undefined, space?.key);
  if (!q) return <div className="center-fill"><Spinner /></div>;
  return (
    <div className="page fill-page">
      <header className="ff-head fill-head">
        <div className="crumbs small">{space ? <>{space.name} · </> : null}<Link to={`/forms/${q.id}`}>Form page</Link>{q.version && Number(q.version) > 1 ? ` · version ${q.version}` : ""}</div>
        <PageHeader title={<h1 className="ff-title">{formTitle(q)}</h1>} fhir={`Questionnaire/${q.id}`}
          agent={formTarget({ form: q, request: request ? { ref: `Task/${request}`, key: ask?.key } : undefined, space: space ? { key: space.key, name: space.name } : undefined })} />
        {q.description && <Markdown className="ff-desc" text={q.description} />}
        {ask && <p className="fill-request small"><TypeIcon type="fill-form" /> <UserName id={ask.reporter} /> asked <UserName id={ask.assignee} /> to fill this in ({ask.key}{ask.due ? `, due ${fmtDate(ask.due)}` : ""}).{ask.done ? " That request is already done." : ""}</p>}
      </header>
      <FillPanel q={q} request={request} response={response} />
    </div>
  );
}

// ---------- one response ----------
export function ResponsePage({ id }: { id: string }) {
  const [qr, setQr] = useState<QuestionnaireResponse | null>(null);
  const [form, setForm] = useState<Questionnaire | undefined>();
  const [missing, setMissing] = useState(false);
  const [links, setLinks] = useState<Map<string, Issue>>(new Map());
  const fhirOn = useShowFhir();
  const me = useStore((s) => s.me);
  const writable = useStore(canWrite);
  const spaces = useStore((s) => s.spaces);
  usePageSpace(form ? spaces.find((s) => s.id === spaceOf(form))?.key : undefined);
  useEffect(() => {
    setMissing(false);
    getResponse(id).then(async (r) => {
      setQr(r);
      setForm(r.questionnaire ? await resolveForm(r.questionnaire) : undefined);
      setLinks(await issueKeys([issueOf(r), requestOf(r)].filter(Boolean) as string[]));
    }).catch(() => setMissing(true));
  }, [id]);
  if (missing) return <div className="empty-state"><h2>Response not found</h2><p className="muted">It may have been deleted.<FhirOnly> There is no <code>QuestionnaireResponse/{id}</code>.</FhirOnly></p><Link to="/">Go home</Link></div>;
  if (!qr) return <div className="center-fill"><Spinner /></div>;
  const space = form ? spaces.find((s) => s.id === spaceOf(form)) : undefined;
  const author = authorOf(qr);
  const mine = Boolean(me && author === me);
  const canDelete = mine || Boolean(me && form && ownerOf(form) === me);
  const issue = issueOf(qr) ? links.get(issueOf(qr)!) : undefined;
  const request = requestOf(qr) ? links.get(requestOf(qr)!) : undefined;
  const remove = async () => {
    if (!confirm("Delete this response? This cannot be undone.")) return;
    if (await attempt("Could not delete the response", () => deleteWithComments(`QuestionnaireResponse/${qr.id}`).then(() => true))) {
      toast("Response deleted", "success");
      navigate(form ? `/forms/${form.id}?tab=responses` : "/");
    }
  };
  const crumbs = <>
    {space && <><SpacePath space={space} /><Link to={spaceFormsUrl(space.key)}>Forms</Link><span className="crumb-sep" aria-hidden>›</span></>}
    {form && <><Link to={`/forms/${form.id}?tab=responses`}>{formTitle(form)}</Link><span className="crumb-sep" aria-hidden>›</span></>}
    <span>Response</span>
  </>;
  const main = <>
    <ResponseView response={qr} questionnaire={form} authorName={responseAuthorName(qr)} showTitle={false} />
    <LinkedItems target={`QuestionnaireResponse/${qr.id}`} writable={writable} title="Linked issues" />
    <Activity kind={FORM_RESPONSE_KIND} target={`QuestionnaireResponse/${qr.id}`} version={qr.meta?.versionId} space={space?.key} writable={writable} />
  </>;
  const side = <>
    <div className="row wrap gap-sm side-status">
      {responseLozenge(qr.status)}
    </div>
    <div className="details">
      <div className="details-head">Details</div>
      <Field label="Form">{form ? <Link to={`/forms/${form.id}`} className="field-static">{formTitle(form)} · v{form.version}</Link> : fhirOn ? <span className="field-static mono small">{qr.questionnaire}</span> : <span className="field-static muted">Not found</span>}</Field>
      {requestOf(qr) && <Field label="Request"><span className="field-static">{request ? <><TypeIcon type="fill-form" /> <Link to={`/browse/${request.key}`}>{request.key}</Link> <StatusLozenge issue={request} /></> : fhirOn ? requestOf(qr) : <span className="muted">Deleted</span>}</span></Field>}
      {issueOf(qr) && <Field label="Became issue"><span className="field-static">{issue ? <><TypeIcon type={issue.type} tracker={issue.tracker} /> <Link to={`/browse/${issue.key}`}>{issue.key}</Link> <StatusLozenge issue={issue} /></> : fhirOn ? issueOf(qr) : <span className="muted">Deleted</span>}</span></Field>}
    </div>
  </>;
  return (
    <div className="page issue-page form-page">
      <DetailLayout kind={FORM_RESPONSE_KIND} item={qr} crumbs={crumbs} title={<h1 className="rv-title">{form ? formTitle(form) : "Response"}</h1>} main={main} side={side} onDelete={canDelete ? remove : undefined} agent={responseTarget({ response: qr, form })}
        actions={mine && form && (qr.status === "in-progress" || form.status === "active") && <Link to={fillUrl(form, { response: qr.id })} className="btn btn-sm">{qr.status === "in-progress" ? "Continue draft" : "Amend"}</Link>}
        space={space?.key} section={(id) => (form ? `“${findItem(form, id)?.item.text ?? id}”` : id)} />
    </div>
  );
}

// ---------- form requests ----------
/**
 * Ask someone to fill in a form: a fill-form issue (Task) in `space` (default: the form's space),
 * assigned to them, in the space's active sprint if there is one (so it is on the board), with
 * Task.input = the form's url|version. Resolves to the new issue, or undefined (the error is toasted).
 * The space's data must be loaded (loadSpace) for the sprint to be found.
 */
export async function requestFill(q: Questionnaire, opts: { assignee: string; space?: string; note?: string; due?: string }): Promise<Issue | undefined> {
  const space = opts.space ?? formSpaceKey(q);
  if (!space) throw new Error("The form has no space; pass opts.space");
  await loadSpace(space);
  const active = spaceDataOf(getState(), space)?.sprints.find((s) => s.state === "active");
  return createIssue(space, {
    type: "fill-form", summary: `Fill in “${formTitle(q)}”`, assignee: opts.assignee, sprint: active?.id,
    description: `${opts.note?.trim() ? `${opts.note.trim()}\n\n` : ""}Form: [${formTitle(q)}](/forms/${q.id}) (version ${q.version}).`,
    ...(opts.due ? { due: opts.due } : {}),
    raw: { input: requestInput(canonicalOf(q)) },
  });
}

/** "Ask someone to fill this": a fill-form Task in the form's space, assigned to the person asked. */
export function RequestDialog({ q, onClose, onDone }: { q: Questionnaire; onClose: () => void; onDone?: () => void }) {
  const spaces = useStore((s) => s.spaces);
  const [space, setSpace] = useState(formSpaceKey(q) ?? spaces[0]?.key);
  const data = useStore((s) => spaceDataOf(s, space));
  const people = useUserOptions().filter((o) => o.value);
  const [who, setWho] = useState<string | undefined>();
  const [note, setNote] = useState("");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { loadSpace(space); }, [space]);
  const active = data?.sprints.find((s) => s.state === "active");
  const submit = async () => {
    if (!who || busy) return;
    setBusy(true);
    const i = await requestFill(q, { space, assignee: who, note, due: due || undefined });
    setBusy(false);
    if (!i) return;
    toast(`Asked ${people.find((p) => p.value === who)?.label ?? who} to fill it in (${i.key})`, "success", { label: "View", run: () => setQuery("selectedIssue", i.key, false) });
    onDone?.();
    onClose();
  };
  const sp = spaces.find((s) => s.key === space);
  return (
    <Modal onClose={onClose} label="Ask someone to fill this" width={560}>
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div className="modal-head"><h2>Ask someone to fill this</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
        <div className="modal-body">
          <p className="muted small">They see it in their Inbox and on the board. It closes when they submit the form.</p>
          <div className="form-grid">
            <label>Person <span className="req">*</span></label>
            <Picker options={people} value={who} onPick={setWho} className="field-btn" width={300}>{who ? <><Avatar id={who} size={20} /> <UserName id={who} /></> : <span className="muted">Choose someone</span>}</Picker>
            <label>Space</label>
            <Picker options={spaces.map((p) => ({ value: p.key, label: `${p.name} (${p.key})` }))} value={space} onPick={setSpace} className="field-btn">{sp?.name ?? space}</Picker>
            <label htmlFor="rq-note">Message</label>
            <textarea id="rq-note" className="input" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional: why, and anything they should know" />
            <label htmlFor="rq-due">Due</label>
            <input id="rq-due" className="input narrow" type="date" value={due} onChange={(e) => setDue(e.target.value)} />
          </div>
          {active && <p className="muted small">It goes into the active sprint, {active.name}, so it shows on the board.</p>}
        </div>
        <div className="modal-foot">
          <div className="grow" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={!who || busy}>{busy ? "Asking…" : "Ask"}</button>
        </div>
      </form>
    </Modal>
  );
}

/** On a form-request issue: which form, and a way to fill it in (or the response that answered it). */
export function RequestPanel({ issue }: { issue: Issue }) {
  const [form, setForm] = useState<Questionnaire | null | undefined>(undefined);
  const canonical = requestedForm(issue.raw);
  useEffect(() => { if (canonical) resolveForm(canonical).then((f) => setForm(f ?? null)).catch(() => setForm(null)); else setForm(null); }, [canonical]);
  const answers = requestResponses(issue.raw);
  const me = useStore((s) => s.me);
  return (
    <div className="request-panel">
      <TypeIcon type="fill-form" />
      <div className="grow min0">
        <div><b>Form request:</b> <UserName id={issue.assignee} /> is asked to fill in {form ? <Link to={`/forms/${form.id}`}>{formTitle(form)}</Link> : form === null ? <span className="mono small">{canonical ?? "no form"}</span> : "…"}{form ? ` (version ${form.version})` : ""}.</div>
        {answers.length > 0 && <div className="small">Answered: {answers.map((r, k) => <React.Fragment key={r}>{k ? ", " : ""}<Link to={`/responses/${r.split("/")[1]}`}>response {r.split("/")[1].slice(0, 8)}</Link></React.Fragment>)}</div>}
      </div>
      {form && !issue.done && <Link to={fillUrl(form, { request: issue.id })} className={`btn btn-sm ${issue.assignee === me ? "btn-primary" : ""}`}>Fill out now</Link>}
    </div>
  );
}

/** Inbox: open form requests assigned to me. */
export function FormsToFill({ me }: { me: string }) {
  const [list, setList] = useState<Issue[] | null>(null);
  const [forms, setForms] = useState<Map<string, Questionnaire>>(new Map());
  const spaces = useStore((s) => s.spaces);
  useEffect(() => {
    let live = true;
    searchAll(`Task?owner=Practitioner/${me}&code=${encodeURIComponent(`${CS_ISSUE_TYPE}|fill-form`)}&status:not=completed,cancelled&_sort=-_lastUpdated&_count=50`).then(async (ts) => {
      const is = ts.map(taskToIssue);
      if (!live) return;
      setList(is);
      const cs = [...new Set(is.map((i) => requestedForm(i.raw)).filter(Boolean) as string[])];
      const found = await Promise.all(cs.map(async (c) => [c, await resolveForm(c).catch(() => undefined)] as const));
      if (live) setForms(new Map(found.filter(([, f]) => f) as [string, Questionnaire][]));
    }).catch(() => live && setList([]));
    return () => { live = false; };
  }, [me]);
  if (!list) return <Spinner />;
  if (!list.length) return <div className="empty-state small"><p className="muted">No forms to fill out. When someone asks you to fill one out, it shows up here.</p></div>;
  return (
    <div className="work-list">
      {list.map((i) => {
        const f = forms.get(requestedForm(i.raw) ?? "");
        const go = () => (f ? navigate(fillUrl(f, { request: i.id })) : setQuery("selectedIssue", i.key, false));
        return (
          <div key={i.id} className="work-row" role="button" tabIndex={0} onClick={go} onKeyDown={(e) => e.key === "Enter" && go()} aria-label={`Fill in ${f ? formTitle(f) : i.summary}`}>
            <TypeIcon type="fill-form" />
            <div className="grow min0">
              <div className="ellipsis">{f ? formTitle(f) : i.summary}</div>
              <div className="muted small ellipsis">{i.key} · {spaces.find((p) => p.id === i.space)?.name} · asked by <UserName id={i.reporter} />{i.due ? ` · due ${fmtDate(i.due)}` : ""}</div>
            </div>
            <span className="btn btn-sm btn-primary nowrap" aria-hidden>Fill out</span>
            <span className="muted small nowrap">{timeAgo(i.created)}</span>
          </div>
        );
      })}
    </div>
  );
}
