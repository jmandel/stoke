import { mark } from "./mark";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  ArrowRight,
  CalendarDays,
  History,
  FilePenLine,
  FileText,
  ListChecks,
  MessageSquare,
  Search,
} from "lucide-react";
import { Avatar } from "../Avatar";
import { SpaceMark } from "../SpaceMark";
import { visits, recentPaths } from "../trail";
import { go, Link, useWorkspace } from "../workspace";
import {
  findPath,
  appendResults,
  pagingFailure,
  hasMore,
  size,
  type ResultGroup,
  globalSearch,
  typeSearch,
  modes,
  scopedModes,
  labels,
  type Mode,
  issueKey,
  parseFind,
  type GlobalResult,
  type Hit,
} from "../discovery";
import { useMore } from "./useMore";
import { ScopeInput } from "./ScopeInput";
import { parseScope, scopeCode } from "./scope";

function recentSearches(key: string): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "[]");
    return Array.isArray(saved) ? saved.filter((q) => typeof q === "string").slice(0, 8) : [];
  } catch {
    return [];
  }
}

export function focusFind() {
  const field = document.querySelector<HTMLInputElement>("#global-find");
  if (!field) return;
  field.focus({ preventScroll: true });
  // Typing after the shortcut should keep an existing scope intact.
  if (parseScope(field.value, useWorkspace.getState().spaces).selected.length)
    field.setSelectionRange(field.value.length, field.value.length);
  else field.select();
}

// Reset the browser's own editing history on navigation or a change of account.
// The same native input stays mounted throughout opening, typing and dismissal.
export function QuickFindFull({ autoFocus = false, initialDraft = "" }: { autoFocus?: boolean; initialDraft?: string }) {
  const href = useWorkspace((s) => s.href);
  const me = useWorkspace((s) => s.me);
  const search = href.startsWith("/find?") ? parseFind(href) : undefined;
  const initial = initialDraft || (search ? [search.q, search.space && "space:" + search.space].filter(Boolean).join(" ") : "");
  return <HeaderSearch key={me + ":" + href} me={me} initial={initial} near={search?.near} autoFocus={autoFocus} />;
}

