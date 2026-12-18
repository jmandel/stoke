// Images on the proxy (docs/security-model.md, "Images"): the write rule for Binary, the
// upload rate limit, and serving an image's bytes. server.ts wires these in.
//  - POST Binary only, one at a time (never in a transaction, never conditional): contentType one
//    of IMAGE_TYPES (checked against its bytes) or application/octet-stream for downloads. At most
//    MAX_IMAGE_BYTES decoded; securityContext = an existing resource the image belongs to.
//    The stored Binary is rebuilt from those three fields; nothing else from the body is kept.
//  - Binaries are immutable: no PUT, no PATCH. The uploader may delete one within a day of the
//    upload (undo); after that only the sweeper (src/binary/sweep.ts) deletes them.
//  - GET Binary/<id> (or its _history/<v>) asking for anything but FHIR is answered with the raw
//    bytes, under headers that keep a browser from treating them as an active document.
import { IMAGE_CONTEXT_TYPES, MAX_IMAGE_BODY, MAX_IMAGE_BYTES, base64Size, isBase64, isImageType, sniffImage } from "./model";
import { isDraft, isPageResource } from "../wiki/model";
import { operationSystem, participantSystem } from "../provenance";
import { isTokenBasic } from "../agent/model";

type Deny = (status: number, message: string, code?: string) => Error;
interface Deps {
  upstream: string;
  deny: Deny;
  /** A read from the FHIR server (undefined when not found). */
  read: (path: string) => Promise<any>;
  /** Optional in-process FHIR fetcher (avoids loopback HTTP on native PG). */
  fhirFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  /** Optional expunge hook (no-op on native PG). */
  expunge?: (path: string, params: any) => Promise<Response>;
}
/** The proxy's view of one write (server.ts `Write`). */
interface BinaryWrite { method: "POST" | "PUT" | "DELETE"; type: string; id?: string; resource?: any; current?: any; ifNoneExist?: string; patch?: unknown }

