import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Link2, MessageSquarePlus, X } from "lucide-react";
import { CS_WIKI, type Page } from "../../src/wiki/model";
import type { Comment } from "../../src/model";
import { threads, quoteExtensions, decisionOf, type Quote, type Decision } from "../../src/wiki/threads";
import { Avatar } from "../Avatar";
import { Markdown } from "../Markdown";
import { identify, Link, notify, useWorkspace } from "../workspace";
import { write } from "../api";
import { textIndex } from "./anchors";

type Pick = { quote: Quote; left: number; top: number };
type Props = {
  page: Page;
  comments: Comment[];
  refresh: () => void;
  article: RefObject<HTMLElement | null>;
  active: boolean;
  show: (visible: boolean) => void;
  historical: boolean;
  initial: string;
};
export function Discussion({ page, comments, refresh, article, active, show, historical, initial }: Props) {
  const users = useWorkspace((s) => s.users);
  const [body, type] = useState("");
  const [reply, to] = useState("");
  const [quote, attach] = useState<Quote>();
  const [busy, wait] = useState(false);
  const [pick, offer] = useState<Pick>();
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
  const [filter, change] = useState("all");
  const [error, fail] = useState("");
  const [ranges, setRanges] = useState(new Map<string, Range>());
  const input = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const target = "Composition/" + page.id;
  const edition = target + "/_history/" + page.versionId;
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
    if (body.trim() && (reply !== id || quote !== q)) {
      notify("Post or clear your current comment first.", "error");
      return;
    }
    to(id);
    attach(q);
    show(true);
    offer(undefined);
    window.getSelection()?.removeAllRanges();
    requestAnimationFrame(() => input.current?.focus());
  }
  useEffect(() => {
    const root = article.current?.querySelector<HTMLElement>(".folio-article");
    if (!root || historical) return;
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
        if (!quote) {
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
      document.removeEventListener("selectionchange", selection);
      window.removeEventListener("scroll", clear, true);
      window.removeEventListener("resize", clear);
    };
  }, [article, edition, historical]);
  useEffect(() => {
    const root = article.current?.querySelector<HTMLElement>(".folio-article");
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
    const observer = new MutationObserver(connect);
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [groups, article, edition]);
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
    const item = panel.current?.querySelector<HTMLElement>('[data-message="' + CSS.escape(focus) + '"]');
    const notes = panel.current?.closest(".folio-notes");
    if (item && notes) {
      const pos = item.getBoundingClientRect(),
        bounds = notes.getBoundingClientRect();
      if (pos.top < bounds.top || pos.bottom > bounds.bottom) notes.scrollTop += pos.top - bounds.top - 54;
    }
  }, [rootId, active, focus]);
  useEffect(() => {
    const root = article.current;
    if (!root || !ranges.size) return;
    function click(e: MouseEvent) {
      if (getSelection()?.toString() || (e.target as Element).closest("a,button,input")) return;
      for (const [id, range] of ranges) {
        if (
          !Array.from(range.getClientRects()).some(
            (r) => r.left <= e.clientX && r.right >= e.clientX && r.top <= e.clientY && r.bottom >= e.clientY,
          )
        )
          continue;
        select(id);
        change("all");
        show(true);
        return;
      }
    }
    root.addEventListener("click", click);
    return () => root.removeEventListener("click", click);
  }, [ranges, article, show]);
  async function send(id: string, action?: Decision) {
    if (busy || (!action && !body.trim())) return;
    const uid = useWorkspace.getState().me || (await identify());
    if (!uid) return;
    wait(true);
    fail("");
    const text = action ? (action === "thread-resolved" ? "Resolved" : "Reopened") : body.trim();
    const handles = new Set([...text.matchAll(/(?:^|\s)@([\w-]+)/g)].map((m) => m[1].toLowerCase()));
    const recipient = handles.size
      ? [...users.values()]
          .filter((u) => handles.has((u.login || u.id).toLowerCase()))
          .map((u) => ({ reference: "Practitioner/" + u.id }))
      : [];
    try {
      const saved = await write("POST", "Communication", {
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
  const visible = groups.filter(
    (g) =>
      filter === "all" ||
      (filter === "resolved" ? g.resolved : filter === "unplaced" ? g.quote && !ranges.has(g.root.id) : !g.resolved),
  );
  function message(c: Comment) {
    const action = c.raw?.inResponseTo?.length && decisionOf(c.raw);
    return (
      <div key={c.id} className="thread-message" data-message={c.id}>
        <div className="thread-who">
          <Avatar id={c.author} size={21} />
          <strong>{users.get(c.author || "")?.name ?? c.author}</strong>
          <button
            title="Copy comment link"
            aria-label="Copy comment link"
            type="button"
            className="icon-button"
            onClick={() =>
              navigator.clipboard.writeText(location.origin + "/pages/" + page.id + "?comment=" + c.id).then(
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
          <Markdown text={c.body} />
        )}
      </div>
    );
  }
  return (
    <div className="threads" ref={panel}>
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
          <Link to={"/pages/" + page.id + (focus ? "?comment=" + focus : "?activity=comments")}>
            Return to current page
          </Link>
        </p>
      )}
      {!historical && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send(reply);
          }}
        >
          {(reply || quote) && (
            <div className="thread-context">
              <span>{quote ? quote.exact : "Replying to " + comments.find((c) => c.id === reply)?.body}</span>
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
          <textarea
            className="input"
            disabled={busy}
            ref={input}
            rows={3}
            aria-label={reply ? "Reply text" : "New comment"}
            value={body}
            onChange={(e) => type(e.target.value)}
            placeholder={reply ? "Write a reply…" : "Write a comment…"}
          />
          <button className="button primary small" disabled={!body.trim() || busy}>
            {reply ? "Post reply" : "Post comment"}
          </button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="thread-filter">
        <span>
          {visible.length} {visible.length === 1 ? "thread" : "threads"}
        </span>
        <select aria-label="Filter threads" value={filter} onChange={(e) => change(e.target.value)}>
          <option value="all">All</option>
          <option value="open">Open</option>
          <option value="resolved">Resolved</option>
          <option value="unplaced">Unplaced</option>
        </select>
      </div>
      {!visible.length && <p className="muted">{groups.length ? "No matching threads" : "No comments yet."}</p>}
      <ol>
        {active &&
          visible.map(({ root, replies, resolved, quote: q }) => (
            <li key={root.id} className={rootId === root.id ? "thread-active" : ""}>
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
                    {!ranges.has(root.id) && "Unplaced · "}
                    {q.version.startsWith(target + "/_history/") ? (
                      <Link
                        to={"/pages/" + page.id + "?version=" + q.version.split("/").at(-1) + "&comment=" + root.id}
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
              {!historical && (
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
              )}
            </li>
          ))}
      </ol>
    </div>
  );
}
