import React, { useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  CalendarDays,
  FileText,
  FilePenLine,
  Layers,
  ListChecks,
  MessageSquare,
  Pencil,
  UserRound,
} from "lucide-react";
import { useMore } from "./search/useMore";
import { Avatar } from "./Avatar";
import { recentPaths } from "./trail";
import { Link, useChrome, useWorkspace } from "./workspace";
import { transientRead, useSnapshot } from "./useData";
import { pageRoute } from "../src/wiki/urls";
import {
  findPath,
  appendResults,
  pagingFailure,
  hasMore,
  globalSearch,
  typeSearch,
  issueExpression,
  contextualIssues,
  issueKey,
  labels,
  modes,
  scopedModes,
  parseFind,
  size,
  type Hit,
  type GlobalResult,
  type ResultGroup,
  type Mode,
  type Search,
} from "./discovery";
import { viewPath } from "./issues/query";
import { parseScope } from "./search/scope";
import { focusFind } from "./search/QuickFind";

import { mark } from "./search/mark";

function Rows({
  hits,
  kind,
  text,
  scoped,
}: {
  scoped: boolean;
  hits: Hit[];
  kind: Exclude<Mode, "all">;
  text: string;
}) {
  const pageInSpace = scoped && kind === "pages";
  const Icon = {
    pages: FileText,
    issues: ListChecks,
    comments: MessageSquare,
    forms: FilePenLine,
    people: UserRound,
    spaces: Layers,
    trackers: ListChecks,
    calls: CalendarDays,
  }[kind];
  return (
    <ul className={pageInSpace ? "scoped-pages" : undefined}>
      {hits.map((hit) => (
        <li key={hit.to}>
          <Link data-result={kind} to={hit.to}>
            {hit.person ? <Avatar user={hit.person} size={24} /> : <Icon size={16} />}
            <span>{mark(hit.title, text)}</span>
            {!pageInSpace && <small>{hit.context}</small>}
            {hit.meeting ? (
              <time dateTime={hit.meeting} title="Meeting date">
                {hit.meeting.slice(0, 10)}
              </time>
            ) : (
              hit.when && <time dateTime={hit.when}>{hit.when.slice(0, 10)}</time>
            )}
            {hit.excerpt && <div className="match-context">{mark(hit.excerpt, text)}</div>}
          </Link>
        </li>
      ))}
    </ul>
  );
}
// Keep the count or first group heading and the top result in their final
// positions. Pending rows are inert, so a tab change cannot open a stale hit.
function PendingResults({ grouped }: { grouped: boolean }) {
  return (
    <div className="discovery-pending" role="status">
      <div className={grouped ? "discovery-wait" : "discovery-paging"}>Searching…</div>
      <div className="discovery-placeholders" aria-hidden="true">
        {[54, 41, 68, 48, 61].map((width) => (
          <div className="discovery-placeholder" key={width}>
            <span style={{ width: width + "%" }} />
          </div>
        ))}
      </div>
    </div>
  );
}
// The ranked preview can contain personal boosts and multiple sources.
// Reveal its remaining hits first, then page the original ordered source.
// Advancing by the preview length would silently lose unranked hits.
type RestoredGroup = ResultGroup & { interrupted?: { steps: number; failure: ReturnType<typeof pagingFailure> } };
function ResultList({ group: initial, search, context, scoped, restart, onAppend }: {
  onAppend: (kind: string, resumedAt?: number) => void;
  restart: () => void;
  group: RestoredGroup;
  search: Search;
  context: Parameters<typeof typeSearch>[2];
  scoped: boolean;
}) {
  const [group, setGroup] = useState<ResultGroup>(initial);
  const [state, setState] = useState<"idle" | "busy" | ReturnType<typeof pagingFailure>>(initial.interrupted?.failure ?? "idle");
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const hits = group.hits;
  async function load() {
    if (pending.current) return;
    const controller = (pending.current = new AbortController());
    setState("busy");
    try {
      const next = await appendResults(group, search, controller.signal, context);
      if (controller.signal.aborted) return;
      onAppend(next.kind, group === initial ? initial.interrupted?.steps : undefined);
      setGroup(next);
      setState("idle");
    } catch (error) {
      if (!controller.signal.aborted) setState(pagingFailure(error));
    } finally {
      pending.current = null;
    }
  }
  const failure = typeof state === "object" ? state : undefined;
  const more = hasMore(group);
  const expanded = search.mode !== "all";
  const trigger = useMore(expanded && more, () => {
    if (state === "idle") void load();
  });
  const first = search.start ?? 0;
  return (
    <>
      {expanded && (
        <div className="discovery-paging">
          <span role="status">
            {hits.length ? first
              ? (first + 1).toLocaleString() + "–" + (first + hits.length).toLocaleString()
              : hits.length.toLocaleString() + (more ? " shown" : hits.length === 1 ? " result" : " results")
              : "No visible results" + (more || first ? " on this page" : "")}
          </span>
          {first > 0 && (
            <Link to={findPath({ ...search, start: Math.max(0, first - size) })}>
              <ArrowLeft size={16} /> Previous results
            </Link>
          )}
        </div>
      )}
      <Rows hits={hits} kind={group.kind} text={search.q} scoped={scoped} />
      {failure && <p role="status">{failure.message}</p>}
      {more && (
        <button ref={trigger} className="button small discovery-more" disabled={state === "busy"} onClick={failure?.restart ? restart : load}>
          {state === "busy" ? "Loading…" : failure?.restart ? "Refresh results" : failure ? "Retry" : "Show more " + group.label.toLowerCase()}
        </button>
      )}
    </>
  );
}

