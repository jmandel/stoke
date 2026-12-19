// RLS-enforced batched Space Home bootstrap endpoint: GET /api/space/:key/home
// Replaces 6+ sequential client waterfalls on /s/:space (Group -> $outline -> Composition ->
// Communication comments, Basic form-collections, DocumentReference attachments, Task assigned issues,
// and optional draft) with a single batched server pass.
//
// Security & RLS invariants:
// - Every underlying read executes through `fhirProxy` with the caller's exact auth/acting-as headers.
// - Anonymous requests for non-restricted spaces use a bounded LRU cache with ETag +
//   Cache-Control: public, max-age=30, stale-while-revalidate=120 and Vary: Cookie, Authorization, X-Stoke-Acting-As.
// - Authenticated, acting-as, or restricted-space requests ALWAYS bypass the anonymous cache and
//   return Cache-Control: private, no-store with Vary: Cookie, Authorization, X-Stoke-Acting-As.
// - If the space Group is invisible to the caller under RLS, returns 404 without leaking existence.

import { brotliCompress, constants } from "node:zlib";
import { promisify } from "node:util";
import { serveFile, type File } from "../appBundle";
import { SYS_SPACE_KEY, groupToSpace } from "../model";
import { restrictedResult } from "../spaceAdmin";
import { draftIdOf } from "../wiki/model";

const brotli = promisify(brotliCompress);
const MAX_CACHE = 32;
const VARY_VALUE = "Cookie, Authorization, X-Stoke-Acting-As";

export interface SpaceHomePayload {
  spaceId: string;
  spaceKey: string;
  spaceName: string;
  homeUnit?: string;
  restricted?: boolean;
  outline: any[];
  homeId?: string;
  composition?: any;
  comments?: any[];
  collections?: any[];
  attachments?: any[];
  assignedIssuesBundle?: any;
  draft?: any;
}

