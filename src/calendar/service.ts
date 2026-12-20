import { jsonNestingExceeds } from "../server/csrf";
import { readLimited } from "../binary/server";
import { isUserScope } from "../engine/access/policy";
import { scanPages, ScanCountMismatch } from "../scan";
import { onDay, rosterSpace, termsOf } from "../wiki/membership";
import { administrators } from "../workflow/access";
import { createStore, readAgenda, readSchedule, type AppointmentScan, type AgendaScan } from "./store";
import { manage } from "./manage";
import { callScope, fromAppointment, toAppointment } from "./model";
import { compileMatcher } from "./filter";
import { ical } from "./ical";
import {
  accountPreferences,
  decodePreferences,
  encodePreferences,
  failure,
  personal,
  preferenceId,
  preferenceScope,
  resolveToken,
  updatePreferences,
} from "./preferences";
import type { Actor, Call, Owner, Preference } from "./types";

export type ScopedRow = {
  resource: any;
  version: string;
  scope: string;
  previousScope?: string;
  templateScope?: string;
};

type Dependencies = {
  scanAppointments?: AppointmentScan;
  scanAgenda?: AgendaScan;
  /** Optional in-process FHIR fetcher (avoids loopback HTTP to upstream). */
  fhirFetch?: (path: string, init?: RequestInit) => Promise<Response>;
  /** Optional native PG scoped read (for user:<id> preferences and space/chair calls). */
  readScoped?: (path: string, scope?: string) => Promise<any | null>;
  /** Optional native PG scoped commit (writes preferences to user:<id> and calls to callScope(call)). */
  commitScoped?: (
    rows: ScopedRow[],
    actor: Actor,
  ) => Promise<{ version: string; updated: string }[]>;
  upstream: string;
  /** Legacy unused options kept optional for caller compatibility. */
  secret?: string;
  stable?: boolean;
  demo: boolean;
  principal: (req: Request) => Promise<Actor>;
  base: (req: Request) => string;
  provenance: (
    target: string,
    activity: "CREATE" | "UPDATE",
    actor: Actor
  ) => any;
  wrote: (types: string[]) => void;
  /** Optional CSRF check for mutating requests (returns error message if rejected). */
  checkCsrf?: (req: Request) => string | undefined;
};

const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};
const json = (data: any, status = 200) =>
  Response.json(data, { status, headers });

function file(rows: Call[], base: string, name: string) {
  return new Response(ical(rows, base, name), {
    headers: {
      ...headers,
      "content-type": "text/calendar; charset=utf-8",
      "content-disposition": 'attachment; filename="stoke.ics"',
    },
  });
}

function check(status: number) {
  if (status === 409 || status === 412)
    throw failure(409, "Calendar changed. Refresh and try again.");
  if (!Number.isInteger(status) || status < 200 || status >= 300)
    throw failure(503, "Calendar storage unavailable. Try again.");
}

