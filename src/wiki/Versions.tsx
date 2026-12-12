// Review the exact draft to publish. Historical snapshots deliberately omit
// checkboxes that mutate the current page, current review buttons and controls.
import React, { useEffect, useMemo, useState } from "react";
import diff from "fast-diff";
import { PageBody } from "../blocks/PageBody";
import { fhir } from "../fhir";
import { Link, navigate } from "../router";
import { attempt, canWrite, toast, useStore } from "../store";
import { Icon, Modal, Spinner, UserName } from "../ui";
import { editHref, pageHref } from "./api";
import type { CoSession, Publication } from "./coedit";
import { toText } from "./draft";
import { compositionToPage, isPageResource, type Page } from "./model";

export const versionHref = (p: Page) => pageHref(p) + "?version=" + encodeURIComponent(p.versionId!);
const dated = (p: Page) => new Date(p.lastUpdated ?? p.date ?? "").toLocaleString();
const fullText = (p: Page) => p.title + "\n\n" + toText(p);

async function loadVersion(id: string, version: string) {
  if (!/^[A-Za-z0-9.-]{1,64}$/.test(version)) throw new Error("Invalid version.");
  const raw = await fhir("GET", `Composition/${id}/_history/${version}`);
  const p = compositionToPage(raw);
  if (!isPageResource(raw) || p.status === "preliminary" || p.draftOf || p.id !== id || p.versionId !== version) throw new Error("Version not available.");
  return p;
}

function Comparison({ before, after }: { before: string; after: string }) {
  // Character diffs of completely unrelated large documents can block typing.
  // Show both sources for those cases.
  const changes = useMemo(() => before.length + after.length <= 60000 ? diff(before, after) : null, [before, after]);
  if (!changes) return <><h3>Before</h3><pre className="wr-diff">{before}</pre><h3>After</h3><pre className="wr-diff">{after}</pre></>;
  return <pre className="wr-diff">{changes.map(([op, text], k) => op === diff.INSERT ? <ins key={k}>{text}</ins> : op === diff.DELETE ? <del key={k}>{text}</del> : text)}</pre>;
}

export function PublishReview({ snapshot, stale, busy, onClose, onPublish }: {
  snapshot: Publication; stale: boolean; busy: boolean; onClose: () => void; onPublish: (summary: string) => void;
}) {
  const { draft, page } = snapshot;
  const [summary, setSummary] = useState("");
  return <Modal label="Review changes" width={800} onClose={() => { if (!busy) onClose(); }}>
    <div className="modal-head"><h2>Review changes</h2></div>
    <div className="modal-body stack">
      <div>{page.status === "preliminary" ? "First publication" : "Published version " + page.versionId + " → shared draft"} · {dated(draft)}</div>
      <Comparison before={fullText(page)} after={fullText(draft)} />
      <label>Change summary (optional)
        <input className="input" value={summary} maxLength={240} onChange={(e) => setSummary(e.target.value)} placeholder="What changed in this version?" />
      </label>
      {stale && <p className="error-text" role="alert">The shared draft changed during review. Close and review again to see the latest edits.</p>}
    </div>
    <div className="modal-foot">
      <button className="btn" disabled={busy} onClick={onClose}>Keep editing</button>
      <button className="btn btn-primary" disabled={busy || stale} onClick={() => onPublish(summary)}>{busy ? "Publishing…" : "Publish"}</button>
    </div>
  </Modal>;
}

