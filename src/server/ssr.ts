// Strictly-public Server-Side First-Paint (SSR) for high-traffic landing routes:
// /meetings, /meetings/:id, /calendar, /people (/community, /directory), and /s/:key.
//
// Security & RLS invariants:
// - ONLY runs for unauthenticated browser HTML requests (no session cookie / Authorization header).
// - Reads strictly through public-scoped store queries (never leaks private/restricted resources).
// - All dynamic text is HTML-escaped; zero raw HTML interpolation.
// - Strong content-hashed ETag + Cache-Control: no-cache + Vary: Accept-Encoding, Cookie
//   so conditional GETs return 304 Not Modified and cache invalidates on workspace writes.

import { brotliCompress, constants } from "node:zlib";
import { promisify } from "node:util";
import { serveFile, type File, type HtmlShellInfo } from "../appBundle";
import { CS_KIND, SYS_SPACE_KEY, groupToSpace } from "../model";
import {
  fromMeetingBasic,
  fromSessionAppointment,
  fromVenueLocation,
  MEETING_BASIC_CODE,
  meetingId,
  SYS_WHOVA_EVENT,
  type MeetingEvent,
  type VenueLocation,
} from "../meetings/model";
import { pageRoute, pageUrl } from "../wiki/urls";
import { compositionToPage, isPageResource } from "../wiki/model";
import { compositionMarkdown } from "../blocks/stamp";
import { formTitle } from "../forms/model";
import { safeDecodeURIComponent } from "./csrf";
import { asInternal } from "./ingress";
import type { RateLimitVerdict } from "./rateLimit";
import type { SpaceHomePayload } from "./spaceHome";

const brotli = promisify(brotliCompress);

const MAX_SSR_CACHE = 32;
const MAX_SSR_CACHE_BYTES = 4_000_000;
const MAX_NEG_CACHE = 256;
const NEG_TTL_MS = 15_000;
// A cold page runs several searches on the visitor's behalf. Repeats of a known miss run none.
const MISS_COST = 4;
const KNOWN_MISS_COST = 1;

/** A read that failed without saying whether the content exists. Never cache what depends on it. */
export class TransientReadError extends Error {
  constructor(readonly status: number) {
    super(`Public read failed (${status})`);
  }
}
const ABSENT = new Set([400, 401, 403, 404, 410, 422]);
/** The response if it succeeded, undefined if the content is absent or not public. Otherwise throws. */
export function settled(res: Response): Response | undefined {
  if (res.ok) return res;
  if (ABSENT.has(res.status)) return undefined;
  throw new TransientReadError(res.status);
}
/** As `settled`, for readers that refuse by throwing an error with an HTTP status. */
const orAbsent = <T>(read: Promise<T> | undefined): Promise<T | undefined> =>
  Promise.resolve(read).catch((e) => {
    if (ABSENT.has(e?.status)) return undefined;
    throw e;
  });

