// Wiki screens: a space's pages (/s/<KEY>/pages and the sidebar tree), a page (/pages/<id>), the
// editor (/pages/<id>/edit) and "New page". See src/wiki/model.ts for the model.
import { SpaceSelect } from "../views/CreateMenu";
import { PageReview } from "../review/Reviews";
import { ConnectathonPanel } from "../connectathon/Panel";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Space } from "../model";
import { Link, navigate, useLocation } from "../router";
import { attempt, canWrite, requireAccount, toast, useStore } from "../store";
import { Icon, Markdown, Modal, Spinner, fmtDate, timeAgo } from "../ui";
import { DetailLayout } from "../views/kit/Detail";
import { Activity } from "../views/kit/Activity";
import { LinkedItems } from "../views/kit/Links";
import { spaceHome, SpaceHead, SpacePath } from "../views/common";
import { usePageSpace } from "../forms/pages";
import { useLive } from "../live/client";
import { AgentMenu } from "../agent/AgentMenu";
import { pageTarget } from "../agent/targets";
import { eventSpaceOf, kindOfSpace } from "../connectathon/data";
import { MarkdownSource, TOGGLE_ASIDE_EVENT } from "./Editor";
import { useScrollSync } from "./scrollSync";
import { ancestorsOf, refreshOutline, useOutline, useTree } from "./outline";
import { SpacePagesView } from "./PagesView";
import { SpaceIssuesLink } from "../views/IssueList";
import { PAGE_KIND } from "./kinds";
import { startPage, deletePage, editHref, fromTemplate, getPage, pageHref } from "./api";
import { getDraft } from "./draft";
import { PublishReview, PublishedEdition, VersionsButton, RestoreReview } from "./Versions";
import { useCoSession, type CoSession, type Publication } from "./coedit";
import { useEditing, useHere } from "../live/presenceClient";
import { PresenceAvatars } from "../views/kit/Presence";
import { sectionOf, sectionsToMarkdown, type Page, type PageType } from "./model";
import { Outline, PageBody, PropertyRows, pagePropsOf } from "../blocks/PageBody";
import { hasAside } from "../blocks/model";
import { useEditorVocab } from "../blocks/useEditorVocab";
import { propSchema } from "../blocks/properties";
import { fhir } from "../fhir";
import { FhirOnly } from "../settings";

export const spacePagesUrl = (key: string) => `/s/${key}/pages`;

/** After a page is created, published, moved or deleted: the outlines (titles, tree) read again. */
export function refreshPages() { refreshOutline(); }

function useNames() {
  const users = useStore((s) => s.users);
  return (ids: string[]) => {
    const ns = ids.map((id) => users.get(id)?.name ?? id);
    return ns.length <= 1 ? ns.join("") : `${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}`;
  };
}

// ---------- /s/<KEY>/pages ----------
export function SpacePages({ spaceKey }: { spaceKey: string }) {
  const space = useStore((s) => s.spaces.find((x) => x.key === spaceKey));
  const [dialog, setDialog] = useState<PageType | null>(null);
  if (!space) return null;
  return <>
    <SpacePagesView space={space} onNew={setDialog} />
    {dialog && <NewPageDialog space={space} type={dialog} onClose={() => setDialog(null)} />}
  </>;
}

// ---------- New page ----------
/** Templates offered in a space: its own, and for a track its event's (outline rows: a template's sections are read when it is used). */
function useTemplates(space: Space) {
  const spaces = useStore((s) => s.spaces);
  const event = kindOfSpace(space) === "track" ? eventSpaceOf(spaces, space) : undefined;
  const own = useOutline(space.id), ev = useOutline(event?.id);
  return [...(own ?? []), ...(ev ?? [])].filter((p) => p.template).map((p) => ({ ...p, space: own?.some((x) => x.id === p.id) ? space.id : event?.id }));
}

