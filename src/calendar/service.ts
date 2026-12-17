import { SYS_SPACE_KEY } from "../model";
import { onDay, rosterSpace, termsOf } from "../wiki/membership";
import { administrators } from "../workflow/access";
import { createStore, readAgenda, type AppointmentScan, type AgendaScan } from "./store";
import { manage } from "./manage";
import { fromAppointment, toAppointment } from "./model";
import { matches } from "./filter";
import { ical } from "./ical";
import {
  accountPreferences,
  decodePreferences,
  encodePreferences,
  failure,
  personal,
  preferenceId,
  resolveToken,
  updatePreferences,
} from "./preferences";
import type { Actor, Call, Owner, Preference } from "./types";

type Dependencies = {
  scanAppointments?: AppointmentScan;
  scanAgenda?: AgendaScan;
  upstream: string;
  secret: string;
  stable: boolean;
  demo: boolean;
  principal: (req: Request) => Promise<Actor>;
  base: (req: Request) => string;
  provenance: (
    target: string,
    activity: "CREATE" | "UPDATE",
    actor: Actor
  ) => any;
  wrote: (types: string[]) => void;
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
  const store = createStore(d.upstream, d.secret, d.scanAppointments);
  const read = async (path: string) => {
    const r = await fetch(d.upstream + "/" + path, {
      headers: { accept: "application/fhir+json", "cache-control": "no-cache" },
      redirect: "error",
    });
    if (r.status === 404) return null;
    check(r.status);
    return (await r.json()) as any;
  };
  async function grants(actor: Actor, hosts: Owner[], groups?: any[]) {
    const who = actor.practitioner,
      scope = actor.agent?.scope;
    const memberships = new Set<string>(),
      chairs = new Set<string>();
    let admin = false;
    if (who) {
      if (!groups) {
        const list = await read("Group?member=Practitioner/" + who + "&_count=500");
        groups = (list?.entry ?? []).map((e: any) => e.resource);
      }
      const today = new Intl.DateTimeFormat("sv-SE", {
        timeZone: "America/New_York",
      }).format(new Date());
      for (const g of groups ?? []) {
        if (d.demo && administrators(g).includes(who)) admin = true;
        if (rosterSpace(g)) {
          const term = onDay(termsOf(g), today).find((t) => t.person === who);
          if (term) memberships.add(rosterSpace(g)!);
          if (term?.role === "cochair" || term?.role === "chair")
            chairs.add(rosterSpace(g)!);
        } else if (
          g.active !== false &&
          g.identifier?.some((i: any) => i.system === SYS_SPACE_KEY) &&
          g.member?.some(
            (m: any) =>
              !m.inactive && m.entity?.reference === "Practitioner/" + who
          )
        )
          memberships.add(g.id);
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
  // Serialize local writes per service. HAPI enforces version checks across clients.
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
    rows: { resource: any; version: string }[],
    actor: Actor
  ) {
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
    const response = await fetch(d.upstream, {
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
    });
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
    const resource = who && accountPreferences(actor) ? await read("Basic/" + preferenceId(who)) : null;
    return decodePreferences(who ?? "", resource, d.secret);
  }
  async function agendaInputs(req: Request, from: number, to: number, id: string | null) {
    if (d.scanAgenda) {
      const [agenda, hosts, wgm] = await Promise.all([
        readAgenda(d.scanAgenda, req, d.secret, from, to, id), store.owners(), store.wgm(),
      ]);
      const auth = await grants(agenda.actor, hosts, agenda.groups);
      const state = decodePreferences(agenda.actor.practitioner ?? "", agenda.preferences, d.secret);
      return { calls: agenda.calls, auth, state, wgm };
    }
    const actor = await d.principal(req);
    const [calls, auth, state, wgm] = await Promise.all([
      store.agenda(from, to, id, { skipSealed: !actor.practitioner }),
      store.owners().then((o) => grants(actor, o)),
      getState(actor), store.wgm(),
    ]);
    return { calls, auth, state, wgm };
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
      const record = await read("Basic/" + parts[1]);
      const who = record?.subject?.reference?.split("/")[1];
      if (!who || preferenceId(who) !== parts[1]) throw missing;
      const state = decodePreferences(who, record, d.secret),
        view = resolveToken(state, parts[2]);
      if (!view) throw missing;
      const cutoff = Date.now() - 90 * 86400000;
      return file(
        (await store.list()).filter(
          (c) =>
            c.audience === "public" &&
            Date.parse(c.start) >= cutoff &&
            matches(c, view.filter, state)
        ),
        base,
        view.name
      );
    }
    if (req.method === "GET") {
      const event = /^\/api\/calendar\/event\/([a-zA-Z0-9.-]{1,64})\.ics$/.exec(
        path
      );
      if (event) {
        await d.principal(req);
        const id = event[1];
        if (id === "." || id === "..") throw failure(404, "Public event unavailable");
        const call = fromAppointment(await read("Appointment/" + id), d.secret);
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
      // The rule belongs to the template. Project it onto readable dates for
      // the calendar without exposing any restricted template fields.
      const patterns = new Map(
        calls
          .filter((c) => c.isTemplate && auth.visible(c))
          .map((c) => [c.id, c.rule && {...c.rule,anchor:c.start}])
      );
      const space = url.searchParams.get("space")?.trim().toUpperCase().split(",");
      const q = url.searchParams.get("q")?.trim();
      const owners = space
        ? auth.owners.filter(o => o.space && space.includes(o.space.toUpperCase())).map(o => o.id)
        : undefined;
      // An empty owners array means unrestricted in the calendar filter.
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
            ((!q && !owners) || matches(c, { q, owners }, state))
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
    const who = actor.practitioner;
    if (!who) throw failure(401, "Choose an account first");
    if (!d.stable)
      throw failure(
        503,
        "Configure a persistent SESSION_SECRET before saving calendar data."
      );
    if (
      !/^application\/(fhir\+)?json(?:;|$)/i.test(
        req.headers.get("content-type") || ""
      )
    )
      throw failure(415, "Use JSON");
    const raw = await req.text();
    if (raw.length > 128000) throw failure(413, "Request too large");
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      throw failure(400, "Expected a JSON object");
    }
    if (!body || typeof body !== "object")
      throw failure(400, "Expected an object");
    return serial(async () => {
      const auth = await grants(actor, await store.owners());
      const calls = (await store.list()).filter(auth.visible);
      if (path === "/api/calendar/preferences") {
        if (!accountPreferences(actor)) throw failure(403, "Account scope required");
        const state = await getState(actor);
        const token = updatePreferences(
          who,
          state,
          body as Preference,
          calls,
          auth.owners
        );
        const resource = encodePreferences(who, state, d.secret);
        const [updated] = await commit(
          [{ resource, version: state.version }],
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
        return json(
          await manage(
            body,
            calls,
            auth.owners,
            async (changes) => {
              const meta = await commit(
                changes.map((c) => ({
                  resource: toAppointment(c, d.secret),
                  version: c.version,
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
      }
      throw failure(404, "Unknown calendar route");
    });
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
