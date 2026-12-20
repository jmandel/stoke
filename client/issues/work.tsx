import { workflowRestriction, governingSpace, decisionDenial, errorMessage } from "./issueAccess";
import { DialogCancel } from "../ui/Dialog";
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  Edit3,
  ExternalLink,
  Eye,
  History,
  Link2,
  MessageSquare,
  UserRound,
  Workflow,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { issueTargetFor } from "../../src/agent/targets";
import { FIELD_LABEL } from "../../src/issuePatch";
import { onNotice, watchObject } from "../../src/live/client";
import {
  commToComment,
  issueToTask,
  PRIORITIES,
  resolutionName,
  stateName,
  statusLabel,
  supportsState,
  taskToIssue,
  transitionsFrom,
  typeName,
  votePerson,
  type Issue,
  type Tracker,
  type Transition,
} from "../../src/model";
import { isLegacyWiki } from "../../src/port/legacyWiki";
import { issueKeyPattern } from "../../src/wiki/issueMentions";
import { pageUrl } from "../../src/wiki/urls";
import { permitted } from "../../src/workflow/access";
import { checkGuard } from "../../src/workflow/engine";
import { pollBlock } from "../../src/workflow/poll";
import { dispositionHeading, proposedAction } from "../../src/workflow/preferred";
import { groupedReviews, reviewOf } from "../../src/workflow/review";
import { all, ApiError, instanceHistory, read, scopedWorkspace, write } from "../api";
import { IssuePage } from "../process/PageIssues";
import { ReadFailure } from "../ReadFailure";
import { useData, useLiveDetail, useSnapshot } from "../useData";
import { useSpaceAdminAccess } from "../useSpaceAdminAccess";
import { useViewCount } from "../useViewCount";
import { go, identify, layer, Link, notify, pin, useWorkspace } from "../workspace";
import { DispositionEvidence, dispositionKeys } from "./Disposition";
import { describeStep, issueHistory } from "./history";
import { IssuePages } from "./IssuePages";
import { PersonLink } from "./PersonLink";
import { Publication, useDeadline } from "./Publication";
import { ReviewContext, Rounds } from "./Reviews";
import { useDirectory } from "./useDirectory";

import { AgentButton } from "../Agent";
import { Attachments } from "../Attachments";
import { FormRequest } from "../forms/Forms";
import { Markdown } from "../Markdown";
import { Ballot } from "../process/Panels";
import { PriorNote } from "./Form";
import { IssueComments, useIssueComments } from "./IssueComments";
import { IssueRows, State } from "./Issues";
import { isProjection } from "./listing";
import { field, user, viewPath } from "./query";
import { Sheet } from "./tools";

import {
  cleared,
  loadEdit,
  resolveEdit,
  reviewEdit,
  type EditDraft,
  type EditField,
  type EditForm,
  type EditReview,
} from "./editIssue";
import { groupHistory } from "./reassignment";
import { ResponsibleGroup } from "./ResponsibleGroup";
import { guard } from "./transition";

import { PersonInput } from "./PersonInput";
import {
  decisionCache,
  decisionLabel,
  discoverActions,
  isProposal,
  type DecisionForm,
  type WorkflowActions,
} from "./workflowDecisions";
import { Answers, issueByKey, WorkflowForm } from "./WorkflowForm";
import { WorkflowMap } from "./WorkflowMap";
export { Bulk } from "./BulkEditor";
export { CreateIssue } from "./IssueCreate";
export { WorkflowMap };
function TriageAccess({ tracker }: { tracker: string }) {
  const { trackerRules, error, retry } = useSpaceAdminAccess();
  const canSwitch = useWorkspace(s => s.demoPicker && !s.signedIn);
  return (
    <div className="iq-triage-access">
      <span>This account can’t triage this issue.</span>
      {error && <ReadFailure retry={retry}>Couldn’t check access to tracker rules.</ReadFailure>}
      {trackerRules && <Link to={"/admin/spaces?view=rules&tracker=" + encodeURIComponent(tracker) + "&action=triage"}>Who can triage?</Link>}
      {canSwitch && <button className="button small" onClick={() => layer("account")}>Switch account</button>}
    </div>
  );
}

function FollowIssue({ code }: { code: string }) {
  const key = "issue:" + code;
  const following = useWorkspace(s => s.pins.includes(key));
  const [busy, setBusy] = useState(false);
  const label = following ? "Unfollow issue" : "Follow issue in Inbox";
  return (
    <button className="icon-button" title={label} aria-label={label} aria-pressed={following} disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          if (await pin(key, !following)) notify(following ? "Removed from followed issues" : "Following " + code + " in Inbox");
        } finally { setBusy(false); }
      }}>
      <Eye />
    </button>
  );
}

