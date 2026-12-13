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
import diff from "fast-diff";
import { CoSession, type Publication, type CoState } from "../../src/wiki/coedit";
import { toText } from "../../src/wiki/draft";
import { compositionToPage, isPageResource, type Page } from "../../src/wiki/model";
import { pageTarget } from "../../src/agent/targets";
import { AgentButton } from "../Agent";
import { go, notify, useWorkspace } from "../workspace";
import { all, read } from "../api";
import { onNotice } from "../../src/live/client";
import { commToComment } from "../../src/model";
import { Discussion } from "./Discussion";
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
    s.start().catch((e) => s.fail(e.message));
    return () => {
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

const wordCount = (text: string) => (text.match(/\S+/g) || []).length.toLocaleString();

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
  const [view, mode] = useState<"Write" | "Source" | "Preview">("Write");
  const [busy, wait] = useState(false);
  const [snapshot, review] = useState<Publication>();
  const [recovery, inspectCopy] = useState<ReturnType<CoSession["previewCopy"]>>();
  const [discard, ask] = useState(false);
  const [old, setOld] = useState<Page>();
  const [summary, describe] = useState("");
  const permalink = "/pages/" + s.page.id;
  const [base] = useState(() => ({ title: s.title, markdown: s.text.toString() }));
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
        text.observe(changed);
        return () => text.unobserve(changed);
      },
      [s.text, watchText],
    ),
    () => (watchText ? s.text.toString() : ""),
  );
  useEffect(() => {
    const { meta, text, awareness } = s;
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
      timer = window.setTimeout(() => countWords(wordCount(text.toString())), 350);
    };
    updateTitle();
    names();
    meta.observe(updateTitle);
    text.observe(later);
    awareness.on("change", names);
    return () => {
      clearTimeout(timer);
      meta.unobserve(updateTitle);
      text.unobserve(later);
      awareness.off("change", names);
    };
  }, [s.ydoc]);
  useEffect(() => {
    if (!restore || !/^[\w.-]+$/.test(restore)) return;
    const c = new AbortController();
    read("Composition/" + s.page.id + "/_history/" + restore, c.signal)
      .then((raw) => {
        if (!isPageResource(raw) || raw.status === "preliminary" || raw.id !== s.page.id)
          throw Error("Unavailable version");
        setOld(compositionToPage(raw));
      })
      .catch((e) => {
        if (!c.signal.aborted) notify(e.message, "error");
      });
    return () => c.abort();
  }, [restore]);
  const perform = async (fn: () => Promise<void>) => {
    if (busy) return;
    wait(true);
    try {
      await fn();
    } catch (e) {
      notify((e as Error).message, "error");
    } finally {
      wait(false);
    }
  };
  const outdated = recovery && (recovery.title !== title || recovery.text !== markdown);
  const stale =
    snapshot &&
    (snapshot.title !== title || snapshot.markdown !== markdown || snapshot.page.versionId !== state.pageVersion);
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
  const status = state.error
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
            className="folio-saved"
            data-coedit={state.online ? (pending ? "saving" : "saved") : "offline"}
          >
            {!state.online ? <CloudOff /> : pending ? <Cloud /> : <Check />}
            {status}
          </span>
          {published && (
            <button
              className="button small quiet"
              title="Comments"
              aria-label="Comments"
              aria-expanded={comments}
              onClick={() => discuss(!comments)}
            >
              <MessageSquare />
              {threads.data?.length || ""}
            </button>
          )}
          <AgentButton target={pageTarget({ page: s.page, draft: s.base?.draft, space })} />
          <button
            className="button primary"
            disabled={busy || !state.changed || !title.trim()}
            onClick={() => perform(async () => review(await s.review()))}
          >
            <FileCheck2 />
            Review changes
          </button>
        </div>
      </header>
      {state.error && <p role="alert">{state.error}</p>}
      {state.restore && (
        <div className="folio-banner">
          Unsaved changes on this device · {new Date(state.restore.at).toLocaleString()}
          <button className="button small" onClick={() => inspectCopy(s.previewCopy())}>
            Review local changes
          </button>
        </div>
      )}
      {recovery && (
        <Overlay heading="Review local changes" close={() => inspectCopy(undefined)}>
          <p>Check how your local changes would update the shared draft. Other editors will see the merged text.</p>
          <Redline
            before={recovery.title + "\n\n" + recovery.text}
            after={recovery.mergedTitle + "\n\n" + recovery.merged}
          />
          {outdated && <p role="alert">The shared draft changed. Refresh the comparison before merging.</p>}
          <footer>
            <button
              className="button"
              onClick={() => {
                s.resolveCopy(false);
                inspectCopy(undefined);
              }}
            >
              Discard local copy
            </button>
            {outdated ? (
              <button className="button primary" onClick={() => inspectCopy(s.previewCopy())}>
                Refresh comparison
              </button>
            ) : (
              <button
                className="button primary"
                onClick={() => {
                  if (s.resolveCopy(true, recovery)) inspectCopy(undefined);
                }}
              >
                Merge into draft
              </button>
            )}
          </footer>
        </Overlay>
      )}
      <div className="studio-body">
        <Canvas session={s} title={title} mode={view} />
        {view === "Preview" && (
          <article className="folio-sheet folio-preview">
            <h1>{title}</h1>
            <Document page={s.page} text={markdown} />
          </article>
        )}
        {published && (
          <aside className="folio-notes" hidden={!comments}>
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
          </aside>
        )}
      </div>
      <footer className="folio-bottom">
        <nav aria-label="Draft view">
          {(["Write", "Source", "Preview"] as const).map((v) => (
            <button key={v} onClick={() => mode(v)} aria-pressed={view === v}>
              {v}
            </button>
          ))}
        </nav>
        <span>{words} words</span>
        {state.changed && (
          <button disabled={busy} onClick={() => ask(true)}>
            Discard changes
          </button>
        )}
      </footer>
      {discard && (
        <Overlay heading="Discard everyone’s changes?" close={() => ask(false)}>
          <p>This resets the shared draft to the last published version, including edits from other people.</p>
          <footer>
            <button className="button" onClick={() => ask(false)}>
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
              Discard draft
            </button>
          </footer>
        </Overlay>
      )}
      {snapshot && (
        <Overlay
          heading="Review changes"
          close={() => {
            if (!busy) review(undefined);
          }}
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
          {stale && (
            <p role="alert">The page or draft changed during review. Reopen this review to see the latest version.</p>
          )}
          <footer>
            <button className="button" disabled={busy} onClick={() => review(undefined)}>
              <PencilLine />
              Keep editing
            </button>
            <button
              className="button primary"
              disabled={busy || stale || !!archiveRoot(snapshot.page.raw)}
              onClick={publish}
            >
              Publish
            </button>
          </footer>
        </Overlay>
      )}
      {old && (
        <Overlay heading={"Restore version " + restore + "?"} close={() => setOld(undefined)}>
          <p>This replaces the current shared draft. The published page stays unchanged.</p>
          <Redline before={base.title + "\n\n" + base.markdown} after={old.title + "\n\n" + toText(old)} />
          <footer>
            <button className="button" onClick={() => setOld(undefined)}>
              Cancel
            </button>
            <button
              className="button primary"
              onClick={() =>
                perform(async () => {
                  s.restoreVersion(old, base);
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

function Redline({ before, after }: { before: string; after: string }) {
  const change = useMemo(() => (before.length + after.length < 50000 ? diff(before, after) : null), [before, after]);
  return (
    <pre className="folio-redline">
      {change ? (
        change.map(([sign, part], i) =>
          sign === 1 ? <ins key={i}>{part}</ins> : sign === -1 ? <del key={i}>{part}</del> : part,
        )
      ) : (
        <>
          <del>{before}</del>
          {"\n"}
          <ins>{after}</ins>
        </>
      )}
    </pre>
  );
}