export function NewPageDialog({ space: initialSpace, type = "wiki-page", template: initial, parent: initialParent, onClose }: { space: Space; type?: PageType; template?: Page; parent?: string; onClose: () => void }) {
  const me = useStore((s) => s.me);
  const [spaceKey, setSpaceKey] = useState(initialSpace.key);
  const space = useStore((s) => s.spaces.find((x) => x.key === spaceKey)) ?? initialSpace;
  const pages = [...(useTree(space.id)?.byId.values() ?? [])].sort((a, b) => a.title.localeCompare(b.title));
  const templates = useTemplates(space);
  const [title, setTitle] = useState("");
  const [tpl, setTpl] = useState(initial?.id ?? "");
  const [parent, setParent] = useState(initialParent ?? "");
  const [busy, setBusy] = useState(false);
  const noun = type === "wiki-template" ? "template" : "page";
  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const p = await attempt(`Could not create the ${noun}`, async () => {
      const t = tpl ? (initial?.id === tpl ? initial : await getPage(tpl)) : undefined;
      return startPage({ title: title.trim(), space: space.id, type, author: me, parent: parent || undefined, ...(t ? fromTemplate(t) : { sections: [] }) });
    });
    setBusy(false);
    if (p) { refreshPages(); onClose(); navigate(editHref(p)); }
  };
  return (
    <Modal onClose={onClose} label={`New ${noun}`} width={560}>
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <div className="modal-head"><h2>New {noun}</h2><button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="close" /></button></div>
        <div className="modal-body">
          <div className="form-grid">
            {!initialParent && !initial && <>
              <label htmlFor="np-space">Space</label>
              <SpaceSelect id="np-space" value={spaceKey} onChange={(k) => { setSpaceKey(k); setParent(""); setTpl(""); }} />
            </>}
            <label htmlFor="np-title">Title <span className="req">*</span></label>
            <input id="np-title" autoFocus className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
            <label htmlFor="np-tpl">Start from</label>
            <select id="np-tpl" className="input" value={tpl} onChange={(e) => setTpl(e.target.value)}>
              <option value="">Blank page</option>
              {templates.map((t) => <option key={t.id} value={t.id}>{t.title}{t.space !== space.id ? ` (${t.space})` : ""}</option>)}
              {initial && !templates.some((t) => t.id === initial.id) && <option value={initial.id}>{initial.title}</option>}
            </select>
            {type === "wiki-page" && <>
              <label htmlFor="np-parent">Under</label>
              <select id="np-parent" className="input" value={parent} onChange={(e) => setParent(e.target.value)}>
                <option value="">Top level</option>
                {pages.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
              </select>
            </>}
          </div>
          <p className="muted small">A template is copied into the new {noun}; later changes to the template don't change it. <Link to="/help/pages" onClick={onClose}>Writing pages</Link>: lists, properties, reuse, action items.</p>
        </div>
        <div className="modal-foot">
          <div className="grow" />
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={!title.trim() || busy}>{busy ? "Creating…" : "Create and edit"}</button>
        </div>
      </form>
    </Modal>
  );
}

// ---------- /pages/<id> ----------
/** A page; `landing`: it is shown as its space's landing view (/s/<KEY>), with the space's quiet link to its issues. */
export function PageView({ id, landing }: { id: string; landing?: Space }) {
  const version = useLocation().query.get("version");
  if (version) return <PublishedEdition key={id + "/" + version} id={id} version={version} />;
  return <CurrentPage key={id} id={id} landing={landing} />;
}

