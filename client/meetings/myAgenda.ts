// "My agenda": the sessions a person plans to attend, per meeting.
//
// Signed out: kept in localStorage["stoke.meetings.agenda"].
// Signed in (GitHub or a demo account): one plain FHIR List per meeting
// (src/meetings/agendaList.ts), stored in the person's private "user:<id>" scope,
// where row-level security hides it from everyone else. Loaded with one search
// (List?code=…|meeting-my-agenda), saved with PUT List/<id> and If-Match /
// If-None-Match. localStorage["stoke.meetings.agenda:<who>"] only mirrors the
// account copy for an instant first paint. On first load while signed in, any
// signed-out picks are merged into the account once and the signed-out list is
// cleared. Signing out never copies an account's picks back into the browser.
// Servers that refuse List writes (no native engine) keep the list in the browser.
//
// Changes are optimistic and sent one at a time; each server reply is the new
// base, with still-queued changes re-applied on top. A 412 (changed elsewhere)
// re-reads that meeting's List and applies the change once more.

import { ApiError, all, read, write } from "../api";
import { CS_MEETING_LIST } from "../../src/meetings/model";
import { MY_AGENDA_LIST_CODE, fromMyAgendaList, myAgendaListId, toMyAgendaList } from "../../src/meetings/agendaList";

export type Picks = Record<string, string[]>;
export type PickChange = { meeting: string; session: string; planned: boolean };

export const LOCAL_KEY = "stoke.meetings.agenda";
export const mirrorKey = (who: string) => `${LOCAL_KEY}:${who}`;
const ID = /^[A-Za-z0-9.-]{1,64}$/;

// ---------- Pure helpers ----------

/** Lenient parse of stored picks: drops anything malformed instead of failing. */
export function parsePicks(value: unknown): Picks {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Picks = {};
  for (const [m, ids] of Object.entries(value as Record<string, unknown>)) {
    if (!ID.test(m) || !Array.isArray(ids)) continue;
    const list = [...new Set(ids.filter((x): x is string => typeof x === "string" && ID.test(x)))].sort();
    if (list.length) out[m] = list;
  }
  return out;
}

export function applyPick(picks: Picks, change: PickChange): Picks {
  const cur = new Set(picks[change.meeting] ?? []);
  if (change.planned) cur.add(change.session);
  else cur.delete(change.session);
  const next = { ...picks };
  if (cur.size) next[change.meeting] = [...cur].sort();
  else delete next[change.meeting];
  return next;
}

export function mergeAgendas(a: Picks, b: Picks): Picks {
  const out: Record<string, string[]> = {};
  for (const src of [a, b]) for (const [m, ids] of Object.entries(src)) out[m] = [...(out[m] ?? []), ...ids];
  return parsePicks(out);
}

export function countPicks(picks: Picks): number {
  return Object.values(picks).reduce((n, ids) => n + ids.length, 0);
}

export function isPlanned(picks: Picks, meeting: string, session: string): boolean {
  return picks[meeting]?.includes(session) ?? false;
}

// ---------- Storage ----------

interface Storage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}
const storage = (): Storage | undefined => (typeof localStorage === "undefined" ? undefined : localStorage);
function readLocal(key: string): Picks {
  try {
    return parsePicks(JSON.parse(storage()?.getItem(key) ?? "{}"));
  } catch {
    return {};
  }
}
function writeLocal(key: string, picks: Picks) {
  try {
    if (countPicks(picks)) storage()?.setItem(key, JSON.stringify(picks));
    else storage()?.removeItem(key);
  } catch {
    /* storage full or disabled: the in-memory list still works for this visit */
  }
}

// ---------- Store ----------

export type AgendaMode = "local" | "account";
export interface AgendaState {
  owner: string;
  mode: AgendaMode;
  picks: Picks;
  /** True once the account copy has been read (always true in local mode). */
  ready: boolean;
}

export type StoredList = { ids: string[]; version?: string };
export type Transport = {
  /** Every My agenda List the viewer can read (row-level security: only their own). */
  load(): Promise<Map<string, StoredList>>;
  /** One meeting's List, or null when there is none. */
  read(who: string, meeting: string): Promise<StoredList | null>;
  /** Create (no version) or update (version) one meeting's List. */
  put(who: string, meeting: string, ids: string[], version?: string): Promise<StoredList>;
};

const listSearch = `List?code=${encodeURIComponent(`${CS_MEETING_LIST}|${MY_AGENDA_LIST_CODE}`)}&_count=100`;
const stored = (r: any): StoredList | undefined => {
  const p = fromMyAgendaList(r);
  return p && { ids: p.sessionIds, ...(p.version ? { version: p.version } : {}) };
};
export const fhirTransport: Transport = {
  async load() {
    const out = new Map<string, StoredList>();
    for (const r of await all<any>(listSearch)) {
      const p = fromMyAgendaList(r);
      if (p) out.set(p.meetingId, { ids: p.sessionIds, ...(p.version ? { version: p.version } : {}) });
    }
    return out;
  },
  async read(who, meeting) {
    try {
      return stored(await read<any>(`List/${myAgendaListId(who, meeting)}`)) ?? null;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 410)) return null;
      throw e;
    }
  },
  async put(who, meeting, ids, version) {
    const body = toMyAgendaList({ who, meetingId: meeting, sessionIds: ids });
    const r = await write<any>("PUT", `List/${body.id}`, body, version ? { "if-match": `W/"${version}"` } : { "if-none-match": "*" });
    return stored(r) ?? { ids: [...new Set(ids)].sort(), version };
  },
};