/** The uploader may delete an image this long after uploading it. */
export const UNDO_MS = 24 * 3600_000;
export function binaryProxy(d: Deps) {
  // Only proxy-authored creation evidence for this exact revision can
  // authorize linking or undo. A partial search cannot establish uniqueness.
  async function isUploader(id: string, who: string, version: string | undefined) {
    if (!who || !version || !/^[A-Za-z0-9.-]{1,64}$/.test(version)) return false;
    const target = `Binary/${id}/_history/${version}`;
    let found = false;
    let path = `Provenance?target=Binary/${id}&_count=100`;
    const seen = new Set<string>();
    while (!seen.has(path)) {
      seen.add(path);
      const page = await d.read(path);
      if (page?.resourceType !== "Bundle" || page.type !== "searchset") return false;
      for (const entry of page.entry ?? []) {
        if (entry.search?.mode === "include") continue;
        const proof = entry.resource;
        if (proof?.resourceType !== "Provenance") return false;
        if (!proof.target?.some((t: any) => t.reference === target)) continue;
        const actions = proof.activity?.coding?.filter((c: any) =>
          c.system === operationSystem
        ) ?? [];
        if (!actions.some((c: any) => c.code === "CREATE")) continue;
        const authors = proof.agent?.filter((a: any) => a.type?.coding?.some((c: any) =>
          c.system === participantSystem && c.code === "author"
        ));
        if (found || actions.length !== 1 || authors?.length !== 1 ||
          authors[0].who?.reference !== "Practitioner/" + who) return false;
        found = true;
      }
      const next = page.link?.filter((l: any) => l.relation === "next") ?? [];
      if (!next.length) return found;
      if (next.length !== 1 || !next[0].url || !d.upstream) return false;
      const base = new URL(d.upstream + "/");
      const url = new URL(next[0].url, new URL(path, base));
      if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return false;
      path = url.pathname.slice(base.pathname.length) + url.search;
    }
    return false;
  }

  /** The write rule for Binary (see the top of this file). Rewrites w.resource to what is stored. */
  async function rule(w: BinaryWrite, who: string | undefined) {
    const name = `Binary${w.id ? `/${w.id}` : ""}`;
    if (w.method === "PUT") throw d.deny(403, `Files are immutable: upload a new one (POST Binary) instead of changing ${name}${w.patch ? " (PATCH)" : ""}`);
    if (w.method === "DELETE") {
      const cur = w.current;
      if (!cur) return; // nothing there: HAPI answers as for any delete
      if (!who || !(await isUploader(w.id!, who, cur.meta?.versionId)))
        throw d.deny(403, `Only the verified uploader can delete ${name}.`);
      const age = Date.now() - Date.parse(cur.meta?.lastUpdated ?? 0);
      if (!(age >= 0 && age < UNDO_MS)) throw d.deny(403, `${name} was uploaded more than a day ago; it can't be deleted now (unused files are removed automatically)`);
      return;
    }
    if (w.ifNoneExist) throw d.deny(403, "Conditional create (If-None-Exist) is not allowed for Binary");
    const r = w.resource;
    const type = String(r.contentType ?? "");
    const download = type === "application/octet-stream";
    if (!download && !isImageType(type)) throw d.deny(415, `Binary.contentType must be one of image/png, image/jpeg, image/gif, image/webp, application/octet-stream (got ${type || "none"})`, "not-supported");
    const data = typeof r.data === "string" ? r.data : "";
    if (!data || !isBase64(data)) throw d.deny(400, "Binary.data must contain a base64-encoded file", "invalid");
    const size = base64Size(data);
    if (size > MAX_IMAGE_BYTES) throw d.deny(413, `Files are limited to ${MAX_IMAGE_BYTES} bytes (this one is ${size})`, "too-costly");
    const sniffed = sniffImage(Buffer.from(data.slice(0, 32), "base64"));
    if (!download && sniffed !== type) throw d.deny(415, `Binary.data is ${sniffed ? `a ${sniffed}` : "not an image of an accepted type"}, not ${type}`, "not-supported");
    const ref = String(r.securityContext?.reference ?? "");
    const m = /^([A-Za-z]+)\/([A-Za-z0-9.-]{1,64})$/.exec(ref);
    if (!m || !(IMAGE_CONTEXT_TYPES as readonly string[]).includes(m[1])) {
      throw d.deny(422, `Binary.securityContext must name what the image belongs to: ${IMAGE_CONTEXT_TYPES.map((t) => `${t}/<id>`).join(", ")} (got ${ref || "none"})`, "invalid");
    }
    if (download && !["Task", "Composition"].includes(m[1])) {
      throw d.deny(422, "A downloadable file belongs to a Task or Composition.", "invalid");
    }
    const target = await d.read(ref);
    if (!target) throw d.deny(422, `Binary.securityContext: ${ref} does not exist`, "invalid");
    if (m[1] === "Composition" && (!isPageResource(target) || isDraft(target))) throw d.deny(422, `Binary.securityContext: an image on a wiki page belongs to the page (Composition/<page id>), not ${isDraft(target) ? "its draft" : ref}`, "invalid");
    if (m[1] === "Basic" && isTokenBasic(target)) throw d.deny(422, "Binary.securityContext: not an agent-token record", "invalid");
    w.resource = { resourceType: "Binary", contentType: type, securityContext: { reference: ref }, data };
  }

  /**
   * GET or HEAD Binary/<id>[/_history/<v>] asking for anything but FHIR (an <img>, a browser tab):
   * the raw bytes with the stored image type. Undefined for anything else (FHIR JSON or XML
   * asked for, a search), which the proxy answers as usual.
   */
  async function serve(req: Request, path: string): Promise<Response | undefined> {
    const m = /^Binary\/([A-Za-z0-9.-]{1,64})(\/_history\/([A-Za-z0-9.-]{1,64}))?(\?.*)?$/.exec(path);
    if (!m || (req.method !== "GET" && req.method !== "HEAD")) return;
    const accept = req.headers.get("accept") ?? "";
    if (/(^|[?&])_format=/.test(m[4] ?? "") || /application\/(fhir\+)?json|application\/fhir\+xml/.test(accept)) return;
    const relPath = `Binary/${m[1]}${m[2] ?? ""}`;
    const r = d.fhirFetch
      ? await d.fhirFetch(relPath, { headers: { accept: "application/fhir+json" } })
      : await fetch(`${d.upstream}/${relPath}`, { headers: { accept: "application/fhir+json" } });
    if (!r.ok) return new Response(r.status === 404 || r.status === 410 ? "Not found" : "Could not read the image", { status: r.status === 410 ? 404 : r.status, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "access-control-allow-origin": "*" } });
    const ifNoneMatch = req.headers.get("if-none-match");
    const upstreamEtag = r.headers.get("etag");
    if (ifNoneMatch && upstreamEtag && ifNoneMatch === upstreamEtag) {
      await r.body?.cancel();
      const headers = new Headers({
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; img-src 'self' data:; sandbox",
        "cache-control": "public, max-age=31536000, immutable",
        "access-control-allow-origin": "*",
        etag: upstreamEtag,
      });
      const lm = r.headers.get("last-modified");
      if (lm) headers.set("last-modified", lm);
      return new Response(null, { status: 304, headers });
    }
    const b = await r.json();
    const etag = `W/"${b.meta?.versionId ?? "1"}"`;
    const data = typeof b.data === "string" ? b.data : "";
    // Check If-None-Match BEFORE decoding the full base64 payload.
    const headBytes = Buffer.from(data.slice(0, 32), "base64");
    const image = isImageType(b.contentType) && sniffImage(headBytes) === b.contentType;
    const headers = new Headers({
      "content-type": image ? b.contentType : "application/octet-stream",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; img-src 'self' data:; sandbox",
      "content-disposition": image ? "inline" : "attachment",
      "cache-control": "public, max-age=31536000, immutable",
      "access-control-allow-origin": "*",
      etag,
    });
    if (b.meta?.lastUpdated) headers.set("last-modified", new Date(b.meta.lastUpdated).toUTCString());
    if (ifNoneMatch === etag) {
      headers.set("content-length", String(base64Size(data)));
      return new Response(null, { status: 304, headers });
    }
    if (req.method === "HEAD") {
      headers.set("content-length", String(base64Size(data)));
      return new Response(null, { status: 200, headers });
    }
    const bytes = Buffer.from(data, "base64");
    headers.set("content-length", String(bytes.length));
    return new Response(bytes, { status: 200, headers });
  }

  /** After a delete: expunge the image's versions, so its bytes leave the database (best effort). */
  function expunge(id: string) {
    const params = { resourceType: "Parameters", parameter: [{ name: "expungeDeletedResources", valueBoolean: true }, { name: "expungePreviousVersions", valueBoolean: true }] };
    if (d.expunge) {
      d.expunge(`Binary/${id}/$expunge`, params).catch(() => {});
      return;
    }
    if (d.fhirFetch) return; // native PG handles binary storage directly
    fetch(`${d.upstream}/Binary/${id}/$expunge`, {
      method: "POST", headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" },
      body: JSON.stringify(params),
    }).catch(() => {});
  }

  return { rule, serve, expunge, isUploader };
}

