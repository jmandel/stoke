import { StructuredCanvas } from "./StructuredCanvas";
import { editorModes, type EditorMode } from "./PageTools";
import { formSave } from "./FormHistory";
import { readableDocument, restoreAnswers } from "../../src/wiki/structured";
import { hasStructuredDoc, readStructuredDoc, readableStructuredDoc } from "../../src/wiki/structuredDoc";
import { threeWay } from "../../src/wiki/merge";
import { applyToText } from "../../src/wiki/coedit";
import {usePageAddress} from "./usePageAddress";
import {pageUrl} from "../../src/wiki/urls";
import { archiveRoot } from "../../src/wiki/archive";
import React, { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  ArrowLeft,
  MessageSquare,
  X,
  Check,
  ChevronRight,
  Cloud,
  CloudOff,
  FileCheck2,
  PencilLine,
  RotateCcw,
  Users,
} from "lucide-react";
import { Redline } from "../Redline";
import { CoSession, ReviewChanged, type Publication, type CoState } from "../../src/wiki/coedit";
import { toText } from "../../src/wiki/draft";
import type { Questionnaire } from "../../src/forms/model";
import { compositionToPage, isPageResource, type Page } from "../../src/wiki/model";
import { pageTarget } from "../../src/agent/targets";
import { AgentButton } from "../Agent";
import { go, notify, useWorkspace } from "../workspace";
import { all, read } from "../api";
import { onNotice } from "../../src/live/client";
import { commToComment } from "../../src/model";
import { Discussion, PageNotes } from "./Discussion";
import { Document } from "./Document";
import { Overlay } from "./Overlay";
import { Presence } from "./Presence";
import { Canvas } from "./Canvas";

export function Studio({ id, restore }: { id: string; restore: string | null }) {
  const me = useWorkspace((s) => s.me);
  const name = useWorkspace((s) => s.users.get(me)?.name || me);
  const [session, set] = useState<CoSession>();
  useEffect(() => {
    const s = new CoSession(id, { id: me, name });
    set(s);
    const controller = new AbortController();
    s.start(async () => {
      // The URL carries no trusted space ID. Resolve its owner using the
      // signed-in reader before a public editing session can announce it.
      const raw = await read("Composition/" + id, controller.signal);
      if (controller.signal.aborted) return;
      if (!isPageResource(raw)) throw Error("Page unavailable.");
      const page = compositionToPage(raw);
      const owner = useWorkspace.getState().spaces.find(space => space.id === page.space);
      if (owner && !owner.restricted) return page;
      go(pageUrl(page), true);
      notify("This page is read-only.");
    }).catch((e) => { if (!controller.signal.aborted) s.fail(e.message); });
    return () => {
      controller.abort();
      void s.leave();
    };
  }, [id, me]);
  return session ? <Active session={session} restore={restore} /> : <span className="spinner" />;
}

function Active({ session: s, restore }: { session: CoSession; restore: string | null }) {
  const state = useSyncExternalStore(s.subscribe, s.snapshot);
  const space = useWorkspace((w) => w.spaces.find((item) => item.id === s.page?.space));
  useEffect(() => {
    if (space) useWorkspace.getState().focusSpace(space.key);
  }, [space?.key]);
  if (!state.ready)
    return (
      <div className="folio-empty">
        <span className="spinner" /> Opening draft…
      </div>
    );
  if (!s.ydoc)
    return (
      <div className="folio-empty">
        <h1>Could not open draft</h1>
        {state.error}
      </div>
    );
  return <Draft key={state.generation} s={s} state={state} restore={restore} />;
}

function visibleText(text: string) {
  try { return readableDocument(text); } catch { return "Resolve the conflicting fields in Write before previewing."; }
}
const wordCount = (text: string) => (visibleText(text).match(/\S+/g) || []).length.toLocaleString();