export interface SpaceHomeDeps {
  publicOrigin: string;
  /** Execute a FHIR GET through the full router (with the caller's auth/acting-as headers). */
  fhirProxy: (req: Request, clientIp?: string) => Promise<Response>;
  /** Resolve the outer caller's IP so internal fhirProxy calls don't share an "unknown" bucket. */
  clientIp?: (req: Request) => string | undefined;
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

class UpstreamStatusError extends Error {
  constructor(readonly status: number, readonly retryAfter?: string | null) {
    super(`Upstream returned HTTP ${status}`);
  }
}

async function fhirJson(
  path: string,
  origin: string,
  headers: Headers,
  fhirProxy: (req: Request, clientIp?: string) => Promise<Response>,
  ip?: string,
): Promise<any | undefined> {
  const res = await fhirProxy(new Request(`${origin}/fhir/${path}`, { headers }), ip);
  if (res.status === 429 || res.status >= 500) {
    throw new UpstreamStatusError(res.status, res.headers.get("retry-after"));
  }
  if (!res.ok) return undefined;
  return res.json().catch(() => undefined);
}

function bundleEntries(bundle: any): any[] {
  if (!bundle || !Array.isArray(bundle.entry)) return [];
  const out: any[] = [];
  for (const e of bundle.entry) {
    if (e?.resource && e.search?.mode !== "outcome") out.push(e.resource);
  }
  return out;
}

export function createSpaceHomeService(deps: SpaceHomeDeps) {
  let gen = 0;
  const anonCache = new Map<string, { file: File; payload: SpaceHomePayload }>();
  const anonInflight = new Map<string, Promise<{ file: File; payload: SpaceHomePayload } | undefined>>();

  const invalidate = () => {
    gen += 1;
    anonCache.clear();
    anonInflight.clear();
  };

  async function loadPayload(
    spaceKey: string,
    headers: Headers,
    anonymous: boolean,
    ip?: string,
  ): Promise<SpaceHomePayload | undefined> {
    const idParam = encodeURIComponent(`${SYS_SPACE_KEY}|${spaceKey}`);
    const groupBundle = await fhirJson(
      `Group?identifier=${idParam}&_count=5`,
      deps.publicOrigin,
      headers,
      deps.fhirProxy,
      ip,
    );
    const groupEntry = Array.isArray(groupBundle?.entry)
      ? groupBundle.entry.find((e: any) => e?.resource?.resourceType === "Group" && e.search?.mode !== "outcome")
      : undefined;
    const group = groupEntry?.resource;
    if (!group) return undefined;
    const space = groupToSpace(group);
    space.restricted = Boolean(
      groupEntry.search?.extension?.some((e: any) => e.url === restrictedResult && e.valueBoolean === true),
    );

    const parsedOutline = await fhirJson(
      `Group/${encodeURIComponent(space.id)}/$outline`,
      deps.publicOrigin,
      headers,
      deps.fhirProxy,
      ip,
    );
    const outline: any[] = Array.isArray(parsedOutline)
      ? parsedOutline
      : Array.isArray(parsedOutline?.pages)
        ? parsedOutline.pages
        : [];
    const homeRow = outline.find((r: any) => r?.home && r?.id);
    const homeId: string | undefined = homeRow?.id ? String(homeRow.id) : undefined;

    if (!homeId) {
      return {
        spaceId: space.id,
        spaceKey: space.key,
        spaceName: space.name,
        homeUnit: space.homeUnit,
        restricted: space.restricted,
        outline,
      };
    }

    const ref = `Composition/${homeId}`;
    const validHomeUnit = space.homeUnit && /^[a-zA-Z0-9.-]{1,64}$/.test(space.homeUnit) ? space.homeUnit : undefined;

    const [composition, commBundle, collBundle, attBundle, issuesBundle, draftBundle] = await Promise.all([
      fhirJson(ref, deps.publicOrigin, headers, deps.fhirProxy, ip),
      fhirJson(
        `Communication?part-of=${encodeURIComponent(ref)}&_sort=-sent&_count=100`,
        deps.publicOrigin,
        headers,
        deps.fhirProxy,
        ip,
      ),
      fhirJson(
        `Basic?code=form-collection&collection-home=${encodeURIComponent(ref)}&_elements=identifier&_count=100`,
        deps.publicOrigin,
        headers,
        deps.fhirProxy,
        ip,
      ),
      fhirJson(
        `DocumentReference?related=${encodeURIComponent(ref)}&status=current&_count=100`,
        deps.publicOrigin,
        headers,
        deps.fhirProxy,
        ip,
      ),
      validHomeUnit
        ? fhirJson(
            `Task?responsible-unit=Organization/${encodeURIComponent(validHomeUnit)}&_sort=-modified&_count=5`,
            deps.publicOrigin,
            headers,
            deps.fhirProxy,
            ip,
          )
        : Promise.resolve(undefined),
      !anonymous && !space.restricted
        ? fhirJson(
            `Composition?_id=${encodeURIComponent(draftIdOf(homeId))}`,
            deps.publicOrigin,
            headers,
            deps.fhirProxy,
            ip,
          )
        : Promise.resolve(undefined),
    ]);

    return {
      spaceId: space.id,
      spaceKey: space.key,
      spaceName: space.name,
      homeUnit: space.homeUnit,
      restricted: space.restricted,
      outline,
      homeId,
      composition: composition?.resourceType === "Composition" ? composition : undefined,
      comments: commBundle ? bundleEntries(commBundle) : [],
      collections: collBundle ? bundleEntries(collBundle) : [],
      attachments: attBundle ? bundleEntries(attBundle) : [],
      assignedIssuesBundle: issuesBundle?.resourceType === "Bundle" ? issuesBundle : undefined,
      draft: draftBundle ? bundleEntries(draftBundle)[0] : undefined,
    };
  }

  async function buildAnon(spaceKey: string, ip?: string): Promise<{ file: File; payload: SpaceHomePayload } | undefined> {
    const payload = await loadPayload(spaceKey, new Headers({ accept: "application/fhir+json" }), true, ip);
    if (!payload) return undefined;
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
      await brotli(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }),
    );
    return { file, payload };
  }

  async function getAnonSlot(spaceKey: string, ip?: string): Promise<{ file: File; payload: SpaceHomePayload } | undefined> {
    const hit = anonCache.get(spaceKey);
    if (hit) {
      // Refresh LRU order.
      anonCache.delete(spaceKey);
      anonCache.set(spaceKey, hit);
      return hit;
    }
    let inflight = anonInflight.get(spaceKey);
    if (!inflight) {
      const myGen = gen;
      inflight = buildAnon(spaceKey, ip)
        .then((slot) => {
          if (myGen === gen && slot && !slot.payload.restricted) {
            if (anonCache.size >= MAX_CACHE) {
              const oldest = anonCache.keys().next().value;
              if (oldest !== undefined) anonCache.delete(oldest);
            }
            anonCache.set(spaceKey, slot);
          }
          return slot;
        })
        .finally(() => {
          if (anonInflight.get(spaceKey) === inflight) anonInflight.delete(spaceKey);
        });
      anonInflight.set(spaceKey, inflight);
    }
    return inflight;
  }

  async function getPublicData(spaceKey: string): Promise<SpaceHomePayload | undefined> {
    const slot = await getAnonSlot(spaceKey, "127.0.0.1");
    return slot?.payload;
  }

  async function handle(req: Request): Promise<Response> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    const url = new URL(req.url);
    const match = url.pathname.match(/^\/api\/space\/([^/]+)\/home\/?$/);
    if (!match) return new Response("Not Found", { status: 404 });
    let spaceKey: string;
    try {
      spaceKey = decodeURIComponent(match[1]);
    } catch {
      return new Response("Bad Request", { status: 400 });
    }
    if (!spaceKey || spaceKey.length > 128) {
      return new Response("Bad Request", { status: 400 });
    }

    const ip = deps.clientIp?.(req);
    const anon = isAnonymousRequest(req);
    try {
      if (anon) {
        const slot = await getAnonSlot(spaceKey, ip);
        if (!slot) {
          return new Response("Not Found", {
            status: 404,
            headers: { "cache-control": "private, no-store", vary: VARY_VALUE },
          });
        }
        const headers = new Headers();
        headers.set("vary", VARY_VALUE);
        headers.set(
          "cache-control",
          slot.payload.restricted ? "private, no-store" : "public, max-age=30, stale-while-revalidate=120",
        );
        return serveFile(req, slot.file, headers);
      }

      const payload = await loadPayload(spaceKey, forwardAuthHeaders(req), false, ip);
      if (!payload) {
        return new Response("Not Found", {
          status: 404,
          headers: { "cache-control": "private, no-store", vary: VARY_VALUE },
        });
      }
      const body = req.method === "HEAD" ? null : JSON.stringify(payload);
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "private, no-store",
          vary: VARY_VALUE,
        },
      });
    } catch (e) {
      if (e instanceof UpstreamStatusError) {
        const headers = new Headers({ "cache-control": "private, no-store", vary: VARY_VALUE });
        if (e.retryAfter) headers.set("retry-after", e.retryAfter);
        return new Response(e.status === 429 ? "Too Many Requests" : "Service Unavailable", {
          status: e.status === 429 ? 429 : 503,
          headers,
        });
      }
      throw e;
    }
  }

  return { handle, getPublicData, invalidate };
}
