// Unified identity, session cookie, principal resolution, and TTL-cached practitioner lookup.
// Consolidates Security #1 (!githubEnabled && STOKE_DEMO === "1" guard everywhere) and R6.
import { createHmac, timingSafeEqual } from "node:crypto";
import { formatScope } from "../agent/model";
import type { Agent } from "../agent/server";

export interface Session {
  githubId?: number;
  login: string;
  practitioner: string;
  name: string;
  avatar?: string;
}

export type AuthMethod = "picked" | "github" | "token" | "import";

export interface Principal {
  practitioner?: string;
  method?: AuthMethod;
  tokenId?: string;
  scope?: string;
  agent?: Agent;
  /** The importer's historical time (X-Stoke-Time). */
  time?: string;
}

export class Denied extends Error {
  constructor(
    public status: number,
    message: string,
    public code = "forbidden",
    public path?: string,
  ) {
    super(message);
  }
}

/** `path` (a JSON Pointer or FHIRPath) names the element a refusal is about, e.g. the failed `test`. */
export const outcome = (code: string, text: string, path?: string) => ({
  resourceType: "OperationOutcome",
  issue: [{ severity: "error", code, diagnostics: text, ...(path ? { expression: [path] } : {}) }],
});

export const PRACTITIONER_ID_RE = /^[A-Za-z0-9.-]{1,64}$/;
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const IMPORT_PREFIX = "Bearer stoke-import.";

export const practitionerId = (login: string) =>
  "gh-" + login.toLowerCase().replace(/[^a-z0-9-]/g, "-");

export function checkPractitionerId(id: string) {
  if (!PRACTITIONER_ID_RE.test(id)) {
    throw new Denied(401, "X-Stoke-Acting-As must be a Practitioner id", "login");
  }
}

export interface AuthConfig {
  secret: string;
  githubEnabled: boolean;
  demoMode: boolean;
  importSecret?: string;
  fromBearer: (req: Request) => Promise<Agent | undefined>;
  lookupPractitioner: (id: string, historical: boolean) => Promise<boolean>;
  /** TTL for knownPractitioner cache (default: 60s). */
  practitionerCacheTtlMs?: number;
}

