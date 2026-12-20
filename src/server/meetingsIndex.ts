// Compact cached meetings directory endpoint: GET /api/meetings
// Returns { entries, counts } with bulky per-meeting `tracks` (70+ extensions) and `about` markdown stripped
// so /meetings loads ~8 KB raw (~2.5 KB brotli) instead of 390 KB raw + separate $meeting-counts round-trip.
//
// Security & RLS invariants:
// - Anonymous requests use a strictly public in-memory cache with ETag + Cache-Control: public, max-age=60, stale-while-revalidate=300.
// - Authenticated or acting-as requests bypass the anonymous cache, run under the caller's exact RLS scope,
//   and return Cache-Control: private, no-cache.

import { brotliCompress, constants } from "node:zlib";
import { promisify } from "node:util";
import { serveFile, type File } from "../appBundle";
import { CS_KIND } from "../model";
import { asInternal } from "./ingress";
import type { RateLimitVerdict } from "./rateLimit";
import {
  fromMeetingBasic,
  fromVenueLocation,
  MEETING_BASIC_CODE,
  type MeetingEvent,
  type VenueLocation,
} from "../meetings/model";

const brotli = promisify(brotliCompress);

const MEETINGS_QUERY =
  `Basic?code=${encodeURIComponent(`${CS_KIND}|${MEETING_BASIC_CODE}`)}&_sort=-meeting-date&_include=Basic:subject&_count=100`;

export interface CompactMeetingsPayload {
  entries: Array<{ meeting: MeetingEvent; venue?: VenueLocation }>;
  counts: Record<string, { sessions: number; slides: number; videos: number }>;
}

export interface MeetingsIndexDeps {
  publicOrigin: string;
  fhirProxy: (req: Request) => Promise<Response>;
  /** Charge the current visitor before filling the shared cache. The fill itself runs as the server. */
  admit?: (cost: number) => RateLimitVerdict;
}

/** The fill reads the directory and its counts. */
const FILL_COST = 2;
class StatusError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfter?: number) {
    super(message);
  }
}
interface Loaded {
  payload: CompactMeetingsPayload;
  /** False if the counts failed to load, as opposed to not being served here. */
  complete: boolean;
}
interface AnonSlot extends Loaded {
  file: File;
}

function isAnonymousRequest(req: Request): boolean {
  const cookie = req.headers.get("cookie") ?? "";
  return (
    !cookie.includes("stoke_session=") &&
    !req.headers.has("authorization") &&
    !req.headers.has("x-stoke-acting-as")
  );
}

function forwardAuthHeaders(req: Request): Headers {
  const h = new Headers({ accept: "application/fhir+json" });
  for (const name of ["cookie", "authorization", "x-stoke-acting-as"]) {
    const v = req.headers.get(name);
    if (v) h.set(name, v);
  }
  return h;
}

export function compactMeetingEvent(m: MeetingEvent): MeetingEvent {
  // Strip bulky track list (70+ tracks) and about markdown not shown on directory cards.
  return {
    ...m,
    aboutMarkdown: undefined,
    tracks: [],
  };
}

type Counts = Record<string, { sessions: number; slides: number; videos: number }>;
/** What a server without `$meeting-counts` answers. Any other failure may be gone on the next read. */
const NO_OPERATION = new Set([404, 405, 501]);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** The counts in a `$meeting-counts` answer, or undefined if it isn't one. */
function countsOf(body: unknown): Counts | undefined {
  const counts = isRecord(body) ? body.counts : undefined;
  if (!isRecord(counts)) return;
  const whole = Object.values(counts).every(
    (c) => isRecord(c) && [c.sessions, c.slides, c.videos].every((n) => typeof n === "number"),
  );
  return whole ? (counts as Counts) : undefined;
}

