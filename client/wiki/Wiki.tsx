import { archiveRoot } from "../../src/wiki/archive";
import { ArchiveNotice } from "./Archive";
import { Organize } from "./Organize";
import { ProposalActions } from "./Proposal";
import { igIndex, igTemplate, startProposal } from "../../src/wiki/igProposal";
import { PageIssues } from "../process/PageIssues";
import { meetingsIn, recurrence } from "./meetings";
import { Avatar } from "../Avatar";
import { Attachments } from "../Attachments";
import { Presence } from "./Presence";
import { dayAt, seriesKey, nextWeek } from "../../src/wiki/minutes";
import { useTree } from "../tree";
import { Track, PageReview } from "../process/Panels";
import React, { useEffect, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronRight,
  FilePlus2,
  FolderInput,
  History,
  ListChecks,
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
import { read, all, write } from "../api";
import { Link, go, identify, notify, useWorkspace } from "../workspace";
import { AgentButton } from "../Agent";
import { Markdown } from "../Markdown";
import { Document } from "./Document";
import { NewPage } from "./NewPage";
import { Studio } from "./Studio";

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
      <Studio key={me + href} id={id} restore={query.get("restore")} />
    ) : (
      <div className="folio-empty">
        <h1>Open the shared draft</h1>
        <button className="button primary" onClick={identify}>
          Choose an account
        </button>
      </div>
    );
  return (
    <ReadPage key={me + href} id={id} version={query.get("version")} activity={query.get("activity")} />
  );
});

const date = (iso?: string) =>
  iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
