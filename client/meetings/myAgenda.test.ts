import { beforeEach, describe, expect, test } from "bun:test";
import { ApiError } from "../api";
import {
  LOCAL_KEY,
  applyPick,
  countPicks,
  createAgendaStore,
  isPlanned,
  mergeAgendas,
  mirrorKey,
  parsePicks,
  type Picks,
} from "./myAgenda";

const mem = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => void mem.set(k, v),
  removeItem: (k: string) => void mem.delete(k),
};
beforeEach(() => mem.clear());

/** In-memory stand-in for the person's own Lists: versioned, If-Match / If-None-Match enforced. */
function fakeServer(initial: Picks = {}) {
  const lists = new Map<string, { ids: string[]; version: number }>();
  for (const [m, ids] of Object.entries(initial)) lists.set(m, { ids, version: 1 });
  const calls: any[] = [];
  let fail: ApiError | undefined;
  let gate: Promise<void> | undefined;
  let loadGate: Promise<void> | undefined;
  const take = () => {
    const e = fail;
    fail = undefined;
    if (e) throw e;
  };
  const out = (l: { ids: string[]; version: number }) => ({ ids: l.ids, version: String(l.version) });
  return {
    calls,
    lists,
    get picks(): Picks {
      return Object.fromEntries([...lists].filter(([, l]) => l.ids.length).map(([m, l]) => [m, l.ids]));
    },
    /** Another device writes first. */
    bump(meeting: string, ids: string[]) {
      const l = lists.get(meeting);
      lists.set(meeting, { ids, version: (l?.version ?? 0) + 1 });
    },
    failNext(e: ApiError) {
      fail = e;
    },
    hold() {
      let release!: () => void;
      gate = new Promise((r) => (release = r));
      return () => {
        gate = undefined;
        release();
      };
    },
    holdLoad() {
      let release!: () => void;
      loadGate = new Promise((r) => (release = r));
      return () => {
        loadGate = undefined;
        release();
      };
    },
    transport: {
      async load() {
        calls.push(["LOAD"]);
        if (loadGate) await loadGate;
        take();
        return new Map([...lists].map(([m, l]) => [m, out(l)]));
      },
      async read(_who: string, meeting: string) {
        calls.push(["READ", meeting]);
        const l = lists.get(meeting);
        return l ? out(l) : null;
      },
      async put(who: string, meeting: string, ids: string[], version?: string) {
        calls.push(["PUT", meeting, ids, version ?? "*", who]);
        if (gate) await gate;
        take();
        const l = lists.get(meeting);
        if (version ? !l || String(l.version) !== version : l) throw new ApiError(412, null);
        const next = { ids: [...ids], version: (l?.version ?? 0) + 1 };
        lists.set(meeting, next);
        return out(next);
      },
    },
  };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("pure helpers", () => {
  test("parse drops malformed entries instead of failing", () => {
    expect(parsePicks({ m1: ["b", "a", "a", 3, "../x"], "bad id": ["x"], m2: [] , m3: "s"})).toEqual({ m1: ["a", "b"] });
    expect(parsePicks(null)).toEqual({});
    expect(parsePicks(["x"])).toEqual({});
  });
  test("apply, merge, count", () => {
    let p = applyPick({}, { meeting: "m1", session: "s1", planned: true });
    p = applyPick(p, { meeting: "m1", session: "s0", planned: true });
    expect(p).toEqual({ m1: ["s0", "s1"] });
    expect(isPlanned(p, "m1", "s1")).toBe(true);
    expect(applyPick(applyPick(p, { meeting: "m1", session: "s0", planned: false }), { meeting: "m1", session: "s1", planned: false })).toEqual({});
    expect(mergeAgendas({ m1: ["a"] }, { m1: ["b", "a"], m2: ["c"] })).toEqual({ m1: ["a", "b"], m2: ["c"] });
    expect(countPicks({ m1: ["a", "b"], m2: ["c"] })).toBe(3);
  });
});

describe("agenda store", () => {
  test("signed out: picks live in localStorage only", async () => {
    const server = fakeServer();
    const store = createAgendaStore(server.transport);
    await store.attach("");
    store.toggle({ meeting: "m1", session: "s1", planned: true });
    expect(store.get().picks).toEqual({ m1: ["s1"] });
    expect(JSON.parse(mem.get(LOCAL_KEY)!)).toEqual({ m1: ["s1"] });
    expect(server.calls).toEqual([]);
    store.toggle({ meeting: "m1", session: "s1", planned: false });
    expect(mem.has(LOCAL_KEY)).toBe(false);
  });

  test("signing in merges signed-out picks once, clears them, and toasts", async () => {
    mem.set(LOCAL_KEY, JSON.stringify({ m1: ["s1"], m2: ["x"] }));
    const server = fakeServer({ m1: ["s9"] });
    const toasts: string[] = [];
    const store = createAgendaStore(server.transport, (m) => toasts.push(m));
    await store.attach("p1");
    expect(store.get()).toMatchObject({ owner: "p1", mode: "account", ready: true, picks: { m1: ["s1", "s9"], m2: ["x"] } });
    expect(server.picks).toEqual({ m1: ["s1", "s9"], m2: ["x"] });
    expect(mem.has(LOCAL_KEY)).toBe(false);
    expect(JSON.parse(mem.get(mirrorKey("p1"))!)).toEqual({ m1: ["s1", "s9"], m2: ["x"] });
    expect(toasts).toEqual(["Saved 2 picks to your account"]);
    // A later visit has nothing left to merge.
    const puts = server.calls.filter((c) => c[0] === "PUT");
    expect(puts.map((c) => [c[1], c[3]])).toEqual([["m1", "1"], ["m2", "*"]]);
    const again = createAgendaStore(server.transport, (m) => toasts.push(m));
    await again.attach("p1");
    expect(server.calls.filter((c) => c[0] === "PUT").length).toBe(2);
  });

  test("the account mirror paints first, then the server copy wins", async () => {
    mem.set(mirrorKey("p1"), JSON.stringify({ m1: ["old"] }));
    const server = fakeServer({ m1: ["new"] });
    const store = createAgendaStore(server.transport);
    const pending = store.attach("p1");
    expect(store.get()).toMatchObject({ picks: { m1: ["old"] }, ready: false });
    await pending;
    expect(store.get()).toMatchObject({ picks: { m1: ["new"] }, ready: true });
  });

  test("toggles are optimistic, sent in order, and queued changes survive each reply", async () => {
    const server = fakeServer();
    const store = createAgendaStore(server.transport);
    await store.attach("p1");
    const release = server.hold();
    store.toggle({ meeting: "m1", session: "a", planned: true });
    store.toggle({ meeting: "m1", session: "b", planned: true });
    store.toggle({ meeting: "m1", session: "a", planned: false });
    expect(store.get().picks).toEqual({ m1: ["b"] });
    release();
    await settle();
    await settle();
    await settle();
    expect(server.calls.filter((c) => c[0] === "PUT").map((c) => [c[2], c[3]])).toEqual([[["a"], "*"], [["a", "b"], "1"], [["b"], "2"]]);
    expect(store.get().picks).toEqual({ m1: ["b"] });
    expect(server.picks).toEqual({ m1: ["b"] });
  });

  test("a failed save reloads the server copy and says so", async () => {
    const server = fakeServer({ m1: ["keep"] });
    const toasts: [string, string | undefined][] = [];
    const store = createAgendaStore(server.transport, (m, k) => toasts.push([m, k]));
    await store.attach("p1");
    server.failNext(new ApiError(500, null));
    store.toggle({ meeting: "m1", session: "lost", planned: true });
    expect(store.get().picks).toEqual({ m1: ["keep", "lost"] });
    await settle();
    await settle();
    expect(store.get().picks).toEqual({ m1: ["keep"] });
    expect(toasts[0]).toEqual(["Couldn’t save your agenda. Try again.", "error"]);
  });

  test("a 412 re-reads the meeting's List and applies the change on top, once", async () => {
    const server = fakeServer({ m1: ["a"] });
    const store = createAgendaStore(server.transport);
    await store.attach("p1");
    server.bump("m1", ["a", "phone"]); // written from another device after our load
    store.toggle({ meeting: "m1", session: "b", planned: true });
    await settle();
    await settle();
    await settle();
    const puts = server.calls.filter((c) => c[0] === "PUT");
    expect(puts.map((c) => c[3])).toEqual(["1", "2"]);
    expect(server.calls.some((c) => c[0] === "READ" && c[1] === "m1")).toBe(true);
    expect(server.picks.m1).toEqual(["a", "b", "phone"]);
    expect(store.get().picks.m1).toEqual(["a", "b", "phone"]);
  });

  test("a List write refused later (no native engine) moves the list into this browser", async () => {
    const server = fakeServer();
    const store = createAgendaStore(server.transport);
    await store.attach("p1");
    server.failNext(new ApiError(403, null));
    store.toggle({ meeting: "m1", session: "s1", planned: true });
    await settle();
    await settle();
    expect(store.get()).toMatchObject({ mode: "local", picks: { m1: ["s1"] } });
    expect(JSON.parse(mem.get(mirrorKey("p1"))!)).toEqual({ m1: ["s1"] });
  });

  test("a server without agenda storage keeps the account's list in this browser", async () => {
    mem.set(LOCAL_KEY, JSON.stringify({ m1: ["anon"] }));
    const server = fakeServer();
    server.failNext(new ApiError(403, null));
    const store = createAgendaStore(server.transport);
    await store.attach("p1");
    expect(store.get()).toMatchObject({ mode: "local", ready: true, picks: { m1: ["anon"] } });
    store.toggle({ meeting: "m1", session: "s2", planned: true });
    expect(server.calls.some((c) => c[0] === "PUT")).toBe(false);
    expect(JSON.parse(mem.get(mirrorKey("p1"))!)).toEqual({ m1: ["anon", "s2"] });
    expect(mem.has(LOCAL_KEY)).toBe(false);
  });

  test("toggles made while attach() is in flight are preserved and saved after load finishes", async () => {
    const server = fakeServer({ m1: ["existing"] });
    const releaseLoad = server.holdLoad();
    const store = createAgendaStore(server.transport);
    const attaching = store.attach("p1");
    // Toggle while transport.load() is still in flight
    store.toggle({ meeting: "m1", session: "added-early", planned: true });
    expect(store.get().picks).toEqual({ m1: ["added-early"] });
    // Must not issue a PUT before load() settles
    expect(server.calls.filter((c) => c[0] === "PUT")).toEqual([]);
    releaseLoad();
    await attaching;
    await settle();
    await settle();
    expect(store.get().ready).toBe(true);
    expect(store.get().picks).toEqual({ m1: ["added-early", "existing"] });
    expect(server.picks).toEqual({ m1: ["added-early", "existing"] });
    // PUT used loaded version "1", not "*"
    expect(server.calls.filter((c) => c[0] === "PUT").map((c) => [c[2], c[3]])).toEqual([
      [["added-early", "existing"], "1"],
    ]);
  });

  test("a transient write error drops only the failed change and still saves remaining queued picks", async () => {
    const server = fakeServer({ m1: ["keep"] });
    const toasts: [string, string | undefined][] = [];
    const store = createAgendaStore(server.transport, (m, k) => toasts.push([m, k]));
    await store.attach("p1");
    const release = server.hold();
    server.failNext(new ApiError(500, null));
    store.toggle({ meeting: "m1", session: "fails", planned: true });
    store.toggle({ meeting: "m2", session: "survives", planned: true });
    release();
    await settle();
    await settle();
    await settle();
    expect(toasts).toEqual([["Couldn’t save your agenda. Try again.", "error"]]);
    expect(server.picks).toEqual({ m1: ["keep"], m2: ["survives"] });
    expect(store.get().picks).toEqual({ m1: ["keep"], m2: ["survives"] });
  });
});
