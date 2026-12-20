import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { decodeWsFrame, encodeWsMeta, encodeWsSync, WS_SYNC_STEP1, WS_SYNC_STEP2, WS_SYNC_UPDATE } from "../live/doc";
import { CoSession, mergeStructuredFields, seedDoc, snapshotStructuredFields } from "./coedit";
import { compositionToPage, pageComposition } from "./model";
import { applyData, docHash, richFieldUrl, structuredToSections, type StructuredData } from "./structured";
import { fieldAnswers, readableStructuredDoc, seedStructuredDoc, setAnswers } from "./structuredDoc";

function makeStructuredPage(id: string, title: string, summary: string, tags: string[], versionId = "1") {
  const data: StructuredData = {
    form: "wg-minutes",
    qr: {
      resourceType: "QuestionnaireResponse",
      id: "page-answers",
      status: "completed",
      questionnaire: "http://example.org/Questionnaire/wg-minutes",
      item: [
        {
          linkId: "summary",
          text: "Summary",
          extension: [{ url: richFieldUrl, valueBoolean: true }],
          answer: summary ? [{ valueString: summary }] : [],
        },
        {
          linkId: "tags",
          text: "Tags",
          answer: tags.map((valueString) => ({ valueString })),
        },
      ],
    },
  };
  const sections = structuredToSections(data, "", "");
  const raw = applyData(
    {
      ...pageComposition({ space: "g-1", title, sections, structured: data }),
      id,
      meta: { versionId },
    },
    data,
  );
  return compositionToPage(raw);
}

describe("CoSession R3 regressions (C4, H3)", () => {
  test("C4: typing through a checkpoint and server restart does not duplicate text", () => {
    const s = new CoSession("p1", { id: "alice", name: "Alice" }) as any;
    s.base = { ref: "Composition/p1/_history/1", title: "Notes", text: "A" };
    s.baseHash = docHash("Notes", "A", null);
    s.makeDoc(seedDoc("Notes", "A", "lin-1"));
    s.saved = s.synced = { title: "Notes", text: "A" };
    s.recordSnap(s.baseHash, "Notes", "A", undefined);

    // Fake open socket so flush() records snapshot and sends
    const sent: Uint8Array[] = [];
    const listeners = new Map<string, ((ev: any) => void)[]>();
    const fakeWs = {
      readyState: WebSocket.OPEN,
      binaryType: "arraybuffer",
      send(buf: Uint8Array) { sent.push(buf); },
      close() {},
      addEventListener(ev: string, fn: (e: any) => void) {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
      },
    };
    const emit = (ev: string, payload: any) => {
      for (const fn of listeners.get(ev) ?? []) fn(payload);
    };
    // Wire handlers directly via private connectSocket-equivalent setup
    s.ws = fakeWs;
    s.joined = true;
    s.serverLineage = "lin-1";

    // User types " hello" -> flushes to server (records snapshot for "A hello")
    s.text.insert(1, " hello");
    s.flush();
    expect(sent.length).toBe(1);
    const savedHash = docHash("Notes", "A hello", null);

    // User keeps typing " world" BEFORE checkpoint arrives (so page is still dirty!)
    s.text.insert(7, " world");
    expect(s.text.toString()).toBe("A hello world");

    // Simulate checkpoint for "A hello" arriving while dirty
    const matched = s.recentSnaps.get(savedHash);
    expect(matched?.text).toBe("A hello");
    // Advance saved via checkpoint hash lookup (as connectSocket does)
    s.baseHash = savedHash;
    if (matched) {
      s.saved = { title: matched.title, text: matched.text };
    }

    // Now simulate server restart (new lineage "lin-2") seeded with "A hello"
    const serverYdoc = new Y.Doc();
    Y.applyUpdate(serverYdoc, seedDoc("Notes", "A hello", "lin-2"));
    const serverState = Y.encodeStateAsUpdate(serverYdoc);

    // Trigger the same welcome + STEP2 handler logic by stubbing WebSocket constructor
    const origWS = globalThis.WebSocket;
    const origLocation = (globalThis as any).location;
    (globalThis as any).location = { protocol: "http:", host: "127.0.0.1:1" };
    (globalThis as any).WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      send(b: Uint8Array) { sent.push(b); }
      close() {}
      addEventListener(ev: string, fn: (e: any) => void) {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
      }
    };
    try {
      s.connectSocket();
      const toBuf = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength);
      emit("message", {
        data: toBuf(encodeWsMeta({ type: "welcome", lineage: "lin-2", base: "Composition/p1-draft/_history/2", hash: savedHash, editors: 1 })),
      });
      emit("message", { data: toBuf(encodeWsSync(WS_SYNC_STEP2, serverState)) });
      emit("message", { data: toBuf(encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(serverYdoc))) });
      expect(s.text.toString()).toBe("A hello world");
      expect(s.text.toString()).not.toContain("hello hello");
    } finally {
      globalThis.WebSocket = origWS;
      (globalThis as any).location = origLocation;
      serverYdoc.destroy();
      s.ydoc.destroy();
    }
  });

  test("H3: restoreVersion works on structured pages by comparing reviewMarkdown and restoring fields", () => {
    const v1 = makeStructuredPage("p-struct", "Minutes v1", "Original notes", ["alpha"], "1");
    const v2 = makeStructuredPage("p-struct", "Minutes v2", "Updated notes", ["alpha", "beta"], "2");

    const s = new CoSession("p-struct", { id: "alice", name: "Alice" }) as any;
    s.page = v2;
    const v2Data = (v2.raw.contained?.[0] && { form: "wg-minutes", qr: v2.raw.contained[0] }) as StructuredData;
    s.makeDoc(seedDoc(v2.title, "", "lin-1", v2Data));

    const expected = { title: s.title, markdown: readableStructuredDoc(s.ydoc)! };
    expect(s.text.toString()).toBe("");
    expect(expected.markdown).toContain("Updated notes");

    // Restoring v1 must succeed and update native Y.Map("fields") + title
    s.restoreVersion(v1, expected);
    expect(s.title).toBe("Minutes v1");
    expect((s.fields.get("summary") as Y.Text).toString()).toBe("Original notes");
    expect(fieldAnswers(s.ydoc, "tags")).toEqual([{ valueString: "alpha" }]);
    s.ydoc.destroy();
  });
});

