import { SessionPanels } from "./PageForm";
import { scheduleIds } from "../../src/connectathon/schedule";
import {pageTemplateId,pagesPath} from "../forms/pageDirectory";
import {dataOn} from "../../src/wiki/structured";
import { replaceFilters } from "../useListFilters";
import { readerKey } from "./readerFilters";
import {PageLoading} from "../PageLoading";
import { useDocumentTitle } from "../ui/PageHeader";
import { FormHistory, formSave } from "./FormHistory";
import { SourceHistory } from "./SourceHistory";
import { sourcePageId } from "./history";
import { ReadFailure } from "../ReadFailure";
import { PersonLink } from "../issues/PersonLink";
import {useViewCount} from "../useViewCount";
import {usePageAddress} from "./usePageAddress";
import {pageUrl} from "../../src/wiki/urls";
import { archiveRoot } from "../../src/wiki/archive";
import { ArchiveNotice } from "./Archive";
import { Organize } from "./Organize";
import { ProposalActions } from "./Proposal";
import { igIndex, igTemplate, startProposal } from "../../src/wiki/igProposal";
import { PageIssues } from "../process/PageIssues";
import { AssignedIssues } from "../issues/AssignedIssues";
import { meetingsIn, recurrence } from "./meetings";
import { Avatar } from "../Avatar";
import { Attachments } from "../Attachments";
import { Presence } from "./Presence";
import { dayAt, seriesKey, nextWeek } from "../../src/wiki/minutes";
import { useTree } from "../tree";
import { conferencePage, ConferenceCredit } from "../process/Conference";
import { Track, PageReview } from "../process/Panels";
import React, { useEffect, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  FilePlus2,
  Files,
  FolderInput,
  History,
  ListChecks,
  LockKeyhole,
  Link2,
  MessageSquare,
  PencilLine,
  RotateCcw,
  X,
} from "lucide-react";
import { pageTarget } from "../../src/agent/targets";
import { commToComment, type Comment } from "../../src/model";
import { compositionToPage, isPageResource, draftIdOf, type Page } from "../../src/wiki/model";
import { toText } from "../../src/wiki/draft";
import { onNotice, watchObject } from "../../src/live/client";
import { isDocumentCollection, collectionPath } from "../forms/collections";
import { transientRead, useData } from "../useData";
import { read, all, instanceHistory, leaderProfiles } from "../api";
import { Link, go, identify, notify, useWorkspace } from "../workspace";
import { AgentButton } from "../Agent";
import { Discussion, PageNotes } from "./Discussion";
import { Document } from "./Document";
import { NewPage } from "./NewPage";
import { peekSpaceHomePage } from "../spaceHome";
// An ordinary page can still manage a survey after its last embed was removed.
function PageCollections({id, schedules}:{id:string; schedules:string[]}) {
  const {data} = useData("page-collections:"+id, async signal => {
    const boot = peekSpaceHomePage(id);
    const rows = boot && Array.isArray(boot.collections)
      ? boot.collections
      : await all("Basic?code=form-collection&collection-home=Composition/"+id+"&_elements=identifier&_count=100", signal);
    return rows.filter(record=>!isDocumentCollection(record));
  });
  const other = data?.filter(c => !schedules.includes(c.id));
  if(!other?.length) return null;
  return other.length===1
    ? <Link to={collectionPath(other[0].id)}>View collection</Link>
    : <Link to={"/forms?tab=collections&home="+id}>{other.length} collections</Link>;
}
function Byline({id,name}:{id:string;name:string}){
  const me=useWorkspace(s=>s.me);
  const [portrait,setPortrait]=useState<string>();
  useEffect(()=>{
    if(!leaderProfiles || !me)return;
    const controller=new AbortController();
    read("Practitioner/$profile?id="+encodeURIComponent(id)+"&_elements=photo",controller.signal)
      .then(bundle=>{
        if(controller.signal.aborted)return;
        const photo=bundle.entry?.find((e:any)=>e.resource?.resourceType==="Practitioner" && e.resource.id===id)?.resource.photo?.[0];
        if(photo?.contentType==="image/png" && photo.data)setPortrait("data:image/png;base64,"+photo.data);
      }).catch(()=>{}); // Keep the normal avatar when the directory is unavailable.
    return ()=>controller.abort();
  },[id,me]);
  return <Link className="folio-byline" to={"/people/"+encodeURIComponent(id)}>
    {portrait && me ? <img alt="" width={24} height={24} src={portrait}/> : <Avatar id={id} size={24}/>}
    {name}
  </Link>;
}

