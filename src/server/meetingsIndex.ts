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

export function createMeetingsIndexService(deps: MeetingsIndexDeps) {
  let anonCache: { file: File; payload: CompactMeetingsPayload } | undefined;
  let anonInflight: Promise<{ file: File; payload: CompactMeetingsPayload }> | undefined;

  const invalidate = () => {
    anonCache = undefined;
    anonInflight = undefined;
  };

  async function loadPayload(headers: Headers): Promise<CompactMeetingsPayload> {
    const [bundleRes, countsRes] = await Promise.all([
      deps.fhirProxy(new Request(`${deps.publicOrigin}/fhir/${MEETINGS_QUERY}`, { headers })),
      deps.fhirProxy(new Request(`${deps.publicOrigin}/fhir/Basic/$meeting-counts`, { headers })).catch(() => undefined),
    ]);
    if (!bundleRes.ok) {
      const err: any = new Error(`Meetings query failed (${bundleRes.status})`);
      err.status = bundleRes.status;
      throw err;
    }
    const bundle = (await bundleRes.json()) as { entry?: Array<{ resource?: any }> };
    const venues = new Map<string, VenueLocation>();
    const meetings: MeetingEvent[] = [];
    for (const e of bundle.entry ?? []) {
      const r = e?.resource;
      if (!r) continue;
      if (r.resourceType === "Location") {
        const v = fromVenueLocation(r);
        if (v) venues.set(v.id, v);
      } else if (r.resourceType === "Basic") {
        const m = fromMeetingBasic(r);
        if (m) meetings.push(compactMeetingEvent(m));
      }
    }
    const entries = meetings.map((meeting) => ({
      meeting,
      venue: meeting.venueLocationId ? venues.get(meeting.venueLocationId) : undefined,
    }));
    let counts: Record<string, { sessions: number; slides: number; videos: number }> = {};
    if (countsRes?.ok) {
      const parsed = (await countsRes.json().catch(() => undefined)) as { counts?: typeof counts } | undefined;
      if (parsed?.counts) counts = parsed.counts;
    }
    return { entries, counts };
  }

  async function buildAnon(): Promise<{ file: File; payload: CompactMeetingsPayload }> {
    const payload = await loadPayload(new Headers({ accept: "application/fhir+json" }));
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
    return { file, payload };
  }

  async function getPublicData(): Promise<CompactMeetingsPayload | undefined> {
    try {
      if (!anonCache) {
        anonInflight ??= buildAnon().finally(() => {
          anonInflight = undefined;
        });
        anonCache = await anonInflight;
      }
      return anonCache.payload;
    } catch {
      return undefined;
    }
  }

  async function handle(req: Request): Promise<Response> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    if (isAnonymousRequest(req)) {
      try {
        if (!anonCache) {
          anonInflight ??= buildAnon().finally(() => {
            anonInflight = undefined;
          });
          anonCache = await anonInflight;
        }
        return serveFile(
          req,
          anonCache.file,
          new Headers({
            "cache-control": "public, max-age=60, stale-while-revalidate=300",
            vary: "Cookie, Authorization, X-Stoke-Acting-As",
            "x-content-type-options": "nosniff",
          }),
        );
      } catch (e: any) {
        return Response.json(
          { error: e?.message || "Meetings unavailable" },
          { status: e?.status || 503, headers: { "cache-control": "no-store" } },
        );
      }
    }
    try {
      const payload = await loadPayload(forwardAuthHeaders(req));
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