export function Detail({ code, compact = false, snapshot, revision = null }: { code: string; compact?: boolean; snapshot?: Issue; revision?: string | null }) {
  const d = useDirectory();
  // A projected row can supply the heading immediately, but never an edit form.
  const fixed = revision !== null;
  const [settled, settle] = useState(!compact);
  // Subscribe and revalidate when the reader stops stepping through rows.
  const pendingPreview = !settled && !!snapshot;
  const live = useLiveDetail(fixed || pendingPreview ? "" : code, (s) => issueByKey(code, s));
  const past = useSnapshot(fixed ? code + "#" + revision : "", async (signal) => {
    if (!revision || !/^Task\/[A-Za-z0-9.-]{1,64}\/_history\/[0-9]+$/.test(revision))
      throw Error("Invalid issue revision.");
    const record = taskToIssue(await read(revision, signal));
    if (record.key !== code || revision !== "Task/" + record.id + "/_history/" + record.versionId)
      throw Error("This revision does not match the linked issue.");
    return record;
  });
  const { data: loaded, error } = fixed ? past : live;
  const [saved, remember] = useState<Issue>();
  const i = saved?.key === code && (!loaded || Number(saved.versionId) > Number(loaded.versionId)) ? saved : loaded || snapshot;
  // Skip secondary requests and expensive Markdown parsing while stepping through results.
  useViewCount(!error && !fixed && settled && i?.key===code && i.id ? "Task/"+i.id : undefined);
  useEffect(() => {
    if (!compact) return;
    const timer = setTimeout(() => settle(true), 125);
    return () => clearTimeout(timer);
  }, [compact]);
  useEffect(() => {
    if (!i || fixed || pendingPreview) return;
    const target = "Task/" + i.id;
    const off = watchObject(target);
    const stop = onNotice((n) => {
      if (n.slot === "gap" || (n.slot === "object" && n.refs.some((r) => r === target || r.startsWith(target + "/")))) d.refresh();
    });
    return () => {
      stop();
      off();
    };
  }, [i?.id, fixed, pendingPreview]);
  const [edit, setEdit] = useState<Issue>(),
    [move, setMove] = useState<{ issue: Issue; move: Transition; decision: DecisionForm; actor: string }>();
  const [info, details] = useState(false);
  if (error && !loaded)
    return (
      <div className="iq-empty">
        <p role="alert">{error}</p>
        {!fixed && <button className="button small" onClick={d.refresh}>Retry</button>}{" "}
        <Link to="/issues">Back to issues</Link>
      </div>
    );
  if (!i) return <div className="spinner" />;
  const tr = d.trackers.find((t) => t.id === i.tracker);
  const sp = governingSpace(d.spaces, i);
  if (!tr) return <p>Tracker unavailable.</p>;
  if (isProjection(i)) {
    if (loaded) return <p role="alert">Could not load the complete issue. Refresh and try again.</p>;
    return (
      <article className="iq-detail iq-mini" aria-busy="true">
        <header className="iq-line">
          <Link to={"/t/" + tr.key}>{tr.key}</Link>
          <ChevronRight />
          <Link className="mono" to={"/browse/" + i.key}>{i.key}</Link>
        </header>
        <h1>{i.summary}</h1>
        <div className="iq-flow"><State i={i} /></div>
      </article>
    );
  }
  const refreshWarning = error && (
    <p role="alert">Couldn’t refresh this issue. Showing the last loaded version.{" "}
      <button className="button small" type="button" onClick={d.refresh}>Retry</button>
    </p>
  );
  const currentPath = "/browse/" + i.key;
  const path = currentPath + (fixed ? "?revision=" + revision : "");
  const editable = async () => {
    if (await identify()) setEdit(i);
  };
  const scope = tr.key === "PSS" && i.type === "project-scope-statement";
  const heading = dispositionHeading(tr, i);
  const proposed = heading === "Proposed disposition";
  const fields = tr.fields.filter((f) => f.key !== "workgroup" && i.fields[f.key]?.length && !(heading && dispositionKeys.has(f.key)));
  const facts = (!compact || info) && (
    <aside className="iq-facts">
      <div className="iq-line">
        <h3>Details</h3>
      </div>
      <dl>
        <dt>Assignee</dt>
        <dd className="iq-person">
          <PersonLink id={i.assignee} avatar fallback="Unassigned"/>
        </dd>
        <dt>Reporter</dt>
        <dd className="iq-person">
          <PersonLink id={i.reporter} avatar/>
        </dd>
        <dt>Priority</dt>
        <dd>{field(i, "priority", d)}</dd>
        <dt>Type</dt>
        <dd>{field(i, "type", d)}</dd>
        {!i.placement && <>
          <dt>Space</dt>
          <dd>{sp ? <Link to={"/s/" + sp.key}>{sp.name}</Link> : i.space}</dd>
        </>}
        <dt>Labels</dt>
        <dd>{i.labels.length ? i.labels.map((v,n)=><span key={v}>{n?", ":""}<Link to={viewPath("labels = "+JSON.stringify(v)+" ORDER BY updated DESC")}>{v}</Link></span>) : "—"}</dd>
        {i.resolution && !heading && (
          <>
            <dt>Disposition</dt>
            <dd>{field(i, "resolution", d)}</dd>
          </>
        )}
        {["due", "created", "updated", "resolved"].map(
          (k) =>
            field(i, k, d) && (
              <div className="iq-dl" key={k}>
                <dt>{k}</dt>
                <dd>{new Date(field(i, k, d)).toLocaleDateString()}</dd>
              </div>
            ),
        )}
      </dl>
      {fields.length > 0 && (
        <>
          <h3>Tracker fields</h3>
          <dl>
            {fields.map((f) => (
              <div key={f.key} className="iq-dl">
                <dt>{proposed && f.key === "appliedforversion" ? "Proposed version" : f.name}</dt>
                <dd>{f.type === "markdown" ? <Markdown text={i.fields[f.key].join("\n")} /> : f.type==="link"||f.key==="relatedurl"?i.fields[f.key].map((value,n)=><div key={n}>
                  {isLegacyWiki(value)?value+" (defunct wiki)":/^https?:\/\/[^\s]+$/i.test(value)&&URL.canParse(value)?<a href={value} target="_blank" rel="noreferrer">{value}</a>:value}
                </div>):["votemover","voteseconder"].includes(f.key)?i.fields[f.key].map((value,n)=>{
                  const id=votePerson(i.raw,f.key,value);
                  return <div key={n}><PersonLink id={id} display={value}/></div>
                }) : f.type === "issue" ? i.fields[f.key].map((value, n) => (
                  <div key={n}>{/^[A-Z][A-Z0-9_]*-\d+$/.test(value)
                    ? <Link to={"/browse/" + value + (/^BALLOT-\d+$/.test(value) ? "?tab=ballot" : "")}>{value}</Link>
                    : value}</div>
                )) : f.valueSet || ["specification","relatedartifacts","organization","orgcategory","raisedinversion","relatedpages","ballotcycle","ballotproduct"].includes(f.key) ?
                  i.fields[f.key].map((value,n)=><div key={n}><Link title={"Find issues for "+value} to={viewPath("tracker = "+tr.key+" AND "+f.key+" = "+JSON.stringify(value)+" ORDER BY updated DESC",["key","summary","status","resolution","updated"])}>{value}</Link></div>)
                  : i.fields[f.key].map(value=>isLegacyWiki(value) ? value+" (defunct wiki)" : value).join(", ")}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      <a href={"/fhir/" + (revision ?? "Task/" + i.id)} target="_blank" rel="noreferrer" className="iq-more">
        Task · version {i.versionId} <ExternalLink />
      </a>
    </aside>
  );
  return (
    <article className={"iq-detail" + (compact ? " iq-mini" : " page-frame")}>
      {!edit && !move && refreshWarning}
      <header className="iq-line">
        <Link to={"/t/" + tr.key}>{tr.key}</Link>
        <ChevronRight />
        <Link className="mono" to={path}>
          {i.key}
        </Link>
        <span className="iq-spacer" />
        {!fixed && <FollowIssue code={i.key} />}
        <button
          className="icon-button"
          title="Copy issue link"
          onClick={() =>
            navigator.clipboard.writeText(!compact && new URLSearchParams(location.search).has("tab") ? location.href : location.origin + path).then(
              () => notify("Link copied"),
              () => notify("Could not copy link", "error"),
            )
          }
        >
          <Link2 />
        </button>
        {fixed ? <Link className="button small" to={currentPath}>Open current issue</Link> : (
          <>
            {i.placement && loaded && settled && scopedWorkspace && d.me && i.versionId &&
              <CommunityEdit key={JSON.stringify([d.me, i.id])} issue={i} done={remember} />}
            {!i.placement && (
              <button className="button small quiet" aria-label="Edit" title="Edit issue" onClick={editable}>
                <Edit3 /> Edit
              </button>
            )}
            <AgentButton
              target={issueTargetFor({ task: i.raw, key: i.key, summary: i.summary, tracker: tr, spaceKey: sp?.key, spaceId: i.space })}
            />
          </>
        )}
      </header>
      {!fixed && i.parent && <Reference type={i.type==="ballot-vote"?"Ballot submission":"Parent"} id={i.parent} />}
      <h1>{i.summary}</h1>
      {fixed ? (
        <div className="iq-flow">
          <strong>Snapshot · revision {i.versionId}</strong>
          <span>{statusLabel(tr, i, { stateOnly: true })}</span>
          <small>Read only · Issue fields at this revision</small>
          {i.placement && <ResponsibleGroup issue={i} />}
        </div>
      ) : (
        <>
          <IssuePage task={i.raw} />
          <ReviewContext issue={i} />
          <WorkflowBar key={i.id} issue={i} tracker={tr} ready={!!loaded && settled}
            done={loaded ? remember : undefined}
            openForm={(move, decision) => setMove({ issue: i, move, decision, actor: d.me })} />
          {tr.workflowKey==="fmg"&&i.type==="publication-request"&&<Publication issue={i}/> }
        </>
      )}
      {fixed && <Disposition issue={i} tracker={tr} />}
      <div className="iq-body">
        <div className="iq-story">
          {compact && (
            <>
              <button className="iq-option" aria-expanded={info} onClick={() => details(!info)}>
                <UserRound />
                <span className="iq-spacer">{i.placement && !i.assignee ? "No individual assignee" : user(d, i.assignee)}</span>
                <small>{info ? "Hide details" : "Show details"} <ChevronDown /></small>
              </button>
              {info && facts}
            </>
          )}
          {!fixed && <FormRequest issue={i} />}
          {!fixed && scope && settled && <LinkedRequests issue={i} />}
          {(fixed || i.description!==reviewOf(i.raw)?.question)&&<>
            <h3>Description</h3>
            {!settled && i.description?.length > 3000
              ? <p className="muted" aria-busy="true">Loading description…</p>
              : i.description ? <Markdown text={i.description} /> : <p className="muted">No description.</p>}
          </>}
          {i.sourceAttachmentUnavailable && (
            <p className="muted">An attachment from the original issue is unavailable in this import.</p>
          )}
          {!fixed && settled && (
            <>
              <Ballot issue={i} />
              <Attachments subject={"Task/" + i.id} />
              <IssueLinks key={i.id} issue={i} scope={scope} compact={compact} />
              <Discussion key={i.id} issue={i} compact={compact} />
            </>
          )}
        </div>
        {!compact && facts}
      </div>
      {edit && !i.placement && <Edit issue={edit} tracker={tr} close={() => setEdit(undefined)} warning={refreshWarning} />}
      {move && !fixed && move.issue.id === i.id && move.actor === d.me && (
        <Sheet className="iq-form-sheet" width={630} title={decisionLabel(tr, move.issue, move.move)} close={() => setMove(undefined)}>
          {refreshWarning}
          <WorkflowForm
            issue={move.issue}
            decision={move.decision}
            move={move.move}
            tracker={tr}
            space={sp}
            done={(next) => {
              const status = stateName(tr, next.status);
              const result = next.status === move.issue.status ? "remains " + status : "moved to " + status;
              remember(next);
              setMove(undefined);
              notify(move.move.code==="tsc-vote"?"Vote saved · "+i.key:(isProposal(tr, move.move, i) ? "Proposal saved" : i.key + " updated") + " · " + result);
              d.refresh();
            }}
          />
        </Sheet>
      )}
    </article>
  );
}

/** A Task.partOf link proves a request belongs to a scope. It does not
 * establish the roster, a common review round or a reviewed revision. */
function LinkedRequests({ issue }: { issue: Issue }) {
  const d = useDirectory();
  const { data: children, error } = useData("linked-" + issue.id, async (signal) => {
    const rows = await all("Task?part-of=Task/" + issue.id + "&_count=100", signal);
    return rows.map(taskToIssue).sort((a, b) => Number(a.done) - Number(b.done) || a.key.localeCompare(b.key, undefined, { numeric: true }));
  });
  const { separate: data, rounds } = groupedReviews(children ?? []);
  const approvals = data?.filter((i) => i.type === "pss-approval") ?? [];
  const waiting = approvals.filter((i) => i.status === "review");
  const outcomes = ["agreed", "disagreed", "opted-out", "done"]
    .map((status) => ({ status, count: approvals.filter((i) => i.status === status).length }))
    .filter((x) => x.count);
  return (
    <section className="iq-linked">
      <Rounds issue={issue} rounds={rounds} />
      {error ? (
        <p role="alert">{error}</p>
      ) : !children ? (
        <p className="muted">Loading requests…</p>
      ) : data.length > 0 && (
        <>
          <h4>Requests without a recorded round</h4>
          <div className="iq-review-totals">
            <b>
              {approvals.length} linked approval{approvals.length === 1 ? "" : "s"}
            </b>
            {waiting.length > 0 && (
              <Link to={viewPath("key IN ("+waiting.map(i=>i.key).join(", ")+")", ["key", "summary", "status"])}>
                {waiting.length} awaiting response
              </Link>
            )}
            {outcomes.map((x) => (
              <span key={x.status}>
                {x.count} {x.status === "opted-out" ? "opted out" : x.status}
              </span>
            ))}
          </div>
          {data.length > 0 && (
            <>
              <div className="iq-linked-rows">
                {data.map((i) => (
                  <Link key={i.key} className="iq-linked-row" to={"/browse/" + i.key}>
                    <span className="mono">{i.key}</span>
                    <span>
                      {i.type !== "pss-approval" && <small>{field(i, "type", d)} · </small>}
                      {i.summary}
                    </span>
                    <State i={i} />
                  </Link>
                ))}
              </div>
              <Link className="iq-more" to={viewPath("key IN ("+data.map(i=>i.key).join(", ")+")", ["key", "summary", "type", "status"])}>
                All {data.length} linked issues
              </Link>
            </>
          )}
          <small>Counts cover linked requests only. The parent link does not identify a review round or scope revision.</small>
        </>
      )}
    </section>
  );
}
function IssueLinks({issue,scope,compact}:{issue:Issue;scope:boolean;compact:boolean}) {
  const section=useRef<HTMLElement>(null);
  const [ready,load]=useState(!compact);
  const href=useWorkspace(s=>s.href);
  const target=new URL(href,location.origin).searchParams.get("tab");
  useEffect(()=>{
    if (!compact && (target==="pages" || target==="links")) section.current?.scrollIntoView({block:"start"});
  },[compact,target]);
  // Don't start full-text searches while stepping through offscreen previews.
  useEffect(()=>{
    if (ready) return;
    const observer=new IntersectionObserver(entries=>{
      if (entries.some(e=>e.isIntersecting)) load(true);
    });
    observer.observe(section.current!);
    return ()=>observer.disconnect();
  },[ready]);
  return <section ref={section} className="iq-links">
    <h3>Links</h3>
    {issue.links.map((l,n)=><Reference key={n} type={l.type} id={l.target}/>)}
    {ready && !scope && issue.type!=="ballot-submission" && <IssueRows query={"parent = "+issue.key} limit={6} heading="Subtasks" />}
    {ready && issueKeyPattern.test(issue.key) && <IssuePages issueKey={issue.key}/>}
    {!ready && <span/>}
  </section>;
}

function Reference({ type, id }: { type: string; id: string }) {
  const path = id.includes("/") ? id : "Task/" + id;
  const { data: value, error } = useData(path, (s) => read(path, s));
  if (error || !value)
    return (
      <p>
        {type} · {id}
      </p>
    );
  if (value.resourceType !== "Task")
    return (
      <p>
        {type} · <Link to={pageUrl(value)}>{value.title || id}</Link>
      </p>
    );
  const i = taskToIssue(value);
  return (
    <p>
      {type} ·{" "}
      <Link to={"/browse/" + i.key} title={i.summary}>
        {i.key} {i.type==="ballot-definition"?i.fields.ballotcycle?.[0]:i.summary}
      </Link>
    </p>
  );
}

// Keep the opened form independent of later permission probes and live changes.
// The server still checks the original actor, Task version and authority on save.
function CommunityEdit({ issue, done }: { issue: Issue; done: (next: Issue) => void }) {
  const { me, refresh } = useDirectory();
  const { data, error } = useData(issue.id + "#" + issue.versionId, signal => loadEdit(issue, me, signal));
  const [form, open] = useState<EditForm>();
  return <>
    {data && <button className="button small quiet" aria-label="Edit" title="Edit issue" onClick={() => open(data)}>
      <Edit3 /> Edit
    </button>}
    {error && !form && <button className="button small quiet" title="Couldn’t check edit access" onClick={refresh}>Retry edit check</button>}
    {form && issue.id === form.issue.id && form.actor === me &&
      <IssueEditSheet form={form} current={issue} done={done} close={() => open(undefined)} />}
  </>;
}

function IssueEditSheet({ form: opened, current, done, close }: {
  form: EditForm; current: Issue; done: (next: Issue) => void; close: () => void;
}) {
  const { me, users, refresh } = useDirectory();
  const [review, update] = useState<EditReview>({ form: opened, draft: opened.initial, conflicts: [] });
  const { form, draft, conflicts } = review;
  const [stale, markStale] = useState(false);
  const [loading, load] = useState(false);
  const reviewController = useRef<AbortController | null>(null);
  useEffect(() => () => reviewController.current?.abort(), []);
  const reviewStatus = useRef<HTMLParagraphElement>(null);
  const [pending, retain] = useState<ReturnType<EditForm["begin"]>>();
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const alert = useRef<HTMLParagraphElement>(null);
  const people = useId();
  const who = draft.assignee;
  const locked = busy || loading || !!pending || !!conflicts.length;
  const changed = stale || Number(current.versionId) > Number(form.issue.versionId);
  const currentActor = () => me === form.actor && me === useWorkspace.getState().me;
  const patch = (value: Partial<EditDraft>) => {
    update({ ...review, draft: { ...draft, ...value } });
    fail("");
  };
  const clear = (field: "description" | "assignee" | "labels", text: string) => form.canClear(field) &&
    <label className="iq-check">
      <input type="checkbox" checked={!!draft.clear[field]} onChange={e => patch({ clear: { ...draft.clear, [field]: e.target.checked } })}/>
      {text}
    </label>;
  function report(message: string) {
    fail(message);
    requestAnimationFrame(() => alert.current?.focus());
  }
  async function reviewLatest() {
    if (locked || !currentActor()) return;
    const controller = new AbortController();
    reviewController.current = controller;
    load(true);
    fail("");
    try {
      const next = await reviewEdit(form, draft, controller.signal);
      if (!currentActor() || controller.signal.aborted) return;
      update(next);
      markStale(false);
      refresh();
      requestAnimationFrame(() => reviewStatus.current?.focus());
    } catch (e) {
      if (currentActor() && !controller.signal.aborted)
        report(e instanceof ApiError && [401,403,404].includes(e.status)
          ? "Edit access is no longer available. Your draft is still here."
          : e instanceof TypeError ? "Couldn’t load the latest issue. Your draft is still here." : errorMessage(e));
    } finally { load(false); }
  }
  function display(value: EditDraft, field: EditField) {
    if (cleared(value,field)) return field === "assignee" ? "Unassign" : "Clear " + field;
    if (field === "type") return form.types.find(t => t.code === value.type)?.name || opened.types.find(t => t.code === value.type)?.name || value.type;
    if (field === "priority") return PRIORITIES.find(p => p.id === value.priority)?.name || value.priority;
    if (field === "assignee" && users.has(value.assignee)) return users.get(value.assignee)?.name + " · " + value.assignee;
    return value[field] || "Empty";
  }
  async function save() {
    if (busy || loading || conflicts.length || (changed && !pending) || !currentActor()) return;
    let submit = pending;
    if (!submit) {
      if (!draft.clear.assignee && who && who !== form.initial.assignee && !users.has(who))
        return report("Select an account ID from the directory.");
      try { submit = form.begin(draft); }
      catch (e) { return report(errorMessage(e)); }
    }
    wait(true);
    fail("");
    try {
      const next = await submit();
      if (!currentActor()) return;
      if (!next) throw Error("Unconfirmed edit");
      done(next);
      close();
      refresh();
      notify("Saved " + next.key);
    } catch (e) {
      if (!currentActor()) return;
      if (!(e instanceof ApiError) || e.status >= 500 || [408,429].includes(e.status)) {
        retain(() => submit);
        report("Couldn’t confirm the save. Retry the same changes or check the issue history.");
      } else {
        retain(undefined);
        if ([409,412].includes(e.status)) markStale(true);
        else report([401,403,404].includes(e.status) ? "You no longer have access to edit this issue. Your draft is still here." : e.message);
      }
    } finally { wait(false); }
  }
  function dismiss() {
    if (busy) return;
    if (pending) refresh();
    close();
  }
  return (
    <Sheet className="iq-form-sheet" title={"Edit " + form.issue.key} width={670} close={dismiss} busy={busy}>
      <form className="iq-form" onSubmit={e => { e.preventDefault(); void save(); }}>
        {form !== opened && (
          <section className="iq-reviewed-scope">
            <p role="status" tabIndex={-1} ref={reviewStatus}>
              Reviewing version {form.issue.versionId}. {conflicts.length
                ? "Choose a value for each field that changed in both drafts."
                : "Your edits are here alongside the latest changes. Nothing has been saved yet."}
            </p>
            {conflicts.map(field => {
              const label = field === "labels" ? "Labels" : field === "type" ? "Type" : FIELD_LABEL[field];
              const blocked = field === "type" && !form.types.some(t => t.code === draft.type)
                ? "This type is no longer available for the issue’s current state."
                : field === "description" && draft.clear.description && !form.canClear(field)
                  ? "The new description has other notes or metadata. It can no longer be cleared."
                  : "";
              return <fieldset key={field} aria-label={label + " conflict"}>
                <legend><strong>{label}</strong></legend>
                <div className="iq-fields">
                  <div>
                    <small>Your draft</small>
                    <p>{display(draft, field)}</p>
                    <button type="button" className="button small" disabled={!!blocked}
                      onClick={() => update(resolveEdit(review, field, "mine"))}>Keep mine</button>
                    {blocked && <p>{blocked}</p>}
                  </div>
                  <div>
                    <small>Latest</small>
                    <p>{display(form.initial, field)}</p>
                    <button type="button" className="button small"
                      onClick={() => update(resolveEdit(review, field, "latest"))}>Use latest</button>
                  </div>
                </div>
              </fieldset>;
            })}
          </section>
        )}
        <fieldset className="iq-editor" disabled={locked}>
          <label>
            Summary
            <input data-initial-focus className="input" required value={draft.summary} onChange={e => patch({summary:e.target.value})}/>
          </label>
          <div>
            <label>
              Description
              <textarea className="input" rows={6} disabled={draft.clear.description} value={draft.description}
                onChange={e => patch({description:e.target.value})}/>
            </label>
            {clear("description","Clear description")}
          </div>
          <div className="iq-fields">
            <div>
              <label>
                Assignee
                <input className="input" type="search" list={people} value={who} placeholder="Unassigned"
                  disabled={draft.clear.assignee} onChange={e => patch({assignee:e.target.value})}/>
              </label>
              <datalist id={people}>{[...users.values()]
                .filter(u => [u.id,u.name,u.login].some(s => s?.toLowerCase().includes(who.toLowerCase())))
                .slice(0,70).map(u => <option key={u.id} value={u.id}>{u.name}</option>)}</datalist>
              {users.has(who) && !draft.clear.assignee && <small>{users.get(who)?.name}</small>}
              {clear("assignee","Unassign")}
            </div>
            {form.types.length > 1 && <label>
              Type
              <select className="input" value={draft.type} onChange={e => patch({type:e.target.value})}>
                {form.types.map(t => <option key={t.code} value={t.code}>{t.name}</option>)}
              </select>
            </label>}
            <label>
              Priority
              <select className="input" value={draft.priority} onChange={e => patch({priority:e.target.value})}>
                {PRIORITIES.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          </div>
          <div>
            <label>
              Labels
              <textarea className="input" rows={2} disabled={draft.clear.labels} placeholder="One label per line"
                value={draft.labels} onChange={e => patch({labels:e.target.value})}/>
            </label>
            {clear("labels","Clear labels")}
          </div>
        </fieldset>
        {error && <p tabIndex={-1} ref={alert} role="alert">{error}</p>}
        <div className="iq-actions">
          {changed && !pending && !busy && !conflicts.length && <>
            <span role="alert" className="iq-spacer">This issue changed. Your draft is still here.</span>
            <button className="button" type="button" disabled={loading} onClick={reviewLatest}>
              {loading ? "Checking…" : "Review latest"}
            </button>
          </>}
          <DialogCancel disabled={busy}>{pending ? "Check issue" : "Cancel"}</DialogCancel>
          <button className="button primary" type="submit" disabled={busy || loading || !!conflicts.length || (changed && !pending)}>{busy ? "Saving…" : pending ? "Retry save" : "Save"}</button>
        </div>
      </form>
    </Sheet>
  );
}

function Edit({ issue: i, tracker: t, close, warning }: { issue: Issue; tracker: Tracker; close: () => void; warning?: ReactNode }) {
  const d = useDirectory();
  const editableFields = t.fields.filter(f => f.key !== "workgroup" && !t.locked.includes(f.key));
  const authority=d.spaces.find(space=>space.id===i.space)?.authority;
  const text=!["FHIR","CDA"].includes(t.key)||permitted(authority,d.me,"edit-text");
  const assign=!["FHIR","CDA"].includes(t.key)||permitted(authority,d.me,"assign-group");
  const [current, update] = useState(i),
    [assignee, set] = useState(i.assignee || ""),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const [link, connect] = useState(""),
    [labels, tag] = useState(i.labels.join(", "));
  const patch = (p: Partial<Issue>) => update({ ...current, ...p });
  async function save() {
    if (busy) return;
    wait(true);
    try {
      const owner = assignee.trim()
        ? d.users.get(assignee) || [...d.users.values()].find((u) => u.name === assignee || u.login === assignee)
        : undefined;
      if (assignee.trim() && !owner) throw Error("Select a person from the directory or leave assignee blank.");
      const next = {
        ...current,
        assignee: owner?.id,
        labels: [
          ...new Set(
            labels
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean),
          ),
        ],
        modifiedBy: d.me,
        updated: new Date().toISOString(),
      };
      if (link.trim()) {
        const target = await issueByKey(link.trim().toUpperCase());
        if (target.id === i.id) throw Error("Choose a different issue.");
        next.links = [...next.links, { target: target.id, type: "relates to" }];
      }
      await write("PUT", "Task/" + i.id, issueToTask(next, t), guard(i));
      notify("Saved " + i.key);
      close();
      d.refresh();
    } catch (e) {
      fail(errorMessage(e));
    } finally {
      wait(false);
    }
  }
  return (
    <Sheet className="iq-form-sheet" title={"Edit " + i.key} width={670} close={close} busy={busy}>
      {warning}
      <form
        className="iq-editor"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        {!text && <small>Only a co-chair of the responsible group or an issue administrator can edit the submitted text and assignment.</small>}
        <label>
          Summary
          <input className="input" readOnly={!text} required value={current.summary} onChange={(e) => patch({ summary: e.target.value })} />
        </label>
        <label>
          Description
          <textarea rows={6} readOnly={!text} className="input" value={current.description} onChange={(e) => patch({ description: e.target.value })} />
        </label>
        <div className="iq-fields">
          <label>
            Assignee
            {assign ? <PersonInput value={assignee} set={set} /> : <input className="input" readOnly value={d.users.get(assignee)?.name||assignee||"Unassigned"} />}
          </label>
          <label>
            Responsible space
            <select className="input" disabled={!assign} value={current.space} onChange={(e) => patch({ space: e.target.value })}>
              {d.spaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
          {!t.requiresPage && t.types.some((x) => x.pickable && x.code === current.type) && (
            <label>
              Type
              <select className="input" value={current.type} onChange={(e) => patch({ type: e.target.value })}>
                {t.types
                  .filter((x) => x.pickable && supportsState(t, current.status, x.code))
                  .map((x) => (
                    <option key={x.code} value={x.code}>
                      {x.name}
                    </option>
                  ))}
              </select>
            </label>
          )}
          <label>
            Priority
            <select className="input" value={current.priority} onChange={(e) => patch({ priority: e.target.value as Issue["priority"] })}>
              {PRIORITIES.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Due date
            <input className="input" type="date" value={current.due || ""} onChange={(e) => patch({ due: e.target.value || undefined })} />
          </label>
          <label>
            Labels, separated by commas
            <input className="input" value={labels} onChange={(e) => tag(e.target.value)} />
          </label>
          <label>
            Link related issue
            <input placeholder="Issue key" className="input" value={link} onChange={(e) => connect(e.target.value)} />
          </label>
        </div>
        {!!editableFields.length && <details>
          <summary>Tracker fields</summary>
          {editableFields.map((f) => {
              const setValues = (v: string) => patch({ fields: { ...current.fields, [f.key]: v.split("\n") } });
              const v = current.fields[f.key]?.join("\n") || "";
              return (
                <label key={f.key}>
                  {f.name}
                  {f.multiple ? " · one per line" : ""}
                  {f.options?.length && !f.multiple ? (
                    <select className="input" value={v} onChange={(e) => setValues(e.target.value)}>
                      <option value="">None</option>
                      {f.options.map((o) => (
                        <option key={o}>{o}</option>
                      ))}
                    </select>
                  ) : (
                    <textarea
                      className="input"
                      value={v}
                      rows={f.multiple || f.type === "markdown" ? 3 : 1}
                      onChange={(e) => setValues(e.target.value)}
                    />
                  )}
                </label>
              );
            })}
        </details>}
        {error && <p role="alert">{error}</p>}
        <div className="iq-actions">
          <DialogCancel disabled={busy}>Cancel</DialogCancel>
          <button className="button primary" disabled={busy}>
            Save changes
          </button>
        </div>
      </form>
    </Sheet>
  );
}
function Discussion({ issue: i, compact }: { issue: Issue; compact: boolean }) {
  const d = useDirectory();
  const href = useWorkspace(s=>s.href);
  const requested = compact ? null : new URL(href,location.origin).searchParams.get("tab");
  type Tab = "discussion" | "history";
  const [localTab,choose] = useState<Tab>("discussion");
  const tab = compact ? localTab : requested==="history" ? requested : "discussion";
  const tabs = useRef<HTMLDivElement>(null);
  const initial = useRef(!compact && tab!=="discussion");
  useEffect(()=>{
    if (!initial.current) return;
    initial.current=false;
    tabs.current?.scrollIntoView({block:"start"});
  },[]);
  function setTab(next:Tab) {
    if (compact) return choose(next);
    const url=new URL(location.href);
    if (next==="discussion") url.searchParams.delete("tab");
    else url.searchParams.set("tab",next);
    go(url.pathname+url.search,true);
  }
  const history = tab === "history";
  const target = "Task/" + i.id;
  const [search, filter] = useState("");
  const { data: records, error: historyError } = useData(history ? target + "-records" : "", async (s) => {
    const [changes, forms] = await Promise.all([
      all("Provenance?target=" + target + "&_count=200", s),
      all("QuestionnaireResponse?subject=" + target + "&_count=200", s),
    ]);
    return issueHistory(target, changes, forms);
  });
  const tracker = d.trackers.find(t => t.id === i.tracker);
  const links = records?.links.filter(link =>
    ("ballot " + link.key + " " + (link.action === "add" ? "added" : "removed") + " " + link.history).toLowerCase().includes(search.trim().toLowerCase()));
  const { data: value, error } = useData(history ? target + "-versions" : "", (s) =>
    instanceHistory(target, s),
  );
  const comments = useIssueComments(target);
  const versions = history ? (value ?? []).map(taskToIssue) : [];
  const timeline = history ? [
    ...versions.map((version,n) => ({
      at: records?.native.get(version.versionId || "")?.recorded || version.updated,
      version, prev: versions[n+1],
    })),
    ...(records?.timeline ?? []),
    ...(comments.data ?? []).map(commToComment).map(comment => ({at:comment.created,comment})),
  ].sort((a,b) => Date.parse(b.at) - Date.parse(a.at)) : [];
  return (
    <div className="iq-notes">
      <div ref={tabs} className="iq-line iq-note-tabs">
        <button className="button quiet" aria-pressed={tab==="discussion"} onClick={() => setTab("discussion")}>
          <MessageSquare />
          Discussion
        </button>
        <button className="button quiet" aria-pressed={history} onClick={() => setTab("history")}>
          <History />
          History
        </button>
      </div>
      <div hidden={tab!=="discussion"}><IssueComments key={target} issue={i} comments={comments} visible={tab==="discussion"} /></div>
      {error && <p role="alert">{error}</p>}
      {history && (
        <input
          className="input"
          type="search"
          value={search}
          onChange={(e) => filter(e.target.value)}
          placeholder="Filter history and comments"
        />
      )}
      {history && <Link to={"/analytics?target="+target}>Activity history</Link>}
      {history && historyError && <p role="alert">{historyError}</p>}
      {history && (!value || !records) && !error && !historyError && <p role="status">Loading history…</p>}
      {history && comments.error && <p role="alert">{comments.error}</p>}
      {timeline.map(entry => {
        if ("deletion" in entry) {
          const {id, version, author, display} = entry.deletion;
          const label = "Deleted version " + version;
          if (search && !(label + " " + (author ? user(d, author) : display)).toLowerCase().includes(search.toLowerCase())) return null;
          return <div key={"deletion-"+id} className="iq-history-comment">
            <b>{label}</b><br/>
            <small>{author ? <PersonLink id={author}/> : display} · {new Date(entry.at).toLocaleString()}</small>
          </div>;
        }
        if ("comment" in entry) {
          const c = entry.comment;
          if (search && !["comment",user(d,c.author),c.body].join(" ").toLowerCase().includes(search.toLowerCase())) return null;
          return <details key={"comment-"+c.id} className="iq-history-comment">
            <summary>
              <b>Comment</b> · {c.body.length > 180 ? c.body.slice(0,180).replace(/\s+\S*$/, "")+"…" : c.body}
              <br/><small><PersonLink id={c.author}/> · {new Date(c.created).toLocaleString()}</small>
            </summary>
            <Link to={"/browse/"+i.key+"?comment="+c.id}>Open in discussion</Link>
            <Markdown text={c.body} recipients={c.raw?.recipient}/>
          </details>;
        }
        if ("version" in entry) {
          const {version, prev} = entry;
          const event = records?.native.get(version.versionId || "");
          const person = event?.systemAgent || user(d, version.modifiedBy || version.reporter);
          const keys = [
            "summary",
            "description",
            "status",
            "assignee",
            "labels",
            "priority",
            "reporter",
            "type",
            "resolution",
            "due",
            "space",
            ...(version.placement || prev?.placement ? ["Responsible group"] : []),
            "links",
            ...new Set([...Object.keys(version.fields), ...Object.keys(prev?.fields || {})].map((f) => "field:" + f)),
          ];
          const text = (x: Issue, key: string) =>
            key === "Responsible group" ? groupHistory(x, d.spaces) :
            key === "status" && x.placement ? statusLabel(d.trackers.find(t => t.id === x.tracker), x, { stateOnly: true }) :
            key === "description" ? x.description : key === "links" ? x.links.map((l) => l.type + " " + l.target).join(", ") : field(x, key, d);
          const changes = keys.flatMap((k) => {
            const from = prev ? text(prev, k) : "",
              to = text(version, k);
            if (from === to || (!prev && !to)) return [];
            const label = d.trackers.find((t) => t.id === version.tracker)?.fields.find((f) => "field:" + f.key === k)?.name ||
              (k === "status" ? "Status" : k === "resolution" ? "Resolution" : k);
            return [{ label, from, to }];
          });
          const label =
            (event?.form || event?.systemAgent ? event?.label?.replace(/^scripts\/[\w.-]+:\s*/, "") : undefined) || (!prev ? (i.id.startsWith("jira-") ? "Imported snapshot" : "Created issue") : changes.map((c) => c.label).join(", ") || "Edited issue");
          if (search && !(person + " " + label + " " + JSON.stringify([changes,event?.form?.item])).toLowerCase().includes(search.toLowerCase())) return null;
          return (
            <details key={version.versionId}>
              <summary>
                <b>
                  v{version.versionId} · {label}
                </b>
                <br />
                <small>
                  {event?.systemAgent || <PersonLink id={version.modifiedBy || version.reporter}/>} · {new Date(event?.recorded || version.updated).toLocaleString()}
                </small>
              </summary>
              {changes.map(({ from, to, label }) => (
                <p key={label}>
                  <strong>{label} </strong>{" "}
                  {from && (
                    <>
                      <del>{from}</del> →{" "}
                    </>
                  )}
                  {to || "Cleared"}
                </p>
              ))}
              {event?.form && (
                <details>
                  <summary>Submitted answers</summary>
                  <Answers response={event.form} />
                </details>
              )}
            </details>
          );
        }
        if ("edit" in entry) {
          const { id, field, text, author, history, at } = entry.edit;
          if (search && ![field, text, author, history].join(" ").toLowerCase().includes(search.toLowerCase())) return null;
          return (
            <section key={id} className="iq-replay iq-source-change">
              <b>{field}</b> · {text}
              <br />
              <small>{author} · Jira {history} · <time dateTime={at}>{new Date(at).toLocaleString()}</time></small>
            </section>
          );
        }
        if ("original" in entry) {
          const { from, to, history, at } = entry.original;
          if (search && ![from,to,history,"original Jira change"].join(" ").toLowerCase().includes(search.toLowerCase())) return null;
          return (
            <section key={history} className="iq-replay iq-source-change">
              <b>Original Jira change</b> · {from} → {to}
              <br />
              <small>Jira {history} · <time dateTime={at}>{new Date(at).toLocaleString()}</time></small>
            </section>
          );
        }
        const step = entry.step;
        const {action, path} = describeStep(step, tracker);
        const person = user(d, step.author);
        if (search && ![person, action, path, step.code, JSON.stringify(step.form.item)].join(" ").toLowerCase().includes(search.toLowerCase())) return null;
        return (
          <details className="iq-replay" key={step.form.id}>
            <summary>
              <b>{action}</b> · {path}
              {step.inferred && <strong> · Reconstructed</strong>}
              <br />
              <small><PersonLink id={step.author}/> · Jira · {step.form.authored && new Date(step.form.authored).toLocaleString()}</small>
            </summary>
            <Answers response={step.form} />
          </details>
        );
      })}
      {history && links && links.length > 0 && (
        <details className="iq-ballot-log" key={search ? "match" : "all"} open={!!search}>
          <summary><b>Ballot link history · {links.length} {links.length === 1 ? "change" : "changes"}</b></summary>
          <p>These are historical link changes. A vote can be linked and later removed.</p>
          {links.map(link => (
            <div key={link.history + link.action + link.key} title={"Jira change " + link.history}>
              <a href={"https://jira.hl7.org/browse/" + link.key} target="_blank" rel="noreferrer">{link.key}</a>
              <span>{link.action === "add" ? "Added" : "Removed"}</span>
              <time dateTime={link.at}>{new Date(link.at).toLocaleString()}</time>
            </div>
          ))}
        </details>
      )}

    </div>
  );
}

type FlowProps = { issue: Issue; tracker: Tracker };
function Disposition({ issue: i, tracker: t, actions }: FlowProps & { actions?: WorkflowActions }) {
  const heading = dispositionHeading(t, i);
  if (!heading) return null;
  const proposed = heading === "Proposed disposition";
  return (
    <section className="iq-proposal" data-disposition={proposed ? "proposed" : "recorded"}>
      <h3>{heading} <strong>{resolutionName(t, i.resolution)}</strong></h3>
      <DispositionEvidence issue={i} />
      {i.fields.resolutiondescription?.length ? <Markdown text={i.fields.resolutiondescription.join("\n")} /> : null}
      {proposed && actions && <ProposalActions issue={i} tracker={t} actions={actions} />}
    </section>
  );
}

function editProposal(t: Tracker, i: Issue) {
  return transitionsFrom(t, i.status, i.type).find(m => isProposal(t, m, i));
}
function ProposalActions({ issue: i, tracker: t, actions }: FlowProps & { actions: WorkflowActions }) {
  const edit = editProposal(t, i);
  const next = proposedAction(t, i);
  const blocked = next && actions.reason(next);
  const previous = edit && actions.form(edit)?.previousResponse;
  return (
    <>
      <div className="iq-proposal-buttons">
        {next && !blocked && (
          <button className="button small primary" onClick={() => actions.pick(next)}>
            <ArrowRight />
            {next.name}
          </button>
        )}
        {edit && !actions.reason(edit) && (
          <button className="button quiet small" onClick={() => actions.pick(edit)}>
            <Edit3 />
            Edit proposal
          </button>
        )}
      </div>
      {blocked && <small className="muted">{blocked === "Choose an account" ? "Sign in to record a resolution." : blocked}</small>}
      {!blocked && (next?.code.startsWith("resolve-") || next?.code === "defer") && (
        <small>
          Review the disposition and record the work group’s vote from the minutes in the resolution form.
        </small>
      )}
      {!blocked && next?.code === "duplicate" && <small>Identify the original issue to mark this one as a duplicate.</small>}
      {!blocked && next?.code === "withdraw" && <small>Withdrawal closes the issue as retracted.</small>}
      {!next && <small>This disposition has no direct resolution action. Review the workflow for next steps.</small>}
      {previous && <PriorNote response={previous} />}
    </>
  );
}
export function WorkflowBar({
  issue: i,
  tracker: t,
  ready,
  done,
  openForm,
}: FlowProps & {
  ready: boolean;
  done?: (next: Issue) => void;
  openForm: (move: Transition, form: DecisionForm) => void;
}) {
  const { me, spaces } = useDirectory();
  const [open, show] = useState(false),
    [map, inspect] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  useDeadline(i.fields.pollend?.[0]);

  const { moves, preferred, proposed: next } = discoverActions(t, i);
  const revision = useWorkspace((s) => s.revision);
  const cache = useMemo(() => decisionCache(), [i.id, i.versionId, me, t.workflow, ready, revision]);
  const [selection, select] = useState<{
    cache: typeof cache;
    move: Transition;
    error?: string;
    denied?: boolean;
    form?: DecisionForm;
  }>();
  const active = selection?.cache === cache ? selection : undefined;
  const request = useRef(0);
  useEffect(
    () => () => {
      request.current++;
      cache.reset();
    },
    [cache],
  );
  const reason = (move: Transition): string => {
    if (!me) return "Choose an account";
    if (!ready || !i.versionId) return "Waiting for the current revision";
    if (active?.denied && active.move.code === move.code) return active.error || "Permission denied.";
    return checkGuard(move, i) || pollBlock(i, move.code, Date.now()) || workflowRestriction(spaces, i, move, me, t.key);
  };
  const form = (move: Transition) => (active?.move.code === move.code ? active.form : undefined);
  const proposed = dispositionHeading(t, i) === "Proposed disposition";
  const edit = proposed ? editProposal(t, i) : undefined;
  const onCard = (m: Transition) => m.code === next?.code || m.code === edit?.code;
  const top = preferred.filter((m) => !onCard(m) && !reason(m));
  const extra = moves.filter((m) => !onCard(m) && !reason(m) && !top.some((x) => x.code === m.code));
  const actions = { form, reason, pick: choose, inspect: (move: Transition) => choose(move, true) };
  useEffect(() => {
    if (!open) return;
    const popup = menu.current?.querySelector<HTMLElement>("[role=menu]");
    if (popup) {
      const frame = popup.closest(".iq-preview")?.getBoundingClientRect();
      const bounds = popup.getBoundingClientRect();
      const dx =
        Math.max(0, (frame?.left || 0) + 12 - bounds.left) + Math.min(0, (frame?.right || window.innerWidth) - 12 - bounds.right);
      popup.style.transform = "translateX(" + dx + "px)";
      popup.style.maxHeight = "min(430px," + Math.max(150, window.innerHeight - bounds.top - 12) + "px)";
    }
    const dismiss = (e: Event) => {
      if (!menu.current?.contains(e.target as Element)) show(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    menu.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open]);

  async function choose(move: Transition, outline = false) {
    if (reason(move)) return;
    show(false);
    if (!outline) inspect(false);
    const token = ++request.current;
    select({ cache, move });
    try {
      const result = await cache.select(i, move, me);
      if (request.current !== token || me !== useWorkspace.getState().me) return;
      select({ cache, move, form: result });
      if (!outline) openForm(move, result);
    } catch (e) {
      if (request.current !== token) return;
      inspect(false);
      const denial = decisionDenial(e);
      select({ cache, move, error: denial || errorMessage(e), denied: !!denial });
    }
  }
  function view() {
    show(false);
    inspect(true);
  }
  return (
    <>
      <div className={"iq-flow" + (top.length > 1 ? " iq-choices" : "")} aria-busy={!!active && !active.error && !active.form}>
        <div className="iq-workflow-state">
          <State i={i} label={dispositionHeading(t, i) ? stateName(t, i.status) : undefined} />
          {extra.length === 0 && (
            <button className="button quiet small" onClick={view}>
              <Workflow />
              View workflow
            </button>
          )}
          {extra.length > 0 && (
            <div className="iq-move-anchor" ref={menu}>
              <button
                ref={anchor}
                className="button small quiet"
                aria-haspopup="menu"
                aria-expanded={open}
                aria-controls={open ? menuId : undefined}
                onClick={() => show(!open)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    show(true);
                  }
                }}
              >
                More actions
                <ChevronDown />
              </button>
              {open && (
                <div
                  id={menuId}
                  role="menu"
                  aria-label="Workflow actions"
                  className="iq-moves"
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      e.stopPropagation();
                      show(false);
                      anchor.current?.focus();
                      return;
                    }
                    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
                    e.preventDefault();
                    const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
                    const active = buttons.indexOf(document.activeElement as HTMLButtonElement);
                    buttons[
                      e.key === "Home"
                        ? 0
                        : e.key === "End"
                          ? buttons.length - 1
                          : (active + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length
                    ].focus();
                  }}
                >
                  <p className="eyebrow">From {stateName(t, i.status)}</p>
                  {extra.map((m) => (
                    <button
                      role="menuitem"
                      aria-label={decisionLabel(t, i, m)}
                      aria-describedby={menuId + m.code}
                      key={m.code}
                      onClick={() => choose(m)}
                    >
                      <span>
                        {decisionLabel(t, i, m)}
                        <small id={menuId + m.code}>→ {stateName(t, m.to)}</small>
                      </span>
                      <ChevronRight />
                    </button>
                  ))}
                  <button role="menuitem" onClick={view}>
                    <Workflow />
                    View workflow
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
        {!!top.length && (
          <span className="iq-primary-moves">
            {top.map((m) => (
              <button className="button small" key={m.code} title={m.name + " → " + stateName(t, m.to)} onClick={() => choose(m)}>
                {decisionLabel(t, i, m)}
              </button>
            ))}
          </span>
        )}
        {!me && !!moves.length && (
          <button className="button small" onClick={() => identify()}>
            Choose account
          </button>
        )}
        {i.placement && (
          <div className="iq-metadata">
            <ResponsibleGroup issue={i} done={done} />
          </div>
        )}
        {map && <WorkflowMap issue={i} tracker={t} actions={actions} close={() => inspect(false)} />}
      </div>

      {active && !active.error && !active.form && <p role="status">Opening {active.move.name}…</p>}
      {active?.denied && active.move.code === "triage" && <TriageAccess tracker={t.key} />}
      {active?.error && (
        <p role="alert">
          {active.move.name} · {active.error}
          {!active.denied && <button className="button small" onClick={() => choose(active.move)}>
            Retry
          </button>}
        </p>
      )}
      <Disposition issue={i} tracker={t} actions={actions} />
    </>
  );
}