const Studio = React.lazy(() => import("./Studio").then(({Studio}) => ({default:Studio}), () => ({
  default: () => <div className="folio-empty" role="alert">
    <p>The editor could not load. Check your connection and reload this page.</p>
    <button className="button" onClick={() => location.reload()}>Reload</button>
  </div>
})));

export default React.memo(function Wiki() {
  const path = useWorkspace((s) => s.path);
  const href = useWorkspace((s) => s.href);
  const [id, mode] = path.split("/").slice(2);
  const query = new URL(href, location.origin).searchParams;
  const me = useWorkspace((s) => s.me);
  if (id === "new") return <NewPage key={href} query={query} />;
  if (!id || !/^[\w.-]+$/.test(id)) return <p>Unknown page.</p>;
  if (mode === "edit")
    return me ? (
      <React.Suspense fallback={<div className="folio-empty" role="status">Opening editor…</div>}>
        <Studio key={me + href} id={id} restore={query.get("restore")} />
      </React.Suspense>
    ) : (
      <div className="folio-empty">
        <h1>Open the shared draft</h1>
        <button className="button primary" onClick={identify}>
          Choose an account
        </button>
      </div>
    );
  return (
    <ReadPage key={readerKey(me, path, query)} id={id} version={query.get("version")} activity={query.get("activity")} />
  );
});