function CurrentPage({ id, landing }: { id: string; landing?: Space }) {
  const [page, setPage] = useState<Page | null>();
  const [draft, setDraft] = useState<Page>();
  const [newFrom, setNewFrom] = useState(false);
  const writable = useStore(canWrite);
  const spaces = useStore((s) => s.spaces);
  const names = useNames();
  const space = spaces.find((s) => s.id === page?.space);
  usePageSpace(space?.key);
  const tree = useTree(page?.space);
  const load = () => {
    getPage(id).then((p) => {
      if (p.draftOf) { navigate(editHref({ id: p.draftOf }), true); return; }
      setPage(p);
    }, () => setPage(null));
    getDraft(id).then(setDraft, () => setDraft(undefined));
  };
  useEffect(load, [id]);
  useLive({ object: `Composition/${id}` }, load, load);
  if (page === null) return <div className="empty-state"><h2>Page not found</h2><p className="muted">It may have been deleted.<FhirOnly> There is no <code>Composition/{id}</code>.</FhirOnly></p><Link to="/">Go home</Link></div>;
  if (!page) return <div className="center-fill"><Spinner /></div>;
  const template = page.type === "wiki-template";
  // Properties show as header rows (a template's are its declarations: shown as written, in the body).
  const props = template ? [] : pagePropsOf(page.raw, sectionOf(page, "properties")?.markdown);
  const body = sectionsToMarkdown(template ? page.sections : page.sections.filter((x) => x.code !== "properties"));
  // Where the page sits, from the space's outline (never the space's pages themselves).
  const children = tree?.kids.get(page.id) ?? [];
  const ancestors = tree ? ancestorsOf(tree, page.id).slice(-6) : [];
  const edit = async () => { if (await requireAccount()) navigate(editHref(page)); };
  const remove = async () => {
    if (!confirm(`Delete “${page.title}”, its draft and its comments? Its history is kept by the server.`)) return;
    if (await attempt("Could not delete the page", () => deletePage(page).then(() => true))) {
      toast("Page deleted", "success"); refreshPages(); navigate(space ? spacePagesUrl(space.key) : "/");
    }
  };
  const crumbs = <>
    {space && <><SpacePath space={space} /><Link to={spacePagesUrl(space.key)}>{template ? "Templates" : "Pages"}</Link><span className="crumb-sep" aria-hidden>›</span></>}
    {ancestors.map((a) => <React.Fragment key={a.id}><Link to={pageHref(a)}>{a.title}</Link><span className="crumb-sep" aria-hidden>›</span></React.Fragment>)}
    <span>{page.title}</span>
  </>;
  const main = page.status === "preliminary" ? (
    <div className="stack pad-v">
      <b>Not published yet</b>
      <span className="muted">This page has a shared draft. Its contents will appear here after publication.</span>
      <div><button className="btn btn-primary" onClick={edit}>Open draft</button></div>
    </div>
  ) : (
    <article className="wiki-page">
      <p className="wiki-meta">
        {template && <>Template · </>}<VersionsButton page={page} /> · 
        {page.publishedBy ? `Published by ${names([page.publishedBy])}` : "Published"}{page.published || page.date ? ` · ${fmtDate((page.published ?? page.date)!.slice(0, 10))}` : ""}
        {page.home && space && !landing && <> · Home page of <Link to={spaceHome(space.key)}>{space.name}</Link></>}
        {landing && <> · <Link to={`/s/${landing.key}/pages`}>All pages</Link>{landing.trackers.length > 0 && <> · <SpaceIssuesLink space={landing} /></>}</>}
      </p>
      {writable && draft && (draft.title.trim() !== page.title.trim() || sectionsToMarkdown(draft.sections) !== sectionsToMarkdown(page.sections)) && (
        <p className="wiki-meta wiki-draft-note">Unpublished changes · <Link to={editHref(page)}>Open the editor</Link></p>
      )}
      {!template && <><ConnectathonPanel page={page} /><PageReview page={page} /></>}
      {template && <p><button className="btn btn-sm" onClick={async () => { if (await requireAccount()) setNewFrom(true); }}>New page from this template</button></p>}
      {props.length > 0 && <dl className="cat-facts wiki-props"><PropertyRows values={props} space={space?.key} /></dl>}
      <div className="wiki-with-outline">
        <PageBody markdown={body} page={page} space={space?.key} />
        {!hasAside(body) && <Outline markdown={body} />}
      </div>
      {children.length > 0 && (
        <nav className="wiki-children" aria-label="Pages under this one">
          <h2 className="cat-h2">Pages under this one</h2>
          <ul className="wiki-tree">{children.map((c) => <li key={c.id}><Link to={pageHref(c)}>{c.title}</Link></li>)}</ul>
        </nav>
      )}
      <LinkedItems target={`Composition/${page.id}`} writable={writable} />
      <Activity kind={PAGE_KIND} target={`Composition/${page.id}`} version={page.versionId} space={space?.key} writable={writable} />
    </article>
  );
  return (
    <div className="page issue-page">
      <DetailLayout kind={PAGE_KIND} item={page} crumbs={crumbs} title={<h1 className="wiki-title">{page.title}</h1>} main={main} onEdit={edit} onDelete={writable && !page.home && !children.length ? remove : undefined}
        agent={pageTarget({ page, draft, space: space ? { key: space.key, name: space.name } : undefined })} />
      {newFrom && space && <NewPageDialog space={space} template={page} onClose={() => setNewFrom(false)} />}
    </div>
  );
}

