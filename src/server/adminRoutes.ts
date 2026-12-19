// Authentication (/auth/*) and space administration (/api/admin/spaces) routes.
// Enforces Security #1 (!githubEnabled && STOKE_DEMO === "1"), Security #3 (strict CSRF +
// Content-Type + POST-only /auth/logout with full cookie attributes), and safe URI decoding.
import { randomBytes } from "node:crypto";
import { EXT } from "../model";
import { localPath } from "../localPath";
import type { ReadCache } from "../readCache";
import type { NativeEngine } from "../engine/proxy";
import { Denied, practitionerId, type Auth, type Principal, type Session } from "./auth";
import { allowedOriginsFor, checkCsrf, checkJsonContentType, safeDecodeURIComponent } from "./csrf";
import type { FhirStore } from "./fhirStore";

export interface AdminRoutesDeps {
  auth: Auth;
  store: FhirStore;
  cache: ReadCache;
  native?: NativeEngine;
  githubEnabled: boolean;
  githubClientId?: string;
  githubClientSecret?: string;
  publicUrl: string;
  extraOrigins: string[];
  agentRoute: (req: Request, user: string | undefined) => Promise<Response>;
  invalidateDirectory: () => void;
}

export function createAdminRoutes(d: AdminRoutesDeps) {
  const originsFor = (req: Request) => allowedOriginsFor(req, [d.publicUrl, ...d.extraOrigins]);

  async function authMe(req: Request): Promise<Response> {
    const { signed, actor, method } = d.auth.stewardClaim(req);
    const steward = await d.native?.service?.stewardAccess(req, actor, method, signed?.githubId);
    const user = signed ? { ...signed, githubId: undefined, sid: undefined } : null;
    return Response.json(
      {
        githubEnabled: d.githubEnabled,
        user,
        exeUser: req.headers.get("x-exedev-email"),
        canWrite: true,
        steward,
        canCorrectContacts: !!steward?.identity,
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }

  function authGithub(req: Request): Response {
    if (!d.githubEnabled) return new Response("GitHub sign-in is not configured", { status: 404 });
    const nonce = randomBytes(16).toString("hex");
    const ret = localPath(new URL(req.url).searchParams.get("return"));
    const u = new URL("https://github.com/login/oauth/authorize");
    u.searchParams.set("client_id", d.githubClientId!);
    u.searchParams.set("redirect_uri", `${d.publicUrl}/auth/callback`);
    u.searchParams.set("scope", "read:user");
    u.searchParams.set("state", `${nonce}|${ret}`);
    return new Response(null, {
      status: 302,
      headers: {
        location: u.toString(),
        "set-cookie": d.auth.makeStateCookie(nonce),
      },
    });
  }

  async function githubCallback(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const state = url.searchParams.get("state") ?? "";
    const [nonce, ret] = state.split("|");
    if (!nonce || d.auth.readStateCookie(req) !== nonce) {
      return new Response("Login expired, please try again", { status: 400 });
    }
    const tok = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({
        client_id: d.githubClientId,
        client_secret: d.githubClientSecret,
        code: url.searchParams.get("code"),
      }),
    }).then((r) => r.json());
    if (!tok.access_token) return new Response("GitHub login failed", { status: 400 });
    const gh = await fetch("https://api.github.com/user", {
      headers: { authorization: `Bearer ${tok.access_token}`, "user-agent": "stoke" },
    }).then((r) => r.json());
    if (
      !Number.isSafeInteger(gh.id) ||
      gh.id <= 0 ||
      typeof gh.login !== "string" ||
      !/^[A-Za-z0-9-]{1,39}$/.test(gh.login)
    ) {
      return new Response("GitHub did not return an account. Please try again.", { status: 502 });
    }
    const fallback = practitionerId(gh.login);
    let bound: string | undefined;
    try {
      bound = await d.native?.service?.githubAccount(gh.id, fallback);
    } catch (e) {
      if (d.native && e instanceof d.native.SearchError && e.status === 401) {
        return new Response("This GitHub account needs review by a Stoke administrator.", { status: 403 });
      }
      throw e;
    }
    const id = bound ?? fallback;
    const GITHUB_ID_SYSTEM = "https://github.com/id";
    if (!bound) {
      // Existing profiles are maintained by Community. A login must not
      // rename, reactivate or replace an imported person's identifiers, nor
      // allow a recycled GitHub username to take over an existing Practitioner.
      const current = await d.store.fetch(`Practitioner/${id}`, {
        headers: { accept: "application/fhir+json" },
      });
      if (current.status === 404) {
        const profile = {
          resourceType: "Practitioner",
          id,
          active: true,
          extension: [{ url: EXT.githubLogin, valueString: gh.login }],
          identifier: [
            { system: "https://github.com", value: gh.login },
            { system: GITHUB_ID_SYSTEM, value: String(gh.id) },
          ],
          name: [{ text: gh.name || gh.login }],
          photo: [{ contentType: "image/png", url: `https://avatars.githubusercontent.com/${gh.login}?s=96` }],
        };
        const created = await d.store.put(`Practitioner/${id}`, profile, { ifNoneMatch: "*" });
        if (!created.ok) {
          return new Response("Could not create a Stoke account. Please try again.", { status: 503 });
        }
        d.cache.wrote(["Practitioner"]);
        d.auth.invalidatePractitioner(id);
        d.invalidateDirectory();
      } else if (!current.ok) {
        return new Response("The Stoke account is unavailable.", {
          status: current.status === 410 ? 403 : 503,
        });
      } else {
        const existing = await current.json();
        if (existing?.active === false) {
          return new Response("The Stoke account is unavailable.", { status: 403 });
        }
        const storedIds = (existing?.identifier || [])
          .filter((i: any) => i?.system === GITHUB_ID_SYSTEM && typeof i.value === "string")
          .map((i: any) => i.value);
        if (storedIds.length !== 1 || storedIds[0] !== String(gh.id)) {
          return new Response("This GitHub account needs review by a Stoke administrator.", { status: 403 });
        }
      }
    }
    const s: Session = {
      githubId: gh.id,
      login: gh.login,
      practitioner: id,
      name: gh.name || gh.login,
      avatar: gh.avatar_url,
    };
    const headers = new Headers({ location: localPath(ret) });
    headers.append("set-cookie", d.auth.makeCookie(s));
    headers.append("set-cookie", d.auth.clearCookie(d.auth.stateCookieName));
    if (d.auth.stateCookieName !== "stoke_state" && d.auth.readCookie(req, "stoke_state") !== undefined) {
      headers.append("set-cookie", d.auth.clearCookie("stoke_state"));
    }
    return new Response(null, { status: 302, headers });
  }

  /** Security #3: POST-only logout with strict CSRF check and full cookie clearing attributes. */
  function authLogout(req: Request): Response {
    if (req.method !== "POST") {
      return Response.json(
        { error: "Use POST /auth/logout to sign out." },
        { status: 405, headers: { allow: "POST", "cache-control": "no-store" } },
      );
    }
    const csrfErr = checkCsrf(req, originsFor(req));
    if (csrfErr) {
      return Response.json({ error: csrfErr }, { status: 403, headers: { "cache-control": "no-store" } });
    }
    d.auth.revokeSession(req);
    const headers = new Headers({ "cache-control": "private, no-store" });
    headers.append("set-cookie", d.auth.clearCookie(d.auth.sessionCookieName));
    if (d.auth.sessionCookieName !== "stoke_session") {
      headers.append("set-cookie", d.auth.clearCookie("stoke_session"));
    }
    return new Response(null, { status: 204, headers });
  }

  /**
   * /auth/agent-tokens: minting and managing tokens acts as whoever the identity layer says you
   * are. With GitHub sign-in configured, only a signed-in user may (for themselves); a token may never.
   */
  async function tokenRoute(req: Request): Promise<Response> {
    if (Number(req.headers.get("content-length") ?? 0) > 10_000) {
      return Response.json({ error: "Request body too large" }, { status: 413 });
    }
    const url = new URL(req.url);
    const decodedSearch = safeDecodeURIComponent(url.search);
    if (decodedSearch === undefined) {
      return Response.json({ error: "Malformed URL encoding in query string" }, { status: 400 });
    }
    if (/jft_|access_token=/i.test(decodedSearch)) {
      return Response.json({ error: "Send agent tokens only in the Authorization header" }, { status: 400 });
    }
    const isMutating = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    if (isMutating) {
      const csrfErr = checkCsrf(req, originsFor(req));
      if (csrfErr) return Response.json({ error: csrfErr }, { status: 403 });
      const isRevoke = /\/auth\/agent-tokens\/(?:revoke-all|[^/]+\/revoke)$/.test(url.pathname);
      const hasBody = Number(req.headers.get("content-length") ?? 0) > 0;
      const ctErr = checkJsonContentType(req, { allowEmpty: isRevoke || req.method === "DELETE", hasBody });
      if (ctErr) return Response.json({ error: ctErr }, { status: 415 });
    }
    let p: Principal;
    try {
      p = await d.auth.principal(req);
    } catch (e) {
      return Response.json(
        { error: e instanceof Denied ? e.message : "Could not establish who you are" },
        { status: e instanceof Denied ? e.status : 503 },
      );
    }
    if (p.method === "token") {
      return Response.json(
        { error: "Agent tokens cannot create or manage tokens; use the site (/agents) as yourself" },
        { status: 403 },
      );
    }
    if (d.githubEnabled && p.method !== "github") {
      return Response.json({ error: "Sign in with GitHub to create or manage agent tokens" }, { status: 401 });
    }
    if (d.native?.service && p.practitioner) {
      return d.native.service.manage(req, p.practitioner);
    }
    const res = await d.agentRoute(req, p.practitioner);
    if (req.method !== "GET") d.cache.wrote(["Basic", "Device"]);
    return res;
  }

  async function adminSpaces(req: Request): Promise<Response> {
    const reject = (status: number, error = "Space administration requires an authorized account.") =>
      Response.json({ error }, { status, headers: { "cache-control": "private, no-store" } });
    if (!d.native) return reject(404);
    if (req.headers.has("authorization")) return reject(403);
    const csrfErr = checkCsrf(req, originsFor(req), { sensitiveRead: true });
    if (csrfErr) return reject(403, csrfErr);
    if (req.method !== "GET" && req.method !== "HEAD") {
      const ctErr = checkJsonContentType(req);
      if (ctErr) return reject(415, ctErr);
    }
    let p: Principal;
    try {
      p = await d.auth.principal(req);
    } catch (e) {
      return reject(e instanceof Denied ? e.status : 503);
    }
    if (!d.auth.canUseAdminRoute(p) || !p.practitioner) return reject(403);
    const res = await d.native.administerSpaces(req, p.practitioner);
    if (req.method !== "GET" && res.ok) d.cache.wrote(["Group", "Basic", "Provenance"]);
    return res;
  }

  return { authMe, authGithub, githubCallback, authLogout, tokenRoute, adminSpaces };
}