function ReadPage({ id, version, activity }: { id: string; version: string | null; activity: string | null }) {
  const users = useWorkspace((s) => s.users);
  const current = useWorkspace((s) => s.me);
  const spaces = useWorkspace((s) => s.spaces);
  const revision = useWorkspace((s) => s.revision);
  const [page, setPage] = useState<Page>();
  const [draft, setDraft] = useState<Page>();
  const [comments, setComments] = useState<Comment[]>([]);
  const [error, fail] = useState("");
  const [panel, open] = useState<"comments" | "versions" | "issues" | null>(activity === "history" ? "versions" : activity === "issues" ? "issues" : null);
  const [organizing, organize] = useState(false);
  const [copied, setCopied] = useState(false);
  const [cycle, setCycle] = useState(0);
  const ref = "Composition/" + id;
  const url = "/pages/" + id;
  const refresh = () => setCycle((n) => n + 1);
  useEffect(() => {
    const unwatch = watchObject(ref),
      off = onNotice((n) => {
        if (n.refs.some((x) => x === ref || x.startsWith(ref + "/_history/")) || n.slot === "gap") refresh();
      });
    return () => {
      unwatch();
      off();
    };
  }, [ref]);
  useEffect(() => {
    const c = new AbortController();
    const get = async () => {
      if (version && !/^[a-zA-Z0-9.-]+$/.test(version)) throw Error("Unknown page version.");
      const raw = await read(ref + (version ? "/_history/" + version : ""), c.signal);
      if (!isPageResource(raw) || (version && raw.status === "preliminary")) throw Error("Page unavailable.");
      const p = compositionToPage(raw);
      if (p.draftOf) {
        go("/pages/" + p.draftOf + "/edit", true);
        return;
      }
      setPage((prev) => (prev?.versionId && prev.versionId === p.versionId ? prev : p));
      fail("");
      if (version) return;
      all("Communication?part-of=" + ref + "&_sort=-sent&_count=100", c.signal).then(
        (r) => setComments(r.map(commToComment)),
        () => {},
      );
      if (current)
        all("Composition?_id=" + draftIdOf(id), c.signal).then(
          (r) => setDraft(r[0] && compositionToPage(r[0])),
          () => {},
        );
    };
    get().catch((e) => {
      if (!c.signal.aborted) fail(e.message);
    });
    return () => c.abort();
  }, [id, version, revision, current, cycle]);
  const text = React.useMemo(() => (page ? toText(page) : ""), [page]);
  const draftText = React.useMemo(() => (draft ? toText(draft) : ""), [draft]);
  const tree = useTree(page?.space);
  const space = spaces.find((s) => s.id === page?.space);
  useEffect(() => {
    if (space) useWorkspace.getState().focusSpace(space.key);
  }, [space?.key]);
  if (error)
    return (
      <div className="folio-empty">
        <h1>Page unavailable</h1>
        <p>{error}</p>
        <Link to="/">Go home</Link>
      </div>
    );
  if (!page)
    return (
      <div className="folio-empty">
        <span className="spinner" />
      </div>
    );

  const author = page.publishedBy ?? page.authors[0];
  const isDraft = page.status === "preliminary";
  const changed = draft && (draft.title !== page.title || draftText !== text);
  const edit = async () => {
    if (current || (await identify())) go(url + "/edit" + (version ? "?restore=" + version : ""));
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
  const template = page.type === "wiki-template";
  return (
    <div className="folio">
      <header className="folio-ribbon">
        <nav>
          {space && (
            <>
              <Link to={"/s/" + space.key}>{space.key}</Link>
              <ChevronRight />
              <Link to={"/s/" + space.key + "/pages"}>{template ? "Templates" : "Pages"}</Link>
            </>
          )}
          {page.parent && (
            <>
              <ChevronRight />
              <Link to={"/pages/" + page.parent}>{tree?.byId.get(page.parent)?.title || "Parent page"}</Link>
            </>
          )}
        </nav>
        <div>
          {!version && <Presence pageId={id} space={space?.key} />}
          {!version && <AgentButton target={pageTarget({ page, draft, space })} />}
          <button className="icon-button" aria-label={copied ? "Copied" : "Copy link"} onClick={share} title="Copy link">
            {copied ? <Check /> : <Link2 />}
          </button>
          {!version && !isDraft && (
            <button
              className="button quiet small"
              aria-label="Comments"
              title="Comments"
              aria-expanded={panel === "comments"}
              onClick={() => open(panel === "comments" ? null : "comments")}
            >
              <MessageSquare />
              {comments.length || ""}
            </button>
          )}
          {space && !archived && !isDraft && !version && (
            <Link
              title={id === igTemplate || id === igIndex ? "Create IG proposal" : template ? "Use this template" : "New page underneath"}
              className="icon-button"
              to={id === igTemplate || id === igIndex ? startProposal : "/pages/new?space=" + encodeURIComponent(space.key) + "&" + (template ? "template" : "parent") + "=" + id}
            >
              <FilePlus2 />
            </Link>
          )}
          {space && !archived && !isDraft && !template && !version && <button className="icon-button" title="Move, copy or archive page" aria-label="Move, copy or archive page" onClick={async()=>{if(current||await identify())organize(true)}}><FolderInput/></button>}
          <button className="button primary" onClick={edit}>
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
          </button>
        </div>
      </header>
      {archived && !version && <ArchiveNotice page={page} refresh={refresh}/>}
      {organizing && <Organize page={page} onClose={()=>organize(false)}/>}
      <div className="folio-reading">
        <article className="folio-sheet">
          {version && (
            <div className="folio-banner">
              <Link to={url}>
                <ArrowLeft />
                Current page
              </Link>
              Version {version} preserves the text. Live lists and inclusions can change.
            </div>
          )}
          <h1>{page.title}</h1>
          {isDraft ? (
            <p className="muted">This page is still a shared draft. Publish it to make a reading copy.</p>
          ) : (
            <>
              <div className="folio-credit">
                {author && (
                  <strong>
                    <Avatar id={author} size={24} />
                    {users.get(author)?.name ?? author}
                  </strong>
                )}
                <time>{date(page.published ?? page.lastUpdated ?? page.date)}</time>
                <button
                  aria-label="Versions"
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
                {changed && <Link to={url + "/edit"}>Unpublished changes</Link>}
                {today && !version && <Link to={"/pages/" + today.id}>Open today’s minutes</Link>}
                {meeting && upcoming && !version && space && existing?.id !== today?.id && existing && (
                  <Link to={"/pages/" + existing.id}>Next week’s minutes</Link>
                )}
                {meeting && upcoming && !version && space && !existing && (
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
                {!version && !template && <PageReview page={page} />}
              </div>
              {!version && !template && <Track page={page} />}
              {!version && <ProposalActions page={page} changed={!!changed} />}
              <Document page={page} text={text} editable={!version} />
              {!version && <Attachments subject={ref} />}
              {!version && children.length > 0 && (
                <nav className="folio-children" aria-label="Child pages">
                  <h2>
                    Child pages <span>{children.length}</span>
                  </h2>
                  {children.map((child) => (
                    <Link key={child.id} to={"/pages/" + child.id}>
                      <ChevronRight />
                      {child.title}
                    </Link>
                  ))}
                </nav>
              )}
              {!text.trim() && !children.length && <p className="muted">This page has no text.</p>}
            </>
          )}
        </article>
        <aside className="folio-notes" hidden={!panel}>
          <header>
            <h2>{panel === "versions" ? "Versions" : panel === "issues" ? "Linked issues" : "Comments"}</h2>
            <button className="icon-button" aria-label="Close panel" onClick={() => open(null)}>
              <X />
            </button>
          </header>
          {panel === "issues" && space && !template && !isDraft && <PageIssues page={page} space={space.key} />}
          {panel === "versions" && <Versions page={page} />}
          {!version && (
            <div hidden={panel !== "comments"}>
              <Discussion target={ref} comments={comments} refresh={refresh} />
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}

function Versions({ page }: { page: Page }) {
  const [records, setRecords] = useState<Page[]>();
  const [issue, fail] = useState("");
  const users = useWorkspace((s) => s.users);
  useEffect(() => {
    const c = new AbortController();
    all("Composition/" + page.id + "/_history?_count=50", c.signal).then(
      (r) => setRecords(r.filter((x) => isPageResource(x) && x.status !== "preliminary").map(compositionToPage)),
      (e) => {
        if (!c.signal.aborted) fail(e.message);
      },
    );
    return () => c.abort();
  }, [page.id, page.versionId]);
  if (issue) return <p role="alert">{issue}</p>;
  if (!records) return <span className="spinner" />;
  return (
    <ol>
      {records.map((v) => (
        <li key={v.versionId}>
          <Link to={"/pages/" + page.id + "?version=" + v.versionId}>Version {v.versionId}</Link>
          <time>{date(v.lastUpdated)}</time>
          <strong>
            <Avatar id={v.publishedBy} size={22} />
            {users.get(v.publishedBy ?? "")?.name}
          </strong>
          <p>{v.changeSummary || v.title}</p>
        </li>
      ))}
    </ol>
  );
}

function Discussion({ target, comments, refresh }: { target: string; comments: Comment[]; refresh: () => void }) {
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const users = useWorkspace((s) => s.users);
  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const uid = useWorkspace.getState().me || (await identify());
    if (!uid || !body.trim() || busy) return;
    setBusy(true);
    const handles = new Set([...body.matchAll(/(?:^|\s)@([\w-]+)/g)].map((m) => m[1].toLowerCase()));
    const recipient = [...users.values()]
      .filter((u) => handles.has((u.login || u.id).toLowerCase()))
      .map((u) => ({ reference: "Practitioner/" + u.id }));
    try {
      await write("POST", "Communication", {
        resourceType: "Communication",
        status: "completed",
        partOf: [{ reference: target }],
        sender: { reference: "Practitioner/" + uid },
        sent: new Date().toISOString(),
        payload: [{ contentString: body.trim() }],
        ...(recipient.length ? { recipient } : {}),
      });
      setBody("");
      refresh();
    } catch (e) {
      notify(String(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <form onSubmit={send}>
        <textarea
          className="input"
          rows={3}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Write a comment…"
          aria-label="New comment"
        />
        <button className="button primary small" disabled={!body.trim() || busy}>
          Post comment
        </button>
      </form>
      <ol>
        {comments.map((c) => (
          <li key={c.id}>
            <strong>
              <Avatar id={c.author} size={24} />
              {users.get(c.author || "")?.name ?? c.author}
            </strong>
            <time>{date(c.created)}</time>
            <Markdown text={c.body} />
          </li>
        ))}
      </ol>
      {!comments.length && <p className="muted">No comments yet.</p>}
    </>
  );
}