// ---------- /pages/<id>/edit ----------
/** The shared text and title, for the preview and the title field (re-read at most once a frame). */
function useShared(s?: CoSession, generation?: number) {
  const [v, setV] = useState({ title: "", markdown: "" });
  useEffect(() => {
    if (!s?.ydoc) return;
    let frame = 0;
    const read = () => { frame = 0; setV({ title: s.title, markdown: s.text.toString() }); };
    const later = () => { if (!frame) frame = requestAnimationFrame(read); };
    read();
    s.text.observe(later); s.meta.observe(later);
    return () => { cancelAnimationFrame(frame); s.text.unobserve(later); s.meta.unobserve(later); };
  }, [s, generation]);
  return v;
}

/**
 * After a publish: a new title offers to rewrite the [[…]] references to it on the pages that link
 * here; a template whose Properties section renamed one key offers to rename it on every page made
 * from it. Each is one $rename (one transaction).
 */
async function offerRenames(before: Page, after: Page) {
  const count = async (q: string) => (await fhir("GET", `${q}&_summary=count`, undefined, {}, true).catch(() => ({ total: 0 }))).total ?? 0;
  const run = (what: string, body: any) => attempt(`Could not ${what}`, () => fhir("POST", `Composition/${after.id}/$rename`, body)).then((r: any) => r && toast(`Updated ${r.parameter?.[0]?.valueInteger ?? 0} pages`, "success"));
  if (before.title.trim() !== after.title.trim()) {
    const n = await count(`Composition?link-target=Composition/${after.id}&status=final,amended,preliminary`);
    if (n) toast(`${n} page${n === 1 ? "" : "s"} refer to “${before.title}”`, "info", { label: `Rewrite to “${after.title}”`, run: () => run("rewrite the references", { resourceType: "Parameters", parameter: [{ name: "title", valueString: before.title }] }) });
  }
  if (after.type === "wiki-template") {
    const keys = (p: Page) => propSchema(sectionOf(p, "properties")?.markdown);
    const a = keys(before), b = keys(after);
    const gone = a.filter((x) => !b.some((y) => y.key === x.key)), added = b.filter((y) => !a.some((x) => x.key === y.key));
    if (gone.length === 1 && added.length === 1) {
      const n = await count(`Composition?from-template:below=${encodeURIComponent(`Composition/${after.id}/_history/`)}&status=final,amended`);
      if (n) toast(`The property “${gone[0].label}” is now “${added[0].label}”`, "info", { label: `Rename in ${n} page${n === 1 ? "" : "s"}`, run: () => run("rename the property", { resourceType: "Parameters", parameter: [{ name: "property", valueString: gone[0].label }, { name: "to", valueString: added[0].label }] }) });
    }
  }
}

