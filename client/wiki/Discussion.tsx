import { replaceFilters } from "../useListFilters";
import {pageUrl} from "../../src/wiki/urls";
import { MentionInput } from "../MentionInput";
import { peopleIndex } from "../mentionHandles";
import { useLayoutEffect, type ReactNode, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Link2, MessageSquarePlus, X } from "lucide-react";
import { CS_WIKI, type Page } from "../../src/wiki/model";
import type { Comment } from "../../src/model";
import { locate, threads, quoteExtensions, decisionOf, type Quote, type Decision } from "../../src/wiki/threads";
import { Avatar } from "../Avatar";
import { Markdown } from "../Markdown";
import { go, identify, Link, notify, useWorkspace } from "../workspace";
import { commentSender } from "../api";
import { sentenceAt, textIndex } from "./anchors";

// Older Android Chrome anchors fixed descendants to a query container.
// Keep the sheet outside the article and above the on-screen keyboard.
export function PageNotes({open, children}: {open:boolean; children:ReactNode}) {
  const [phone] = useState(() => matchMedia("(max-width: 670px)").matches);
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = host.current, view = window.visualViewport;
    if (!open || !el || !view) return;
    function place() {
      el!.style.height = view!.height + "px";
      el!.style.top = view!.offsetTop + "px";
    }
    place();
    view.addEventListener("resize",place);
    view.addEventListener("scroll",place);
    return () => {
      view.removeEventListener("resize",place);
      view.removeEventListener("scroll",place);
    };
  }, [open]);
  const notes = <aside className="folio-notes" hidden={!open}>{children}</aside>;
  return phone ? createPortal(<div className="folio notes-viewport" ref={host} hidden={!open}>{notes}</div>, document.body) : notes;
}

