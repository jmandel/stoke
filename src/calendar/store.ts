import { NS, CS_KIND, SYS_SPACE_KEY } from "../model";
import { scanPages, ScanCountMismatch } from "../scan";
import { maxCallMinutes } from "./types";
import type { Owner, Call, Actor } from "./types";
import { fromAppointment } from "./model";
import { CS_APPOINTMENT_TYPE, MEETING_APPOINTMENT_CODE, isMeetingAppointment } from "../meetings/model";

const excludeMeetingSessions =
  "&appointment-type:not=" + encodeURIComponent(`${CS_APPOINTMENT_TYPE}|${MEETING_APPOINTMENT_CODE}`);

export const catalogID = "calendar-directory";
const ownerURL = NS + "/StructureDefinition/calendar-host";
const wgmURL = NS + "/StructureDefinition/calendar-wgm";

export function catalog(owners: Owner[], wgm: string[]) {
  return {
    resourceType: "Basic",
    id: catalogID,
    code: { coding: [{ system: CS_KIND, code: "calendar-directory" }] },
    extension: [
      ...owners.map((o) => ({
        url: ownerURL,
        extension: [
          { url: "id", valueString: o.id },
          { url: "name", valueString: o.name },
          ...(o.space ? [{ url: "space", valueString: o.space }] : []),
          ...(o.lists ?? []).map((valueString) => ({
            url: "list",
            valueString,
          })),
        ],
      })),
      ...wgm.map((valueDate) => ({ url: wgmURL, valueDate })),
    ],
  };
}

export function directory(resource: any, groups: any[]) {
  const ext: any[] = resource?.extension ?? [];
  const result: Owner[] = ext
    .filter((e) => e.url === ownerURL)
    .map((e) => {
      const get = (url: string) =>
        e.extension.find((f: any) => f.url === url)?.valueString;
      return {
        id: get("id"),
        name: get("name"),
        space: get("space"),
        lists: e.extension
          .filter((f: any) => f.url === "list")
          .map((f: any) => f.valueString),
      };
    });
  for (const g of groups) {
    const space = g.identifier?.find(
      (x: any) => x.system === SYS_SPACE_KEY
    )?.value;
    if (!space || result.some((o) => o.space === space)) continue;
    result.push({ id: g.id, name: g.name || space, space });
  }
  const wgm = ext
    .filter((e) => e.url === wgmURL)
    .map((e) => e.valueDate)
    .sort();
  return { owners: result.sort((a, b) => a.name.localeCompare(b.name)), wgm };
}

