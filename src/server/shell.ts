// Lightweight cached shell-bootstrap endpoint: GET /api/shell
// Replaces the 390 KB global boot tax (full Group + full tracker/workflow/field-set + full Practitioner/$directory)
// with a ~3 KB gzipped payload containing only minimal Space metadata, minimal Tracker stubs, and the current user.
//
// Security & RLS invariants:
// - Anonymous requests (no stoke_session cookie, no Authorization, no X-Stoke-Acting-As) use a strictly public
//   in-memory cache with ETag + Cache-Control: public, max-age=60, stale-while-revalidate=300 and Vary headers.
// - Authenticated or acting-as requests ALWAYS bypass the anonymous cache, run under the caller's exact RLS scope,
//   and return Cache-Control: private, no-cache.

import { brotliCompress, constants } from "node:zlib";
import { promisify } from "node:util";
import { serveFile, type File } from "../appBundle";
import { asInternal } from "./ingress";
import {
  CS_KIND,
  SYS_SPACE_KEY,
  basicToTracker,
  groupToSpace,
  joinTracker,
  type Space,
  type Tracker,
  type User,
} from "../model";
import type { ViewerAuthority } from "../community/authority";
import { adminGroup, administrators, grantSystem, type TrackerGrant } from "../workflow/access";
import { rosterId, rosterSystem, termsOf } from "../wiki/membership";
import { restrictedResult } from "../spaceAdmin";

const brotli = promisify(brotliCompress);

const GROUPS_QUERY =
  "Group?identifier=" +
  encodeURIComponent([SYS_SPACE_KEY, rosterSystem, grantSystem].map((s) => s + "|").join(",")) +
  "&_count=200";
const TRACKER_STUBS_QUERY =
  "Basic?code=" + encodeURIComponent(`${CS_KIND}|tracker`) + "&_count=200";

export interface ShellBootstrap {
  spaces: Space[];
  trackers: Tracker[];
  me?: User;
}

