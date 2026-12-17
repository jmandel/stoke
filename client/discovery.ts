import { excerptUrl, snippet } from "../src/searchExcerpt";
import { pageUrl, pageRoute } from "../src/wiki/urls";
import { fieldToken, type Space, type User, taskToIssue } from "../src/model";
import { searchLiteral } from "../src/query";
import { compile, requestPath, listedUnit, spaceFilter, type Directory } from "./issues/query";
import { fullTextPages, type TextCursor } from "../src/scan";
import { archiveRoot } from "../src/wiki/archive";
import type { Agenda } from "../src/calendar/types";
import { matches } from "../src/calendar/filter";
import { iso, link, localDay } from "./calendar/date";
import { ApiError, cursorExcerpts, typedElements, payloadText, serverExcerpts, issueDiscovery, boundedSearch, previewOffsets, read, request } from "./api";
import { meetingTitleDate, rankMeetingDay, minutesDay, minutesQuery, rankMinutes, rankMatches, titleWindow, type Match } from "./rank";
import { matchingSpaces, parseScope } from "./search/scope";

export const modes = [
  "all",
  "pages",
  "issues",
  "calls",
  "comments",
  "people",
  "spaces",
  "trackers",
  "forms",
] as const;
export type Mode = (typeof modes)[number];
type Kind = Exclude<Mode, "all">;
export const labels = {
  all: "All",
  pages: "Pages",
  issues: "Issues",
  calls: "Upcoming calls",
  comments: "Comments",
  people: "People",
  spaces: "Spaces",
  trackers: "Trackers",
  forms: "Forms",
};
export const scopedModes: Mode[] = ["all", "pages", "issues", "calls"];
export type Search = { q: string; mode: Mode; space?: string; near?: string; body?: boolean; start?: number };
export const size = 20;
export function findPath({ q, mode, space, near, body, start }: Search) {
  const params = new URLSearchParams({ q, in: mode });
  if (space) params.set("space", space);
  if (near) params.set("near", near);
  if (body && (mode === "pages" || mode === "issues")) params.set("body", "1");
  if (start) params.set("start", String(start));
  return "/find?" + params;
}
export function parseFind(href: string): Search {
  const p = new URL(href, "https://localhost").searchParams;
  const mode = modes.find((k) => p.get("in") === k) ?? "all";
  const start = Number(p.get("start"));
  return {
    mode,
    q: p.get("q")?.trim() || "",
    space: p.get("space") || undefined,
    ...(p.get("near") ? { near: p.get("near")! } : {}),
    body: p.get("body") === "1",
    start: Number.isSafeInteger(start) && start > 0 ? start : 0,
  };
}
// A FHIR invariant such as bld-7 looks like a key. A bare identifier
// is a shortcut only for a known tracker. Explicit browse links stay direct.
export function issueKey(q: string, trackers?: Directory["trackers"]) {
  const match = /^(https?:\/\/[^/]+\/browse\/)?(([a-z][a-z0-9]*)-\d+)(?:[?#].*)?$/i.exec(q.trim());
  if (!match) return;
  if (!match[1] && trackers && !trackers.some(t => t.key.toLowerCase() === match[3].toLowerCase())) return;
  return match[2].toUpperCase();
}
const pageId = (q: string) => q.match(/(?:\/pages\/(?:cf-)?|[?&]pageId=)(\d+)\b/)?.[1];
const words = (q: string) => [...new Set(q.trim().split(/\s+/))];
export function issueExpression({ q, space, body }: Search, target?: Space | Space[], trackers?: Directory["trackers"]) {
  const targets = target
    ? (Array.isArray(target) ? target : [target]).map(spaceFilter)
    : (space?.split(",") ?? []).map((value) => ({ field: "space", value }));
  // Fold values of the same workbench field. A mixed product/workgroup
  // scope stays one logical union and preserves ordering across its pages.
  const fields = new Map<string, Set<string>>();
  for (const { field, value } of targets) {
    if (!fields.has(field)) fields.set(field, new Set());
    fields.get(field)!.add(value);
  }
  const terms = [...fields].map(([field, values]) => {
    const list = [...values].map((v) => JSON.stringify(v));
    return field + (list.length === 1 ? " = " + list[0] : " IN (" + list.join(", ") + ")");
  });
  const scope = terms.length > 1 ? "(" + terms.join(" OR ") + ")" : terms[0];
  const key = issueKey(q, trackers);
  const term = key
    ? "key = " + key
    : body
      ? "text ~ " + JSON.stringify(q)
      : words(q)
          .map((w) => "summary ~ " + JSON.stringify(w))
          .join(" AND ");
  return (scope ? scope + " AND " : "") + term;
}
function belongs(issue: ReturnType<typeof taskToIssue>, space: Space, trackers: Directory["trackers"]) {
  const { field, value } = spaceFilter(space);
  if (field === "responsible") return !!space.homeUnit && listedUnit(issue) === space.homeUnit;
  if (field === "tracker") return trackers.some((t) => t.id === issue.tracker && t.key === value);
  return issue.space === space.id;
}
const tokens = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
export function contextualIssues(q: string, enabled = issueDiscovery, trackers?: Directory["trackers"]) {
  return enabled && !issueKey(q, trackers) && !(q.startsWith('"') && q.endsWith('"')) && new Set(tokens(q)).size > 1;
}

// Explain the portion of a match outside the summary. Use display values
// from the authorized Task itself, never a reverse lookup in a directory.
function issueEvidence(issue: ReturnType<typeof taskToIssue>, q: string) {
  const title = new Set(tokens(issue.summary ?? ""));
  const required = tokens(q);
  const missing = new Set(required.filter(w => !title.has(w)));
  if (!missing.size || !required.some(w => title.has(w))) return;
  const evidence: string[] = [];
  for (const field of ["specification", "workgroup"]) {
    for (const value of issue.fields[field] ?? []) {
      if (tokens(fieldToken(value)).some(w => missing.has(w))) {
        evidence.push(value);
        for (const w of tokens(fieldToken(value))) missing.delete(w);
      }
    }
  }
  if (!missing.size) return evidence.join(" · ");
}

export type Hit = Match & { to: string; context: string; person?: User; excerpt?: string; meeting?: string };
type Read = (url: string) => Promise<any>;
type Context = Directory & { current?: string; recent?: string[]; excerpts?: boolean };
export type Source = { hits: Hit[]; more: boolean; cursor?: TextCursor };
type Options = Partial<Context> & {
  cursor?: TextCursor;
  author?: string;
  agenda?: (params: URLSearchParams) => Promise<Agenda>;
  preview?: boolean;
  // Only set when promoting a native preview to a paged search.
  pinnedCount?: number;
  typedElements?: boolean;
  payloadText?: boolean;
  serverExcerpts?: boolean;
  issueDiscovery?: boolean;
  bounded?: boolean;
};

const people = new WeakMap<Map<string, User>, { person: User; text: string }[]>();
export function directory(users: Map<string, User>) {
  let index = people.get(users);
  if (!index) {
    index = [...users.values()].map((person) => ({
      person,
      text: [person.name, person.id, person.login].join(" ").toLowerCase(),
    }));
    people.set(users, index);
  }
  return index;
}
function windowOf(all: Hit[], start: number): Source {
  return { hits: all.slice(start, start + size), more: all.length > start + size };
}

// A space means its page tree, its mapped issue query, and calls hosted by
// or inviting its owner groups. Directory entries have no such scope.
export async function discover(
  s: Search,
  spaces: Space[],
  users: Map<string, User>,
  get: Read,
  options: Options = {},
): Promise<Source> {
  const { mode, q, body, start = 0 } = s;
  const { trackers = [], me = "", current, author } = options;
  const keys = s.space?.split(",") ?? [];
  const selected = spaces.filter((x) => keys.includes(x.key));
  const here = spaces.find((x) => x.key === current);
  if (keys.length && (selected.length !== keys.length || !scopedModes.includes(mode)))
    throw Error("That scope is unavailable. Choose a space or search all of Stoke.");
  const term = q.toLowerCase();
  if (mode === "all") throw Error("Use globalSearch for grouped results.");
  if (mode === "spaces") {
    const match = parseScope("space:" + q, spaces);
    const exact = match.text ? undefined : match.space;
    return windowOf(
      matchingSpaces(q, spaces, current).map((x) => ({
        title: x.name,
        to: "/s/" + x.key,
        context: x.key,
        direct: x === exact,
      })),
      start,
    );
  }
  if (mode === "trackers")
    return windowOf(
      trackers
        .filter((t) => (t.name + " " + t.key).toLowerCase().includes(term))
        .map((t) => ({
          title: t.name,
          to: "/t/" + t.key,
          context: t.key,
          direct: t.key.toLowerCase() === term,
        })),
      start,
    );
  if (mode === "people") {
    const all = directory(users)
      .filter((row) => row.text.includes(term))
      .map(({ person }) => ({
        title: person.name,
        to: "/people/" + person.id,
        context: person.login || person.id,
        person,
        direct: person.login?.toLowerCase() === term || person.id.toLowerCase() === term,
      }))
      .sort(
        (a, b) =>
          Number(b.direct) - Number(a.direct) || a.title.localeCompare(b.title) || a.to.localeCompare(b.to),
      );
    return windowOf(all, start);
  }
  if (mode === "calls") {
    if (!options.agenda) throw Error("Calendar unavailable");
    const now = Date.now();
    const params = new URLSearchParams({
      from: new Date(now).toISOString(),
      to: new Date(now + 90 * 86400000).toISOString(),
      q,
    });
    if (s.space) params.set("space", s.space);
    const { owners, calls, personal } = await options.agenda(params);
    const ids = s.space
      ? owners.filter((o) => !!o.space && keys.includes(o.space)).map((o) => o.id)
      : undefined;
    if (ids && !ids.length) return { hits: [], more: false };
    const series = new Set<string>();
    const all = calls
      .filter((c) => matches(c, { q, owners: ids, hideCancelled: true }, personal))
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      .filter((c) => !c.series || (!series.has(c.series) && series.add(c.series)))
      .map((c) => ({
        title: c.title,
        context: c.ownerName,
        when: localDay(c),
        to: link("/calendar", localDay(c), "agenda", {}, c.id),
      }));
    return windowOf(all, start);
  }
  const type = { pages: "Composition", issues: "Task", comments: "Communication", forms: "Questionnaire" }[
    mode
  ];
  const refs = selected.map((x) => "Group/" + x.id);
  const id = pageId(q);
  const meeting = mode === "pages" && !id ? minutesQuery(q, spaces, selected) : undefined;
  const dated = mode === "pages" && !id && !body ? meetingTitleDate(q) : undefined;
  // One extra match tells the UI whether there is a next page. Older
  // engines only support this on the first request, HAPI follows cursors.
  const pinned = options.pinnedCount;
  const limit = pinned ?? (options.preview && mode === "pages" && !body && !author && !id ? titleWindow(q, size) : size);
  const previewLimit = !pinned && options.bounded ? "&_maxresults=" + (limit + 1) : "";
  const compact = options.serverExcerpts && (previewLimit || pinned) && body && options.excerpts &&
    ((mode === "issues" && !issueKey(q, trackers)) || (mode === "pages" && !id));
  const contextual = !!(mode === "issues" && body && options.bounded && contextualIssues(q, !!options.issueDiscovery, trackers));
  let path: string;
  if (mode === "issues") {
    const compiled = compile(issueExpression(s, selected, trackers), { spaces, users, trackers, me }, contextual);
    // HAPI needs the workbench proxy to page a full-text search. The
    // native engine can page one text branch directly. Real unions still
    // require the ordered merge across branches.
    path =
      (body && !options.preview && !previewLimit && !pinned) || (compiled.branches?.length ?? 0) > 1
        ? requestPath(compiled, start, pinned ?? size + 1)
        : compiled.query +
          ",_id&_elements=identifier,description,lastModified,owner,requester,extension" +
          (compact ? "&_stoke-excerpt=true" : body && options.excerpts ? ",note" : "") +
          "&_total=none&_count=" +
          (pinned ?? size + 1) +
          "&_offset=" +
          start + previewLimit;
  } else {
    const constraints = words(dated?.rest ?? q).map(w =>
      meeting?.alias === w ? [w, ...meeting.aliases.filter(a => a.toLowerCase() !== w.toLowerCase())] : [w]);
    if (dated) {
      constraints.push(dated.forms);
      if (dated.year) constraints.push([dated.year]);
    }
    const title = constraints.map(terms =>
      "title:contains=" + terms.map(v => encodeURIComponent(searchLiteral(v))).join(",")).join("&");
    const filter = {
      pages:
        "type=wiki-page&status=amended,final&category:not=archived&_elements=title,subject,date,category,status,author,attester,event" +
        (compact ? "&_stoke-excerpt=true" : body && options.excerpts ? ",text" : "") +
        "&_sort=-date,_id&" +
        (refs.length ? "subject=" + refs.join(",") + "&" : "") +
        (author ? "author=Practitioner/" + encodeURIComponent(author) + "&" : "") +
        (id ? "_id=cf-" + id : body ? "_text=" + encodeURIComponent(q) : title),
      comments: "_sort=-sent,_id&_include=Communication:part-of&" + (options.payloadText ? "payload-text=" : "_content=") + encodeURIComponent(q) +
        (options.typedElements
          ? "&_elements=Communication.partOf,Communication.sent,Communication.payload,Task.identifier,Composition.title,Composition.category"
          : ""),
      forms: "status=active&_sort=title,_id&_elements=title,date&" + title,
    }[mode];
    path = type + "?" + filter + "&_total=none";
  }
  const excerpts = new Map<any, string>();
  let cursor: TextCursor | undefined;
  let resources: any[] = [],
    rows: any[] = [],
    more = false;
  const getPage = async (url: string) => {
    const bundle = await get(url);
    if (bundle?.resourceType !== "Bundle") throw Error("Unexpected search response");
    if (compact) for (const entry of bundle.entry ?? []) {
      const text = entry.search?.extension?.find((x: any) => x.url === excerptUrl)?.valueString;
      if (typeof text === "string") excerpts.set(entry.resource, text);
    }
    return bundle;
  };
  if (pinned) {
    // Use the original deep-link offset only to open the snapshot. Later
    // requests carry just its opaque cursor, including for Task/$or.
    const query = mode === "issues" ? path : path + "&_count=" + pinned + "&_offset=" + start;
    for await (const page of fullTextPages(query, getPage, options.cursor)) {
      resources = page.included;
      rows = page.matches;
      more = page.more;
      cursor = page.cursor;
      break;
    }
  } else if ((mode === "comments" || (mode === "pages" && body)) && !previewLimit) {
    // Resume a server search with the current request's AbortSignal.
    // A deep link without a cursor walks to its starting position once.
    let offset = options.cursor ? start : 0;
    for await (const page of fullTextPages(path + "&_count=" + size, get, options.cursor)) {
      if (start < offset + page.matches.length) {
        resources.push(...page.included);
        rows.push(...page.matches.slice(Math.max(0, start - offset)));
        more = rows.length > size || page.more;
        if (rows.length >= size || options.preview) {
          // Only advance across a page boundary. A mid-page deep link
          // must still include the unused suffix on the next request.
          if (rows.length <= size) cursor = page.cursor;
          break;
        }
      }
      offset += page.matches.length;
    }
  } else {
    const bundle = await getPage(mode === "issues" ? path : path + "&_count=" + (limit + 1) + "&_offset=" + start + previewLimit);
    if (mode === "comments") resources = (bundle.entry || []).filter((e:any)=>e.search?.mode === "include").map((e:any)=>e.resource);
    rows = (bundle.entry || []).map((e: any) => e.resource).filter((r: any) => r?.resourceType === type);
    more = rows.length > limit;
  }
  const hits: Hit[] = [];
  const code = (id: string) => spaces.find((s) => s.id === id)?.key;
  const mine = (ref: any) => !!me && ref?.reference === "Practitioner/" + me;
  for (const r of rows.slice(0, limit)) {
    if (mode === "pages") {
      if (
        archiveRoot(r) ||
        !["final", "amended"].includes(r.status) ||
        (refs.length && !refs.includes(r.subject?.reference))
      )
        continue;
      const key = code(r.subject?.reference?.split("/")[1]);
      hits.push({
        title: r.title || r.id,
        to: pageUrl(r),
        context: key || "Page",
        when: r.date,
        meeting:
          r.event?.[0]?.period?.start || (/\bminutes?\b/i.test(r.title) ? minutesDay(r.title) : undefined),
        excerpt: options.excerpts && body ? excerpts.get(r) ?? snippet(r.text?.div, r.title || "", q) : undefined,
        local: !!current && key === current,
        mine: r.author?.some(mine) || r.attester?.some((a: any) => mine(a.party)),
        direct: !!id && r.id === "cf-" + id,
      });
    } else if (mode === "issues") {
      const i = taskToIssue(r);
      const evidence = contextual ? issueEvidence(i, q) : undefined;
      if (i.key && (!selected.length || selected.some((space) => belongs(i, space, trackers))))
        hits.push({
          title: i.summary || i.key,
          to: "/browse/" + i.key,
          context: [i.key, code(i.space), evidence].filter(Boolean).join(" · "),
          ...(evidence ? {contextMatch: true} : {}),
          when: r.lastModified,
          excerpt: options.excerpts && body ? excerpts.get(r) ?? snippet(i.description, i.summary || "", q) : undefined,
          mine: mine(r.owner) || mine(r.requester),
          local: !!here && belongs(i, here, trackers),
          direct: i.key === issueKey(q, trackers),
        });
    } else if (mode === "forms") {
      hits.push({ title: r.title || r.id, to: "/forms/" + r.id, context: "Form", when: r.date });
    } else {
      const parent = r.partOf?.[0]?.reference;
      const target = resources.find((v: any) => v.resourceType + "/" + v.id === parent);
      const issue = target?.resourceType === "Task" ? taskToIssue(target) : undefined;
      const published =
        target?.resourceType === "Composition" &&
        ["final", "amended"].includes(target.status) &&
        !archiveRoot(target);
      if (!published && !issue?.key) continue;
      const text = String(r.payload?.[0]?.contentString || "Comment").replace(/\s+/g, " ");
      const pos = Math.max(0, text.toLowerCase().indexOf(term) - 60);
      hits.push({
        title: (pos ? "…" : "") + text.slice(pos, pos + 220) + (text.length > pos + 220 ? "…" : ""),
        context: issue?.key || target.title || "Page",
        when: r.sent,
        to: issue ? "/browse/" + issue.key + "#" + r.id : pageUrl(target) + "?comment=" + r.id,
      });
    }
  }
  if (dated && !options.preview) return { hits: rankMeetingDay(hits, dated, iso(new Date())), more, cursor };
  if (meeting && !options.preview) return { hits: rankMinutes(hits, meeting, iso(new Date())), more, cursor };
  return { hits, more, cursor };
}

export type ResultGroup = {
  kind: Kind;
  label: string;
  hits: Hit[];
  overflow?: Hit[];
  next?: number;
  titleNext?: number;
  titleCursor?: TextCursor;
  cursor?: TextCursor;
  body?: boolean;
  hasTitleMatches?: boolean;
};
export type GlobalResult = { pending?: boolean; groups: ResultGroup[]; failed: string[]; invalid?: string };
type Sources = { typedElements?: boolean; payloadText?: boolean; issueDiscovery?: boolean; serverExcerpts?: boolean; bounded?: boolean; get: Read; agenda: NonNullable<Options["agenda"]> };
function sources(signal: AbortSignal): Sources {
  return {
    typedElements, payloadText, serverExcerpts, issueDiscovery,
    bounded: boundedSearch,
    get: (path) => read(path, signal),
    agenda: (params) => request("GET", "/api/calendar?" + params, undefined, {}, signal),
  };
}

export function typeSearch(s: Search, signal: AbortSignal, context: Context, cursor?: TextCursor, pinnedCount?: number) {
  const { get, agenda } = sources(signal);
  return discover(s, context.spaces, context.users, get, { ...context, agenda, cursor, pinnedCount, typedElements, payloadText, serverExcerpts, issueDiscovery, bounded: s.start ? previewOffsets : boundedSearch });
}

// A continuation is tied to a server snapshot and its original grant.
// Replaying it after expiration or an access change cannot recover.
export function pagingFailure(error: unknown) {
  const status = error instanceof ApiError ? error.status : undefined;
  if (status === 410) return { message: "This search expired.", restart: true };
  if (status === 401 || status === 403) return { message: "Check your access to these results.", restart: true };
  return {
    message: status ? `Couldn’t load more results (HTTP ${status}).` : "Couldn’t load more results.",
    restart: false,
  };
}

export function hasMore(group: ResultGroup) {
  return !!group.overflow?.length || group.next !== undefined || group.titleNext !== undefined;
}

export async function appendResults(
  group: ResultGroup, search: Search, signal: AbortSignal, context: Context,
  fetchPage = typeSearch,
  pin = cursorExcerpts,
): Promise<ResultGroup> {
  if (group.overflow?.length) return {
    ...group,
    hits: group.hits.concat(group.overflow.slice(0, size)),
    overflow: group.overflow.slice(size),
  };
  if (!hasMore(group)) return group;
  // A title substring and a narrative token match different sets. Continue
  // both independently, committing neither offset if either request fails.
  const pinned = pin && ["pages", "issues", "comments", "forms"].includes(group.kind);
  const opening = pinned && !group.cursor && !group.titleCursor;
  // Re-read the preview on the first real expansion. A fresh offset would
  // skip matches promoted across the boundary. Open snapshots only then,
  // never during typeahead. Recheck both sources even if one looked complete.
  const both = search.mode === "all" && group.body && (group.kind === "pages" || group.kind === "issues")
    && !issueKey(search.q, context.trackers) && !pageId(search.q);
  const first = search.start ?? 0;
  const fetch = (body: boolean | undefined, offset: number, cursor?: TextCursor) => {
    const width = !body && group.kind === "pages" && search.mode === "all" ? titleWindow(search.q, size) : size;
    return fetchPage({ ...search, mode: group.kind, body, start: pinned ? first : offset }, signal, context,
      cursor, pinned ? width + size : undefined);
  };
  const [titles, next] = await Promise.all([
    group.titleNext !== undefined || (opening && both) ? fetch(false, group.titleNext ?? 0, group.titleCursor) : undefined,
    group.next !== undefined || (opening && both) ? fetch(group.body, group.next ?? 0, group.cursor) : undefined,
  ]);
  const fresh = new Map<string, Hit>();
  for (const hit of [...(titles?.hits ?? []), ...(next?.hits ?? [])]) {
    const key = pageRoute(hit.to);
    if (!fresh.has(key)) fresh.set(key, hit);
  }
  // At promotion retain the order of still-visible destinations, replacing
  // every old title and excerpt with evidence from the new snapshot.
  const hits: Hit[] = [];
  for (const previous of group.hits) {
    const key = pageRoute(previous.to);
    const hit = opening ? fresh.get(key) : previous;
    if (hit) hits.push(hit);
    fresh.delete(key);
  }
  const added = Array.from(fresh.values());
  return {
    ...group,
    hits: hits.concat(added.slice(0, size)),
    overflow: added.slice(size),
    titleNext: titles?.more ? (group.titleNext ?? 0) + size : undefined,
    titleCursor: titles?.cursor,
    next: next?.more ? (group.next ?? 0) + size : undefined,
    cursor: next?.cursor,
  };
}

// The palette and expanded page use the same candidates and ordering. Only
// the number of rows shown differs. Each source can finish independently.
export async function globalSearch(
  raw: string,
  signal: AbortSignal,
  context: Context,
  partial?: (result: GlobalResult) => void,
  io = sources(signal),
): Promise<GlobalResult> {
  const { spaces, users, me } = context;
  const { text: q, selected, invalid } = parseScope(raw, spaces);
  const space = selected.map((x) => x.key).join(",") || undefined;
  if (invalid || !q || signal.aborted) return { groups: [], failed: [], invalid };
  const recent = context.recent ?? [];
  const latestMinutes = minutesQuery(q, spaces, selected);
  const dated = meetingTitleDate(q);
  const today = iso(new Date());
  const results = new Map<Kind, ResultGroup>();
  const failed = new Set<string>();
  const order: Kind[] = ["pages", "issues", "spaces", "trackers", "calls", "people", "comments", "forms"];
  // A requested identifier or space code comes first. Otherwise prefer a
  // title match over a body-only match between our two primary groups.
  const priority = (group: ResultGroup) => {
    if (!group.hits.length) return 4;
    if (group.hits[0].direct) return 0;
    if (group.kind === "pages" || group.kind === "issues") return group.hasTitleMatches ? 1 : 2;
    return 3;
  };
  const snapshot = (): GlobalResult => ({
    groups: order.flatMap((k) => results.get(k) ?? []).sort((a, b) => priority(a) - priority(b)),
    failed: [...failed],
  });
  const previewSize = 10;
  async function collect(kind: Kind, body = false, author?: string, scope = space) {
    if (signal.aborted) return;
    try {
      const { hits, more, cursor } = await discover({ mode: kind, q, space: scope, body }, spaces, users, io.get, {
        ...context,
        author,
        agenda: io.agenda,
        preview: true,
        typedElements: io.typedElements,
        payloadText: io.payloadText,
        serverExcerpts: io.serverExcerpts,
        issueDiscovery: io.issueDiscovery,
        bounded: io.bounded,
      });
      if (signal.aborted) return;
      const boost = !!author || scope !== space;
      // A whole window can be excluded by the local scope, status or
      // parent checks. Keep the primary continuation reachable anyway.
      if (!hits.length && (!more || boost)) return more;
      const prev = results.get(kind);
      // Stable sorts retain input order for ties. Legacy authored probes
      // run in parallel, so always put the primary title window first.
      const previous = [...(prev?.hits ?? []), ...(prev?.overflow ?? [])];
      const all = !boost && !body ? hits.concat(previous) : previous.concat(hits);
      const matches = kind === "calls" || kind === "spaces" ? all : rankMatches(all, q, recent);
      let ranked = matches;
      if (kind === "pages" && latestMinutes) ranked = rankMinutes(matches, latestMinutes, today);
      else if (kind === "pages" && dated) ranked = rankMeetingDay(matches, dated, today);
      // A short title search can be supplemented with narrative matches.
      // Continue that group in full text even when the first hit was a title.
      results.set(kind, {
        kind, label: labels[kind], hits: ranked.slice(0, previewSize),
        overflow: ranked.slice(previewSize),
        cursor,
        // Short HAPI previews consume the actual match count, including
        // locally filtered rows. A later split page needs that exact offset
        // to restart without a cursor. Boosts never advance either branch.
        next: boost ? prev?.next : more
          ? cursor?.seen.size ?? (kind === "pages" && !body ? titleWindow(q, size) : size)
          : undefined,
        titleNext: body ? prev?.next : undefined,
        body,
        hasTitleMatches: (!body && !!hits.length) || !!prev?.hasTitleMatches,
      });
      partial?.(snapshot());
      return more;
    } catch {
      if (!signal.aborted) failed.add(labels[kind]);
    }
  }
  async function titles(kind: "pages" | "issues") {
    // Bounded searches fetch one extra row. A complete title window already
    // contains every authored match (and the fields to rank it). Only reach
    // past the window on overflow. Keep the parallel probe for older servers
    // that can truncate the response without supplying the extra row.
    const personal = kind === "pages" && me && !latestMinutes;
    const [more] = await Promise.all([
      collect(kind),
      personal && !io.bounded ? collect(kind, false, me) : undefined,
    ]);
    return { kind, personal, more };
  }
  async function follow({ kind, personal, more }: Awaited<ReturnType<typeof titles>>) {
    if (personal && io.bounded && more !== false) await collect(kind, false, me);
    // The first global batch may exclude every match in the current space.
    // Give local titles a chance without restricting the global result set.
    if (
      !space &&
      more &&
      context.current &&
      spaces.some((s) => s.key === context.current) &&
      !results.get(kind)?.hits.some((h) => h.local)
    ) {
      await collect(kind, false, undefined, context.current);
    }
    if (signal.aborted || failed.has(labels[kind])) return;
    const group = results.get(kind);
    if (group?.next !== undefined && group.hits.length) {
      // The preview is already full. Defer the first narrative request
      // until Show more, preserving the separate title offset.
      results.set(kind, { ...group, titleNext: group.next, body: true, next: 0 });
      partial?.(snapshot());
    } else {
      await collect(kind, true);
    }
  }
  if (issueKey(q, context.trackers)) {
    // A key can be both a destination and evidence in meeting minutes.
    // Resolve the exact issue first in the UI even when a page arrives first.
    await Promise.all([collect("issues"), !q.includes("/") && collect("pages", true)]);
  }
  else if (pageId(q)) await collect("pages");
  else {
    const local = space ? [] : [collect("spaces"), collect("trackers")];
    if (q.length > 1) {
      if (!space) local.push(collect("people"));
      // Let page and issue titles reach the server before secondary
      // groups fan out. Release the rest on the first response (including
      // an empty or failed one), so one slow source cannot block the rest.
      const main = [titles("pages"), titles("issues")];
      const secondary = () => Promise.all([
        collect("calls"), ...(!space ? [collect("comments"), collect("forms")] : []),
      ]);
      if (io.bounded) await Promise.race(main);
      await Promise.all([...main.map(p => p.then(follow)), secondary()]);
    }
    await Promise.all(local);
  }
  return signal.aborted ? { groups: [], failed: [] } : snapshot();
}