export function createAuth(cfg: AuthConfig) {
  const ttlMs = cfg.practitionerCacheTtlMs ?? 60_000;
  // Security #1: demo picker (`X-Stoke-Acting-As`) is ONLY allowed when GitHub OAuth is disabled
  // AND STOKE_DEMO=1. Never active when GitHub OAuth is configured or in non-demo production.
  const pickerAllowed = !cfg.githubEnabled && cfg.demoMode;

  const sign = (v: string) => createHmac("sha256", cfg.secret).update(v).digest("base64url");

  function makeCookie(s: Session): string {
    const v = Buffer.from(JSON.stringify({ ...s, exp: Date.now() + 30 * 864e5 })).toString("base64url");
    return `stoke_session=${v}.${sign(v)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`;
  }

  /** Full clearing attributes (Security #3) for session and OAuth state cookies. */
  function clearCookie(name = "stoke_session"): string {
    return `${name}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  }

  function readCookie(req: Request, name: string): string | undefined {
    return req.headers
      .get("cookie")
      ?.split(/;\s*/)
      .find((c) => c.startsWith(name + "="))
      ?.slice(name.length + 1);
  }

  function session(req: Request): Session | undefined {
    const raw = readCookie(req, "stoke_session");
    if (!raw) return;
    const [v, mac] = raw.split(".");
    if (!v || !mac) return;
    const want = sign(v);
    if (Buffer.byteLength(mac) !== want.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return;
    let s: any;
    try {
      s = JSON.parse(Buffer.from(v, "base64url").toString());
    } catch {
      return;
    }
    if (!Number.isFinite(s?.exp) || s.exp <= Date.now()) return;
    return s;
  }

  // Short-TTL bounded cache for knownPractitioner() (R3).
  // Separate keys for active vs historical lookups so import checks never pollute active checks.
  const knownCache = new Map<string, number>();
  const MAX_KNOWN = 10_000;

  function invalidatePractitioner(id?: string) {
    if (!id) {
      knownCache.clear();
      return;
    }
    knownCache.delete("0:" + id);
    knownCache.delete("1:" + id);
  }

  async function knownPractitioner(id: string, historical = false) {
    const key = (historical ? "1:" : "0:") + id;
    const now = Date.now();
    const exp = knownCache.get(key);
    if (exp !== undefined && exp > now) return;
    const ok = await cfg.lookupPractitioner(id, historical);
    if (!ok) throw new Denied(401, "Account unavailable", "login");
    knownCache.delete(key);
    knownCache.set(key, now + ttlMs);
    if (knownCache.size > MAX_KNOWN) {
      knownCache.delete(knownCache.keys().next().value!);
    }
  }

  /**
   * Browser identity claim.
   * Security #1: When GitHub OAuth is enabled, ONLY a valid signed session cookie is accepted.
   * When GitHub OAuth is disabled, `X-Stoke-Acting-As` is ONLY accepted when `STOKE_DEMO=1`.
   */
  function browserClaim(req: Request): { id: string; method: "github" | "picked" } | undefined {
    if (cfg.githubEnabled) {
      const gh = session(req)?.practitioner;
      return gh ? { id: gh, method: "github" } : undefined;
    }
    if (!pickerAllowed) return undefined;
    let id = req.headers.get("x-stoke-acting-as");
    // Browsers cannot attach custom headers to native WebSocket upgrades; in demo mode only,
    // allow ?actingAs=<id> on WebSocket upgrade requests (still validated by checkPractitionerId + knownPractitioner).
    if (!id && req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      try {
        id = new URL(req.url).searchParams.get("actingAs");
      } catch {
        id = null;
      }
    }
    if (!id) return undefined;
    checkPractitionerId(id);
    return { id, method: "picked" };
  }

  /**
   * Stewardship claim: always requires the GitHub session when GitHub is enabled;
   * only allows `X-Stoke-Acting-As` when `!githubEnabled && STOKE_DEMO === "1"`.
   */
  function stewardClaim(req: Request) {
    const signed = cfg.githubEnabled ? session(req) : undefined;
    const picked = pickerAllowed ? req.headers.get("x-stoke-acting-as") : null;
    const id =
      signed?.practitioner ??
      (picked && PRACTITIONER_ID_RE.test(picked) ? picked : undefined);
    return {
      signed,
      actor: id ? "Practitioner/" + id : undefined,
      method: signed ? ("github" as const) : ("picked" as const),
    };
  }

  /**
   * Unverified principal claim (Bearer import credential, Bearer agent token, or browserClaim).
   */
  async function principalClaim(req: Request): Promise<Principal> {
    const auth = req.headers.get("authorization")?.trim() ?? "";
    const time = req.headers.get("x-stoke-time") ?? undefined;
    if (auth.startsWith(IMPORT_PREFIX)) {
      const got = Buffer.from(auth.slice(IMPORT_PREFIX.length));
      const want = Buffer.from(cfg.importSecret ?? "");
      if (!cfg.importSecret || got.length !== want.length || !timingSafeEqual(got, want)) {
        throw new Denied(401, "Unknown import credential", "login");
      }
      const id = req.headers.get("x-stoke-acting-as");
      if (!id) {
        throw new Denied(401, "The importer names who made each change: X-Stoke-Acting-As: <Practitioner id>", "login");
      }
      if (time && !ISO_TIME_RE.test(time)) {
        throw new Denied(400, "X-Stoke-Time is an ISO date-time with a zone", "invalid");
      }
      checkPractitionerId(id);
      return { practitioner: id, method: "import", time };
    }
    if (time) {
      throw new Denied(403, "X-Stoke-Time (writing a past time) is only for the import credential");
    }
    const agent = await cfg.fromBearer(req);
    if (agent) {
      return {
        practitioner: agent.owner,
        method: "token",
        tokenId: agent.token,
        scope: formatScope(agent.scope),
        agent,
      };
    }
    const claim = browserClaim(req);
    if (!claim) return {};
    return { practitioner: claim.id, method: claim.method };
  }

  /** Verified principal (checks knownPractitioner for picked/import/github/token claims). */
  async function principal(req: Request): Promise<Principal> {
    const actor = await principalClaim(req);
    if (
      actor.practitioner &&
      (actor.method === "picked" || actor.method === "import" || actor.method === "github" || actor.method === "token")
    ) {
      await knownPractitioner(actor.practitioner, actor.method === "import");
    }
    return actor;
  }

  /** Whether a resolved principal may invoke operator/admin browser-only routes. */
  function canUseAdminRoute(p: Principal): boolean {
    if (!p.practitioner) return false;
    if (p.method === "github") return true;
    return p.method === "picked" && pickerAllowed;
  }

  return {
    pickerAllowed,
    sign,
    makeCookie,
    clearCookie,
    readCookie,
    session,
    browserClaim,
    stewardClaim,
    principalClaim,
    principal,
    knownPractitioner,
    invalidatePractitioner,
    canUseAdminRoute,
  };
}

export type Auth = ReturnType<typeof createAuth>;