export interface ShellServiceDeps {
  publicOrigin: string;
  /** Execute a FHIR GET through the full router (with the caller's auth/acting-as headers). */
  fhirProxy: (req: Request) => Promise<Response>;
  /** Cached directory JSON string (all practitioners, public fields only). */
  directoryJson: () => Promise<string>;
  /** Optional O(1) practitioner lookup sharing the directory cache (avoids per-request JSON.parse). */
  directoryUser?: (id: string) => Promise<User | undefined>;
  /** Optional protected Community decision/edit/reassignment grants for the signed-in viewer. */
  viewerAuthority?: (practitionerId: string) => Promise<ViewerAuthority>;
  /** Legacy fallback for tests passing only unit decision grants. */
  decisionUnits?: (
    practitionerId: string,
  ) => Promise<Map<string, Record<string, { actions: string[]; assigneeInput: boolean; canEdit?: boolean; canReassign?: boolean; canClearUnit?: boolean }>>>;
  /** Capability headers (same set advertised on Practitioner/$directory). */
  features: Record<string, string>;
  /** Resolve signed-in / acting-as identity for the request. */
  principal: (req: Request) => Promise<{ practitioner?: string; method?: string }>;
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

async function fetchAllEntries(
  startPath: string,
  origin: string,
  headers: Headers,
  fhirProxy: (req: Request) => Promise<Response>,
  onEntry?: (entry: any) => void,
): Promise<any[]> {
  const out: any[] = [];
  const seen = new Set<string>();
  let path = startPath;
  while (path) {
    if (seen.has(path)) break;
    seen.add(path);
    const res = await fhirProxy(new Request(`${origin}/fhir/${path}`, { headers }));
    if (!res.ok) {
      const err: any = new Error(`Shell query failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const bundle = (await res.json()) as { entry?: any[]; link?: { relation?: string; url?: string }[] };
    for (const e of bundle.entry ?? []) {
      if (e.resource && e.search?.mode !== "outcome") {
        onEntry?.(e);
        out.push(e.resource);
      }
    }
    const next = bundle.link?.find((l) => l.relation === "next")?.url;
    if (!next) break;
    const link = new URL(next, origin + "/fhir/");
    path = link.pathname.split("/fhir/").pop()! + link.search;
  }
  return out;
}

function compactSpace(space: Space): Space {
  // Drop bulky raw FHIR JSON and full member list; keep everything the shell & Space views need.
  return {
    id: space.id,
    versionId: space.versionId,
    key: space.key,
    name: space.name,
    homeUnit: space.homeUnit,
    description: space.description,
    lead: space.lead,
    color: space.color,
    source: space.source,
    trackers: space.trackers,
    members: [],
    shortcuts: space.shortcuts,
    restricted: space.restricted,
    authority: space.authority,
  };
}

export function createShellService(deps: ShellServiceDeps) {
  let gen = 0;
  let anonCache: { file: File; payload: ShellBootstrap } | undefined;
  let anonInflight: Promise<{ file: File; payload: ShellBootstrap }> | undefined;

  const invalidate = () => {
    gen += 1;
    anonCache = undefined;
    anonInflight = undefined;
  };

  async function buildPayload(req: Request, meId?: string): Promise<ShellBootstrap> {
    const headers = forwardAuthHeaders(req);
    const restricted = new Set<string>();
    const [groups, trackerBasics, meResolved, authSnapshot] = await Promise.all([
      fetchAllEntries(GROUPS_QUERY, deps.publicOrigin, headers, deps.fhirProxy, (entry) => {
        if (entry.search?.extension?.some((e: any) => e.url === restrictedResult && e.valueBoolean === true)) {
          restricted.add(entry.resource.id);
        }
      }),
      fetchAllEntries(TRACKER_STUBS_QUERY, deps.publicOrigin, headers, deps.fhirProxy),
      meId
        ? deps.directoryUser
          ? deps.directoryUser(meId).catch(() => undefined)
          : deps.directoryJson().then((j) => (JSON.parse(j) as User[]).find((u) => u.id === meId)).catch(() => undefined)
        : Promise.resolve(undefined),
      meId && deps.viewerAuthority
        ? deps.viewerAuthority(meId).catch(() => undefined)
        : meId && deps.decisionUnits
          ? deps.decisionUnits(meId)
              .then((byUnit) => ({ byUnit, byTracker: new Map() } as ViewerAuthority))
              .catch(() => undefined)
          : Promise.resolve(undefined),
    ]);
    const verifiedUnits = authSnapshot?.byUnit;
    const trackerAuth = authSnapshot?.byTracker;

    // Minimal tracker stubs (id, key, name, workflow/fieldSet refs) — full workflows/fields load lazily via ensureTrackers().
    const trackers = trackerBasics
      .filter((b: any) => (b?.code?.coding || []).find((c: any) => c?.system === CS_KIND)?.code === "tracker")
      .map(basicToTracker)
      .map((t) => {
        const joined = joinTracker(t, undefined, undefined);
        const grant = trackerAuth?.get("Basic/" + t.id);
        if (grant) joined.authority = grant;
        return joined;
      });
    const trackerKeyByRef = new Map(trackers.map((t) => ["Basic/" + t.id, t.key]));

    const byId = new Map(groups.map((g: any) => [g.id, g]));
    const admins = administrators(byId.get(adminGroup));
    const spaces = groups
      .filter((g: any) => g.identifier?.some((x: any) => x.system === SYS_SPACE_KEY))
      .map(groupToSpace)
      .map((space) => {
        space.restricted = restricted.has(space.id);
        const roster = byId.get(rosterId(space.id));
        const unitGrant = verifiedUnits && space.homeUnit ? verifiedUnits.get("Organization/" + space.homeUnit) : undefined;
        let verifiedByTracker: Record<string, TrackerGrant> | undefined;
        if (verifiedUnits && space.homeUnit) {
          verifiedByTracker = {};
          for (const [trackerRef, grant] of Object.entries(unitGrant ?? {})) {
            const key = trackerKeyByRef.get(trackerRef);
            if (!key) continue;
            verifiedByTracker[key] = {
              actions: grant.actions,
              ...(grant.assigneeInput ? { assigneeInput: true } : {}),
              ...(grant.canEdit ? { canEdit: true } : {}),
              ...(grant.canReassign ? { canReassign: true } : {}),
              ...(grant.canClearUnit ? { canClearUnit: true } : {}),
            };
          }
        }
        space.authority = {
          terms: roster ? termsOf(roster) : [],
          administrators: admins,
          ...(verifiedByTracker !== undefined ? { verifiedByTracker } : {}),
        };
        return compactSpace(space);
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    const me = meResolved;

    return { spaces, trackers, ...(me ? { me } : {}) };
  }

  async function buildAnonFile(): Promise<{ file: File; payload: ShellBootstrap }> {
    const syntheticReq = new Request(`${deps.publicOrigin}/api/shell`, { headers: { accept: "application/json" } });
    const payload = await asInternal(() => buildPayload(syntheticReq, undefined));
    const raw = new TextEncoder().encode(JSON.stringify(payload)) as Uint8Array<ArrayBuffer>;
    const hash = new Bun.CryptoHasher("sha256")
      .update(JSON.stringify(deps.features))
      .update(raw)
      .digest("hex")
      .slice(0, 24);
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

  async function ensureAnonCache(): Promise<{ file: File; payload: ShellBootstrap }> {
    if (anonCache) return anonCache;
    if (!anonInflight) {
      const myGen = gen;
      const inflight = buildAnonFile().finally(() => {
        if (anonInflight === inflight) anonInflight = undefined;
      });
      anonInflight = inflight;
      const built = await inflight;
      if (myGen === gen) anonCache = built;
      return built;
    }
    return anonInflight;
  }

  async function getPublicData(): Promise<{ spaces: Space[]; trackers: Tracker[]; features: Record<string, string> } | undefined> {
    try {
      const { payload } = await ensureAnonCache();
      return { spaces: payload.spaces, trackers: payload.trackers, features: deps.features };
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
        const { file } = await ensureAnonCache();
        return serveFile(
          req,
          file,
          new Headers({
            ...deps.features,
            "cache-control": "public, max-age=60, stale-while-revalidate=300",
            vary: "Cookie, Authorization, X-Stoke-Acting-As",
            "x-content-type-options": "nosniff",
          }),
        );
      } catch (e: any) {
        return Response.json(
          { error: e?.message || "Shell bootstrap unavailable" },
          { status: e?.status || 503, headers: { "cache-control": "no-store" } },
        );
      }
    }

    // Authenticated or acting-as request: strictly per-caller RLS, never shared cache.
    try {
      const p = await deps.principal(req);
      const payload = await buildPayload(req, p.practitioner);
      const raw = new TextEncoder().encode(JSON.stringify(payload)) as Uint8Array<ArrayBuffer>;
      const hash = new Bun.CryptoHasher("sha256").update(raw).digest("hex").slice(0, 24);
      const headers = new Headers({
        ...deps.features,
        "content-type": "application/json; charset=utf-8",
        "cache-control": p.method === "github" ? "private, no-store" : "private, no-cache",
        vary: "Cookie, Authorization, X-Stoke-Acting-As, Accept-Encoding",
        etag: `W/"${hash}"`,
        "x-content-type-options": "nosniff",
      });
      if (p.method === "github" && p.practitioner) {
        headers.set("x-stoke-signed-practitioner", p.practitioner);
      }
      if (p.method !== "github" && req.headers.get("if-none-match") === `W/"${hash}"`) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(raw, { headers });
    } catch (e: any) {
      const status = e?.status && Number.isInteger(e.status) ? e.status : 503;
      return Response.json(
        { error: e?.message || "Shell bootstrap unavailable" },
        { status, headers: { "cache-control": "private, no-store" } },
      );
    }
  }

  return { handle, invalidate, getPublicData };
}
