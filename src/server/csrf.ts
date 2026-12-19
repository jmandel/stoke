// Shared CSRF, Content-Type, URL decoding, and trusted proxy IP helpers.

const JSON_CT = /^application\/(?:fhir\+)?json(?:\s*;|$)/i;
const PATCH_OR_JSON_CT = /^application\/(?:(?:fhir|json-patch)\+)?json(?:\s*;|$)/i;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function hasSessionCookie(req: Request): boolean {
  const cookie = req.headers.get("cookie");
  return !!cookie && /(?:^|;\s*)(?:__Host-)?stoke_session=/.test(cookie);
}

/**
 * Compute the exact set of allowed same-origin Origins for a request.
 * Includes the request URL's origin and any explicitly configured public/tailnet origins.
 */
export function allowedOriginsFor(req: Request, extraOrigins: Iterable<string> = []): Set<string> {
  const out = new Set<string>();
  try {
    out.add(new URL(req.url).origin);
  } catch { /* ignore malformed req.url */ }
  for (const raw of extraOrigins) {
    if (!raw) continue;
    try {
      out.add(new URL(raw).origin);
    } catch { /* ignore */ }
  }
  return out;
}

export interface CsrfOptions {
  /** Require Sec-Fetch-Site: same-origin + matching Origin even on GET (e.g. sensitive admin reads). */
  sensitiveRead?: boolean;
  /** Explicitly treat this request as cookie-authenticated even if checked downstream. */
  cookieAuth?: boolean;
}

/**
 * Enforce strict Origin + Sec-Fetch-Site: same-origin CSRF defenses.
 * Returns an error message when the request must be rejected (403), or undefined when allowed.
 *
 * Rules:
 * 1. If `Sec-Fetch-Site` is present, it MUST be `"same-origin"` (blocks `cross-site`,
 *    `same-site` sibling `*.exe.xyz` VMs, and `none`).
 * 2. If `Origin` is present, it MUST exactly match one of `allowedOrigins` (blocks `"null"`,
 *    cross-origin, and sibling `*.exe.xyz` origins).
 * 3. For cookie-authenticated (`stoke_session` without `Authorization`) mutating requests
 *    (POST/PUT/PATCH/DELETE), BOTH `Sec-Fetch-Site: same-origin` AND a matching `Origin`
 *    header are REQUIRED (missing headers are rejected).
 */
export function checkCsrf(
  req: Request,
  allowedOrigins: ReadonlySet<string>,
  opts: CsrfOptions = {},
): string | undefined {
  const method = req.method.toUpperCase();
  const isMutating = MUTATING_METHODS.has(method);
  if (!isMutating && !opts.sensitiveRead) return undefined;

  const hasAuth = req.headers.has("authorization");
  const cookieAuth = !hasAuth && (opts.cookieAuth || hasSessionCookie(req));
  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  const origin = req.headers.get("origin")?.trim();

  if (secFetchSite !== undefined) {
    if (secFetchSite !== "same-origin") {
      return `Cross-origin or same-site request refused (Sec-Fetch-Site: ${secFetchSite})`;
    }
  } else if (cookieAuth && isMutating) {
    return "Missing Sec-Fetch-Site: same-origin header on cookie-authenticated mutation";
  }

  if (origin !== undefined) {
    if (!allowedOrigins.has(origin)) {
      return `Request Origin (${origin}) does not match server origin`;
    }
  } else if (cookieAuth && isMutating) {
    return "Missing Origin header on cookie-authenticated mutation";
  }

  return undefined;
}

export interface ContentTypeOptions {
  allowPatch?: boolean;
  /** Allow empty bodies with no Content-Type header (e.g. POST /revoke, POST $publish). */
  allowEmpty?: boolean;
  /** Whether the request carries a non-empty body. */
  hasBody?: boolean;
}

/**
 * Enforce JSON / FHIR JSON Content-Type on mutating routes to block simple-request CSRF
 * (`text/plain`, `application/x-www-form-urlencoded`, `multipart/form-data`).
 * Returns an error message when the request must be rejected (415), or undefined when allowed.
 */
export function checkJsonContentType(req: Request, opts: ContentTypeOptions = {}): string | undefined {
  const ct = req.headers.get("content-type")?.trim();
  if (!ct) {
    if (opts.allowEmpty && !opts.hasBody) return undefined;
    return "Expected Content-Type: application/json or application/fhir+json";
  }
  const re = opts.allowPatch ? PATCH_OR_JSON_CT : JSON_CT;
  if (!re.test(ct)) {
    return opts.allowPatch
      ? "Expected Content-Type: application/fhir+json, application/json, or application/json-patch+json"
      : "Expected Content-Type: application/json or application/fhir+json";
  }
  return undefined;
}

/**
 * Safely decode a URI component (e.g. URL query string). Returns undefined on malformed `%` escapes
 * so handlers can return HTTP 400 instead of throwing an uncaught 500 URIError.
 */
export function safeDecodeURIComponent(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * Iterative O(N) check for JSON container nesting depth (`{` / `[` outside string literals).
 * Prevents deeply nested JSON payloads from exhausting call stacks in JSON.parse, structuredClone,
 * or recursive validators/patchers.
 */
export function jsonNestingExceeds(text: string, maxDepth = 96): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92 /* \ */) {
        i++;
      } else if (c === 34 /* " */) {
        inString = false;
      }
      continue;
    }
    if (c === 34 /* " */) {
      inString = true;
    } else if (c === 123 /* { */ || c === 91 /* [ */) {
      if (++depth > maxDepth) return true;
    } else if (c === 125 /* } */ || c === 93 /* ] */) {
      if (depth > 0) depth--;
    }
  }
  return false;
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  return !!addr && /^(127\.|::1$|::ffff:127\.)/.test(addr);
}

/**
 * Extract the client's IP address from the socket.
 * Security #11: Only trust `X-Forwarded-For` when `STOKE_TRUST_PROXY=1` is explicitly enabled
 * AND the direct socket peer is loopback.
 */
export function clientIp(
  req: Request,
  socketAddress: string | undefined,
  trustProxy = process.env.STOKE_TRUST_PROXY === "1",
): string | undefined {
  if (trustProxy && isLoopbackAddress(socketAddress)) {
    const fwd = req.headers.get("x-forwarded-for")?.split(",").pop()?.trim();
    if (fwd) return fwd;
  }
  return socketAddress;
}