/** Statuses meaning "this server keeps no personal Lists": fall back to the browser. */
const NO_ACCOUNT_STORAGE = [401, 403, 404, 405, 501];

export function createAgendaStore(transport: Transport = fhirTransport, toast: (m: string, k?: "success" | "error") => void = () => {}) {
  let state: AgendaState = { owner: "", mode: "local", picks: readLocal(LOCAL_KEY), ready: true };
  /** The last server copy per meeting (ids and version). */
  let server = new Map<string, StoredList>();
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  const set = (patch: Partial<AgendaState>) => {
    state = { ...state, ...patch };
    writeLocal(state.owner ? mirrorKey(state.owner) : LOCAL_KEY, state.picks);
    emit();
  };
  const serverPicks = (): Picks => {
    const out: Picks = {};
    for (const [m, l] of server) if (l.ids.length) out[m] = l.ids;
    return parsePicks(out);
  };
  let queue: PickChange[] = [];
  let running = false;
  let attaching = false;
  let generation = 0;

  /** Save one meeting: PUT on the known version; on 412 re-read and try once more. */
  async function save(meeting: string, next: (ids: string[]) => string[]) {
    const who = state.owner;
    let cur = server.get(meeting);
    for (let attempt = 0; ; attempt++) {
      const ids = parsePicks({ [meeting]: next(cur?.ids ?? []) })[meeting] ?? [];
      if (cur && JSON.stringify(ids) === JSON.stringify(cur.ids)) return;
      if (!cur && !ids.length) return;
      try {
        server.set(meeting, await transport.put(who, meeting, ids, cur?.version));
        return;
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 412) || attempt > 0) throw e;
        cur = (await transport.read(who, meeting)) ?? undefined;
        if (cur) server.set(meeting, cur);
        else server.delete(meeting);
      }
    }
  }

  function toLocal() {
    const anonymous = readLocal(LOCAL_KEY);
    set({ mode: "local", ready: true, picks: mergeAgendas(anonymous, state.picks) });
    if (countPicks(anonymous)) storage()?.removeItem(LOCAL_KEY);
  }

  async function drain(gen: number) {
    if (running || attaching) return;
    running = true;
    try {
      while (queue.length && gen === generation) {
        const change = queue[0];
        try {
          await save(change.meeting, (ids) => applyPick({ [change.meeting]: ids }, change)[change.meeting] ?? []);
          if (gen !== generation) return;
          queue.shift();
          set({ picks: queue.reduce(applyPick, serverPicks()) });
        } catch (e) {
          if (gen !== generation) return;
          if (e instanceof ApiError && NO_ACCOUNT_STORAGE.includes(e.status)) {
            // This server keeps no personal Lists: keep everything in this browser.
            queue = [];
            toLocal();
            return;
          }
          // Drop only the failed change; preserve any other queued picks so a single
          // transient error does not wipe out unrelated toggles waiting behind it.
          queue.shift();
          toast(e instanceof ApiError && e.status === 412 ? "Your agenda changed elsewhere. Showing the latest." : "Couldn’t save your agenda. Try again.", "error");
          try {
            server = await transport.load();
            if (gen !== generation) return;
            set({ picks: queue.reduce(applyPick, serverPicks()) });
          } catch {
            if (gen !== generation) return;
            set({ picks: queue.reduce(applyPick, serverPicks()) });
            // Server unreachable: stop draining for now rather than erroring every remaining pick.
            break;
          }
        }
      }
    } finally {
      running = false;
    }
  }

  return {
    get: () => state,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    /** Pick where to keep the list. Account changes reload the page, so this settles once per visit. */
    async attach(owner: string) {
      if (owner === state.owner && (owner ? state.mode === "account" || state.ready : state.mode === "local")) return;
      const gen = ++generation;
      queue = [];
      server = new Map();
      attaching = false;
      if (!owner) {
        state = { owner: "", mode: "local", picks: readLocal(LOCAL_KEY), ready: true };
        emit();
        return;
      }
      attaching = true;
      state = { owner, mode: "account", picks: readLocal(mirrorKey(owner)), ready: false };
      emit();
      try {
        server = await transport.load();
        if (gen !== generation) return;
        const anonymous = readLocal(LOCAL_KEY);
        const n = countPicks(anonymous);
        if (n) {
          for (const [meeting, ids] of Object.entries(anonymous)) {
            await save(meeting, (cur) => [...cur, ...ids]);
            if (gen !== generation) return;
          }
          storage()?.removeItem(LOCAL_KEY);
          toast(`Saved ${n} ${n === 1 ? "pick" : "picks"} to your account`);
        }
        attaching = false;
        // Preserve any toggles made while attach() was in flight on top of the server snapshot.
        set({ picks: queue.reduce(applyPick, serverPicks()), ready: true });
        if (queue.length) void drain(gen);
      } catch (e) {
        if (gen !== generation) return;
        attaching = false;
        if (e instanceof ApiError && NO_ACCOUNT_STORAGE.includes(e.status)) {
          queue = [];
          return toLocal();
        }
        set({ ready: true });
        if (queue.length) void drain(gen);
      }
    },
    /** Re-read the browser copy (another tab changed it). */
    refreshLocal() {
      if (state.mode !== "local") return;
      state = { ...state, picks: readLocal(state.owner ? mirrorKey(state.owner) : LOCAL_KEY) };
      emit();
    },
    toggle(change: PickChange) {
      set({ picks: applyPick(state.picks, change) });
      if (state.mode !== "account") return;
      queue.push(change);
      if (!attaching) void drain(generation);
    },
  };
}