function esc(s: string | undefined | null): string {
  if (!s) return "";
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderMasthead(logoPath: string, active: string, spaceKey?: string): string {
  const navItems: [string, string, string][] = [
    ["Home", "/", "home"],
    ["Issues", "/issues", "issues"],
    ["Conference Calls", "/calendar", "calendar"],
    ["Meetings", "/meetings", "meetings"],
    ["Ballots", "/ballots", "ballots"],
    ["Community", "/community", "community"],
    ["Forms", "/forms", "forms"],
    ["Inbox", "/inbox", "inbox"],
    ["Analytics", "/analytics", "analytics"],
  ];
  const navHtml = navItems
    .map(
      ([label, href, id]) =>
        `<a href="${href}"${id === active ? ' aria-current="page"' : ""}>${label}</a>`,
    )
    .join("");
  return (
    `<header class="masthead">` +
    `<button class="nav-trigger" aria-label="Navigation"></button>` +
    `<a href="/" class="wordmark" aria-label="Stoke home">${logoPath ? `<img src="${esc(logoPath)}" width="31" height="31" alt="">` : ""}</a>` +
    `<button class="space-trigger" title="Switch space" aria-haspopup="dialog"><span>${esc(spaceKey || "Spaces")}</span><span>${esc(spaceKey || "Spaces")}</span></button>` +
    `<nav aria-label="Workspace">${navHtml}</nav>` +
    `<div class="mast-search" data-active="false"><div class="quick-field" role="search" aria-label="Stoke"><div aria-hidden="true" class="location"><span>Search Stoke</span></div><div class="scope-field"><div class="scope-text"><input id="global-find" type="text" role="combobox" aria-label="Search Stoke" aria-expanded="false" placeholder="Search…" autocomplete="off"></div></div></div></div>` +
    `<button class="create-trigger" aria-label="Create"><span>Create</span></button>` +
    `<div class="utilities"><span class="demo">Demo · PG</span><a href="/agents" title="Agent access" aria-label="Agent access"></a><a href="/guide" class="help-trigger" title="User guide &amp; help" aria-label="User guide &amp; help"${active === "guide" ? ' aria-current="page"' : ""}></a><button class="person-trigger" aria-label="Choose account"><span>Choose account</span></button></div>` +
    `</header>`
  );
}

export function wrapSsrPage(logoPath: string, active: string, mainHtml: string, spaceKey?: string): string {
  return `${renderMasthead(logoPath, active, spaceKey)}<div class="surface"><main>${mainHtml}</main></div>`;
}

function wrapPage(logoPath: string, active: string, mainHtml: string, spaceKey?: string): string {
  return wrapSsrPage(logoPath, active, mainHtml, spaceKey);
}

function fmtShortDate(startDate?: string, endDate?: string): string {
  if (!startDate) return "";
  if (!endDate || endDate === startDate) return startDate;
  return `${startDate} – ${endDate}`;
}

function safeJsonScript(data: unknown): string {
  return JSON.stringify(data)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export interface SsrDeps {
  htmlFor: (pathname: string) => HtmlShellInfo;
  logoPath: string;
  /** Charge the current visitor before filling a shared cache. The fill itself runs as the server. */
  admit?: (cost: number) => RateLimitVerdict;
  /**
   * Strictly anonymous/public-scoped FHIR GET (goes through full RLS enforcement).
   * Resolves to undefined only when the content is absent. Any other failure rejects.
   */
  publicFhirJson: (path: string) => Promise<any>;
  /** Strictly anonymous/public shell payload (embedded in window.__stokeSsr.shell to eliminate post-HTML /api/shell waterfall). */
  publicShellData?: () => Promise<{ spaces: unknown[]; trackers: unknown[]; features?: Record<string, string> } | undefined>;
  /** Strictly anonymous/public wiki page render check (calls wikiOps.renderPage(id, false, {}) under public RLS). */
  renderPublicPage?: (pageId: string) => Promise<Response>;
  /** Optional pre-compacted public meetings directory + counts. */
  meetingsIndexData?: () => Promise<{ entries: Array<{ meeting: MeetingEvent; venue?: VenueLocation }>; counts: Record<string, { sessions: number; slides: number; videos: number }> } | undefined>;
  /** Optional batched public space-home payload (outline + home Composition + comments + collections + attachments + assigned issues). */
  spaceHomeData?: (spaceKey: string) => Promise<SpaceHomePayload | undefined>;
  calendarHandle: (req: Request) => Promise<Response>;
  communityReader: (req: Request) => Promise<Response>;
  publicOrigin: string;
}

interface SsrRenderResult {
  body: string;
  prefetchUrl?: string;
  bootData?: Record<string, unknown>;
}

const AGENDA_ELEMENTS =
  "id,identifier,status,serviceCategory,serviceType,appointmentType,description,supportingInformation,start,end,minutesDuration,participant,extension";

type SsrRouteKind = "meetings" | "calendar" | "people" | "forms" | "space" | "page";

const ROUTE_DEPS: Record<SsrRouteKind, ReadonlySet<string>> = {
  meetings: new Set(["Basic", "Location", "Appointment"]),
  calendar: new Set(["Basic", "Appointment", "Schedule", "Slot"]),
  people: new Set(["Practitioner", "PractitionerRole", "Organization", "OrganizationAffiliation", "Group", "List"]),
  forms: new Set(["Composition", "Questionnaire", "Basic"]),
  space: new Set(["Group", "Composition", "Communication", "Task", "DocumentReference", "Basic"]),
  page: new Set(["Composition", "Group", "Task", "Communication", "Basic"]),
};

// Shell metadata (spaces + trackers) is embedded on every SSR route, so Group/Basic changes invalidate all slots.
const SHELL_DEPS = new Set(["Group", "Basic"]);

/** A rendered page, and whether every read behind it succeeded. */
interface Filled {
  slot: CacheSlot;
  complete: boolean;
}

interface CacheSlot {
  file: File;
  bytes: number;
  kind: SsrRouteKind;
  linkHeader?: string;
}

export function createPublicSsr(deps: SsrDeps) {
  let gen = 0;
  let cacheBytes = 0;
  const cache = new Map<string, CacheSlot>();
  const negCache = new Map<string, number>();
  const inflight = new Map<string, Promise<Filled | undefined>>();

  const deleteSlot = (key: string) => {
    const existing = cache.get(key);
    if (existing) {
      cacheBytes = Math.max(0, cacheBytes - existing.bytes);
      cache.delete(key);
    }
  };

  const clearCache = () => {
    cache.clear();
    negCache.clear();
    cacheBytes = 0;
  };

  const invalidate = (types?: Iterable<string>) => {
    if (!types) {
      gen += 1;
      inflight.clear();
      clearCache();
      return;
    }
    const changed = new Set<string>();
    for (const t of types) {
      if (t) changed.add(t);
    }
    if (!changed.size) return;
    gen += 1;
    inflight.clear();
    negCache.clear();
    for (const t of changed) {
      if (SHELL_DEPS.has(t)) {
        clearCache();
        return;
      }
    }
    for (const [key, slot] of cache) {
      const depsForKind = ROUTE_DEPS[slot.kind];
      for (const t of changed) {
        if (depsForKind.has(t)) {
          deleteSlot(key);
          break;
        }
      }
    }
  };

  async function renderMeetingsList(): Promise<SsrRenderResult | undefined> {
    let entriesData = await deps.meetingsIndexData?.();
    let meetings: MeetingEvent[] = [];
    if (entriesData?.entries?.length) {
      meetings = entriesData.entries.map((e) => e.meeting);
    } else {
      const code = encodeURIComponent(`${CS_KIND}|${MEETING_BASIC_CODE}`);
      const bundle = await deps.publicFhirJson(`Basic?code=${code}&_sort=-meeting-date&_include=Basic:subject&_count=100`);
      const entries = (bundle?.entry ?? []).map((e: any) => e?.resource).filter(Boolean);
      const venues = new Map<string, VenueLocation>();
      for (const r of entries) {
        if (r.resourceType === "Location") {
          const v = fromVenueLocation(r);
          if (v) venues.set(v.id, v);
        } else if (r.resourceType === "Basic") {
          const m = fromMeetingBasic(r);
          if (m) meetings.push({ ...m, aboutMarkdown: undefined, tracks: [] });
        }
      }
      if (meetings.length) {
        entriesData = {
          entries: meetings.map((meeting) => ({
            meeting,
            venue: meeting.venueLocationId ? venues.get(meeting.venueLocationId) : undefined,
          })),
          counts: {},
        };
      }
    }
    if (!meetings.length) return undefined;
    const today = new Date().toISOString().slice(0, 10);
    const featured =
      meetings.find((m) => m.startDate && m.endDate && m.startDate <= today && m.endDate >= today) ??
      meetings
        .filter((m) => m.startDate && m.startDate > today)
        .sort((a, b) => a.startDate!.localeCompare(b.startDate!))[0];
    const phase = featured
      ? featured.startDate && featured.endDate && featured.startDate <= today && featured.endDate >= today
        ? "live"
        : "upcoming"
      : undefined;
    const label = phase === "live" ? "Happening now" : "Up next";
    const featuredHtml = featured
      ? `<a href="/meetings/${encodeURIComponent(featured.eventId)}" class="mtg-featured is-${phase}">` +
        `<span class="mtg-featured-label">${label}</span>` +
        `<span class="mtg-featured-title">${esc(featured.title)}</span>` +
        `<span class="mtg-featured-meta"><span>${esc(fmtShortDate(featured.startDate, featured.endDate))}</span></span>` +
        `</a>`
      : "";
    const rowsHtml = meetings
      .slice(0, 12)
      .map(
        (m) =>
          `<a class="mtg-er mtg-event-row" href="/meetings/${encodeURIComponent(m.eventId)}">` +
          `<span class="mtg-er-title">${esc(m.title)}</span>` +
          `<span class="mtg-er-meta">${esc(fmtShortDate(m.startDate, m.endDate))}</span>` +
          `</a>`,
      )
      .join("");
    return {
      body: wrapPage(
        deps.logoPath,
        "meetings",
        `<article class="landing mtg-archive">` +
          `<header class="mtg-archive-head">` +
          `<div class="eyebrow">HL7 Working Group Meetings, Connectathons &amp; DevDays</div>` +
          `<h1>Events</h1>` +
          featuredHtml +
          `</header>` +
          `<div class="mtg-archive-list">${rowsHtml}</div>` +
          `</article>`,
      ),
      bootData: entriesData ? { meetings: entriesData } : undefined,
    };
  }

  async function renderMeetingDetail(eventParam: string): Promise<SsrRenderResult | undefined> {
    const rid = eventParam.startsWith("whova-ev-") ? eventParam : meetingId(eventParam);
    const code = encodeURIComponent(`${CS_KIND}|${MEETING_BASIC_CODE}`);
    const ident = encodeURIComponent(`${SYS_WHOVA_EVENT}|${eventParam}`);
    let meeting: MeetingEvent | null = null;
    let venue: VenueLocation | undefined;
    const extract = (bundle: any) => {
      for (const e of bundle?.entry ?? []) {
        if (!meeting && e?.resource?.resourceType === "Basic") meeting = fromMeetingBasic(e.resource);
        if (!venue && e?.resource?.resourceType === "Location") venue = fromVenueLocation(e.resource) ?? undefined;
      }
    };
    const byId = await deps.publicFhirJson(`Basic?_id=${encodeURIComponent(rid)}&_include=Basic:subject&_count=1`);
    extract(byId);
    if (!meeting) {
      const byIdent = await deps.publicFhirJson(
        `Basic?code=${code}&identifier=${ident}&_include=Basic:subject&_count=10`,
      );
      extract(byIdent);
    }
    if (!meeting) return undefined;
    const found: MeetingEvent = meeting;
    const apptBundle = await deps.publicFhirJson(
      `Appointment?supporting-info=${encodeURIComponent(`Basic/${found.id}`)}&_sort=date&_count=20`,
    );
    const sessions = (apptBundle?.entry ?? [])
      .map((e: any) => (e?.resource?.resourceType === "Appointment" ? fromSessionAppointment(e.resource) : null))
      .filter((s: any): s is NonNullable<typeof s> => Boolean(s));
    const sessionsHtml = sessions
      .slice(0, 12)
      .map(
        (s: any) =>
          `<div class="mtg-session-row"><span class="mtg-session-title">${esc(s.title)}</span></div>`,
      )
      .join("");
    const kindLabel = found.kind === "connectathon" ? "Connectathon" : found.kind === "devdays" ? "DevDays" : "WGM";
    return {
      body: wrapPage(
        deps.logoPath,
        "meetings",
        `<article class="page-frame mtg-event">` +
          `<header class="mtg-event-head">` +
          `<div class="mtg-event-eyebrow eyebrow"><a href="/meetings">Meetings</a><span aria-hidden="true">/</span><span>${kindLabel}</span></div>` +
          `<div class="mtg-event-titlebar"><h1>${esc(found.title)}</h1></div>` +
          `<p class="mtg-event-dateline"><span>${esc(fmtShortDate(found.startDate, found.endDate))}</span></p>` +
          `</header>` +
          `<div class="mtg-event-body">${sessionsHtml}</div>` +
          `</article>`,
      ),
      prefetchUrl: `/fhir/Appointment?supporting-info=${encodeURIComponent(`Basic/${found.id}`)}&_sort=date&_include=Appointment:location&_elements=${AGENDA_ELEMENTS}&_count=200`,
      bootData: { meetingEvent: { param: eventParam, entry: { meeting: found, venue } } },
    };
  }

  async function renderCalendar(): Promise<SsrRenderResult | undefined> {
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const to = new Date(from.getTime() + 14 * 86_400_000);
    const url = `${deps.publicOrigin}/api/calendar?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`;
    const res = settled(await deps.calendarHandle(new Request(url, { headers: { accept: "application/json" } })));
    if (!res) return undefined;
    const data = (await res.json()) as { calls?: { id: string; title: string; ownerName?: string }[] } | undefined;
    const calls = (data?.calls ?? []).slice(0, 15);
    const callsHtml = calls
      .map(
        (c) =>
          `<div class="cal-item"><span class="cal-title">${esc(c.title)}</span>${c.ownerName ? `<span class="muted">${esc(c.ownerName)}</span>` : ""}</div>`,
      )
      .join("");
    return {
      body: wrapPage(
        deps.logoPath,
        "calendar",
        `<div class="cal-page page-frame">` +
          `<header class="ui-page-head"><div class="ui-page-head-row"><div class="ui-page-head-main">` +
          `<h1 class="ui-page-head-title">Calls</h1>` +
          `<p class="ui-page-head-desc">HL7 work group conference calls, agendas, and minutes.</p>` +
          `</div></div></header>` +
          `<div class="cal-list">${callsHtml}</div>` +
          `</div>`,
      ),
    };
  }

  async function renderPeople(): Promise<SsrRenderResult | undefined> {
    const res = settled(
      await deps.communityReader(
        new Request(`${deps.publicOrigin}/fhir/Practitioner/$community`, { headers: { accept: "application/fhir+json" } }),
      ),
    );
    let names: string[] = [];
    if (res) {
      const bundle = (await res.json()) as { entry?: { resource?: any }[] } | undefined;
      for (const e of bundle?.entry ?? []) {
        const r = e?.resource;
        if (r?.resourceType === "Practitioner") {
          const n = r.name?.[0]?.text || [r.name?.[0]?.given?.join(" "), r.name?.[0]?.family].filter(Boolean).join(" ");
          if (n) names.push(n);
        }
      }
    }
    if (!names.length) {
      const bundle = await deps.publicFhirJson("Practitioner?active=true&_count=30");
      for (const e of bundle?.entry ?? []) {
        const r = e?.resource;
        const n = r?.name?.[0]?.text || [r?.name?.[0]?.given?.join(" "), r?.name?.[0]?.family].filter(Boolean).join(" ");
        if (n) names.push(n);
      }
    }
    const rowsHtml = names
      .slice(0, 20)
      .map((n) => `<div class="md-row"><span class="md-name">${esc(n)}</span></div>`)
      .join("");
    return {
      body: wrapPage(
        deps.logoPath,
        "community",
        `<article class="member-dir page-frame community">` +
          `<header class="ui-page-head"><div class="ui-page-head-row"><div class="ui-page-head-main">` +
          `<h1 class="ui-page-head-title">Community</h1>` +
          `<p class="ui-page-head-desc">HL7 participants, member organizations, and work group leadership.</p>` +
          `</div></div></header>` +
          `<div class="md-list">${rowsHtml}</div>` +
          `</article>`,
      ),
    };
  }

  async function renderSpace(spaceKey: string): Promise<SsrRenderResult | undefined> {
    const batched = await deps.spaceHomeData?.(spaceKey);
    let spaceId: string;
    let spaceKeyResolved: string;
    let spaceName: string;
    let rawRows: any[] | undefined;
    let homeId: string | undefined;
    let pages: { id: string; title: string }[] = [];

    if (batched) {
      spaceId = batched.spaceId;
      spaceKeyResolved = batched.spaceKey;
      spaceName = batched.spaceName;
      rawRows = batched.outline;
      homeId = batched.homeId;
      pages = batched.outline
        .filter((r: any) => r?.id && r?.title)
        .slice(0, 20)
        .map((r: any) => ({ id: String(r.id), title: String(r.title) }));
    } else {
      const idParam = encodeURIComponent(`${SYS_SPACE_KEY}|${spaceKey}`);
      const bundle = await deps.publicFhirJson(`Group?identifier=${idParam}&_count=5`);
      const entry = (bundle?.entry ?? []).find((e: any) => e?.resource?.resourceType === "Group");
      const group = entry?.resource;
      if (!group) return undefined;
      const space = groupToSpace(group);
      spaceId = space.id;
      spaceKeyResolved = space.key;
      spaceName = space.name;
      const parsed = await deps.publicFhirJson(`Group/${encodeURIComponent(space.id)}/$outline`);
      if (parsed) {
        const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.pages) ? parsed.pages : [];
        if (Array.isArray(parsed)) rawRows = parsed;
        homeId = rows.find((r: any) => r?.home && r?.id)?.id;
        pages = rows
          .filter((r: any) => r?.id && r?.title)
          .slice(0, 20)
          .map((r: any) => ({ id: String(r.id), title: String(r.title) }));
      }
    }

    const rowsHtml = pages
      .map(
        (p) =>
          `<li><div class="directory-row"><span></span><a href="/pages/${encodeURIComponent(p.id)}"><span>${esc(p.title)}</span></a></div></li>`,
      )
      .join("");
    const bootData: Record<string, unknown> = {};
    if (batched && !batched.restricted && batched.homeId) {
      bootData.spaceHome = batched;
    } else if (rawRows) {
      bootData.spaceOutline = { id: spaceId, rows: rawRows };
    }
    return {
      body: wrapPage(
        deps.logoPath,
        "",
        `<article class="space-hub page-index">` +
          `<div class="flex"><a href="/spaces">Spaces</a><span>/</span><a href="/s/${encodeURIComponent(spaceKeyResolved)}">${esc(spaceName)}</a></div>` +
          `<div class="heading"><h1>${esc(batched?.composition?.title || "Pages")}</h1></div>` +
          `<nav aria-label="Page hierarchy" class="directory-tree"><ul>${rowsHtml}</ul></nav>` +
          `</article>`,
        spaceKeyResolved,
      ),
      prefetchUrl: batched?.composition
        ? undefined
        : homeId
          ? `/fhir/Composition/${encodeURIComponent(homeId)}`
          : `/fhir/Group/${encodeURIComponent(spaceId)}/$outline`,
      bootData: Object.keys(bootData).length ? bootData : undefined,
    };
  }

  async function renderForms(): Promise<SsrRenderResult | undefined> {
    const data = await deps.publicFhirJson("Composition/$structured-pages");
    if (!data || !Array.isArray(data.pages)) return undefined;
    const pages = [...(data.pages as Array<{ id: string; title: string; template?: string; date?: string }>)].sort(
      (a, b) => (b.date || "").localeCompare(a.date || "") || a.title.localeCompare(b.title),
    );
    const names = new Map<string, string>();
    for (const q of (data.forms ?? []) as Array<{ id?: string; title?: string; name?: string }>) {
      if (q?.id) names.set(q.id, formTitle(q as any));
    }
    for (const [id, title] of Object.entries((data.wikiTemplates ?? {}) as Record<string, string>)) {
      names.set("wiki:" + id, title);
    }
    const rowsHtml = pages
      .slice(0, 25)
      .map(
        (row) =>
          `<a class="fc-page" href="${esc(pageUrl(row))}">` +
          `<span></span>` +
          `<strong>${esc(row.title)}</strong>` +
          `<span class="fc-kind">${esc(names.get(row.template || "") || "Template unavailable")}</span>` +
          `<span></span>` +
          `<time>${esc(row.date || "")}</time>` +
          `</a>`,
      )
      .join("");
    return {
      body: wrapPage(
        deps.logoPath,
        "forms",
        `<article class="fm fc-area">` +
          `<div class="fm-line"><h1>Forms</h1><a class="button primary" href="/pages/new?start=template">New page</a></div>` +
          `<nav class="fm-tabs" aria-label="Forms">` +
          `<a aria-current="page" href="/forms?tab=pages">Structured pages</a>` +
          `<a href="/forms?tab=collections">Collections</a>` +
          `<a href="/forms?tab=templates">Templates</a>` +
          `</nav>` +
          `<div class="fm-line"><span class="muted">${pages.length.toLocaleString()} ${pages.length === 1 ? "page" : "pages"}</span></div>` +
          `<div class="fc-list">${rowsHtml}</div>` +
          `</article>`,
      ),
      bootData: { structuredPages: data },
    };
  }

  async function renderWikiPage(pageId: string): Promise<SsrRenderResult | undefined> {
    if (pageId === "new" || !/^[A-Za-z0-9.-]{1,64}$/.test(pageId)) return undefined;
    // Strictly anonymous/public RLS check: if the page is in a restricted space or missing, returns undefined.
    const [comp, renderedRes] = await Promise.all([
      deps.publicFhirJson(`Composition/${encodeURIComponent(pageId)}`),
      orAbsent(deps.renderPublicPage?.(pageId)),
    ]);
    if (!comp || !isPageResource(comp)) return undefined;
    if (deps.renderPublicPage && (!renderedRes || !settled(renderedRes))) return undefined;
    const page = compositionToPage(comp);
    const md = compositionMarkdown(comp) || "";
    const paragraphs = md
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .slice(0, 12)
      .map((p) => `<p>${esc(p.slice(0, 500))}</p>`)
      .join("");
    return {
      body: wrapPage(
        deps.logoPath,
        "",
        `<article class="page-frame wiki-page">` +
          `<header class="page-head"><h1>${esc(page.title || comp.title || "Untitled")}</h1></header>` +
          `<div class="wiki-body">${paragraphs}</div>` +
          `</article>`,
      ),
      prefetchUrl: `/fhir/Composition/${encodeURIComponent(pageId)}`,
    };
  }

  function classifySsrRoute(path: string): SsrRouteKind | undefined {
    if (path === "/meetings" || path === "/meetings/") return "meetings";
    const mtgMatch = path.match(/^\/meetings\/([^/]+)\/?$/);
    if (mtgMatch) return safeDecodeURIComponent(mtgMatch[1]) ? "meetings" : undefined;
    if (path === "/calendar" || path === "/calendar/") return "calendar";
    if (path === "/people" || path === "/community" || path === "/directory") return "people";
    if (path === "/forms" || path === "/forms/") return "forms";
    const spaceMatch = path.match(/^\/s\/([^/]+)(?:\/pages)?\/?$/);
    if (spaceMatch) return safeDecodeURIComponent(spaceMatch[1]) ? "space" : undefined;
    const pageMatch = path.match(/^\/pages\/([^/]+)\/?$/);
    if (pageMatch && pageMatch[1] !== "new") {
      const decoded = safeDecodeURIComponent(pageMatch[1]);
      if (decoded && /^[A-Za-z0-9.-]{1,64}$/.test(decoded)) return "page";
    }
    return undefined;
  }

  async function renderBodyForPath(path: string): Promise<SsrRenderResult | undefined> {
    if (path === "/meetings" || path === "/meetings/") return renderMeetingsList();
    const mtgMatch = path.match(/^\/meetings\/([^/]+)\/?$/);
    if (mtgMatch) {
      const id = safeDecodeURIComponent(mtgMatch[1]);
      return id ? renderMeetingDetail(id) : undefined;
    }
    if (path === "/calendar" || path === "/calendar/") return renderCalendar();
    if (path === "/people" || path === "/community" || path === "/directory") return renderPeople();
    if (path === "/forms" || path === "/forms/") return renderForms();
    const spaceMatch = path.match(/^\/s\/([^/]+)(?:\/pages)?\/?$/);
    if (spaceMatch) {
      const key = safeDecodeURIComponent(spaceMatch[1]);
      return key ? renderSpace(key) : undefined;
    }
    const pageMatch = path.match(/^\/pages\/([^/]+)\/?$/);
    if (pageMatch) {
      const id = safeDecodeURIComponent(pageMatch[1]);
      return id ? renderWikiPage(id) : undefined;
    }
    return undefined;
  }

  /** Render one path. Undefined means there is nothing public there. Rejects if any read failed. */
  async function fill(path: string, kind: SsrRouteKind): Promise<Filled | undefined> {
    const [rendered, shellData] = await Promise.all([
      renderBodyForPath(path),
      deps.publicShellData?.().catch(() => undefined),
    ]);
    if (!rendered) return undefined;
    const info = deps.htmlFor(path);
    let html = info.html;
    let headInject = "";
    const mergedBootData =
      rendered.bootData || shellData
        ? { ...(rendered.bootData ?? {}), ...(shellData ? { shell: shellData } : {}) }
        : undefined;
    if (mergedBootData) {
      headInject += `<script>window.__stokeSsr=${safeJsonScript(mergedBootData)};</script>`;
    }
    if (rendered.prefetchUrl) {
      headInject += `<meta name="stoke-prefetch" content="${esc(rendered.prefetchUrl)}">`;
    }
    if (headInject) {
      const headTag = `<head>${headInject}`;
      html = html.replace("<head>", () => headTag);
    }
    const rootTag = `<div id="root" data-ssr="1">${rendered.body}</div>`;
    html = html.replace('<div id="root"></div>', () => rootTag);
    const raw = new TextEncoder().encode(html) as Uint8Array<ArrayBuffer>;
    const file: File = {
      type: "text/html;charset=utf-8",
      raw,
      gz: Bun.gzipSync(raw, { level: 9 }),
      etag: `"${Bun.hash(raw).toString(36)}"`,
      immutable: false,
    };
    // Pre-compute Brotli so cold mobile 4G receives Brotli-compressed HTML.
    file.br = new Uint8Array(
      await brotli(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
    );
    const bytes = raw.byteLength + file.gz.byteLength + (file.br?.byteLength ?? 0);
    return {
      slot: { file, bytes, kind, linkHeader: info.linkHeader },
      // The page still works without the shell, but must not be kept that way.
      complete: !deps.publicShellData || shellData !== undefined,
    };
  }

  async function handle(req: Request, fallback: (req: Request) => Response | Promise<Response>): Promise<Response> {
    if (req.method !== "GET" && req.method !== "HEAD") return fallback(req);
    const accept = req.headers.get("accept") ?? "";
    if (accept && !accept.includes("text/html") && !accept.includes("*/*")) return fallback(req);
    // Strictly public-only SSR: never run on authenticated cookie/bearer/acting-as sessions.
    const cookie = req.headers.get("cookie") ?? "";
    if (
      cookie.includes("stoke_session=") ||
      req.headers.has("authorization") ||
      req.headers.has("x-stoke-acting-as")
    ) {
      return fallback(req);
    }

    const url = new URL(req.url);
    if (url.search) return fallback(req);
    const path = pageRoute(url.pathname);
    const kind = classifySsrRoute(path);
    if (!kind) return fallback(req);

    let slot = cache.get(path);
    let complete = true;
    if (!slot) {
      const negExp = negCache.get(path);
      const knownMiss = negExp !== undefined && negExp > Date.now();
      if (negExp !== undefined && !knownMiss) negCache.delete(path);
      let pending = knownMiss ? undefined : inflight.get(path);
      // Only the request that starts a fill pays for it. A flood of distinct or
      // repeated unknown paths runs out of tokens before it reaches the database.
      const verdict = pending ? undefined : deps.admit?.(knownMiss ? KNOWN_MISS_COST : MISS_COST);
      if (verdict && !verdict.allowed) {
        return new Response("Too many requests; please retry shortly.", {
          status: 429,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "private, no-store",
            "retry-after": String(verdict.retryAfterSec ?? 1),
          },
        });
      }
      if (knownMiss) return fallback(req);
      const myGen = gen;
      if (!pending) {
        // Run as the server. Charging these reads to whoever arrived first would let
        // that visitor's empty bucket decide what everyone else sees.
        const started = asInternal(() => fill(path, kind)).finally(() => {
          if (inflight.get(path) === started) inflight.delete(path);
        });
        pending = started;
        inflight.set(path, started);
      }
      let filled: Filled | undefined;
      try {
        filled = await pending;
      } catch (e) {
        // Neither a page nor a miss: cache nothing, and let the app load its own data.
        console.warn("SSR fill failed:", (e as Error)?.message);
        return fallback(req);
      }
      if (!filled) {
        if (myGen === gen) {
          if (negCache.size >= MAX_NEG_CACHE) {
            const oldest = negCache.keys().next().value;
            if (oldest !== undefined) negCache.delete(oldest);
          }
          negCache.set(path, Date.now() + NEG_TTL_MS);
        }
        return fallback(req);
      }
      ({ slot, complete } = filled);
      const { bytes } = slot;
      if (complete && myGen === gen && bytes <= MAX_SSR_CACHE_BYTES) {
        deleteSlot(path);
        while (cache.size >= MAX_SSR_CACHE || (cache.size > 0 && cacheBytes + bytes > MAX_SSR_CACHE_BYTES)) {
          const oldest = cache.keys().next().value;
          if (oldest === undefined) break;
          deleteSlot(oldest);
        }
        cache.set(path, slot);
        cacheBytes += bytes;
      }
    }

    const headers = new Headers();
    headers.set(
      "cache-control",
      complete ? "public, max-age=0, s-maxage=30, stale-while-revalidate=300" : "private, no-store",
    );
    headers.set("vary", "Cookie, Authorization, X-Stoke-Acting-As");
    if (slot.linkHeader) headers.set("link", slot.linkHeader);
    return serveFile(req, slot.file, headers);
  }

  return { handle, invalidate };
}