function Draft({ s, state, restore }: { s: CoSession; state: CoState; restore: string | null }) {
  const space = useWorkspace((w) => w.spaces.find((item) => item.id === s.page.space));
  const article = React.useRef<HTMLElement>(null);
  const [comments, discuss] = useState(false);
  const [cycle, reload] = useState(0);
  const published = s.page.status !== "preliminary";
  const source = useMemo(() => (published ? toText(s.page) : ""), [s.page, published]);
  const [threads, setThreads] = useState<{ data?: ReturnType<typeof commToComment>[]; error?: string }>({});
  const target = "Composition/" + s.page.id;
  useEffect(
    () =>
      onNotice((n) => {
        if (n.slot === "gap" || (!n.own && n.refs.some((ref) => ref === target || ref.startsWith(target + "/"))))
          reload((n) => n + 1);
      }),
    [target],
  );
  useEffect(() => {
    if (!published) return;
    const c = new AbortController();
    all("Communication?part-of=" + target + "&_sort=-sent&_count=100", c.signal).then(
      (rs) => {
        if (!c.signal.aborted) setThreads({ data: rs.map(commToComment) });
      },
      (e) => {
        if (!c.signal.aborted) setThreads((prev) => ({ ...prev, error: e.message }));
      },
    );
    return () => c.abort();
  }, [published, target, cycle]);
  const [view, mode] = useState<EditorMode>("Write");
  const [busy, wait] = useState(false);
  const [failure, report] = useState<Error>();
  const [snapshot, review] = useState<Publication>();
  const [recovery, inspectCopy] = useState<ReturnType<CoSession["previewCopy"]>>();
  const [recoveryError, recoveryFail] = useState("");
  const compare = (key?: string) => {
    recoveryFail("");
    inspectCopy(s.previewCopy(key));
  };
  const resolveLocal = async (merge:boolean) => {
    if (!recovery) return;
    const result = await s.resolveCopy(merge, recovery);
    if (result === "active") {
      recoveryFail("Another tab is using this copy. Try again when it closes.");
      return;
    }
    if (result === "missing") notify("The local copy changed or was removed. Review the available copies again.", "error");
    if (result === "format") {
      recoveryFail("This draft now uses a form, so free text can’t be merged into it. Copy the local text instead.");
      return;
    }
    if (result === "storage") {
      recoveryFail("This browser could not update recovery storage. Copy the local text before closing.");
      return;
    }
    if (result !== "changed") inspectCopy(undefined);
  };
  const structured = useSyncExternalStore(
    React.useCallback(
      (changed: () => void) => {
        const t = s.text;
        const sm = s.ydoc.getMap("structured");
        t.observe(changed);
        sm.observe(changed);
        return () => {
          t.unobserve(changed);
          sm.unobserve(changed);
        };
      },
      [s.ydoc, s.text],
    ),
    () => hasStructuredDoc(s.ydoc) || s.text.toString().includes("<!-- stoke-document "),
  );
  const [converting, convert] = useState(false);
  function freeform() {
    try {
      if (hasStructuredDoc(s.ydoc)) {
        const readable = readableStructuredDoc(s.ydoc) ?? "";
        s.ydoc.transact(() => {
          const sm = s.ydoc.getMap("structured");
          for (const k of [...sm.keys()]) sm.delete(k);
          for (const k of [...s.fields.keys()]) s.fields.delete(k);
          if (s.text.length) s.text.delete(0, s.text.length);
          if (readable) s.text.insert(0, readable);
        }, "convert");
      } else {
        const current = s.text.toString();
        const edits = threeWay(current, current, readableDocument(current));
        s.ydoc.transact(() => applyToText(s.text, edits), "convert");
      }
      mode("Write");
      convert(false);
    } catch (e) { notify((e as Error).message, "error"); }
  }
  const [discard, ask] = useState(false);
  const [old, setOld] = useState<Page>();
  const [oldForm, setOldForm] = useState<Questionnaire>();
  const restored = useMemo(() => old && s.previewRestore(old, oldForm), [old, oldForm, s]);
  const [summary, describe] = useState("");
  usePageAddress(s.page, undefined, true);
  const permalink = pageUrl(s.page);
  const currentMarkdown = () => readableStructuredDoc(s.ydoc) ?? s.text.toString();
  const [base] = useState(() => ({ title: s.title, markdown: currentMarkdown() }));
  const [title, setTitle] = useState(base.title);
  const [peers, people] = useState("");
  const [words, countWords] = useState(() => wordCount(base.markdown));
  // CodeMirror owns the writing surface. A keystroke or cursor move should not
  // re-render the rest of the studio. Only readers of the full text track it
  // synchronously. The word count can wait for a short break in typing.
  const watchText = view === "Preview" || !!snapshot || !!recovery;
  const markdown = useSyncExternalStore(
    React.useCallback(
      (changed: () => void) => {
        if (!watchText) return () => {};
        const text = s.text;
        const fields = s.fields;
        text.observe(changed);
        fields.observeDeep(changed);
        return () => {
          text.unobserve(changed);
          fields.unobserveDeep(changed);
        };
      },
      [s.text, s.fields, watchText],
    ),
    () => (watchText ? currentMarkdown() : ""),
  );
  useEffect(() => {
    const { meta, text, fields, awareness } = s;
    let timer = 0;
    const updateTitle = () => setTitle(s.title);
    const names = () =>
      people(
        [...awareness.getStates().values()]
          .map((v) => v.user?.name)
          .filter(Boolean)
          .join(", "),
      );
    const later = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => countWords(wordCount(currentMarkdown())), 350);
    };
    updateTitle();
    names();
    meta.observe(updateTitle);
    text.observe(later);
    fields.observeDeep(later);
    awareness.on("change", names);
    return () => {
      clearTimeout(timer);
      meta.unobserve(updateTitle);
      text.unobserve(later);
      fields.unobserveDeep(later);
      awareness.off("change", names);
    };
  }, [s.ydoc]);
  useEffect(() => {
    if (!restore || !/^[\w.-]+$/.test(restore)) return;
    const c = new AbortController();
    read("Composition/" + s.page.id + "/_history/" + restore, c.signal)
      .then(async (raw) => {
        if (!isPageResource(raw) || raw.status === "preliminary" || raw.id !== s.page.id)
          throw Error("Unavailable version");
        const prior = compositionToPage(raw);
        const target = formSave(prior) && !hasStructuredDoc(s.ydoc) ? restoreAnswers(prior, base) : prior;
        // The form as the draft uses it, to check the old answers against. Without it fewer can be restored.
        const draft = readStructuredDoc(s.ydoc)?.data;
        const form = draft && !draft.schema
          ? await read<Questionnaire>("Questionnaire/" + draft.form, c.signal).catch(() => undefined)
          : undefined;
        if (c.signal.aborted) return;
        // Report a version that no longer fits the form before offering to restore it.
        s.previewRestore(target, form);
        setOldForm(form);
        setOld(target);
      })
      .catch((e) => {
        if (!c.signal.aborted) notify(e.message, "error");
      });
    return () => c.abort();
  }, [restore]);
  const perform = async (fn: () => Promise<void>) => {
    if (busy) return;
    wait(true);
    report(undefined);
    try {
      await fn();
    } catch (e) {
      if (snapshot || discard || old) report(e instanceof Error ? e : new Error(String(e)));
      else notify((e as Error).message, "error");
    } finally {
      wait(false);
    }
  };
  const outdated = recovery && (recovery.title !== title || recovery.text !== markdown);
  const stale = failure instanceof ReviewChanged ||
    snapshot &&
    (snapshot.title !== title || snapshot.markdown !== markdown || snapshot.page.versionId !== state.pageVersion);
  const refreshReview = () => perform(async () => {
    await s.refresh();
    review(await s.review());
  });
  const publish = () =>
    perform(async () => {
      if (!snapshot || stale) return;
      const result = await s.publish(snapshot, summary);
      review(undefined);
      useWorkspace.getState().refresh();
      notify("Published version " + result.versionId);
      await s.leave();
      go(permalink);
    });
  const pending = state.saving || state.dirty;
  const close = () =>
    perform(async () => {
      await s.leave();
      go(permalink);
    });
  const status = state.saveError
    ? "Save failed"
    : !state.online
      ? "Offline"
      : pending
        ? "Saving…"
        : state.changed || s.page.status === "preliminary"
          ? "Draft saved"
          : "Published";
  return (
    <section className="folio folio-studio" ref={article}>
      <header className="folio-ribbon">
        <nav>
          <button className="icon-button" title="Close editor" aria-label="Close" disabled={busy} onClick={close}>
            <ArrowLeft />
          </button>
          <span className="folio-space">{space?.key}</span>
          <ChevronRight />
          Shared draft
        </nav>
        <div>
          <Presence pageId={s.page.id} space={space?.key} editing />
          {state.editors > 1 && (
            <span className="folio-presence" title={peers}>
              <Users />
              {state.editors} editing
            </span>
          )}
          <span
            role="status"
            className="folio-saved" title={status}
            data-coedit={state.online ? (pending ? "saving" : "saved") : "offline"}
          >
            {!state.online ? <CloudOff /> : pending ? <Cloud /> : <Check />}
            {status}
          </span>
          {published && (
            <button
              className="button small quiet"
              title="Comments"
              aria-label={threads.data?.length ? `Comments, ${threads.data?.length}` : "Comments"}
              aria-expanded={comments}
              onClick={() => discuss(!comments)}
            >
              <MessageSquare />
              {threads.data?.length || ""}
            </button>
          )}
          <AgentButton target={pageTarget({ page: s.page, draft: s.base?.draft, space })} />
          <button
            className="button primary" aria-label="Review changes"
            disabled={busy || !state.online || !state.changed || !title.trim()}
            onClick={() => perform(async () => review(await s.review()))}
          >
            <FileCheck2 />
            <span>Review<span className="folio-changes"> changes</span></span>
          </button>
        </div>
      </header>
      {state.error && <p role="alert">{state.error}</p>}
      {state.saveError && <p role="alert">{state.saveError}</p>}
      {state.storageFailed && <p role="alert">This browser could not keep a recovery copy. Keep the editor open until the draft saves or copy your work elsewhere.</p>}
      {state.restore && (
        <div className="folio-banner">
          {state.restore.length === 1
            ? "Unsaved changes on this device · " + new Date(state.restore[0].at).toLocaleString()
            : state.restore.length + " unsaved copies on this device"}
          <button className="button small" onClick={() => compare()}>
            Review local changes
          </button>
        </div>
      )}
      {recovery && (
        <Overlay heading="Review local changes" close={() => inspectCopy(undefined)}>
          <div className="folio-recovery">
            {state.restore && state.restore.length > 1 && (
              <label>
                Local copy
                <select aria-label="Local copy" value={recovery.copy.key} onChange={e=>compare(e.target.value)}>
                  {state.restore.map(({key,at},i)=>(
                    <option key={key} value={key}>Copy {i+1} · {new Date(at).toLocaleString()}</option>
                  ))}
                </select>
              </label>
            )}
            <p>Review this copy against the current draft. Merging shares the changes with other editors.</p>
            <Redline
              before={recovery.title + "\n\n" + recovery.text}
              after={recovery.mergedTitle + "\n\n" + recovery.merged}
            />
            {(outdated || recoveryError) && <p role="alert">{recoveryError || "The shared draft changed. Refresh the comparison before merging."}</p>}
            <footer>
              <button className="button quiet" onClick={() => {
                if (!navigator.clipboard) return recoveryFail("Clipboard access is unavailable in this browser.");
                navigator.clipboard.writeText(recovery.copy.text || recovery.merged).then(
                  ()=>notify("Local Markdown copied"),
                  ()=>recoveryFail("Allow clipboard access to copy the local text."),
                );
              }}>
                Copy text
              </button>
              <button className="button" onClick={() => resolveLocal(false)}>Discard local copy</button>
              {outdated ? (
                <button className="button primary" onClick={() => compare(recovery.copy.key)}>
                  Refresh comparison
                </button>
              ) : (
                <button className="button primary" onClick={() => resolveLocal(true)}>
                  Merge into draft
                </button>
              )}
            </footer>
          </div>
        </Overlay>
      )}
      <div className="studio-body">
        {structured ? <StructuredCanvas session={s} mode={view} onConvert={()=>convert(true)}/> : <Canvas session={s} title={title} mode={view} />}
        {structured && converting && (
          <Overlay heading="Convert to freeform?" close={()=>convert(false)}>
            <p>Everyone editing this draft will switch to a single editor. Your answers become ordinary page text. The template will stop checking fields and new edits won’t update structured answers.</p>
            <p>The page keeps its link, comments and version history. The change goes live when you publish.</p>
            <footer><button className="button" onClick={()=>convert(false)}>Keep structure</button>
            <button className="button primary" onClick={freeform}>Convert to freeform</button></footer>
          </Overlay>
        )}
        {view === "Preview" && (
          <article className="folio-sheet folio-preview">
            <h1>{title}</h1>
            <Document page={s.page} text={visibleText(markdown)} />
          </article>
        )}
        {published && (
          <PageNotes open={comments}>
            <header>
              <h2>Comments</h2>
              <button className="icon-button" aria-label="Close panel" onClick={() => discuss(false)}>
                <X />
              </button>
            </header>
            {threads.error && <p role="alert">{threads.error}</p>}
            <Discussion
              page={s.page}
              comments={threads.data ?? []}
              refresh={() => reload((n) => n + 1)}
              article={article}
              active={comments}
              show={discuss}
              historical={false}
              initial=""
              editing={{ mode: view, published: source }}
            />
          </PageNotes>
        )}
      </div>
      <footer className="folio-bottom">
        <nav aria-label="Draft view">
          {editorModes.map((v) => (
            <button key={v} onClick={() => mode(v)} aria-pressed={view === v}>
              {v}
            </button>
          ))}
        </nav>
        <span>{words} words</span>
        {state.changed && (
          <button disabled={busy} onClick={() => { report(undefined); ask(true); }}>
            Discard changes
          </button>
        )}
      </footer>
      {discard && (
        <Overlay heading="Discard everyone’s changes?" busy={busy} close={() => ask(false)}>
          <p>This resets the shared draft to the last published version, including edits from other people.</p>
          {failure && <p role="alert">{failure.message}</p>}
          <footer>
            <button className="button" disabled={busy} onClick={() => ask(false)}>
              Keep editing
            </button>
            <button
              className="button primary"
              disabled={busy}
              onClick={() =>
                perform(async () => {
                  await s.discard();
                  go(permalink);
                })
              }
            >
              {busy ? "Discarding…" : "Discard draft"}
            </button>
          </footer>
        </Overlay>
      )}
      {snapshot && (
        <Overlay
          heading="Review changes"
          busy={busy}
          close={() => review(undefined)}
        >
          <p>
            {snapshot.page.status === "preliminary"
              ? "First publication"
              : "Changes since version " + snapshot.page.versionId}
          </p>
          {archiveRoot(snapshot.page.raw) && (
            <p role="alert">Draft saved. Restore the archived branch before publishing.</p>
          )}
          <Redline
            before={snapshot.page.status === "preliminary" ? "" : snapshot.page.title + "\n\n" + toText(snapshot.page)}
            after={snapshot.draft.title + "\n\n" + toText(snapshot.draft)}
          />
          <label>
            Change summary
            <input
              data-initial
              className="input"
              placeholder="What changed? (optional)"
              value={summary}
              onChange={(e) => describe(e.target.value)}
              maxLength={240}
            />
          </label>
          {failure ? <p role="alert">{failure.message}</p> : stale && !busy && (
            <p role="alert">The page or draft changed. Review the latest changes before publishing.</p>
          )}
          <footer>
            <button className="button" disabled={busy} onClick={() => review(undefined)}>
              <PencilLine />
              Keep editing
            </button>
            <button
              className="button primary"
              disabled={busy || (!stale && !!archiveRoot(snapshot.page.raw))}
              onClick={stale ? refreshReview : publish}
            >
              {busy ? "Working…" : stale ? "Review latest changes" : "Publish"}
            </button>
          </footer>
        </Overlay>
      )}
      {old && restored && (
        <Overlay heading={"Restore version " + restore + "?"} close={() => setOld(undefined)}>
          <p>{formSave(old) ? "This replaces the form answers in the shared draft." : "This replaces the current shared draft."} The published page stays unchanged.</p>
          {failure && <p role="alert">{failure.message}</p>}
          <Redline before={base.title + "\n\n" + visibleText(base.markdown)} after={restored.title + "\n\n" + visibleText(restored.markdown)} />
          <footer>
            <button className="button" onClick={() => setOld(undefined)}>
              Cancel
            </button>
            <button
              className="button primary"
              onClick={() =>
                perform(async () => {
                  s.restoreVersion(old, base, oldForm);
                  setOld(undefined);
                  notify("Restored in the draft");
                })
              }
            >
              <RotateCcw />
              Restore as draft
            </button>
          </footer>
        </Overlay>
      )}
    </section>
  );
}