const date = (iso?: string) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
function ReadPage({ id, version, activity }: { id: string; version: string | null; activity: string | null }) {
  const users = useWorkspace((s) => s.users);
  const current = useWorkspace((s) => s.me);
  const spaces = useWorkspace((s) => s.spaces);
  const revision = useWorkspace((s) => s.revision);
  const [boot] = useState(() => (!version ? peekSpaceHomePage(id) : undefined));
  const [page, setPage] = useState<Page | undefined>(() =>
    boot?.composition && isPageResource(boot.composition) ? compositionToPage(boot.composition) : undefined,
  );
  const [draft, setDraft] = useState<Page | undefined>(() =>
    boot?.draft && isPageResource(boot.draft) ? compositionToPage(boot.draft) : undefined,
  );
  const [comments, setComments] = useState<Comment[]>(() => (boot?.comments ?? []).map(commToComment));
  const bootConsumedRef = React.useRef(Boolean(boot?.composition && isPageResource(boot.composition)));
  const [error, fail] = useState("");
  const sheet=React.useRef<HTMLElement>(null);
  const initial=new URLSearchParams(location.search).get("comment") || location.hash.slice(1);
  const comment = new URLSearchParams(location.search).has("comment");
  const panel = activity === "history" ? "versions" : activity === "issues" ? "issues"
    : activity === "comments" || (!activity && comment) ? "comments" : null;
  function open(next: "versions" | "comments" | "issues" | null) {
    // Keep a comment deep link intact when the reader switches panels.
    replaceFilters({ activity: next === "versions" ? "history" : next ?? (comment ? "none" : "") });
  }
  const [organizing, organize] = useState(false);
  const [copied, setCopied] = useState(false);
  const [cycle, setCycle] = useState(0);
  const space = spaces.find((s) => s.id === page?.space);
  useDocumentTitle(page ? (space ? `${page.title} · ${space.name}` : page.title) : undefined);
  const readOnly = !space || !!space.restricted;
  const ref = "Composition/" + id;
  const url = page ? pageUrl(page) : "/pages/" + id;
  const refresh = () => setCycle((n) => n + 1);
  useEffect(() => {
    const unwatch = readOnly ? undefined : watchObject(ref),
      off = onNotice((n) => {
        if (n.refs.some((x) => x === ref || x.startsWith(ref + "/_history/")) || n.slot === "gap") refresh();
      });
    return () => {
      unwatch?.();
      off();
    };
  }, [ref,readOnly]);
  useEffect(() => {
    if (bootConsumedRef.current && !version && cycle === 0) {
      bootConsumedRef.current = false;
      if (
        !new URLSearchParams(location.search).has("activity") &&
        location.hash &&
        comments.some((x) => x.id === location.hash.slice(1))
      ) {
        open("comments");
      }
      return;
    }
    const c = new AbortController();
    const get = async () => {
      if (version && !/^[a-zA-Z0-9.-]+$/.test(version)) throw Error("Unknown page version.");
      const raw = await read(ref + (version ? "/_history/" + version : ""), c.signal);
      if (!isPageResource(raw) || (version && raw.status === "preliminary")) throw Error("Page unavailable.");
      const p = compositionToPage(raw);
      const owner = spaces.find(s=>s.id===p.space);
      if (p.draftOf) {
        go("/pages/" + p.draftOf + (owner && !owner.restricted ? "/edit" : ""), true);
        return;
      }
      setPage((prev) => (prev?.versionId && prev.versionId === p.versionId ? prev : p));
      fail("");
      all("Communication?part-of=" + ref + "&_sort=-sent&_count=100", c.signal).then(
        (r) => {setComments(r.map(commToComment));if(!new URLSearchParams(location.search).has("activity") && location.hash && r.some(x=>x.id===location.hash.slice(1)))open("comments");},
        () => {},
      );
      if (version || !owner || owner.restricted) return;
      if (current)
        all("Composition?_id=" + draftIdOf(id), c.signal).then(
          (r) => setDraft(r[0] && compositionToPage(r[0])),
          () => {},
        );
    };
    get().catch((e) => {
      if (c.signal.aborted) return;
      if (!transientRead(e)) {
        setPage(undefined);
        setDraft(undefined);
        setComments([]);
      }
      fail(e.message);
    });
    return () => c.abort();
  }, [id, version, revision, current, cycle, spaces]);
  const text = React.useMemo(() => (page ? toText(page) : ""), [page]);
  const draftText = React.useMemo(() => (draft ? toText(draft) : ""), [draft]);
  const tree = useTree(page?.space);
  useEffect(() => {
    if (space) useWorkspace.getState().focusSpace(space.key);
  }, [space?.key]);
  usePageAddress(page, tree?.home?.id === id ? space?.key : undefined);
  useViewCount(!readOnly && !error && !version && page?.id===id && page && !archiveRoot(page.raw) && ["final","amended"].includes(page.raw.status) ? "Composition/"+id : undefined);
  if (error && !page)
    return (
      <div className="folio-empty">
        <h1>Page unavailable</h1>
        <p>{error}</p>
        <button className="button small" onClick={refresh}>Retry</button>{" "}
        <Link to="/">Go home</Link>
      </div>
    );
  if (!page) return <PageLoading/>;

  const snapshot = formSave(page);
  const author = page.publishedBy ?? page.authors[0];
  const formTemplate = pageTemplateId(page.raw);
  const isDraft = page.status === "preliminary";
  const changed = draft && (draft.title !== page.title || draftText !== text);
  const edit = () => {
    go(url + "/edit" + (version ? "?restore=" + version : ""));
    if (!current) void identify();
  };
  const share = async () => {
    try {
      await navigator.clipboard.writeText(location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1900);
    } catch {
      notify("Copy the link from your browser’s address bar.", "error");
    }
  };
  const archived = archiveRoot(page.raw);
  const template = page.type === "wiki-template";
  const showLive = !isDraft && !version && !template && !archived && !readOnly;
  const conference = showLive ? conferencePage(page) : undefined;
  const children = tree?.children.get(page.id) || [];
  const meeting = recurrence(tree, page);
  const zone = meeting ? meeting.zone || Intl.DateTimeFormat().resolvedOptions().timeZone : "";
  let localDay = "";
  if (meeting)
    try {
      localDay = dayAt(zone);
    } catch {
      /* Invalid imported time zone. */
    }
  const series = meeting && meetingsIn(tree)?.bySeries.get(seriesKey(meeting.series));
  const matches = series?.filter((r) => r.day === localDay);
  const today = matches?.length === 1 && matches[0].id !== page.id ? matches[0] : undefined;
  const upcoming = meeting && nextWeek(meeting.day);
  const existing = series?.find((r) => r.day === upcoming);
  const templateId = page.fromTemplate?.startsWith("Composition/") ? page.fromTemplate.split("/")[1] : meeting?.template;
  return (
    <div className="folio">
      {error && <div className="folio-banner" role="alert">
        Couldn’t refresh this page. Showing the last loaded version.
        <button className="button small" onClick={refresh}>Retry</button>
      </div>}
      <header className="folio-ribbon">
        <nav>
          {space && (
            <>
              <Link to={"/s/" + space.key} title={space.name+" home"}>{space.key}</Link>
              <ChevronRight />
              <Link to={"/s/" + space.key + (template?"/templates":"/pages")}>{template ? "Templates" : "Pages"}</Link>
            </>
          )}
          {page.parent && page.parent!==tree?.home?.id && (
            <>
              <ChevronRight />
              <Link to={pageUrl({id:page.parent,title:tree?.byId.get(page.parent)?.title})}>{tree?.byId.get(page.parent)?.title || "Parent page"}</Link>
            </>
          )}
        </nav>
        <div>
          {readOnly ? <span className="flex muted"><LockKeyhole/>Read-only</span> :
            !version && <Presence pageId={id} space={space.key} />}
          {!version && !readOnly && <AgentButton target={pageTarget({ page, draft, space })} />}
          <button className="icon-button" aria-label={copied ? "Copied" : "Copy link"} onClick={share} title="Copy link">
            {copied ? <Check /> : <Link2 />}
          </button>
          {!isDraft && (
            <button
              className="button quiet small"
              aria-label={comments.length ? `Comments, ${comments.length}` : "Comments"}
              title="Comments"
              aria-expanded={panel === "comments"}
              onClick={() => open(panel === "comments" ? null : "comments")}
            >
              <MessageSquare />
              {comments.length || ""}
            </button>
          )}
          {space && !readOnly && !archived && !isDraft && !version && (
            <Link
              title={id === igTemplate || id === igIndex ? "Create IG proposal" : template ? "Use this template" : "New page underneath"}
              className="icon-button"
              to={id === igTemplate || id === igIndex ? startProposal : "/pages/new?space=" + encodeURIComponent(space.key) + "&" + (template ? "template" : "parent") + "=" + id}
            >
              <FilePlus2 />
            </Link>
          )}
          {space && !readOnly && !archived && !isDraft && !template && !version && <button className="icon-button" title="Move, copy or archive page" aria-label="Move, copy or archive page" onClick={async()=>{if(current||await identify())organize(true)}}><FolderInput/></button>}
          {!readOnly && <button className="button primary" onClick={edit}>
            {version ? (
              <>
                <RotateCcw />
                Restore as draft
              </>
            ) : (
              <>
                <PencilLine />
                {isDraft || changed ? "Open draft" : "Edit"}
              </>
            )}
          </button>}
        </div>
      </header>
      {archived && !version && !readOnly && <ArchiveNotice page={page} refresh={refresh}/>}
      {organizing && !readOnly && <Organize page={page} onClose={()=>organize(false)}/>}
      <div className="folio-reading">
        <article className="folio-sheet" ref={sheet}>
          {version && (
            <div className="folio-banner">
              <Link to={url}>
                <ArrowLeft />
                Current page
              </Link>
              {snapshot ? <>Imported form save · <a href={"/fhir/" + snapshot}>Original response</a></> :
                <>Version {version} preserves the text. Live lists and inclusions can change.</>}
            </div>
          )}
          <h1>{page.title}</h1>
          {isDraft ? (
            <p className="muted">This page is still a shared draft. Publish it to make a reading copy.</p>
          ) : (
            <>
              <ConferenceCredit info={conference}><div className="folio-credit">
                {snapshot && <strong>{page.raw.author[0].display}</strong>}
                {author && (users.has(author) ? (
                  <Byline key={author} id={author} name={users.get(author)!.name} />
                ) : <span className="muted">Author unavailable</span>)}
                <time>{date(snapshot ? page.date : page.published ?? page.lastUpdated ?? page.date)}</time>
                <button
                  aria-label={`Version ${page.versionId}, show all versions`}
                  title="Published versions"
                  aria-expanded={panel === "versions"}
                  onClick={() => open(panel === "versions" ? null : "versions")}
                >
                  <History />
                  Version {page.versionId}
                </button>
                {!template && space && (
                  <button aria-expanded={panel === "issues"} onClick={() => open(panel === "issues" ? null : "issues")}>
                    <ListChecks /> Linked issues
                  </button>
                )}
                {!template && !version && (formTemplate
                  ? <Link to={pagesPath(formTemplate)}><Files /> Pages using this template</Link>
                  : <PageCollections id={page.id} schedules={scheduleIds(page.raw)} />)}
                {!readOnly && changed && <Link to={url + "/edit"}>Unpublished changes</Link>}
                {today && !version && <Link to={pageUrl(today)}>Open today’s minutes</Link>}
                {meeting && upcoming && !version && space && existing?.id !== today?.id && existing && (
                  <Link to={pageUrl(existing)}>Next week’s minutes</Link>
                )}
                {meeting && upcoming && !version && space && !readOnly && !existing && (
                  <Link
                    to={
                      "/pages/new?" +
                      new URLSearchParams({
                        space: space.key,
                        minutes: "",
                        series: meeting.series,
                        day: upcoming,
                        zone,
                        ...(templateId ? { template: templateId } : {}),
                        ...(meeting.parent ? { parent: meeting.parent } : {}),
                      })
                    }
                  >
                    Create next week’s minutes
                  </Link>
                )}
                {!version && !template && !readOnly && <PageReview page={page} />}
              </div></ConferenceCredit>
              {!version && !template && !archived && space?.homeUnit && tree?.home?.id === id && <AssignedIssues space={space} />}
              <Track page={page} enabled={showLive} info={conference}>{trackIds=>{
                const otherChildren=trackIds?children.filter(c=>!trackIds.has(c.id)):children;
                return <>
              {!version && !readOnly && <ProposalActions page={page} changed={!!changed} />}
              <div className={dataOn(page.raw)?"structured-document":undefined}>
                <SessionPanels.Provider value={!version && !template && !readOnly ? scheduleIds(page.raw) : []}>
                  <Document page={page} text={conference?.text??text} editable={!version && !readOnly} published={!isDraft} shareFilters={!readOnly} />
                </SessionPanels.Provider>
              </div>
              {!version && <Attachments subject={ref} readOnly={readOnly} />}
              {!version && otherChildren.length > 0 && (
                <nav className="folio-children" aria-label="Child pages">
                  <h2>
                    Child pages <span>{otherChildren.length}</span>
                  </h2>
                  {otherChildren.map((child) => (
                    <Link key={child.id} to={pageUrl(child)}>
                      <ChevronRight />
                      {child.title}
                    </Link>
                  ))}
                </nav>
              )}
              {!text.trim() && !otherChildren.length && <p className="muted">This page has no text.</p>}
                </>;
              }}</Track>
            </>
          )}
        </article>
        <PageNotes open={!!panel}>
          <header>
            <h2>{panel === "versions" ? "Versions" : panel === "issues" ? "Linked issues" : "Comments"}</h2>
            <button className="icon-button" aria-label="Close panel" onClick={() => open(null)}>
              <X />
            </button>
          </header>
          {panel === "issues" && space && !template && !isDraft && <PageIssues page={page} text={text} />}
          {panel === "versions" && <>
            {!readOnly && <p><Link to={"/analytics?target=Composition/"+page.id}>Activity history</Link></p>}
            <Versions page={page} />
          </>}
          {!isDraft && (
            <div hidden={panel !== "comments"}>
              <Discussion page={page} comments={comments} refresh={refresh} article={sheet} active={panel==="comments"} show={v=>open(v?"comments":null)} historical={!!version} readOnly={readOnly} initial={initial}/>
            </div>
          )}
        </PageNotes>
      </div>
    </div>
  );
}