export function createMeetingsIndexService(deps: MeetingsIndexDeps) {
  let gen = 0;
  let anonCache: AnonSlot | undefined;
  let anonInflight: Promise<AnonSlot> | undefined;

  const invalidate = () => {
    gen += 1;
    anonCache = undefined;
    anonInflight = undefined;
  };

  async function loadPayload(headers: Headers): Promise<Loaded> {
    const countsPromise = deps
      .fhirProxy(new Request(`${deps.publicOrigin}/fhir/Basic/$meeting-counts`, { headers }))
      .catch(() => undefined);
    const venues = new Map<string, VenueLocation>();
    const meetings: MeetingEvent[] = [];
    const seenIds = new Set<string>();
    const seenPaths = new Set<string>();
    let path: string | undefined = MEETINGS_QUERY;
    let pagesComplete = true;
    let expectedTotal: number | undefined;
    const expectedOrigin = new URL(deps.publicOrigin).origin;
    while (path) {
      if (seenPaths.has(path)) {
        pagesComplete = false;
        break;
      }
      seenPaths.add(path);
      const bundleRes = await deps.fhirProxy(new Request(`${deps.publicOrigin}/fhir/${path}`, { headers }));
      if (!bundleRes.ok) {
        throw new StatusError(`Meetings query failed (${bundleRes.status})`, bundleRes.status);
      }
      const bundle = (await bundleRes.json()) as {
        total?: number;
        entry?: Array<{ resource?: any }>;
        link?: Array<{ relation?: string; url?: string }>;
      };
      if (typeof bundle.total === "number" && Number.isFinite(bundle.total)) {
        expectedTotal = expectedTotal === undefined ? bundle.total : Math.max(expectedTotal, bundle.total);
      }
      for (const e of bundle.entry ?? []) {
        const r = e?.resource;
        if (!r) continue;
        if (r.resourceType === "Location") {
          const v = fromVenueLocation(r);
          if (v) venues.set(v.id, v);
        } else if (r.resourceType === "Basic") {
          const m = fromMeetingBasic(r);
          if (m && !seenIds.has(m.id)) {
            seenIds.add(m.id);
            meetings.push(compactMeetingEvent(m));
          }
        }
      }
      const nextLink = bundle.link?.find((l) => l.relation === "next");
      if (!nextLink) {
        if (expectedTotal !== undefined && meetings.length < expectedTotal) pagesComplete = false;
        break;
      }
      if (typeof nextLink.url !== "string" || !nextLink.url.trim()) {
        pagesComplete = false;
        break;
      }
      let link: URL;
      try {
        link = new URL(nextLink.url, deps.publicOrigin + "/fhir/");
      } catch {
        pagesComplete = false;
        break;
      }
      if (link.origin !== expectedOrigin || !(link.pathname === "/fhir" || link.pathname.startsWith("/fhir/"))) {
        pagesComplete = false;
        break;
      }
      const rel = link.pathname.replace(/^\/fhir\/?/, "");
      const nextPath = rel + link.search;
      if (!nextPath || !link.search) {
        pagesComplete = false;
        break;
      }
      path = nextPath;
    }
    const entries = meetings.map((meeting) => ({
      meeting,
      venue: meeting.venueLocationId ? venues.get(meeting.venueLocationId) : undefined,
    }));
    const countsRes = await countsPromise;
    const counted = countsRes?.ok ? countsOf(await countsRes.json().catch(() => undefined)) : undefined;
    // Without counts, only a server that doesn't have the operation has nothing more to give.
    const complete = pagesComplete && (counted !== undefined || NO_OPERATION.has(countsRes?.status ?? 0));
    return { payload: { entries, counts: counted ?? {} }, complete };
  }

  async function buildAnon(): Promise<AnonSlot> {
    const { payload, complete } = await loadPayload(new Headers({ accept: "application/fhir+json" }));
    const raw = new TextEncoder().encode(JSON.stringify(payload)) as Uint8Array<ArrayBuffer>;
    const hash = new Bun.CryptoHasher("sha256").update(raw).digest("hex").slice(0, 24);
    const file: File = {
      type: "application/json; charset=utf-8",
      raw,
      gz: Bun.gzipSync(raw, { level: 9 }),
      etag: `W/"${hash}"`,
      immutable: false,
    };
    file.br = new Uint8Array(
      await brotli(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 6, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
    );
    return { file, payload, complete };
  }

  /**
   * The shared public directory. Only the visitor who starts a fill is charged for it, and the
   * reads run as the server, so no visitor's rate limit can decide what is cached for others.
   */
  async function getAnon(charge: boolean): Promise<AnonSlot> {
    if (anonCache) return anonCache;
    if (anonInflight) return anonInflight;
    const verdict = charge ? deps.admit?.(FILL_COST) : undefined;
    if (verdict && !verdict.allowed) {
      throw new StatusError("Too many requests; please retry shortly.", 429, verdict.retryAfterSec ?? 1);
    }
    const myGen = gen;
    const started = asInternal(buildAnon)
      .then((slot) => {
        if (slot.complete && myGen === gen) anonCache = slot;
        return slot;
      })
      .finally(() => {
        if (anonInflight === started) anonInflight = undefined;
      });
    anonInflight = started;
    return started;
  }

  /** For server rendering, whose caller was already charged. Rejects rather than return partial data. */
  async function getPublicData(): Promise<CompactMeetingsPayload> {
    const { payload, complete } = await getAnon(false);
    if (!complete) throw new StatusError("Meeting counts unavailable", 503);
    return payload;
  }

  async function handle(req: Request): Promise<Response> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (isAnonymousRequest(req)) {
      try {
        const slot = await getAnon(true);
        return serveFile(
          req,
          slot.file,
          new Headers({
            "cache-control": slot.complete ? "public, max-age=60, stale-while-revalidate=300" : "private, no-store",
            vary: "Cookie, Authorization, X-Stoke-Acting-As",
            "x-content-type-options": "nosniff",
          }),
        );
      } catch (e: any) {
        return Response.json(
          { error: e?.message || "Meetings unavailable" },
          {
            status: e?.status || 503,
            headers: { "cache-control": "no-store", ...(e?.retryAfter ? { "retry-after": String(e.retryAfter) } : {}) },
          },
        );
      }
    }
    try {
      const { payload } = await loadPayload(forwardAuthHeaders(req));
      const raw = new TextEncoder().encode(JSON.stringify(payload)) as Uint8Array<ArrayBuffer>;
      const hash = new Bun.CryptoHasher("sha256").update(raw).digest("hex").slice(0, 24);
      const headers = new Headers({
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-cache",
        vary: "Cookie, Authorization, X-Stoke-Acting-As, Accept-Encoding",
        etag: `W/"${hash}"`,
        "x-content-type-options": "nosniff",
      });
      if (req.headers.get("if-none-match") === `W/"${hash}"`) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(raw, { headers });
    } catch (e: any) {
      return Response.json(
        { error: e?.message || "Meetings unavailable" },
        { status: e?.status || 503, headers: { "cache-control": "private, no-store" } },
      );
    }
  }

  return { handle, invalidate, getPublicData };
}