type Pick = { quote: Quote; left: number; top: number };
type Props = {
  page: Page;
  comments: Comment[];
  refresh: () => void;
  article: RefObject<HTMLElement | null>;
  active: boolean;
  show: (visible: boolean) => void;
  editing?: { mode: string; published: string };
  historical: boolean;
  readOnly?: boolean;
  initial: string;
};
export function Discussion({ page, comments, refresh, article, active, show, historical, initial, editing, readOnly }: Props) {
  const me = useWorkspace((s) => s.me);
  const locked = historical || readOnly || !me;
  const users = useWorkspace((s) => s.users);
  const [body, type] = useState("");
  const [reply, to] = useState("");
  const [quote, attach] = useState<Quote>();
  const [postComment] = useState(commentSender);
  const [busy, wait] = useState(false);
  const [pick, offer] = useState<Pick>();
  const [single, isolate] = useState(!!initial && navigator.maxTouchPoints > 0);
  const virtual = editing && editing.mode !== "Preview";
  const surface = virtual ? ".cm-content" : ".folio-article";
  function visibleQuote(q: Quote) {
    if (!editing) return q;
    // Published comments must never include adjacent text from the shared draft.
    const from = locate(editing.published, q);
    if (from === undefined) return;
    const end = from + q.exact.length;
    return {
      ...q,
      prefix: editing.published.slice(Math.max(0, from - 48), from),
      suffix: editing.published.slice(end, end + 48),
    };
  }
  const target = "Composition/" + page.id;
  const edition = target + "/_history/" + page.versionId;
  const touch = navigator.maxTouchPoints > 0 || matchMedia("(pointer: coarse)").matches;
  const [choosing, choose] = useState(false);
  useEffect(() => {
    if (!choosing) return;
    const root = article.current?.querySelector<HTMLElement>(surface);
    if (!root || active || locked) { choose(false); return; }
    root.classList.add("choose-passage");
    const prevent = (e:Event) => { e.preventDefault(); e.stopPropagation(); };
    function tap(e:MouseEvent) {
      prevent(e);
      const q = sentenceAt(root!, e.clientX, e.clientY, edition);
      if (!q) return notify("Tap the words of a sentence in the page.", "error");
      choose(false);
      compose("", q);
    }
    function escape(e:KeyboardEvent) {
      if (e.key === "Escape") { choose(false); show(true); }
    }
    root.addEventListener("mousedown",prevent,true);
    root.addEventListener("contextmenu",prevent,true);
    root.addEventListener("click",tap,true);
    document.addEventListener("keydown",escape);
    return () => {
      root.classList.remove("choose-passage");
      root.removeEventListener("mousedown",prevent,true);
      root.removeEventListener("contextmenu",prevent,true);
      root.removeEventListener("click",tap,true);
      document.removeEventListener("keydown",escape);
    };
  }, [choosing, active, surface, locked, edition, editing?.published]);
  useEffect(() => {
    if (!pick) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") offer(undefined);
      if ((e.metaKey || e.ctrlKey) && e.altKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        compose("", pick.quote);
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [pick, body, quote, reply]);
  const [focus, select] = useState(initial);
  const [localFilter, setLocalFilter] = useState("all");
  const href = useWorkspace((s) => editing ? "" : s.href);
  const threadsFilter = new URL(href, location.origin).searchParams.get("threads");
  const filter = editing ? localFilter : threadsFilter && ["open", "resolved", "unplaced"].includes(threadsFilter) ? threadsFilter : "all";
  function change(value: string) {
    if (editing) setLocalFilter(value);
    else if (href === useWorkspace.getState().href) replaceFilters({ threads: value === "all" ? "" : value });
  }
  const [error, fail] = useState("");
  const [ranges, setRanges] = useState(new Map<string, Range>());
  const input = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => threads(comments), [comments]);
  const current = groups.find((g) => g.root.id === focus || g.replies.some((r) => r.id === focus));
  const rootId = current?.root.id;
  const wide = () =>
    !!panel.current?.closest(".folio-notes") &&
    getComputedStyle(panel.current.closest(".folio-notes")!).position !== "fixed";
  function jump(id: string) {
    const range = ranges.get(id);
    if (!range) return;
    if (!wide()) show(false);
    requestAnimationFrame(() => range.startContainer.parentElement?.scrollIntoView({ block: "center" }));
  }
  function compose(id = "", q?: Quote) {
    if (body.trim() && (reply !== id || (quote && quote !== q))) {
      notify("Post or clear your current comment first.", "error");
      return;
    }
    if (q) {
      q = visibleQuote(q);
      if (!q) {
        notify("This text isn’t in the published page. Publish it before attaching a public comment.", "error");
        return;
      }
    }
    to(id);
    attach(q);
    show(true);
    offer(undefined);
    window.getSelection()?.removeAllRanges();
    requestAnimationFrame(() => {
      const notes = panel.current?.closest(".folio-notes");
      if (id) input.current?.closest("form")?.scrollIntoView({ block: "nearest" });
      else if (notes) notes.scrollTop = 0;
      input.current?.focus({ preventScroll: true });
    });
  }
  useEffect(() => {
    const root = article.current?.querySelector<HTMLElement>(surface);
    // Never compete with the phone's native selection and copy controls.
    if (!root || locked || navigator.maxTouchPoints > 0 || matchMedia("(pointer: coarse)").matches) return;
    let timer: number;
    function selection() {
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const selection = getSelection();
        if (!selection?.rangeCount || selection.isCollapsed || !root!.contains(selection.anchorNode)) {
          offer(undefined);
          return;
        }
        const range = selection.getRangeAt(0);
        const quote = textIndex(root!).capture(range, edition);
        if (!quote || (editing && !visibleQuote(quote))) {
          offer(undefined);
          return;
        }
        const rect = range.getBoundingClientRect();
        offer({
          quote,
          left: Math.max(8, Math.min(innerWidth - 161, rect.left)),
          top: rect.bottom + 48 < innerHeight ? rect.bottom + 6 : Math.max(6, rect.top - 43),
        });
      }, 100);
    }
    function clear() {
      offer(undefined);
    }
    document.addEventListener("selectionchange", selection);
    window.addEventListener("scroll", clear, true);
    window.addEventListener("resize", clear);
    return () => {
      clearTimeout(timer);
      offer(undefined);
      document.removeEventListener("selectionchange", selection);
      window.removeEventListener("scroll", clear, true);
      window.removeEventListener("resize", clear);
    };
  }, [article, edition, locked, surface, editing?.published]);
  useEffect(() => {
    const root = article.current?.querySelector<HTMLElement>(surface);
    if (!root || !groups.some((g) => g.quote)) {
      setRanges(new Map());
      return;
    }
    function connect() {
      const index = textIndex(root!);
      const next = new Map<string, Range>();
      for (const g of groups)
        if (g.quote && !g.detached) {
          const range = index.find(g.quote);
          if (range) next.set(g.root.id, range);
        }
      setRanges(next);
    }
    connect();
    let timer: number;
    const observer = new MutationObserver(() => {
      clearTimeout(timer);
      timer = window.setTimeout(connect, editing ? 180 : 30);
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [groups, article, edition, surface, editing?.mode]);
  useEffect(() => {
    if (!CSS.highlights) return;
    const open = new Highlight(),
      selected = new Highlight();
    for (const g of groups) {
      const range = ranges.get(g.root.id);
      if (!range) continue;
      if (rootId === g.root.id) selected.add(range);
      else if (!g.resolved) open.add(range);
    }
    CSS.highlights.set("stoke-comments", open);
    CSS.highlights.set("stoke-selected", selected);
    return () => {
      CSS.highlights.delete("stoke-comments");
      CSS.highlights.delete("stoke-selected");
    };
  }, [groups, ranges, rootId]);
  useEffect(() => {
    if (!active || !rootId) return;
    if (reply) return;
    const item = panel.current?.querySelector<HTMLElement>('[data-message="' + CSS.escape(focus) + '"]');
    const notes = panel.current?.closest(".folio-notes");
    if (item && notes) {
      const pos = item.getBoundingClientRect(),
        bounds = notes.getBoundingClientRect();
      if (single && focus === rootId) notes.scrollTop = 0;
      else if (pos.top < bounds.top || pos.bottom > bounds.bottom) notes.scrollTop += pos.top - bounds.top - 54;
    }
  }, [rootId, active, focus, single]);
  useEffect(() => {
    const root = article.current?.querySelector<HTMLElement>(surface);
    if (!root || !ranges.size) return;
    function click(e: MouseEvent) {
      if (reply || (editing && editing.mode !== "Preview" && !active)) return;
      if (getSelection()?.toString() || (e.target as Element).closest("a,button,input")) return;
      for (const [id, range] of ranges) {
        if (
          !Array.from(range.getClientRects()).some(
            (r) => r.left <= e.clientX && r.right >= e.clientX && r.top <= e.clientY && r.bottom >= e.clientY,
          )
        )
          continue;
        isolate(navigator.maxTouchPoints > 0 && !body.trim());
        select(id);
        change("all");
        show(true);
        return;
      }
    }
    root.addEventListener("click", click);
    return () => root.removeEventListener("click", click);
  }, [ranges, article, show, active, body, reply, surface]);
  async function send(id: string, action?: Decision) {
    if (locked || busy || (!action && !body.trim())) return;
    const uid = useWorkspace.getState().me || (await identify());
    if (!uid) return;
    wait(true);
    fail("");
    const text = action ? (action === "thread-resolved" ? "Resolved" : "Reopened") : body.trim();
    const recipient = peopleIndex(users).recipients(text);
    try {
      const saved = await postComment({
        resourceType: "Communication",
        status: "completed",
        partOf: [{ reference: target }],
        sender: { reference: "Practitioner/" + uid },
        payload: [{ contentString: text }],
        ...(recipient.length ? { recipient } : {}),
        ...(id
          ? { inResponseTo: [{ reference: "Communication/" + id }] }
          : quote
            ? { extension: quoteExtensions(quote) }
            : {}),
        ...(action ? { category: [{ coding: [{ system: CS_WIKI, code: action }] }] } : {}),
      });
      if (!action) {
        type("");
        to("");
        attach(undefined);
      }
      change("all");
      select(saved?.id || id);
      refresh();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const focused = single && current;
  const visible = focused
    ? [focused]
    : groups.filter(
        (g) =>
          filter === "all" ||
          (filter === "resolved"
            ? g.resolved
            : filter === "unplaced"
              ? g.quote && !ranges.has(g.root.id)
              : !g.resolved),
      );
  function message(c: Comment) {
    const action = c.raw?.inResponseTo?.length && decisionOf(c.raw);
    return (
      <div key={c.id} className="thread-message" data-message={c.id}>
        <div className="thread-who">
          {c.author && users.has(c.author) && <Avatar id={c.author} size={21} />}
          <strong>{users.get(c.author || "")?.name ?? "Author unavailable"}</strong>
          {c.sender && c.sender !== c.author && users.has(c.sender) && (
            <small>Imported via {users.get(c.sender)?.name}</small>
          )}
          <button
            title="Copy comment link"
            aria-label="Copy comment link"
            type="button"
            className="icon-button"
            onClick={() =>
              navigator.clipboard.writeText(location.origin + pageUrl(page) + "?comment=" + c.id).then(
                () => notify("Comment link copied"),
                () => notify("Could not copy the link", "error"),
              )
            }
          >
            <Link2 size={14} />
          </button>
        </div>
        <time>{new Date(c.created).toLocaleString()}</time>
        {action ? (
          <span className="thread-state">{action === "thread-resolved" ? "Resolved" : "Reopened"}</span>
        ) : (
          <Markdown text={c.body} recipients={c.raw?.recipient} />
        )}
      </div>
    );
  }
  const composer = (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void send(reply);
      }}
    >
      {touch && !reply && !quote && typeof Intl.Segmenter === "function" && (
        <button className="button small passage-start" type="button" disabled={busy}
          onClick={() => { choose(true); show(false); }}>
          <MessageSquarePlus size={16}/> Choose a sentence
        </button>
      )}
      {editing && <p className="muted thread-scope">Comments appear immediately on the published page.</p>}
      {quote && (
        <div className="thread-context">
          <span>{quote.exact}</span>
          <button
            className="icon-button"
            type="button"
            aria-label="Remove comment context"
            onClick={() => {
              to("");
              attach(undefined);
            }}
          >
            <X size={15} />
          </button>
        </div>
      )}
      <MentionInput
        className="input"
        disabled={busy}
        inputRef={input}
        rows={2}
        aria-label={reply ? "Reply text" : "New comment"}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void send(reply);
          }
        }}
        value={body}
        change={type}
        placeholder={reply ? "Write a reply…" : "Write a comment, @mention someone…"}
      />
      <button className="button primary small" disabled={!body.trim() || busy}>
        {reply ? "Post reply" : "Post comment"}
      </button>
      {reply && (
        <button
          type="button"
          className="button small quiet"
          disabled={busy}
          onClick={() => {
            if (!body.trim() || confirm("Discard this reply?")) {
              type("");
              to("");
              fail("");
            }
          }}
        >
          Cancel
        </button>
      )}
      {error && <p role="alert">{error}</p>}
    </form>
  );
  return (
    <div className="threads" ref={panel}>
      {choosing && createPortal(
        <div className="passage-picker" role="status">
          Tap a sentence to quote it
          <button className="button small" onClick={() => { choose(false); show(true); }}>Cancel</button>
        </div>, document.body)}
      {pick &&
        createPortal(
          <button
            type="button"
            className="button primary quote-pick"
            title="Comment on selection (Ctrl+Alt+M)"
            aria-keyshortcuts="Control+Alt+M Meta+Alt+M"
            style={{ top: pick.top, left: pick.left }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => compose("", pick.quote)}
          >
            <MessageSquarePlus size={15} />
            Comment
          </button>,
          document.body,
        )}
      {historical && (
        <p className="muted">
          Current discussion shown against version {page.versionId}.{" "}
          <Link to={pageUrl(page) + (focus ? "?comment=" + focus : "?activity=comments")}>
            Return to current page
          </Link>
        </p>
      )}
      {focused && (
        <button className="button quiet small thread-back" onClick={() => isolate(false)}>
          ← All comments
        </button>
      )}
      {!me && !historical && !readOnly && (
        <button className="button small" onClick={() => {
          // Keep the comments panel open across a scoped account reload.
          if (!initial) go(pageUrl(page) + "?activity=comments", true);
          void identify();
        }}>Choose account to comment</button>
      )}
      {!locked && !focused && !reply && composer}
      {!focused && (
        <div className="thread-filter">
          <span>
            {visible.length} {visible.length === 1 ? "thread" : "threads"}
          </span>
          <select
            disabled={!!reply}
            aria-label="Filter threads"
            value={filter}
            onChange={(e) => change(e.target.value)}
          >
            <option value="all">All</option>
            <option value="open">Open</option>
            <option value="resolved">Resolved</option>
            <option value="unplaced">{virtual ? "Outside view" : "Unplaced"}</option>
          </select>
        </div>
      )}
      {!visible.length && <p className="muted">{groups.length ? "No matching threads" : "No comments yet."}</p>}
      <ol>
        {active &&
          visible.map(({ root, replies, resolved, quote: q }) => (
            <li key={root.id} className={!focused && rootId === root.id ? "thread-active" : ""}>
              {q && (
                <div className="thread-quote">
                  {ranges.has(root.id) ? (
                    <button
                      onClick={() => {
                        select(root.id);
                        jump(root.id);
                      }}
                      title="Show passage"
                    >
                      {q.exact}
                    </button>
                  ) : (
                    <span>{q.exact}</span>
                  )}
                  <small>
                    {q.marker && "Passage edited · "}
                    {!ranges.has(root.id) && (virtual ? "Outside visible text · " : "Unplaced · ")}
                    {q.version.startsWith(target + "/_history/") ? (
                      <Link
                        to={pageUrl(page) + "?version=" + q.version.split("/").at(-1) + "&comment=" + root.id}
                      >
                        Original version {q.version.split("/").at(-1)}
                      </Link>
                    ) : (
                      "Imported from Confluence"
                    )}
                  </small>
                </div>
              )}
              {resolved && !replies.some((c) => decisionOf(c.raw)) && <span className="thread-state">Resolved</span>}
              {message(root)}
              {!!replies.length && <div className="thread-replies">{replies.map(message)}</div>}
              {!locked &&
                (reply === root.id ? (
                  composer
                ) : (
                  <div className="thread-actions">
                    <button className="button small" onClick={() => compose(root.id)}>
                      Reply
                    </button>
                    <button
                      className="button quiet small"
                      disabled={busy}
                      onClick={() => send(root.id, resolved ? "thread-reopened" : "thread-resolved")}
                    >
                      <Check size={14} />
                      {resolved ? "Reopen" : "Resolve"}
                    </button>
                  </div>
                ))}
            </li>
          ))}
      </ol>
    </div>
  );
}