function agendaIndex(calls: Call[]) {
  const byId = new Map(calls.map((c) => [c.id, c]));
  const dates = calls
    .filter((c) => !c.isTemplate)
    .map((call) => ({ call, start: Date.parse(call.start) }))
    .filter((row) => Number.isFinite(row.start))
    .sort((a, b) => a.start - b.start);
  function lowerBound(ms: number) {
    let lo = 0, hi = dates.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (dates[mid].start < ms) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  return (from: number, to: number, id: string | null) => {
    const rows = id
      ? [byId.get(id)].filter((c): c is Call => !!c && !c.isTemplate)
      : dates.slice(lowerBound(from - maxCallMinutes * 60000), lowerBound(to)).map((d) => d.call);
    const templates = new Set<Call>();
    for (const row of rows) {
      const template = row.series && byId.get(row.series);
      if (template && template.isTemplate) templates.add(template);
    }
    return rows.concat([...templates]);
  };
}

export type AppointmentWindow =
  | { id: string; publicOnly?: boolean; skipSealed?: boolean }
  | { earliest: number; until?: number; publicOnly?: boolean; skipSealed?: boolean };

export type AppointmentScan = (
  visit: (resource: any) => string | undefined,
  window?: AppointmentWindow,
) => Promise<void>;

export type AgendaScan = (
  req: Request,
  visit: Parameters<AppointmentScan>[0],
  window: AppointmentWindow,
) => Promise<{ actor: Actor; groups: any[]; preferences: any }>;

function agendaWindow(from: number, to: number, id: string | null): AppointmentWindow {
  return id ? { id } : { earliest: from - maxCallMinutes * 60000, until: to };
}

function collect(result: Call[]) {
  const seen = new Set<string>();
  return (r: any) => {
    if (seen.has(r.id) || isMeetingAppointment(r)) return;
    seen.add(r.id);
    const c = fromAppointment(r);
    if (c) result.push(c);
    return c?.series;
  };
}

// Include every editable date, overlapping calls already underway, and
// their templates. The native scan resolves parents in the same snapshot.
export async function readSchedule(scan: AgendaScan, req: Request) {
  const calls: Call[] = [];
  const facts = await scan(req, collect(calls), { earliest: Date.now() - maxCallMinutes * 60000 });
  return { ...facts, calls };
}

export async function readAgenda(
  scan: AgendaScan,
  req: Request,
  from: number,
  to: number,
  id: string | null,
) {
  const rows: Call[] = [];
  const facts = await scan(req, collect(rows), agendaWindow(from, to, id));
  return { ...facts, calls: agendaIndex(rows)(from, to, id) };
}

export function createStore(
  upstream: string,
  _secret?: string,
  scanAppointments?: AppointmentScan,
  fhirFetch?: (path: string, init?: RequestInit) => Promise<Response>,
) {
  const get = async (path: string) => {
    const init: RequestInit = {
      headers: { accept: "application/fhir+json", "cache-control": "no-cache" },
      redirect: "error",
    };
    const r = fhirFetch
      ? await fhirFetch(path, init)
      : await fetch(upstream.replace(/\/$/, "") + "/" + path, init);
    if (path === "Basic/" + catalogID && r.status === 404) return null;
    if (!r.ok) throw Error("Calendar read failed with HTTP " + r.status);
    return r.json() as Promise<any>;
  };

  async function readDirectory() {
    const groups: any[] = [];
    for await (const page of scanPages(
      "Group?_elements=id,name,identifier&_count=500",
      get
    ))
      groups.push(...page);
    return directory(await get("Basic/" + catalogID), groups);
  }

  async function readCalls(query = "", window?: AppointmentWindow) {
    const result: Call[] = [];
    if (scanAppointments) {
      await scanAppointments(collect(result), window);
      return result;
    }
    for await (const page of scanPages("Appointment?_count=500" + excludeMeetingSessions + query, get, 2)) {
      for (const r of page) {
        if (isMeetingAppointment(r)) continue;
        const c = fromAppointment(r);
        if (c) result.push(c);
      }
    }
    return result;
  }

  let index: Promise<Call[]> | undefined;
  let hosts: ReturnType<typeof readDirectory> | undefined;
  const load = () =>
    (hosts ??= readDirectory().catch((e) => {
      hosts = undefined;
      throw e;
    }));
  let ready = false;

  function list(): Promise<Call[]> {
    if (scanAppointments) return readCalls();
    if (index) return index;
    const request = readCalls()
      .catch((e) => {
        if (e instanceof ScanCountMismatch) return readCalls();
        throw e;
      })
      .then((rows) => {
        if (index === request) ready = true;
        return rows;
      })
      .catch((e) => {
        if (index === request) index = undefined;
        throw e;
      });
    return (index = request);
  }

  const pending = new Map<string, Promise<Call[]>>();
  function subset(query: string) {
    const current = pending.get(query);
    if (current) return current;
    const request = readCalls(query).finally(() => {
      if (pending.get(query) === request) pending.delete(query);
    });
    pending.set(query, request);
    return request;
  }

  const agendas = new WeakMap<Call[], ReturnType<typeof agendaIndex>>();

  async function agenda(
    from: number,
    to: number,
    id: string | null,
    options?: { publicOnly?: boolean; skipSealed?: boolean },
  ) {
    if (id && !/^[a-zA-Z0-9.-]{1,64}$/.test(id)) return [];
    if (scanAppointments) {
      const window = agendaWindow(from, to, id);
      const rows = await readCalls("", { ...window, ...options });
      return agendaIndex(rows)(from, to, id);
    }
    if (ready) {
      const rows = await list();
      let lookup = agendas.get(rows);
      if (!lookup) agendas.set(rows, (lookup = agendaIndex(rows)));
      return lookup(from, to, id);
    }
    const query = id
      ? "&_id=" + id
      : "&date=ge" +
        new Date(from - maxCallMinutes * 60000).toISOString() +
        "&date=lt" +
        new Date(to).toISOString();
    const [dates, proposals] = await Promise.all([
      subset("&status=booked,cancelled" + query),
      subset("&status=proposed"),
    ]);
    return dates.concat(proposals);
  }

  /** Date-windowed public feed lookup: uses indexed `appointment_listing`, never full-DB scans. */
  async function feed(cutoff: number, until?: number): Promise<Call[]> {
    if (scanAppointments) {
      const rows = await readCalls("", {
        earliest: cutoff,
        ...(until != null ? { until } : {}),
        publicOnly: true,
        skipSealed: true,
      });
      return rows.filter((c) => !c.isTemplate && c.audience === "public" && Date.parse(c.start) >= cutoff);
    }
    if (ready) {
      return (await list()).filter(
        (c) => !c.isTemplate && c.audience === "public" && Date.parse(c.start) >= cutoff && (until == null || Date.parse(c.start) < until),
      );
    }
    const q =
      "&status=booked,cancelled&date=ge" +
      new Date(cutoff).toISOString() +
      (until != null ? "&date=lt" + new Date(until).toISOString() : "");
    return (await subset(q)).filter((c) => !c.isTemplate && c.audience === "public" && Date.parse(c.start) >= cutoff);
  }

  return {
    list,
    agenda,
    feed,
    owners: async () => (await load()).owners,
    wgm: async () => (await load()).wgm,
    invalidate() {
      pending.clear();
      ready = false;
      index = undefined;
      hosts = undefined;
    },
    replace(rows: Call[]) {
      pending.clear();
      if (!ready) {
        index = undefined;
        return;
      }
      if (!index) return;
      const ids = new Set(rows.map((c) => c.id));
      index = index.then((old) => [
        ...old.filter((c) => !ids.has(c.id)),
        ...rows,
      ]);
    },
  };
}