/** Token buckets by key: `capacity` units each, refilled at one unit per `refillMs`. */
export function tokenBuckets(capacity: number, refillMs: number) {
  const m = new Map<string, { n: number; at: number }>();
  const level = (key: string, now: number) => {
    const b = m.get(key) ?? { n: capacity, at: now };
    b.n = Math.min(capacity, b.n + Math.max(0, now - b.at) / refillMs);
    b.at = now;
    m.set(key, b);
    // A bucket untouched for capacity * refillMs is full again, the same as no bucket.
    if (m.size > 10_000) for (const [k, v] of m) if (k !== key && now - v.at > capacity * refillMs) m.delete(k);
    return b;
  };
  return {
    /** Whole seconds until `cost` units are free for `key`; 0 when they are free now. */
    wait(key: string, cost = 1, now = Date.now()): number {
      const b = level(key, now), need = Math.min(cost, capacity);
      return b.n >= need ? 0 : Math.max(1, Math.ceil(((need - b.n) * refillMs) / 1000));
    },
    take(key: string, cost = 1, now = Date.now()) { level(key, now).n -= Math.min(cost, capacity); },
    give(key: string, n: number, now = Date.now()) { const b = level(key, now); b.n = Math.min(capacity, b.n + n); },
  };
}

/** Upload limits (docs/security-model.md, "Images", Rate). Per account or token; per client address; site-wide. */
export interface UploadLimitConfig {
  /** Per token (else account): a burst, then one every `everyS` seconds. */
  account: { burst: number; everyS: number };
  /** Per client address (clientIp in server.ts). */
  ip: { burst: number; everyS: number };
  /** Everyone together: uploads per minute, and megabytes of request body per hour. */
  site: { perMinute: number; mbPerHour: number };
}
export const UPLOAD_LIMIT_DEFAULTS: UploadLimitConfig = { account: { burst: 30, everyS: 6 }, ip: { burst: 30, everyS: 6 }, site: { perMinute: 60, mbPerHour: 300 } };

/** The limits from STOKE_UPLOAD_IP_BURST, STOKE_UPLOAD_IP_EVERY_S, STOKE_UPLOAD_SITE_PER_MINUTE and STOKE_UPLOAD_SITE_MB_PER_HOUR (positive numbers; anything else keeps the default). */
export function uploadLimitsFromEnv(env: Record<string, string | undefined>): UploadLimitConfig {
  const n = (name: string, dflt: number) => { const v = Number(env[name]); return env[name] && v > 0 && Number.isFinite(v) ? v : dflt; };
  const d = UPLOAD_LIMIT_DEFAULTS;
  return {
    account: d.account,
    ip: { burst: n("STOKE_UPLOAD_IP_BURST", d.ip.burst), everyS: n("STOKE_UPLOAD_IP_EVERY_S", d.ip.everyS) },
    site: { perMinute: n("STOKE_UPLOAD_SITE_PER_MINUTE", d.site.perMinute), mbPerHour: n("STOKE_UPLOAD_SITE_MB_PER_HOUR", d.site.mbPerHour) },
  };
}