export function PageEditor({ id }: { id: string }) {
  const { query } = useLocation();
  const me = useStore((s) => s.me);
  const myName = useStore((s) => s.users.get(s.me)?.name ?? s.me);
  const spaces = useStore((s) => s.spaces);
  const [page, setPage] = useState<Page | null>();
  // Write and Preview side by side only when both panes get a comfortable width (the editor's own
  // width, so zoom and the sidebar count); otherwise one pane at a time. Panes are hidden, never
  // unmounted, so the cursor, scroll position and co-editing session stay put.
  const [view, setView] = useState<"both" | "write" | "source" | "preview">("write");
  const [wide, setWide] = useState(true);
  const [review, setReview] = useState<Publication>();
  const splitRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { getPage(id).then(setPage, () => setPage(null)); }, [id]);
  useEffect(() => { if (!me) requireAccount(); }, [me]);
  const who = useMemo(() => (me ? { id: me, name: myName } : undefined), [me, myName]);
  const { session: s, state } = useCoSession(page ? id : undefined, who);
  const shared = useShared(state?.ready ? s : undefined, state?.generation);
  const vocab = useEditorVocab(page?.fromTemplate);
  const space = spaces.find((x) => x.id === page?.space);
  usePageSpace(space?.key);
  useHere(page ? `Composition/${id}` : undefined, space?.key);
  useEditing(page && me ? `Composition/${id}` : undefined, "page", true);
  const sync = useScrollSync(wide && view === "both"); // only side by side: as tabs, each pane keeps its own place
  useEffect(() => {
    const el = splitRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWide(e.contentRect.width >= 2 * 560 + 20));
    ro.observe(el.parentElement ?? el); // the page column: the split itself narrows to one pane
    return () => ro.disconnect();
  }, [Boolean(page && s && state?.ready)]);
  if (page === null) return <div className="empty-state"><h2>Page not found</h2><p className="muted">It may have been deleted.<FhirOnly> There is no <code>Composition/{id}</code>.</FhirOnly></p><Link to="/">Go home</Link></div>;
  if (!me) return <div className="empty-state"><h2>Choose an account to edit</h2><p className="muted">Edits are saved as a shared draft with your name on it.</p><button className="btn btn-primary" onClick={() => requireAccount()}>Choose account</button></div>;
  if (!page || !s || !state?.ready) return <div className="center-fill"><Spinner /></div>;
  if (!s.ydoc) return <div className="empty-state"><h2>Could not open this draft</h2><p>{state.error}</p><Link to={pageHref(page)}>Return to page</Link></div>;
  const back = query.get("return") ?? pageHref(page);
  const close = async () => { await s.leave(); navigate(back); };
  const inspect = async () => {
    setBusy(true);
    const snapshot = await attempt("Could not prepare review", () => s.review());
    setBusy(false);
    if (snapshot) setReview(snapshot);
  };
  const publish = async (summary: string) => {
    if (!review) return;
    setBusy(true);
    const p = await attempt("Could not publish", () => s.publish(review, summary));
    setBusy(false);
    setReview(undefined);
    if (p) {
      offerRenames(review.page, p); setPage(p); refreshPages();
      toast("Published version " + p.versionId, "success", { label: "Read page", run: () => navigate(pageHref(p)) });
    }
  };
  const discard = async () => {
    if (!confirm("Discard the unpublished changes? The draft goes back to the published page for everyone editing it.")) return;
    if (await attempt("Could not discard the draft", () => s.discard().then(() => true))) { toast("Draft discarded", "success"); navigate(back); }
  };
  const editing = state.editors > 1 ? ` · ${state.editors} editing` : "";
  const status = state.error ? `Not saved: ${state.error}`
    : !state.online ? "Offline — your changes are kept on this device"
    : state.saving || state.dirty ? `Unpublished changes · saving…${editing}`
    : state.changed ? `Unpublished changes · saved${editing}` : s.page.status === "preliminary" ? `New draft · saved${editing}` : `No unpublished changes${editing}`;
  const shown = !wide && view === "both" ? "write" : view;
  return (
    <div className="page wiki-edit">
      <div className="crumbs">{space && <SpacePath space={space} />}{!page.home && <><Link to={pageHref(page)}>{page.title}</Link><span className="crumb-sep" aria-hidden>›</span></>}<span>Edit page</span></div>
      <div className="wiki-edit-head">
        <input className="input wiki-title-input" value={shared.title} onChange={(e) => s.setTitle(e.target.value)} aria-label="Page title" />
        <div className="wiki-edit-actions">
          <PresenceAvatars subject={`Composition/${page.id}`} />
          <AgentMenu target={pageTarget({ page: s.page, draft: s.base?.draft, space: space ? { key: space.key, name: space.name } : undefined })} />
          <span className={`small ${state.error ? "error-text" : "muted"}`} role="status" title="Readers see the published version until someone publishes" data-coedit={state.online ? (state.saving || state.dirty ? "saving" : "saved") : "offline"}>{status}</span>
          <button className="btn" onClick={close}>Close</button>
          <button className="btn btn-primary" onClick={inspect} disabled={!state.changed || busy} title={state.changed ? "Make this draft the page readers see" : "Nothing to publish: the draft is the published page"}>{busy ? "Saving…" : "Review changes"}</button>
        </div>
      </div>
      {review && <PublishReview snapshot={review} stale={shared.markdown !== review.markdown || shared.title !== review.title} busy={busy} onClose={() => setReview(undefined)} onPublish={publish} />}
      {query.get("restore") && <RestoreReview key={query.get("restore")} session={s} version={query.get("restore")!} />}
      {state.restore && (
        <p className="muted small wiki-edit-note" role="status">
          Unsaved text from this device ({timeAgo(new Date(state.restore.at).toISOString())}). <button className="link-btn" onClick={() => s.resolveCopy(true)}>Restore it</button> · <button className="link-btn" onClick={() => s.resolveCopy(false)}>Dismiss</button>
        </p>
      )}
      <div className="wiki-view-row">
        <div className="seg" role="tablist" aria-label="Editor view">
          <button role="tab" aria-selected={shown === "write"} className={shown === "write" ? "on" : ""} onClick={() => setView("write")}>Visual</button>
          <button role="tab" aria-selected={shown === "source"} className={shown === "source" ? "on" : ""} onClick={() => setView("source")}>Markdown</button>
          <button role="tab" aria-selected={shown === "preview"} className={shown === "preview" ? "on" : ""} onClick={() => setView("preview")}>Preview</button>
          {wide && <button role="tab" aria-selected={shown === "both"} className={shown === "both" ? "on" : ""} onClick={() => setView("both")}>Side by side</button>}
        </div>
        {shown !== "preview" && <button className="btn btn-sm" onMouseDown={(e) => e.preventDefault()} onClick={() => window.dispatchEvent(new Event(TOGGLE_ASIDE_EVENT))} title="Put the section the cursor is in into the side column, or back: {aside} after its ## heading (Ctrl+Alt+A)">Side column</button>}
        <div className="grow" />
        {/* Kept in place (only invisible) when there is nothing to discard, so publishing moves nothing on screen. */}
        <button className="link-btn small" onClick={discard} style={state.changed ? undefined : { visibility: "hidden" }} aria-hidden={!state.changed} tabIndex={state.changed ? undefined : -1}>Discard unpublished changes</button>
      </div>
      <div ref={splitRef} className={`wiki-split show-${shown === "source" ? "write" : shown}`}>
        <div className="wiki-pane wiki-pane-source"><MarkdownSource page={page} space={space?.key} visual={shown === "write"} key={state.generation} ytext={s.text} awareness={s.awareness} label={`${page.title}: ${shown === "write" ? "Visual editor" : "Markdown"}`} onSave={() => s.checkpoint()} imageContext={`Composition/${page.id}`} vocab={vocab} onView={sync.onView} onUpdate={sync.onUpdate} /></div>
        <div className="wiki-pane wiki-pane-preview" aria-label="Preview" ref={sync.previewRef}>{shared.markdown.trim() ? <PageBody markdown={shared.markdown} page={page} space={space?.key} interactive={false} sourceLines /> : <p className="muted wiki-prose">Nothing yet.</p>}</div>
      </div>
      {shown === "write" ? <p className="muted small wiki-help">
        Edits are shared. Use Markdown for source details and unsupported formatting, or Preview to see live results. <Link to="/help/pages">Writing pages</Link>
      </p> : <p className="muted small wiki-help">
        <Link to="/help/pages">Syntax help</Link> · <code>##</code> headings make sections; <code>{"{aside}"}</code> after one puts its section in the side column. Under <b>Roles</b> and <b>Scenarios</b> each <code>###</code> is one entry{kindOfSpace(space) === "track" ? " (they are the sign-up choices)" : ""}. <code>&lt;!-- … --&gt;</code> is a hint: kept here, never shown. Everyone editing this page types into the same draft, saved as you go; publishing makes it the page's next version.
      </p>}
    </div>
  );
}