// Browser history remembers how far a person explored, never authorized
// results or continuation tokens. Replay the same requests on return.
type Place = { me: string; started: number; top?: number; steps: Record<string, number> };

// A hit can move on reflow or re-ranking. Keep its destination only in
// this tab, so a reload falls back to the original scroll position.
const anchors = new Map<number, { key: string; offset: number }>();
useWorkspace.subscribe((next, prev) => {
  if (next.me !== prev.me) anchors.clear();
});
function resultKey(a: HTMLAnchorElement) {
  return JSON.stringify([a.dataset.result, pageRoute(a.pathname), a.search, a.hash]);
}

export function Find() {
  const href = useWorkspace((s) => s.href),
    spaces = useWorkspace((s) => s.spaces),
    users = useWorkspace((s) => s.users),
    me = useWorkspace((s) => s.me),
    trackers = useWorkspace((s) => s.trackers);
  const s = parseFind(href),
    { mode, start = 0, body } = s;
  // Normalize bookmarked ?space= links to the same query the masthead edits.
  const raw = [s.q, s.space && "space:" + s.space].filter(Boolean).join(" ");
  const { text, space, selected, invalid } = parseScope(raw, spaces);
  const allowed = selected.length ? scopedModes : modes;
  const problem = invalid || (!allowed.includes(mode) ? "Select a search type available in this space." : "");
  const [attempt, retry] = useState(0);
  const place = React.useMemo<Place>(() => {
    const previous = history.state?.find;
    if (previous?.me === me) return previous;
    return { me, started: Date.now(), steps: {} };
  }, [me, href, attempt]);
  function savePlace(patch: Partial<Place>) {
    Object.assign(place, patch);
    history.replaceState({ ...history.state, find: place }, "");
  }
  function onAppend(kind: string, resumedAt?: number) {
    savePlace({ steps: { ...place.steps, [kind]: (resumedAt ?? place.steps[kind] ?? 0) + 1 } });
  }
  function restart() {
    history.replaceState({ ...history.state, find: undefined }, "");
    window.scrollTo(0, 0);
    retry(n => n + 1);
  }
  const search = { ...s, q: text, space: selected.map((x) => x.key).join(",") || undefined };
  const context = { excerpts: true, spaces, users, trackers, me, current: s.near };
  const { data, error } = useSnapshot<GlobalResult>(
    !problem && text ? JSON.stringify([href, attempt]) : "",
    async (signal, publish) => {
      async function restore(group: ResultGroup): Promise<RestoredGroup> {
        const count = place.steps[group.kind] || 0;
        for (let i = 0; i < count && hasMore(group) && !signal.aborted; i++) {
          try {
            group = await appendResults(group, search, signal, context);
          } catch (error) {
            // Only retain pages fetched on this visit. An access change
            // invalidates the whole replay, just like a failed first page.
            if (signal.aborted || !transientRead(error)) throw error;
            return { ...group, interrupted: { steps: i, failure: pagingFailure(error) } };
          }
        }
        return group;
      }
      if (mode === "all") {
        const result = await globalSearch(raw, signal, { ...context, recent: recentPaths(me, place.started) }, (partial) => {
          // Keep the first group stable when navigating to fresh results.
          const first = partial.groups[0];
          if (place.top === undefined && first?.kind === "pages" && !first.body)
            publish({ groups: [first], failed: [], pending: true });
        });
        return { ...result, groups: await Promise.all(result.groups.map(restore)) };
      }
      const page = await typeSearch(search, signal, context);
      const group = await restore({
        kind: mode, label: labels[mode], hits: page.hits, body,
        cursor: page.cursor, next: page.more ? start + size : undefined,
      });
      return { groups: [group], failed: [] };
    },
  );
  const path = (patch: Partial<Search>) => findPath({ q: raw, mode, near: s.near, ...patch });
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    nav.current?.querySelector("[aria-current]")?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [mode]);
  useLayoutEffect(() => {
    if (!data || data.pending || place.top === undefined || useChrome.getState().layer ||
        document.activeElement !== document.body) return;
    const anchor = anchors.get(place.started);
    const hit = anchor && Array.from(document.querySelectorAll<HTMLAnchorElement>(".discovery a[data-result]"))
      .find(a => resultKey(a) === anchor.key);
    if (hit && anchor) {
      hit.focus({ preventScroll: true });
      const offset = Math.min(anchor.offset, Math.max(0, innerHeight - hit.offsetHeight));
      window.scrollBy(0, hit.getBoundingClientRect().top - offset);
    } else window.scrollTo(0, place.top);
  }, [data, place]);
  const page = mode !== "all" ? data?.groups[0] : undefined;
  const grouped = mode === "all" ? data : undefined;
  return (
    <section className="discovery" onClickCapture={event => {
      const a = (event.target as Element).closest("a");
      if (!a || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || a.target) return;
      anchors.delete(place.started);
      if (a.dataset.result) {
        anchors.set(place.started, { key: resultKey(a), offset: a.getBoundingClientRect().top });
        if (anchors.size > 30) anchors.delete(anchors.keys().next().value!);
      }
      savePlace({ top: window.scrollY });
    }}>
      <header>
        <h1>{text || "Search Stoke"}</h1>
        <button className="button" onClick={focusFind}>
          <Pencil size={14} /> Edit search
        </button>
      </header>
      {selected.map((space) => (
        <Link key={space.id} className="discovery-space" to={"/s/" + space.key}>
          {space.name}
          <ArrowUpRight size={15} />
        </Link>
      ))}
      <nav ref={nav} aria-label="Search in">
        {allowed.map((kind) => (
          <Link replace key={kind} to={path({ mode: kind, body: kind === mode ? body : grouped?.groups.find(g => g.kind === kind)?.body })} aria-current={mode === kind ? "page" : undefined}>
            {kind === "calls" ? "Calls" : labels[kind]}
          </Link>
        ))}
      </nav>
      {problem ? (
        <p role="alert">{problem}</p>
      ) : !text ? (
        <p>Enter words in the search box{space ? " to search " + space.name : ""}.</p>
      ) : (
        <>
          {(mode === "issues" || mode === "pages") && (
            <div className="discovery-tools">
              {!(mode === "issues" && issueKey(text, trackers)) && (
                <div className="discovery-match" role="group" aria-label="Match">
                  <Link replace to={path({ body: false })} aria-current={!body ? "true" : undefined}>
                    {mode === "issues" ? "Summary only" : "Title only"}
                  </Link>
                  <Link replace to={path({ body: true })} aria-current={body ? "true" : undefined}>
                    Full text
                  </Link>
                </div>
              )}
              {mode === "issues" ? (
                <Link to={viewPath(issueExpression(search, selected, trackers))}>
                  {body && contextualIssues(text, undefined, trackers) ? "Search narrative in Issues" : "Open in Issues"} <ArrowUpRight size={15} />
                </Link>
              ) : (
                space &&
                !body && (
                  <Link to={"/s/" + space.key + "/pages?q=" + encodeURIComponent(text)}>
                    Browse pages <ArrowUpRight size={15} />
                  </Link>
                )
              )}
            </div>
          )}
          {mode === "calls" && (
            <div className="discovery-tools">Next occurrence per series in the coming 90 days</div>
          )}
          {error || grouped?.failed.length ? (
            <p role="alert">
              {error ? "Search failed. " + error : "Couldn’t search " + grouped?.failed.join(", ") + ". "}{" "}
              <button className="button" onClick={restart}>
                Retry
              </button>
            </p>
          ) : !data ? (
            <PendingResults grouped={mode === "all"} />
          ) : null}
          {grouped &&
            (!grouped.groups.length && !grouped.failed.length ? (
              <p role="status">No matches</p>
            ) : (
              grouped.groups.map((group) => (
                <section key={JSON.stringify([me, href, attempt, group.kind])}>
                  <h2>
                    <Link to={path({ mode: group.kind, body: group.body })}>
                      {group.label} <ArrowRight size={16} />
                    </Link>
                  </h2>
                  {grouped.pending ? (
                    <Rows hits={group.hits} kind={group.kind} text={text} scoped={!!space} />
                  ) : (
                    <ResultList onAppend={onAppend} restart={restart} group={group} search={search} context={context} scoped={!!space} />
                  )}
                </section>
              ))
            ))}
          {grouped?.pending && <p className="discovery-wait" role="status">Searching other results…</p>}
          {page && mode !== "all" && (
            <ResultList
              restart={restart}
              key={JSON.stringify([me, href, attempt])}
              group={page}
              onAppend={onAppend}
              search={search}
              context={context}
              scoped={!!space}
            />
          )}
        </>
      )}
    </section>
  );
}