export function calendarService(d: Dependencies) {
  const store = createStore(d.upstream, undefined, d.scanAppointments, d.fhirFetch);

  const read = async (path: string) => {
    const init: RequestInit = {
      headers: { accept: "application/fhir+json", "cache-control": "no-cache" },
      redirect: "error",
    };
    const r = d.fhirFetch
      ? await d.fhirFetch(path, init)
      : await fetch(d.upstream.replace(/\/$/, "") + "/" + path, init);
    if (r.status === 404) return null;
    check(r.status);
    return (await r.json()) as any;
  };

  const readInScope = (path: string, scope?: string) =>
    d.readScoped ? d.readScoped(path, scope) : read(path);

  async function grants(actor: Actor, hosts: Owner[], groups?: any[]) {
    const who = actor.practitioner,
      scope = actor.agent?.scope;
    const memberships = new Set<string>(),
      chairs = new Set<string>();
    let admin = false;
    if (who) {
      if (!groups) {
        const readGroups = async () => {
          const found: any[] = [];
          for await (const page of scanPages(
            "Group?member=Practitioner/" + encodeURIComponent(who) + "&_count=500",
            async (path) => (await read(path)) ?? { resourceType: "Bundle", entry: [] },
          )) {
            found.push(...page);
          }
          return found;
        };
        try {
          groups = await readGroups();
        } catch (e) {
          if (e instanceof ScanCountMismatch) groups = await readGroups();
          else throw e;
        }
      }
      // UTC ISO date avoids hardcoding America/New_York for membership term checks.
      const today = new Date().toISOString().slice(0, 10);
      for (const g of groups ?? []) {
        if (d.demo && !actor.agent && administrators(g).includes(who)) admin = true;
        const roster = rosterSpace(g);
        if (roster) {
          const term = onDay(termsOf(g), today).find((t) => t.person === who);
          if (term) memberships.add(roster);
          if (term?.role === "cochair" || term?.role === "chair")
            chairs.add(roster);
        }
      }
    }
    const memberOf = new Set<string>();
    const owners = hosts.map((host) => {
      const group = host.space
        ? /^\d+$/.test(host.id)
          ? "cf-" + host.space.toLowerCase()
          : host.id
        : "";
      const allowed =
        !scope ||
        scope.kind === "account" ||
        (scope.kind === "space" && scope.id === group);
      if (allowed && memberships.has(group)) memberOf.add(host.id);
      return { ...host, canManage: allowed && (admin || chairs.has(group)) };
    });
    const managing = new Set(
      owners.filter((o) => o.canManage).map((o) => o.id)
    );
    const visible = (c: Call) =>
      c.audience === "public" ||
      managing.has(c.owner) ||
      (c.audience === "members" && memberOf.has(c.owner));
    return { owners, managing, visible };
  }

  // Serialize management writes per service (multi-call series mutations).
  // Preference saves use optimistic If-Match directly without taking this global lock.
  let last = Promise.resolve();
  async function serial<T>(work: () => Promise<T>) {
    const next = last.then(work);
    last = next.then(
      () => {},
      () => {}
    );
    return next;
  }

  async function commit(
    rows: ScopedRow[],
    actor: Actor
  ) {
    if (d.commitScoped) {
      const res = await d.commitScoped(rows, actor);
      if (rows.some((r) => !isUserScope(r.scope))) {
        d.wrote(["Basic", "Appointment", "Provenance"]);
      }
      return res;
    }
    const entries = rows.flatMap(({ resource, version }) => {
      const target = resource.resourceType + "/" + resource.id;
      return [
        {
          resource,
          request: {
            method: "PUT",
            url: target,
            ...(version
              ? { ifMatch: 'W/"' + version + '"' }
              : { ifNoneMatch: "*" }),
          },
        },
        {
          resource: d.provenance(target, version ? "UPDATE" : "CREATE", actor),
          request: { method: "POST", url: "Provenance" },
        },
      ];
    });
    const init: RequestInit = {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/fhir+json",
        accept: "application/fhir+json",
        prefer: "return=minimal",
      },
      body: JSON.stringify({
        resourceType: "Bundle",
        type: "transaction",
        entry: entries,
      }),
    };
    const response = d.fhirFetch ? await d.fhirFetch("", init) : await fetch(d.upstream, init);
    check(response.status);
    const result = (await response.json()) as any;
    if (result.entry?.length !== entries.length)
      throw failure(
        503,
        "Incomplete calendar response. Refresh before retrying."
      );
    d.wrote(["Basic", "Appointment", "Provenance"]);
    return rows.map((_, i) => {
      const r = result.entry[2 * i].response;
      check(parseInt(r.status));
      const version =
        r.location?.split("/_history/")[1] || r.etag?.match(/"(\d+)"/)?.[1];
      if (!version)
        throw failure(503, "No committed version returned. Refresh to verify.");
      return { version, updated: r.lastModified || new Date().toISOString() };
    });
  }

  async function getState(actor: Actor) {
    const who = actor.practitioner;
    const resource =
      who && accountPreferences(actor)
        ? await readInScope("Basic/" + preferenceId(who), preferenceScope(who))
        : null;
    return decodePreferences(who ?? "", resource);
  }

  async function agendaInputs(req: Request, from: number, to: number, id: string | null) {
    if (d.scanAgenda) {
      const [agenda, hosts, wgm] = await Promise.all([
        readAgenda(d.scanAgenda, req, from, to, id),
        store.owners(),
        store.wgm(),
      ]);
      const auth = await grants(agenda.actor, hosts, agenda.groups);
      const state = decodePreferences(agenda.actor.practitioner ?? "", agenda.preferences);
      return { calls: agenda.calls, auth, state, wgm };
    }
    const actor = await d.principal(req);
    const [calls, auth, state, wgm] = await Promise.all([
      store.agenda(from, to, id, { publicOnly: !actor.practitioner, skipSealed: !actor.practitioner }),
      store.owners().then((o) => grants(actor, o)),
      getState(actor),
      store.wgm(),
    ]);
    return { calls, auth, state, wgm };
  }

  /** Resolve only the calls needed to validate a preference `add` (never full-DB scan for non-add ops). */
  async function callsForPreference(op: Preference, visible: (c: Call) => boolean): Promise<Call[]> {
    if (op.action !== "add") return [];
    if (op.kind === "date") {
      if (typeof op.id !== "string" || !/^[a-zA-Z0-9.-]{1,64}$/.test(op.id)) return [];
      const row = fromAppointment(await readInScope("Appointment/" + op.id));
      return row && visible(row) ? [row] : [];
    }
    if (op.kind === "series") {
      if (typeof op.id !== "string" || !/^[a-zA-Z0-9.-]{1,64}$/.test(op.id)) return [];
      const template = fromAppointment(await readInScope("Appointment/" + op.id));
      if (template && visible(template)) {
        // Template exists and is visible; synthesize a dated sentinel if template itself is marked isTemplate
        // so updatePreferences validates the series without scanning every Appointment.
        return [{ ...template, isTemplate: false, series: template.id }];
      }
      return (await store.list()).filter(visible);
    }
    return [];
  }

  async function handler(req: Request) {
    const url = new URL(req.url),
      path = url.pathname,
      base = d.base(req);

    if (path.startsWith("/calendar/feed/")) {
      const parts =
        /^\/calendar\/feed\/(cal-p-[a-f0-9]{48})\.([A-Za-z0-9_-]{43})\.ics$/.exec(
          path
        );
      const missing = failure(404, "Calendar feed unavailable");
      if (!parts || req.method !== "GET") throw missing;
      const record = await readInScope("Basic/" + parts[1]);
      const who = record?.subject?.reference?.split("/")[1];
      if (!who || preferenceId(who) !== parts[1]) throw missing;
      const state = decodePreferences(who, record),
        view = resolveToken(state, parts[2]);
      if (!view) throw missing;
      const cutoff = Date.now() - 90 * 86400000;
      // Date-windowed indexed feed lookup (never scans all Appointments across all years).
      const matchFeed = compileMatcher(view.filter, state);
      const rows = (await store.feed(cutoff)).filter(matchFeed);
      return file(rows, base, view.name);
    }

    if (req.method === "GET") {
      const event = /^\/api\/calendar\/event\/([a-zA-Z0-9.-]{1,64})\.ics$/.exec(
        path
      );
      if (event) {
        // Public single-event .ics: never calls d.principal(req).
        const id = event[1];
        if (id === "." || id === "..") throw failure(404, "Public event unavailable");
        const call = fromAppointment(await readInScope("Appointment/" + id, "public"));
        if (!call || call.id !== id || call.isTemplate || call.audience !== "public")
          throw failure(404, "Public event unavailable");
        return file([call], base, call.title);
      }
      if (path !== "/api/calendar")
        throw failure(404, "Unknown calendar route");
      const id = url.searchParams.get("id");
      const from = Date.parse(url.searchParams.get("from") ?? ""),
        to = Date.parse(url.searchParams.get("to") ?? "");
      if (!id && !(from < to && to - from <= 100 * 86400000))
        throw failure(400, "Supply from and to within 100 days, or one id");
      if (id && !/^[a-zA-Z0-9.-]{1,64}$/.test(id)) throw failure(404, "Call unavailable");
      const { calls, auth, state, wgm } = await agendaInputs(req, from, to, id);
      const patterns = new Map(
        calls
          .filter((c) => c.isTemplate && auth.visible(c))
          .map((c) => [c.id, c.rule && { ...c.rule, anchor: c.start }])
      );
      const spaceSet = url.searchParams.get("space")
        ? new Set(url.searchParams.get("space")!.trim().toUpperCase().split(","))
        : undefined;
      const q = url.searchParams.get("q")?.trim();
      const owners = spaceSet
        ? auth.owners.filter((o) => o.space && spaceSet.has(o.space.toUpperCase())).map((o) => o.id)
        : undefined;
      const matchFilter = q || owners ? compileMatcher({ q, owners }, state) : undefined;
      const rows = calls
        .filter((c) => {
          if (c.isTemplate) return false;
          if (id) return id === c.id && auth.visible(c);
          const ms = Date.parse(c.start);
          return (
            ms < to &&
            (ms >= from || ms + c.minutes * 60000 > from) &&
            auth.visible(c) &&
            (!owners || owners.length > 0) &&
            (!matchFilter || matchFilter(c))
          );
        })
        .map((c) => ({
          ...c,
          rule: c.series ? patterns.get(c.series) : undefined,
          canManage: auth.managing.has(c.owner),
        }))
        .sort((a, b) => a.start.localeCompare(b.start));
      if (id && !rows.length) throw failure(404, "Call unavailable");
      return json({
        calls: rows,
        owners: auth.owners,
        personal: personal(state),
        wgm,
      });
    }

    const actor = await d.principal(req);
    if (req.method !== "POST") throw failure(405, "Use GET or POST");
    if (d.checkCsrf) {
      const csrfErr = d.checkCsrf(req);
      if (csrfErr) throw failure(403, csrfErr);
    }
    const who = actor.practitioner;
    if (!who) throw failure(401, "Choose an account first");
    if (
      !/^application\/(fhir\+)?json(?:;|$)/i.test(
        req.headers.get("content-type") || ""
      )
    )
      throw failure(415, "Use JSON");
    const limited = await readLimited(req, 128000);
    if ("refused" in limited) {
      throw failure(limited.refused === "busy" ? 503 : 413, "Request too large");
    }
    const raw = limited.text;
    if (jsonNestingExceeds(raw)) throw failure(400, "JSON nesting limit exceeded");
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      throw failure(400, "Expected a JSON object");
    }
    if (!body || typeof body !== "object")
      throw failure(400, "Expected an object");

    // Preference saves run lock-free (optimistic If-Match on user:<who> Basic), never holding serial().
    if (path === "/api/calendar/preferences") {
      if (!accountPreferences(actor)) throw failure(403, "Account scope required");
      const [auth, state] = await Promise.all([
        store.owners().then((o) => grants(actor, o)),
        getState(actor),
      ]);
      const op = body as Preference;
      const calls = await callsForPreference(op, auth.visible);
      const token = updatePreferences(who, state, op, calls, auth.owners);
      const resource = encodePreferences(who, state);
      const [updated] = await commit(
        [{ resource, version: state.version, scope: preferenceScope(who) }],
        actor
      );
      state.version = updated.version;
      return json({
        personal: personal(state),
        ...(token
          ? {
              url:
                base + "/calendar/feed/" + resource.id + "." + token + ".ics",
            }
          : {}),
      });
    }

    if (path === "/api/calendar/manage") {
      return serial(async () => {
        // Native list() is public-only. The agenda scan also loads the templates
        // and roster under the caller's grant in the same snapshot.
        const agenda = d.scanAgenda
          ? await readSchedule(d.scanAgenda, req)
          : undefined;
        if (agenda && agenda.actor.practitioner !== who)
          throw failure(403, "Calendar account changed.");
        const auth = await grants(actor, await store.owners(), agenda?.groups);
        const calls = (agenda?.calls ?? await store.list()).filter(auth.visible);
        const scopes = new Map(calls.map(c => [c.id, callScope(c)]));
        return json(
          await manage(
            body,
            calls,
            auth.owners,
            async (changes) => {
              const destinations = new Map(changes.map(c => [c.id, callScope(c)]));
              const meta = await commit(
                changes.map((c) => ({
                  resource: toAppointment(c),
                  version: c.version,
                  scope: callScope(c),
                  previousScope: scopes.get(c.id),
                  templateScope: c.series ? destinations.get(c.series) ?? scopes.get(c.series) : undefined,
                })),
                actor
              );
              const committed = changes.map((c, i) => ({ ...c, ...meta[i] }));
              store.replace(committed);
              return committed.map((c) => ({ ...c, canManage: true }));
            },
            await store.wgm()
          )
        );
      });
    }

    throw failure(404, "Unknown calendar route");
  }

  return {
    warm: () => Promise.all([d.scanAppointments ? undefined : store.list(), store.owners()]).then(() => {}),
    handle: async (req: Request) => {
      try {
        return await handler(req);
      } catch (e: any) {
        const status = Number.isInteger(e.status) ? e.status : 503;
        return json(
          {
            resourceType: "OperationOutcome",
            issue: [
              {
                severity: "error",
                code:
                  status === 409
                    ? "conflict"
                    : status === 403
                    ? "forbidden"
                    : "processing",
                diagnostics:
                  status < 500
                    ? e.message
                    : "Calendar temporarily unavailable. Refresh to retry.",
              },
            ],
          },
          status
        );
      }
    },
  };
}