function Versions({ page }: { page: Page }) {
  const [records, setRecords] = useState<Page[]>();
  const [failed, fail] = useState(false);
  const [attempt, retry] = useState(0);
  const source = sourcePageId(page.raw);
  useEffect(() => {
    const c = new AbortController();
    fail(false);
    instanceHistory("Composition/" + page.id, c.signal, 50)
      .then((rows) => {
        if (!c.signal.aborted)
          setRecords(rows.filter((x) => isPageResource(x) && x.status !== "preliminary").map(compositionToPage));
      })
      .catch((e) => {
        if (c.signal.aborted) return;
        if (!transientRead(e)) setRecords(undefined);
        fail(true);
      });
    return () => c.abort();
  }, [page.id, page.versionId, attempt]);
  return (
    <>
      {records && <FormHistory records={records} />}
      {source && <SourceHistory key={source} id={page.id} source={source} />}
      <strong>Stoke versions</strong>
      {source && <div className="muted">Includes import maintenance.</div>}
      {failed && (
        <ReadFailure retry={() => retry(n => n + 1)}>
          {records ? "Couldn’t refresh Stoke versions. Showing the last loaded history." : "Couldn’t load Stoke versions."}
        </ReadFailure>
      )}
      {!records && !failed && <div role="status">Loading Stoke versions…</div>}
      {records && (records.length ? (
        <ol>
          {records.filter(v => !formSave(v)).map((v) => (
            <li key={v.versionId}>
              <Link to={pageUrl(page) + "?version=" + v.versionId}>Version {v.versionId}</Link>
              <time>{date(v.lastUpdated)}</time>
              <strong>
                <PersonLink id={v.publishedBy ?? v.authors[0]} avatar fallback="Author unavailable" />
              </strong>
              <p>{v.changeSummary || v.title}</p>
            </li>
          ))}
        </ol>
      ) : <p>No published versions yet.</p>)}
    </>
  );
}