export function VersionsButton({ page }: { page: Page }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Page[]>([]);
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const read = async (path?: string) => {
    setOpen(true);
    setBusy(true);
    const result = await attempt("Could not load versions", () => fhir("GET", path || `Composition/${page.id}/_history?_since=1970-01-01T00:00:00Z&_count=25`));
    setBusy(false);
    if (!result) { setOpen(false); return; }
    setList((prev) => [...(path ? prev : []), ...(result.entry || []).filter((e: any) => e.resource && e.resource.status !== "preliminary").map((e: any) => compositionToPage(e.resource))]);
    setNext((result.link || []).find((x: any) => x.relation === "next")?.url?.replace(/^.*?\/fhir\/?/, "") ?? "");
  };
  return <>
    <button type="button" className="link-btn" onClick={() => read()}>Versions</button>
    {open && <Modal label="Published versions" onClose={() => setOpen(false)}>
      <div className="modal-head"><h2>Published versions</h2><button className="icon-btn" aria-label="Close" onClick={() => setOpen(false)}><Icon name="close" /></button></div>
      <div className="modal-body">
        {list.map((p) => <div key={p.versionId} className="wr-version">
          <Link to={versionHref(p)} onClick={() => setOpen(false)}>Version {p.versionId} · {p.title}</Link>
          <span className="muted small">{dated(p)} {p.publishedBy && <> · <UserName id={p.publishedBy} /></>}</span>
          {p.changeSummary && <span>{p.changeSummary}</span>}
        </div>)}
        {busy ? <Spinner /> : next ? <button className="btn" onClick={() => read(next)}>Earlier versions</button> : null}
      </div>
    </Modal>}
  </>;
}

export function PublishedEdition({ id, version }: { id: string; version: string }) {
  const [p, setPage] = useState<Page | null>();
  const writable = useStore(canWrite);
  const space = useStore((s) => s.spaces.find((g) => g.id === p?.space));
  useEffect(() => {
    let active = true;
    loadVersion(id, version).then((v) => active && setPage(v), () => active && setPage(null));
    return () => { active = false; };
  }, [id, version]);
  return <div className="page">
    <div className="crumbs"><Link to={pageHref({ id })}>Current page</Link><span>›</span> Version {version}</div>
    {p === null ? <h2>Version not available</h2> : !p ? <Spinner /> : <>
      <div className="row gap wrap"><h1>{p.title}</h1><VersionsButton page={p} />
        {writable && <Link className="btn" to={editHref(p) + "?restore=" + encodeURIComponent(version)}>Restore as draft…</Link>}
      </div>
      <p>{dated(p)} {p.publishedBy && <> · <UserName id={p.publishedBy} /></>}</p>
      {p.changeSummary && <p>{p.changeSummary}</p>}
      <p className="muted small">This version preserves the page text. Included pages, linked issues and live lists show current data.</p>
      <details><summary>Source at publication</summary><pre className="wr-diff">{toText(p)}</pre></details>
      <PageBody markdown={toText(p)} page={p} space={space?.key} interactive={false} />
    </>}
  </div>;
}

export function RestoreReview({ session, version }: { session: CoSession; version: string }) {
  const [base] = useState(() => ({ title: session.title, markdown: session.text.toString() }));
  const [snapshot, setSnapshot] = useState<Page>();
  const close = () => navigate(editHref(session.page), true);
  useEffect(() => {
    let active = true;
    loadVersion(session.pageId, version).then((p) => active && setSnapshot(p), () => {
      if (active) { close(); toast("Could not load this version", "error"); }
    });
    return () => { active = false; };
  }, [session, version]);
  return <Modal label="Restore as draft" onClose={close}>
    <div className="modal-head"><h2>Restore version {version} as a draft?</h2></div>
    <div className="modal-body">
      <p>This replaces the shared draft for everyone editing. The published page stays unchanged until you publish again.</p>
      {snapshot ? <Comparison before={base.title + "\n\n" + base.markdown} after={fullText(snapshot)} /> : <Spinner />}
    </div>
    <div className="modal-foot">
      <button className="btn" onClick={close}>Cancel</button>
      <button className="btn btn-primary" disabled={!snapshot} onClick={() => {
        try { session.restoreVersion(snapshot!, base); toast("Restored to the shared draft", "success"); }
        catch (err) { toast((err as Error).message, "error"); }
        close();
      }}>Restore as draft</button>
    </div>
  </Modal>;
}