function HeaderSearch({ me, initial, near, autoFocus }: { me: string; initial: string; near?: string; autoFocus?: boolean }) {
  const href = useWorkspace((s) => s.href);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const paging = useRef<AbortController | null>(null);
  const [open, show] = useState(Boolean(autoFocus));
  useEffect(() => {
    if (autoFocus) focusFind();
  }, [autoFocus]);
  const [picking, pick] = useState(false);
  const [raw, type] = useState(initial);
  const [at, point] = useState(-1);
  const [retry, refresh] = useState(0);
  const [result, display] = useState<{ query: string; data: GlobalResult; busy: boolean }>();
  const current = useWorkspace((s) => s.activeSpace || near);
  const local = useWorkspace(
    (s) => /^\/(s|pages)\//.test(s.path) && s.spaces.find((x) => x.key === s.activeSpace),
  );
  const spaces = useWorkspace((s) => s.spaces);
  const trackers = useWorkspace((s) => s.trackers);
  const users = useWorkspace((s) => s.users);
  const pins = useWorkspace((s) => s.pins);
  const context = useMemo(
    () => ({ spaces, trackers, users, me, current, excerpts: true, recent: recentPaths(me) }),
    [spaces, trackers, users, me, current],
  );
  const frequent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const { space } of visits(me)) if (space) counts.set(space, (counts.get(space) || 0) + 1);
    const keys = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!);
    return [...keys, ...spaces.filter((s) => pins.includes("space:" + s.id)).map((s) => s.key)];
  }, [me, pins, spaces]);

  const query = raw.trim();
  const parsed = useMemo(() => parseScope(query, spaces), [query, spaces]);
  const [fullText, setFullText] = useState(() => parseFind(href).body ?? false);
  const [filter, setFilter] = useState<Mode>(() => parseFind(href).mode);
  const allowed = parsed.selected.length ? scopedModes : modes;
  const mode: Mode = allowed.some((x) => x === filter) ? filter : "all";
  function choose(next: Mode) {
    if (next !== mode) {
      pending.current?.abort();
      display(undefined);
      point(-1);
      setFullText(data?.groups.find(group => group.kind === next)?.body ?? false);
      setFilter(next);
    }
    input.current?.focus({ preventScroll: true });
  }
  const searching = open && !!parsed.text && !parsed.invalid;
  useEffect(() => {
    if (open && !useWorkspace.getState().usersLoaded) void useWorkspace.getState().ensureUsers();
  }, [open]);
  const body = fullText && (mode === "pages" || mode === "issues");
  const all = findPath({ q: query, mode, near: current, body });
  const matches = result?.query === all ? result : undefined;
  const busy = searching && (!matches || matches.busy);
  const data = matches?.data;

  // Only record committed searches, never intermediate text or result data.
  const recentKey = "stoke.search." + me;
  const [history, setHistory] = useState(() => recentSearches(recentKey));
  function remember(value?: string) {
    const next = value ? [value, ...recentSearches(recentKey).filter((q) => q !== value)].slice(0, 8) : [];
    setHistory(next);
    try {
      if (next.length) localStorage.setItem(recentKey, JSON.stringify(next));
      else localStorage.removeItem(recentKey);
    } catch {
      /* Storage may be unavailable in a private tab. */
    }
  }
  function commit(to: string) {
    if (parsed.text && !to.startsWith("/s/")) remember(query);
    else if (to.startsWith("/find?")) remember(parseFind(to).q);
    close();
  }
  function close() {
    paging.current?.abort();
    pending.current?.abort();
    show(false);
    point(-1);
    pick(false);
    display(undefined);
    input.current?.blur();
  }

  useLayoutEffect(() => {
    if (!open) return;
    const root = box.current!;
    const viewport = window.visualViewport;
    function resize() {
      root.style.setProperty("--visible-height", (viewport?.height ?? window.innerHeight) + "px");
      root.style.setProperty("--visible-top", (viewport?.offsetTop || 0) + "px");
    }
    function outside(event: Event) {
      if (!root.contains(event.target as Node)) close();
    }
    resize();
    viewport?.addEventListener("resize", resize);
    viewport?.addEventListener("scroll", resize);
    // The IME can blur the input when the keyboard closes. Keep results available
    // until an explicit dismissal, outside interaction or navigation.
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    return () => {
      viewport?.removeEventListener("resize", resize);
      viewport?.removeEventListener("scroll", resize);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  useEffect(() => {
    if (!searching) return;
    const controller = (pending.current = new AbortController());
    const { signal } = controller;
    const update = (data: GlobalResult, busy: boolean) => {
      if (!signal.aborted) display({ query: all, data, busy });
    };
    const timer = setTimeout(async () => {
      try {
        if (mode !== "all") {
          const { hits, cursor, more } = await typeSearch(
            { q: parsed.text, space: parsed.selected.map((s) => s.key).join(",") || undefined, mode, body },
            signal,
            context,
          );
          update({ groups: hits.length || more
            ? [{ kind: mode, label: labels[mode], hits, cursor, next: more ? size : undefined, body }]
            : [], failed: [] }, false);
          return;
        }
        const data = await globalSearch(query, signal, context, (partial) => update(partial, true));
        update(data, false);
      } catch {
        update({ groups: [], failed: ["Stoke"] }, false);
      }
    }, 85);
    return () => {
      controller.abort();
      paging.current?.abort();
      clearTimeout(timer);
    };
  }, [query, searching, context, retry, all, mode, body, parsed]);

  const [loading, setLoading] = useState<ResultGroup>();
  const [failed, setFailed] = useState<{ group: ResultGroup } & ReturnType<typeof pagingFailure>>();
  function restart() {
    point(-1);
    display(undefined);
    setFailed(undefined);
    refresh(n => n + 1);
    input.current?.focus({ preventScroll: true });
  }
  async function expand(group: ResultGroup) {
    if (!data || busy || (loading && data.groups.includes(loading))) return;
    if (failed?.group === group && failed.restart) return restart();
    paging.current?.abort();
    const ctrl = paging.current = new AbortController();
    setLoading(group);
    setFailed(undefined);
    try {
      const next = await appendResults(group, {
        mode, q: parsed.text, space: parsed.selected.map(s => s.key).join(",") || undefined,
      }, ctrl.signal, context);
      if (ctrl.signal.aborted) return;
      display(previous => previous?.data !== data ? previous : {
        ...previous, data: { ...data, groups: data.groups.map(g => g === group ? next : g) },
      });
    } catch (error) {
      if (!ctrl.signal.aborted) setFailed({ group, ...pagingFailure(error) });
    } finally {
      if (paging.current === ctrl) paging.current = null;
      setLoading(current => current === group ? undefined : current);
    }
  }
  const single = mode !== "all" && data?.groups[0];
  const trigger = useMore(!!single && hasMore(single) && !picking && !busy, () => {
    if (single && failed?.group !== single && at < 0) void expand(single);
  }, true);

  type Option = Hit & { expand?: ResultGroup };
  const groups = useMemo<{ kind: string; label: string; hits: Option[] }[]>(() => {
    if (!open || parsed.invalid) return [];
    if (parsed.text) return (data?.groups ?? []).map(group => {
      if (busy || !hasMore(group)) return group;
      const option: Option = {
        title: loading === group ? "Loading…" : failed?.group === group ? (failed.restart ? "Refresh results" : "Retry") : "Show more " + group.label.toLowerCase(),
        context: "", to: "", expand: group,
      };
      return { ...group, hits: [...group.hits, option] };
    });
    const recent = visits(me)
      .filter(
        (v) =>
          v.href.startsWith("/") &&
          !v.href.startsWith("//") &&
          (!parsed.selected.length || parsed.selected.some((s) => s.key === v.space)) &&
          (mode === "all" || mode === visitType(v.href)),
      )
      .map((v) => ({
        title: v.title,
        context: v.detail,
        to: v.address?.startsWith("/") && !v.address.startsWith("//") ? v.address : v.href,
        when: v.at,
      }));
    const searches = history.filter((q) => !parseScope(q, spaces).invalid).slice(0, 3);
    return [
      ...(recent.length ? [{ label: "Recently visited", kind: "visited", hits: recent }] : []),
      ...(searches.length && mode === "all"
        ? [
            {
              label: "Recent searches",
              kind: "recent",
              hits: searches.map((q) => ({ title: q, context: "", to: findPath({ q, mode: "all" }) })),
            },
          ]
        : []),
    ];
  }, [open, parsed, data, history, spaces, mode, me, loading, failed, busy]);
  const hits: Option[] = groups.flatMap((g) => g.hits);
  const activeId = hits[at] ? "find-match-" + at : undefined;
  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);
  useLayoutEffect(() => {
    const list = document.getElementById("matches");
    if (list) list.scrollTop = 0;
  }, [query, picking, mode]);

  useEffect(() => {
    if (picking) point(-1);
  }, [picking]);

  function keys(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
    if (hits.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      // Freeze the visible snapshot before moving the cursor. A late page
      // response must never put a different destination under the user's Enter.
      if (busy) pending.current?.abort();
      if (mode === "all") paging.current?.abort();
      display((previous) => ({
        query: all,
        data: previous?.query === all ? previous.data : { groups: [], failed: [] },
        busy: false,
      }));
      point(e.key === "ArrowDown" ? (at + 1) % hits.length : (at <= 0 ? hits.length : at) - 1);
    }
    if (e.key === "Enter" || (e.key === "Tab" && !e.shiftKey && activeId)) {
      e.preventDefault();
      const forceAll = e.ctrlKey || e.metaKey;
      if (query !== e.currentTarget.value.trim() || parsed.invalid || (picking && !forceAll)) return;
      const key = (mode === "all" || mode === "issues") && issueKey(query, trackers);
      const more = hits[at]?.expand;
      if (more && !forceAll) {
        void expand(more);
        return;
      }
      const selected = hits[at]?.to || (key && "/browse/" + key);
      const to = !forceAll && selected ? selected : parsed.text ? all : "";
      if (to) {
        commit(to);
        go(to);
      }
    }
  }

  let index = 0;
  const home = spaces.find((s) => s.key === current);
  return (
    <div
      ref={box}
      className="mast-search"
      data-active={open}
      onKeyDown={(e) => {
        if (!e.defaultPrevented && e.key === "Escape" && !e.nativeEvent.isComposing) close();
      }}
    >
      <div className="quick-field" role="search" aria-label={home?.name ?? "Stoke"}>
        {open ? (
          <button type="button" className="quick-back" aria-label="Close search" onClick={close}>
            <ArrowLeft size={17} />
            Close
          </button>
        ) : (
          <div aria-hidden="true" className="location">
            <Search size={17} />
            <span>Search Stoke</span>
            <kbd>{navigator.platform.includes("Mac") ? "⌘ K" : "Ctrl K"}</kbd>
          </div>
        )}
        <ScopeInput
          inputRef={input}
          defaultValue={initial}
          firstFocusValue={local ? "space:" + scopeCode(local) + " " : undefined}
          spaces={spaces}
          current={current}
          frequent={frequent}
          onFocus={() => show(true)}
          expanded={open}
          onPicking={pick}
          activeId={activeId}
          onKeyDown={keys}
          onQuery={(value) => {
            if (value.trim() !== query) {
              pending.current?.abort();
              display(undefined);
            }
            point(-1);
            type(value);
          }}
        />
        {open && !picking && (
          <>
            <div
              className="type-filters"
              role="group"
              aria-label="Type"
              onMouseDown={(e) => e.preventDefault()}
            >
              <div className="eyebrow">Type</div>
              {allowed.map((item) => (
                <button key={item} aria-pressed={mode === item} onClick={() => choose(item)}>
                  {item === "all" ? "All types" : labels[item]}
                </button>
              ))}
            </div>
            <select
              aria-label="Type"
              className="mobile-types"
              value={mode}
              onChange={(e) => choose(e.target.value as Mode)}
            >
              {allowed.map((item) => (
                <option key={item} value={item}>
                  {item === "all" ? "All types" : labels[item]}
                </option>
              ))}
            </select>
          </>
        )}
        {searching && (
          <Link
            className="quick-all"
            to={all}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => commit(all)}
          >
            View all results
            <ArrowUpRight size={15} />
          </Link>
        )}
        {open && (
          <div className="jump-options" onMouseDown={(e) => e.preventDefault()}>
            {!!data?.failed.length && (
              <div className="jump-error" role="status">
                <span>Couldn’t search {data.failed.join(", ").toLowerCase()}.</span>
                <button
                  className="button small"
                  onClick={restart}
                >
                  Retry
                </button>
              </div>
            )}
            <div id="matches" role="listbox" aria-label="Search results" aria-busy={busy}>
              {groups.map((group) => (
                <div role="group" aria-label={group.label} key={group.kind}>
                  <div className="eyebrow" aria-hidden="true">
                    {group.label}
                  </div>
                  {group.hits.map((hit) => {
                    const i = index++;
                    const more = hit.expand;
                    if (more) return (
                      <button
                        key="more"
                        type="button"
                        role="option"
                        tabIndex={-1}
                        id={"find-match-" + i}
                        ref={mode !== "all" ? trigger : undefined}
                        className="quick-more"
                        aria-selected={at === i}
                        disabled={loading === more}
                        onClick={() => { point(-1); void expand(more); }}
                      >
                        {failed?.group === more && <span role="status" className="muted">{failed.message} </span>}
                        {hit.title}
                      </button>
                    );
                    return (
                      <Link
                        key={hit.to}
                        to={hit.to}
                        id={"find-match-" + i}
                        role="option"
                        aria-selected={at === i}
                        tabIndex={-1}
                        onClick={() => commit(hit.to)}
                      >
                        <HitContent
                          query={parsed.text}
                          hit={hit}
                          kind={group.kind === "visited" ? visitType(hit.to) : group.kind}
                        />
                      </Link>
                    );
                  })}
                </div>
              ))}
              {!parsed.text && !parsed.invalid && !hits.length && (
                <p>Nothing recently visited for these filters.</p>
              )}
              {busy && <p role="status">Searching…</p>}
              {(parsed.text || parsed.invalid) && !busy && !hits.length && !data?.failed.length && (
                <p role="status">{parsed.invalid || data?.invalid || "No matches"}</p>
              )}
            </div>
            {!parsed.text && !parsed.invalid && (
              <div className="jump-bottom">
                {groups.some((g) => g.kind === "recent") && (
                  <button
                    type="button"
                    className="recent-clear"
                    onClick={() => {
                      remember();
                      point(-1);
                    }}
                  >
                    Clear recent searches
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function visitType(to: string) {
  if (/^\/(browse|issues)\//.test(to)) return "issues";
  if (to.startsWith("/calendar")) return "calls";
  if (to.startsWith("/t/")) return "trackers";
  if (to.startsWith("/forms/")) return "forms";
  return "pages";
}
function HitContent({ hit, kind, query }: { hit: Hit; kind: string; query: string }) {
  const Icon =
    kind === "recent"
      ? History
      : kind === "issues" || kind === "trackers"
        ? ListChecks
        : kind === "forms"
          ? FilePenLine
          : kind === "comments"
            ? MessageSquare
            : kind === "calls"
              ? CalendarDays
              : FileText;
  return (
    <>
      {hit.person ? (
        <Avatar user={hit.person} size={20} />
      ) : kind === "spaces" ? (
        <SpaceMark code={hit.context} />
      ) : (
        <Icon size={16} />
      )}
      <span>{mark(hit.title, query)}</span>
      {kind === "spaces" ? (
        <small>
          {hit.context}
          <ArrowRight size={14} />
        </small>
      ) : (
        <small>{[hit.mine && "Yours", hit.context, (hit.meeting || hit.when)?.slice(0, 10)].filter(Boolean).join(" · ")}</small>
      )}
      {hit.excerpt && <p>{mark(hit.excerpt, query)}</p>}
    </>
  );
}