export type UploadAdmission = { refused: { retryAfter: number; message: string } } | { settle(received: number): void };

/**
 * Image upload limits, checked before the body is read. An upload needs room in all four buckets
 * (its account or token, its client address, site-wide uploads, site-wide bytes) and takes from
 * them only when all have room. The bytes bucket is charged the declared Content-Length (or the
 * largest upload body, when none is declared) up front; `settle` corrects it to the bytes read.
 * A site-wide refusal is logged (at most once a minute) so abuse shows up in the logs.
 */
export function uploadLimits(c: UploadLimitConfig = UPLOAD_LIMIT_DEFAULTS, log: (msg: string) => void = (m) => console.warn(m)) {
  const account = tokenBuckets(c.account.burst, c.account.everyS * 1000);
  const ip = tokenBuckets(c.ip.burst, c.ip.everyS * 1000);
  const count = tokenBuckets(c.site.perMinute, 60_000 / c.site.perMinute);
  const bytesPerHour = c.site.mbPerHour * 1_000_000;
  const bytes = tokenBuckets(bytesPerHour, 3_600_000 / bytesPerHour);
  let lastLog = -Infinity, unlogged = 0;
  function siteLog(what: string, who: string, addr: string, now: number) {
    if (now - lastLog < 60_000) { unlogged++; return; }
    log(`image uploads: site-wide limit reached (${what}); refused an upload by ${who} from ${addr}${unlogged ? ` and ${unlogged} more since the last report` : ""}`);
    lastLog = now; unlogged = 0;
  }
  return {
    admit(who: string, addr: string | undefined, declared: number, now = Date.now()): UploadAdmission {
      const a = addr ?? "unknown address";
      const reserve = Math.min(declared > 0 ? declared : MAX_IMAGE_BODY, MAX_IMAGE_BODY);
      let w = account.wait(who, 1, now);
      if (w) return { refused: { retryAfter: w, message: `Too many image uploads by this account (or token): at most ${c.account.burst} at once, then one every ${c.account.everyS} s; try again in ${w} s` } };
      w = ip.wait(a, 1, now);
      if (w) return { refused: { retryAfter: w, message: `Too many image uploads from your network address: at most ${c.ip.burst} at once, then one every ${c.ip.everyS} s; try again in ${w} s` } };
      w = count.wait("site", 1, now);
      if (w) { siteLog(`${c.site.perMinute} uploads a minute`, who, a, now); return { refused: { retryAfter: w, message: `The site is receiving too many image uploads (at most ${c.site.perMinute} a minute from everyone together); try again in ${w} s` } }; }
      w = bytes.wait("site", reserve, now);
      if (w) { siteLog(`${c.site.mbPerHour} MB an hour`, who, a, now); return { refused: { retryAfter: w, message: `The site has received as much image data as it takes in an hour (${c.site.mbPerHour} MB from everyone together); try again in ${w} s` } }; }
      account.take(who, 1, now); ip.take(a, 1, now); count.take("site", 1, now); bytes.take("site", reserve, now);
      return { settle(received: number) { if (received < reserve) bytes.give("site", reserve - received); else if (received > reserve) bytes.take("site", received - reserve); } };
    },
  };
}

/**
 * Request bodies held in memory at once, across all requests. A request takes its share as it
 * reads (Content-Length up front when given) and gives it back when it has been answered, so a
 * flood of large bodies (many concurrent 7 MB uploads) is refused with 503 instead of the server
 * buffering them all.
 */
export function bodyBudget(limit: number) {
  let used = 0;
  return {
    lease() {
      let held = 0;
      return {
        take(n: number): boolean { if (used + n > limit) return false; used += n; held += n; return true; },
        release() { used -= held; held = 0; },
      };
    },
    used: () => used,
  };
}
export type BodyLease = ReturnType<ReturnType<typeof bodyBudget>["lease"]>;

/**
 * Read a request body: "too-large" once it passes `max` bytes, "busy" when the shared budget
 * (`lease`) has no room for it. Checked on Content-Length first, then while reading, so an
 * oversize body is never held in memory whole.
 */
export async function readLimited(req: Request, max: number, lease?: BodyLease): Promise<{ text: string } | { refused: "too-large" | "busy" }> {
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > max) return { refused: "too-large" };
  if (!req.body) return { text: "" };
  if (lease && declared > 0 && !lease.take(declared)) return { refused: "busy" };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { await reader.cancel().catch(() => {}); return { refused: "too-large" }; }
    if (lease && n > declared && !lease.take(Math.min(value.length, n - declared))) { await reader.cancel().catch(() => {}); return { refused: "busy" }; }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString("utf8") };
}