describe("CoSession Cycle 2 regressions", () => {
  const real = { WebSocket: globalThis.WebSocket, location: (globalThis as any).location, fetch: globalThis.fetch };
  let sockets: FakeSocket[] = [];
  let sessions: any[] = [];
  class FakeSocket {
    static OPEN = 1;
    readyState = 1;
    binaryType = "arraybuffer";
    sent: Uint8Array[] = [];
    private on = new Map<string, ((e: any) => void)[]>();
    constructor(readonly url: string) { sockets.push(this); }
    send(b: Uint8Array) { this.sent.push(b); }
    close() { this.readyState = 3; }
    addEventListener(ev: string, fn: (e: any) => void) { this.on.set(ev, [...(this.on.get(ev) ?? []), fn]); }
    emit(ev: string, e: any = {}) { for (const fn of this.on.get(ev) ?? []) fn(e); }
    receive(...frames: Uint8Array[]) { for (const f of frames) this.emit("message", { data: new Uint8Array(f) }); }
    drop() { this.readyState = 3; this.emit("close", { code: 1006 }); }
    /** The sync frames sent so far, by subtag; clears them. */
    sync() { const f = this.sent.map((b) => decodeWsFrame(b)).flatMap((x) => (x?.kind === "sync" ? [x] : [])); this.sent = []; return f; }
  }
  beforeEach(() => {
    sockets = []; sessions = [];
    (globalThis as any).location = { protocol: "http:", host: "127.0.0.1:1" };
    (globalThis as any).WebSocket = FakeSocket;
  });
  afterEach(() => {
    for (const s of sessions) {
      s.closed = true;
      clearTimeout(s.flushTimer); clearTimeout(s.resyncTimer); clearTimeout(s.reconnectTimer); clearTimeout(s.sendAwarenessTimer);
      s.awareness.destroy(); s.ydoc.destroy();
    }
    globalThis.WebSocket = real.WebSocket;
    (globalThis as any).location = real.location;
    globalThis.fetch = real.fetch;
  });
  /** A session as start() leaves it: its own copy of the saved page, not yet connected. */
  const session = (text: string, structured?: StructuredData) => {
    const s = new CoSession("p1", { id: "alice", name: "Alice" }) as any;
    sessions.push(s);
    s.page = { id: "p1", title: "Notes", status: "final", sections: [], raw: {} };
    s.base = { ref: "Composition/p1/_history/1", title: "Notes", text };
    s.makeDoc(seedDoc("Notes", text, s.lineage, structured));
    s.baseHash = s.currentHash();
    s.saved = s.synced = { title: "Notes", text };
    s.savedFields = snapshotStructuredFields(s.ydoc);
    s.recordCurrentSnap();
    return s;
  };
  const room = (text: string, structured?: StructuredData) => {
    const ydoc = new Y.Doc();
    ydoc.getMap("meta").set("title", "Notes");
    if (structured) seedStructuredDoc(ydoc, structured);
    else ydoc.getText("markdown").insert(0, text);
    return ydoc;
  };
  const welcome = (lineage: string, text: string, v = 1) =>
    encodeWsMeta({ type: "welcome", lineage, base: `Composition/p1/_history/${v}`, hash: docHash("Notes", text, null), editors: 1 });
  const step2 = (d: Y.Doc) => encodeWsSync(WS_SYNC_STEP2, Y.encodeStateAsUpdate(d));
  const step1 = (d: Y.Doc) => encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(d));
  const join = (s: any, text: string) => {
    const server = room(text);
    s.connectSocket();
    const ws = sockets.at(-1)!;
    ws.receive(welcome("lin-server", text), step2(server), step1(server));
    ws.sync();
    return { server, ws };
  };

  test("H2: a connection lost between welcome and STEP2 doesn't claim the lineage, and duplicates nothing", () => {
    const text = "Body line\n";
    const s = session(text);
    const own = s.lineage;
    const server = room(text);
    s.connectSocket();
    sockets[0].receive(welcome("lin-server", text, 5));
    sockets[0].drop();
    expect(s.serverLineage).toBeUndefined();
    expect([s.lineage, s.base.ref]).toEqual([own, "Composition/p1/_history/1"]);

    s.text.insert(s.text.length, "Offline\n");
    s.connectSocket();
    const ws = sockets[1];
    const claimed = new URL(ws.url).searchParams.get("lineage");
    expect(claimed).toBeNull();
    // The server's side of wsHandlers.open: the state unless the lineage was claimed, then its vector.
    ws.receive(welcome("lin-server", text, 5), ...(claimed === "lin-server" ? [] : [step2(server)]), step1(server));
    for (const f of ws.sync()) if (f.subtag !== WS_SYNC_STEP1) Y.applyUpdate(server, f.payload);
    expect(s.text.toString()).toBe("Body line\nOffline\n");
    expect(server.getText("markdown").toString()).toBe("Body line\nOffline\n");
    expect([s.serverLineage, s.lineage, s.base.ref]).toEqual(["lin-server", "lin-server", "Composition/p1/_history/5"]);

    ws.drop();
    s.connectSocket();
    expect(new URL(sockets[2].url).searchParams.get("lineage")).toBe("lin-server");
  });

  test("a restarted server that already has a peer's copy of our text gets only what it lacks", () => {
    const s = session("");
    const { server, ws } = join(s, "");
    // Two people's text, never saved: "hello there" arrives, then we add to it.
    server.getText("markdown").insert(0, "hello there");
    ws.receive(encodeWsSync(WS_SYNC_UPDATE, Y.encodeStateAsUpdate(server)));
    s.publishedHash = ""; s.tick();
    s.text.insert(6, "brave ");
    ws.drop();
    s.connectSocket();
    const restarted = room("hello there"); // the peer reconnected first
    sockets.at(-1)!.receive(welcome("lin-new", ""), step2(restarted), step1(restarted));
    expect(s.text.toString()).toBe("hello brave there");
  });

  test("M1: someone else's checkpoint doesn't cancel the retry of a refused update", async () => {
    const s = session("Base");
    const { server, ws } = join(s, "Base");
    s.text.insert(4, " refused");
    s.flush();
    expect(ws.sync().map((f) => f.subtag)).toEqual([WS_SYNC_UPDATE]);
    ws.receive(encodeWsMeta({ type: "error", status: 429, message: "Rate limit exceeded" }));
    ws.receive(encodeWsMeta({ type: "checkpoint", base: "Composition/p1-draft/_history/2", hash: docHash("Notes", "Base", null) }));
    expect(s.state.dirty).toBe(true);
    await Bun.sleep(600);
    expect(ws.sync().map((f) => f.subtag)).toEqual([WS_SYNC_STEP1]);
    ws.receive(step1(server));
    for (const f of ws.sync()) Y.applyUpdate(server, f.payload);
    expect(server.getText("markdown").toString()).toBe("Base refused");
    // A save of exactly our text is the evidence that ends it.
    ws.receive(encodeWsMeta({ type: "error", status: 429, message: "Rate limit exceeded" }));
    ws.receive(encodeWsMeta({ type: "checkpoint", base: "Composition/p1-draft/_history/3", hash: docHash("Notes", "Base refused", null) }));
    expect(s.resyncTimer).toBeUndefined();
  });

  test("M2: a failed discard keeps unsent typing and sends it; nothing is sent while discarding", async () => {
    const s = session("Base");
    const { ws } = join(s, "Base");
    let answer!: (r: Response) => void;
    (globalThis as any).fetch = () => new Promise<Response>((r) => { answer = r; });
    s.text.insert(4, " unsent");
    const discarding = s.discard().then(() => "done", () => "failed");
    for (let i = 0; i < 50 && !answer; i++) await Bun.sleep(2);
    s.flush();
    expect(ws.sync()).toEqual([]);
    answer(Response.json({ resourceType: "OperationOutcome", issue: [{ diagnostics: "Unavailable" }] }, { status: 422 }));
    expect(await discarding).toBe("failed");
    await Bun.sleep(80);
    const sent = ws.sync();
    expect(sent.map((f) => f.subtag).sort()).toEqual([WS_SYNC_STEP1, WS_SYNC_UPDATE]);
    const server = room("");
    Y.applyUpdate(s.ydoc, Y.encodeStateAsUpdate(server));
    expect(s.discarded).toBe(false);
  });

  const formData = (version: string, items: any[]): StructuredData => ({
    form: "wg-minutes",
    qr: { resourceType: "QuestionnaireResponse", id: "page-answers", status: "completed", questionnaire: `http://example.org/Questionnaire/wg-minutes|${version}`, item: items },
  });
  const pageWith = (data: StructuredData) =>
    compositionToPage(applyData({ ...pageComposition({ space: "g-1", title: "Old", sections: structuredToSections(data) }), id: "p1", meta: { versionId: "1" } }, data));
  const item = (linkId: string, ...answer: any[]) => ({ linkId, text: linkId, ...(answer.length ? { answer } : {}) });

  test("M4: restoring a version from before a field existed keeps that field's answer, as previewed", () => {
    const s = session("", formData("2", [item("tags", { valueString: "now" }), item("cleared", { valueString: "x" }), item("added", { valueString: "keep me" })]));
    const old = pageWith(formData("1", [item("tags", { valueString: "then" }), item("cleared")]));
    const preview = s.previewRestore(old);
    s.restoreVersion(old, { title: s.title, markdown: s.reviewMarkdown() });
    expect(fieldAnswers(s.ydoc, "tags")).toEqual([{ valueString: "then" }]);
    expect(fieldAnswers(s.ydoc, "cleared")).toEqual([]);
    expect(fieldAnswers(s.ydoc, "added")).toEqual([{ valueString: "keep me" }]);
    expect(preview).toEqual({ title: s.title, markdown: s.reviewMarkdown() });
  });

  test("M4: a restore that would lose an answer is refused and changes nothing", () => {
    const s = session("", formData("2", [item("tags", { valueString: "now" })]));
    const before = s.currentHash();
    const refuse = (data: StructuredData, why: RegExp) => {
      expect(() => s.restoreVersion(pageWith(data), { title: s.title, markdown: s.reviewMarkdown() })).toThrow(why);
      expect(s.currentHash()).toBe(before);
    };
    refuse(formData("1", [item("tags", { valueInteger: 4 })]), /no longer fits/);
    refuse(formData("1", [item("tags", { valueString: "then" }), item("removed", { valueString: "x" })]), /“removed” no longer fits/);
    refuse({ ...formData("2", [item("tags")]), form: "other" }, /same form/);
    // The same form version always fits, whichever kind of answer an open choice holds.
    s.restoreVersion(pageWith(formData("2", [item("tags", { valueCoding: { code: "c" } })])), { title: s.title, markdown: s.reviewMarkdown() });
    expect(fieldAnswers(s.ydoc, "tags")).toEqual([{ valueCoding: { code: "c" } }]);
  });

  test("C3 M3: an old answer is restored only to a field that takes it", () => {
    const fieldsOf = (old: any, now: any, definition?: any, how: "page" | "server" = "page") => {
      const q = definition && {
        resourceType: "Questionnaire", url: "http://example.org/Questionnaire/wg-minutes", version: "2", status: "active",
        item: [{ linkId: "x", text: "X", ...definition }],
      };
      const s = session("", { ...formData("2", [item("x", ...now)]), ...(how === "page" && q ? { schema: q } : {}) });
      const form = how === "server" ? q : undefined;
      const prior = pageWith(formData("1", [item("x", ...old)]));
      const before = s.currentHash();
      try {
        s.restoreVersion(prior, { title: s.title, markdown: s.reviewMarkdown() }, form);
      } catch (e) {
        expect(s.currentHash()).toBe(before);
        expect(() => s.previewRestore(prior, form)).toThrow((e as Error).message);
        return (e as Error).message.match(/no longer fits|could not be checked/)![0];
      }
      return fieldAnswers(s.ydoc, "x");
    };
    const seven = { valueInteger: 7 }, a = { valueString: "a" }, b = { valueString: "b" };
    for (const how of ["page", "server"] as const) {
      expect(fieldsOf([seven], [], { type: "boolean" }, how)).toBe("no longer fits");
      expect(fieldsOf([seven], [], { type: "integer" }, how)).toEqual([seven]);
      // C4 M2: limits that the form sets now.
      expect(fieldsOf([{ valueString: "older" }], [], { type: "string", maxLength: 3 }, how)).toBe("no longer fits");
      expect(fieldsOf([a, { valueString: "older" }], [a], { type: "string", repeats: true, maxLength: 3 }, how)).toBe("no longer fits");
      expect(fieldsOf([a, b], [], { type: "string", repeats: true, maxLength: 3 }, how)).toEqual([a, b]);
      expect(fieldsOf([{ valueUri: "example" }], [], { type: "url" }, how)).toBe("no longer fits");
      expect(fieldsOf([a, b], [a], { type: "string" }, how)).toBe("no longer fits");
      expect(fieldsOf([a, b], [], { type: "string", repeats: true }, how)).toEqual([a, b]);
      expect(fieldsOf([a], [], { type: "choice", answerOption: [b] }, how)).toBe("no longer fits");
      expect(fieldsOf([a], [], { type: "open-choice", answerOption: [b] }, how)).toEqual([a]);
      expect(fieldsOf([], [seven], { type: "boolean" }, how)).toEqual([]);
    }
    // Without the form there is only the draft's own answer to go by.
    expect(fieldsOf([seven], [])).toBe("could not be checked");
    expect(fieldsOf([seven], [{ valueInteger: 1 }])).toEqual([seven]);
    expect(fieldsOf([a, seven], [a])).toBe("no longer fits");
  });

  describe("C3 H4: an explicit checkpoint", () => {
    const value = (n: number) => [{ valueInteger: n }];
    const data = (n: number) => formData("1", [item("x", ...value(n))]);
    const stored = (d: StructuredData, v: string) =>
      ({ ...pageWith(d).raw, id: "p1-draft", meta: { versionId: v } });
    /** A session whose save waits until it is answered. */
    const saving = () => {
      const s = session("", data(0));
      seedStructuredDoc(s.ydoc, data(0), {}, { x: false });
      s.baseHash = s.currentHash();
      s.savedFields = snapshotStructuredFields(s.ydoc);
      s.page = pageWith(data(0));
      const waiting: ((r: Response) => void)[] = [];
      (globalThis as any).fetch = () => new Promise<Response>((r) => waiting.push(r));
      const answer = async (body: any) => {
        for (let i = 0; i < 100 && !waiting.length; i++) await Bun.sleep(1);
        waiting.shift()!(Response.json(body));
      };
      return { s, waiting, answer };
    };
    const set = (s: any, n: number) => setAnswers(s.ydoc, "x", value(n));
    const x = (fields: any) => fields.get("x").value;

    test("edits made while it saves stay unsaved, and survive a crash", async () => {
      const { s, waiting, answer } = saving();
      set(s, 1);
      const done = s.checkpoint();
      for (let i = 0; i < 100 && !waiting.length; i++) await Bun.sleep(1);
      set(s, 2);
      await answer(stored(data(1), "2"));
      await done;
      expect(s.isDirty()).toBe(true);
      expect(x(s.savedFields)).toEqual(value(1));
      // Recovery in a new session on what was saved.
      const next = new Y.Doc();
      seedStructuredDoc(next, data(1), {}, { x: false });
      mergeStructuredFields(next, s.savedFields, snapshotStructuredFields(next)!, snapshotStructuredFields(s.ydoc)!);
      expect(fieldAnswers(next, "x")).toEqual(value(2));
    });

    test("its answer doesn't replace a later save the room reported meanwhile", async () => {
      const { s, waiting, answer } = saving();
      set(s, 1);
      const done = s.checkpoint();
      for (let i = 0; i < 100 && !waiting.length; i++) await Bun.sleep(1);
      set(s, 2);
      s.base = { ref: "Composition/p1-draft/_history/3", title: "Notes", text: "" };
      s.baseHash = s.currentHash();
      s.savedFields = snapshotStructuredFields(s.ydoc);
      await answer(stored(data(1), "2"));
      await done;
      expect(s.base.ref).toBe("Composition/p1-draft/_history/3");
      expect(x(s.savedFields)).toEqual(value(2));
      expect(s.isDirty()).toBe(false);
    });

    test("C4 H3: it reports its save to the room over the connection its typing went over", async () => {
      const reports = (ws: any) => ws.sent.map((b: Uint8Array) => decodeWsFrame(b)).flatMap((f: any, i: number) => (f?.kind === "meta" ? [[i, f.meta]] : []));
      const run = async (meanwhile: (s: any, ws: any) => void) => {
        const s = session("Base");
        const { ws } = join(s, "Base");
        s.page = pageWith(data(0));
        ws.sent = [];
        (globalThis as any).fetch = async () => {
          meanwhile(s, ws);
          return Response.json({ ...stored(data(1), "2"), id: "p1-draft" });
        };
        s.text.insert(4, " typed");
        await s.checkpoint();
        return { s, ws };
      };
      const { s, ws } = await run(() => {});
      const saved = { type: "checkpoint", base: "Composition/p1-draft/_history/2" };
      expect(reports(ws).map((r: any) => r[1])).toEqual([saved]);
      expect(decodeWsFrame(ws.sent[0])).toMatchObject({ kind: "sync", subtag: WS_SYNC_UPDATE });
      // After a full sync it says so again, in case the room refused some of it before.
      ws.sent = [];
      ws.receive(encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(new Y.Doc())));
      expect(reports(ws)).toEqual([[1, saved]]);
      // On another connection nothing is sure until that sync.
      const lost = await run((s2) => { s2.ws = sockets.at(-1); s2.joined = false; });
      expect(reports(lost.ws)).toEqual([]);
      s.lineage = "other";
    });

    test("it sends its typing to the room first, and waits for a lost connection", async () => {
      const s = session("Base");
      const { ws } = join(s, "Base");
      s.page = pageWith(data(0));
      let atSave: number[] | undefined;
      (globalThis as any).fetch = async () => {
        atSave ??= ws.sync().map((f) => f.subtag);
        return Response.json({ resourceType: "OperationOutcome", issue: [{ diagnostics: "Unavailable" }] }, { status: 422 });
      };
      s.text.insert(4, " typed");
      await s.checkpoint().catch(() => {});
      expect(atSave).toContain(WS_SYNC_UPDATE);
      ws.drop();
      let ended = false;
      const waiting = s.checkpoint().catch(() => {}).finally(() => { ended = true; });
      await Bun.sleep(120);
      expect(ended).toBe(false);
      s.joined = true;
      await waiting;
    });
  });

  test("C3 L1: unsaved text is offered for recovery when the draft came back as a form", async () => {
    const kept = new Map<string, string>();
    const storage = (globalThis as any).localStorage;
    (globalThis as any).localStorage = {
      get length() { return kept.size; }, key: (i: number) => [...kept.keys()][i] ?? null,
      getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); }, removeItem: (k: string) => { kept.delete(k); },
    };
    try {
      const s = session("Base");
      const { ws } = join(s, "Base");
      s.text.insert(4, " unsaved");
      ws.drop();
      s.connectSocket();
      const form = room("", formData("1", [item("tags", { valueString: "t" })]));
      sockets.at(-1)!.receive(welcome("lin-form", "", 2), step2(form), step1(form));
      await Bun.sleep(10);
      const copy = s.previewCopy();
      expect(copy.copy.text).toBe("Base unsaved");
      expect(await s.resolveCopy(true, copy)).toBe("format");
      expect(kept.size).toBe(1);
    } finally { (globalThis as any).localStorage = storage; }
  });

  test("H5: a checkpoint that lost a race merges the other save of a structured draft instead of undoing it", async () => {
    const data = (tags: string) => formData("1", [item("tags", { valueString: tags }), item("other")]);
    const saved = (d: StructuredData, v: string, before: string) =>
      ({ ...applyData({ ...pageComposition({ space: "g-1", title: "Notes", sections: structuredToSections(d, before) }), id: "p1" }, d), meta: { versionId: v } });
    const s = session("", data("a"));
    const was = compositionToPage(saved(data("a"), "1", "- [ ] box\n\n"));
    s.base = { ref: "Composition/p1/_history/1", page: was, title: "Notes", text: "" };
    s.ydoc.getMap("structured").set("before", "- [ ] box\n\n");
    s.fields.set("other", [{ valueString: "typed" }]);
    const now = saved(data("b"), "2", "- [x] box\n\n");
    (globalThis as any).fetch = async (url: any) =>
      Response.json(String(url?.url ?? url).includes("_id=") ? { resourceType: "Bundle", type: "searchset", entry: [] } : now);
    await s.refresh();
    expect(s.ydoc.getMap("structured").get("before")).toBe("- [x] box\n\n");
    expect(fieldAnswers(s.ydoc, "tags")).toEqual([{ valueString: "b" }]);
    expect(fieldAnswers(s.ydoc, "other")).toEqual([{ valueString: "typed" }]);
    expect(s.isDirty()).toBe(true);
  });
});
