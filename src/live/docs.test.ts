import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { docService, DocError, MAX_SOCKETS_PER_USER, MAX_STATE, MAX_TOTAL_STATE, MAX_USER_STATE } from "./server/docs";
import { WS_SYNC_STEP1, WS_SYNC_STEP2, WS_SYNC_UPDATE, decodeWsFrame, docBundle, docParams, encodeWsSync, fromBase64 } from "./doc";
import { seedDoc } from "../wiki/coedit";

const DOC = "Composition/p1-draft";
function service() {
  const published: any[] = [];
  const s = docService({
    publish: (m) => published.push(m),
    facts: { cached: async (ref: string) => (ref.startsWith("Practitioner/") ? { name: [{ text: ref.slice(13).toUpperCase() }] } : undefined) } as any,
    mayWrite: async (p, doc) => (p.practitioner === "reader" ? "read only" : doc === DOC ? undefined : "not a draft"),
  });
  s.stop();
  return { s, published };
}
const msg = (code: any, x: any) => JSON.stringify(docBundle({ code, doc: DOC, session: "tab-aaaaaaaa", lineage: "lin-aaaaaaaa", ...x }));
const err = async (p: Promise<any>) => { try { await p; return 0; } catch (e) { return e instanceof DocError ? e.status : -1; } };

describe("doc sessions on the proxy", () => {
  test("the first join seeds the session; a joiner of another lineage gets its state; updates of another lineage are refused", async () => {
    const { s, published } = service();
    const seed = seedDoc("T", "Hello", "lin-aaaaaaaa");
    let r = await s.process(msg("join", { update: seed, state: Y.encodeStateVector(new Y.Doc()) }), { practitioner: "ann" });
    expect(docParams(r).get("fresh")?.valueBoolean).toBe(true);
    // Ann types.
    const a = new Y.Doc(); Y.applyUpdate(a, seed);
    const sv = Y.encodeStateVector(a); a.getText("markdown").insert(5, " world");
    await s.process(msg("update", { update: Y.encodeStateAsUpdate(a, sv) }), { practitioner: "ann" });
    expect(published.at(-1).attrs.doc).toBe(DOC);
    // Bob opens a fresh copy (another lineage): he gets everything.
    r = await s.process(JSON.stringify(docBundle({ code: "join", doc: DOC, session: "tab-bbbbbbbb", lineage: "lin-bbbbbbbb", update: seedDoc("T", "Hello", "lin-bbbbbbbb") })), { practitioner: "bob" });
    const b = new Y.Doc(); Y.applyUpdate(b, fromBase64(docParams(r).get("update").valueBase64Binary));
    expect(b.getText("markdown").toString()).toBe("Hello world");
    expect(docParams(r).get("lineage").valueString).toBe("lin-aaaaaaaa");
    expect(await err(s.process(JSON.stringify(docBundle({ code: "update", doc: DOC, session: "tab-bbbbbbbb", lineage: "lin-bbbbbbbb", update: Y.encodeStateAsUpdate(b) })), { practitioner: "bob" }))).toBe(409);
    expect(s.contributorsOf(DOC)).toEqual(["ann"]);
  });

  test("a rejoin of the same lineage syncs both ways (offline typing reaches the others)", async () => {
    const { s, published } = service();
    const seed = seedDoc("T", "abc", "lin-aaaaaaaa");
    await s.process(msg("join", { update: seed }), { practitioner: "ann" });
    const a = new Y.Doc(); Y.applyUpdate(a, seed);
    a.getText("markdown").insert(3, "def"); // typed while the stream was down
    const before = published.length;
    const r = await s.process(msg("join", { update: Y.encodeStateAsUpdate(a), state: Y.encodeStateVector(a) }), { practitioner: "ann" });
    expect(docParams(r).get("fresh")?.valueBoolean).toBe(false);
    expect(published.length).toBe(before + 1); // the offline typing, passed on
    expect(s.session(DOC)?.text).toBe("abcdef");
  });

  test("permission, shape and cursor names", async () => {
    const { s, published } = service();
    expect(await err(s.process(msg("join", { update: seedDoc("T", "x", "lin-aaaaaaaa") }), {}))).toBe(401);
    expect(await err(s.process(msg("join", { update: seedDoc("T", "x", "lin-aaaaaaaa") }), { practitioner: "reader" }))).toBe(403);
    expect(await err(s.process(msg("update", { update: new Uint8Array([1, 2, 3]) }), { practitioner: "ann" }))).toBe(409); // no session yet
    await s.process(msg("join", { update: seedDoc("T", "x", "lin-aaaaaaaa") }), { practitioner: "ann" });
    expect(await err(s.process(msg("update", { update: new Uint8Array([255, 255, 255, 255, 7]) }), { practitioner: "ann" }))).toBe(422);
    // Awareness claiming another name is stamped with the sender's.
    const { Awareness, encodeAwarenessUpdate } = await import("y-protocols/awareness");
    const aw = new Awareness(new Y.Doc());
    aw.setLocalState({ user: { name: "Not Ann", color: "#123" }, editor: true });
    await s.process(msg("awareness", { update: encodeAwarenessUpdate(aw, [aw.clientID]) }), { practitioner: "ann" });
    const out = new Awareness(new Y.Doc());
    const { applyAwarenessUpdate } = await import("y-protocols/awareness");
    const sent = published.at(-1).data.entry[1].resource.parameter.find((p: any) => p.name === "update").valueBase64Binary;
    applyAwarenessUpdate(out, fromBase64(sent), "remote");
    expect(out.getStates().get(aw.clientID)?.user).toEqual({ name: "ANN", color: "#123", who: "ann" });
    aw.destroy(); out.destroy();
  });

  test("a deleted draft with no one editing drops the session and its contributors", async () => {
    const { s } = service();
    await s.process(msg("join", { update: seedDoc("T", "x", "lin-aaaaaaaa") }), { practitioner: "ann" });
    const { Awareness, encodeAwarenessUpdate, removeAwarenessStates } = await import("y-protocols/awareness");
    const aw = new Awareness(new Y.Doc());
    removeAwarenessStates(aw, [aw.clientID], "leave");
    await s.process(msg("awareness", { update: encodeAwarenessUpdate(aw, [aw.clientID]) }), { practitioner: "ann" }); // left
    s.forget(DOC);
    expect(s.session(DOC)).toBeUndefined();
    aw.destroy();
  });

  test("rejoining with an unchanged draft does not exhaust the shared state budget", async () => {
    const s = docService({ publish: () => {}, facts: { cached: async () => undefined } as any, mayWrite: async () => undefined, maxRoomsPerUser: 30 });
    s.stop();
    const update = seedDoc("T", "x".repeat(300000), "lin-aaaaaaaa");
    const state = Y.encodeStateVectorFromUpdate(update);
    for (let i = 0; i < 24; i++) {
      const join = msg("join", { doc: `Composition/p${i}-draft`, update, state });
      for (let k = 0; k < 6; k++)
        await s.process(join, { practitioner: `ann${i >> 3}` });
    }
    expect(s.count()).toBe(24);
  });

  test("all docs' state together is capped, not just each doc's", async () => {
    // Each doc stays under its own 2 MB cap; together they would pass MAX_TOTAL_STATE.
    const s = docService({ publish: () => {}, facts: { cached: async () => undefined } as any, mayWrite: async () => undefined, maxRoomsPerUser: 30 });
    s.stop();
    const chunk = "x".repeat(320_000); // under the 512 kB message cap once base64-encoded
    let refused = 0, docs = 0;
    for (let d = 0; d < Math.ceil(MAX_TOTAL_STATE / MAX_STATE) + 2 && !refused; d++) {
      const doc = `Composition/p${d}-draft`, lineage = `lin-${String(d).padStart(8, "0")}`;
      const seed = seedDoc("T", "x", lineage);
      const at = (code: any, update: Uint8Array) => s.process(JSON.stringify(docBundle({ code, doc, session: "tab-aaaaaaaa", lineage, update })), { practitioner: `p${d}` });
      refused = await err(at("join", seed));
      const y = new Y.Doc(); Y.applyUpdate(y, seed);
      for (let k = 0; k < 6 && !refused; k++) {
        const sv = Y.encodeStateVector(y);
        y.getText("markdown").insert(0, chunk);
        refused = await err(at("update", Y.encodeStateAsUpdate(y, sv)));
      }
      if (!refused) docs++;
    }
    expect(refused).toBe(503);
    expect(docs).toBeLessThan(Math.ceil(MAX_TOTAL_STATE / MAX_STATE) + 1);
  });
});

import { editDraft } from "./server/draftEdit";
import { markdownToSections, pageComposition } from "../wiki/model";

describe("passage edits", () => {
  const markdown = "Opening.\n\n## Decisions\n\nMeet Tuesday.\n";
  const page = {...pageComposition({id:"p1", title:"Notes", space:"group", author:"ann",
    sections:markdownToSections(markdown)}), meta:{versionId:"1"}};
  const actor = { practitioner:"ann", method:"token", agent:{device:"d1",label:"Assistant"}, tokenId:"a" };
  const input = (revision:string, find:string, replace:string) => JSON.stringify({
    resourceType:"Parameters", parameter:Object.entries({revision,find,replace}).map(([name,valueString])=>({name,valueString})),
  });
  const unexpected = async () => { throw Error("Unexpected save"); };
  async function revision(s:ReturnType<typeof service>["s"]) {
    const r = await editDraft(s, actor, {page, name:"Ann"}, undefined, unexpected);
    return (await r.json() as any).parameter.find((p:any)=>p.name==="revision").valueString;
  }
  test("first edit without an open browser creates only a draft and rejects a replay", async () => {
    const {s} = service();
    const change = input(await revision(s),"Tuesday","Wednesday");
    let draft;
    await editDraft(s,actor,{page,name:"Ann"},change,async (body,headers) => {
      expect(body.id).toBe("p1-draft");
      expect(headers.has("if-match")).toBeFalse();
      expect(headers.has("x-stoke-doc-lineage")).toBeFalse();
      draft = {...body,meta:{versionId:"1"}};
      return Response.json(draft);
    });
    expect(s.session(DOC)).toBeUndefined();
    expect(JSON.stringify(draft)).toContain("Wednesday");
    expect(await err(editDraft(s,actor,{page,draft,name:"Ann"},change,unexpected))).toBe(409);
  });
  test("after a lost response a live edit stays in the room and is never applied twice", async () => {
    const {s,published} = service();
    const seed = seedDoc("Notes",markdown,"lin-aaaaaaaa");
    await s.process(msg("join",{update:seed,base:"Composition/p1/_history/1"}),{practitioner:"ann"});
    const change = input(await revision(s),"Tuesday","Tuesday at noon");
    await expect(editDraft(s,actor,{page,name:"Ann"},change,async () => {throw Error("lost");})).rejects.toThrow("lost");
    expect(s.session(DOC)?.text).toBe(markdown.replace("Tuesday","Tuesday at noon"));
    expect(await err(editDraft(s,actor,{page,name:"Ann"},change,unexpected))).toBe(409);
    expect(published).toHaveLength(2);
    expect(published[0].actor.via.device).toBe("d1");
    // The human typed before the server received their update.
    const offline = new Y.Doc();
    Y.applyUpdate(offline,seed);
    const t = offline.getText("markdown");
    t.insert(0,"Human. ");
    const u = docParams(published[0].data).get("update").valueBase64Binary;
    Y.applyUpdate(offline,fromBase64(u));
    expect(t.toString()).toBe("Human. "+markdown.replace("Tuesday","Tuesday at noon"));
    offline.destroy();
  });
});

describe("native Bun WebSocket /ws/doc + server-side debounced persistence", () => {
  test("two WebSocket peers sync Yjs updates natively and server persists debounced checkpoints", async () => {
    const { decodeWsFrame, encodeWsSync, WS_SYNC_UPDATE, WS_SYNC_STEP2 } = await import("./doc");
    const saved: { title: string; markdown: string; contributors: string[] }[] = [];
    let version = 1;
    const svc = docService({
      publish: () => {},
      facts: { cached: async (k: string) => ({ name: [{ text: k.endsWith("alice") ? "Alice" : "Bob" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Notes", markdown: "Hello", base: "Composition/p1/_history/1" }),
      persist: async (_doc, snap) => {
        saved.push({ title: snap.title, markdown: snap.markdown, contributors: snap.contributors });
        version++;
        return { base: `Composition/p1-draft/_history/${version}`, hash: `h-${version}` };
      },
      saveIdleMs: 40,
      saveMaxMs: 120,
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        const who = new URL(req.url).searchParams.get("who") ?? "alice";
        return svc.ws.upgrade(req, server, { practitioner: who, method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    try {
      const docA = new Y.Doc();
      const docB = new Y.Doc();
      const checkpoints: any[] = [];
      const connect = (who: string, ydoc: Y.Doc) =>
        new Promise<WebSocket>((resolve, reject) => {
          const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}?who=${who}`);
          ws.binaryType = "arraybuffer";
          let synced = false;
          ws.onmessage = (ev) => {
            const f = decodeWsFrame(ev.data as ArrayBuffer);
            if (!f) return;
            if (f.kind === "sync" && (f.subtag === WS_SYNC_STEP2 || f.subtag === WS_SYNC_UPDATE)) {
              Y.applyUpdate(ydoc, f.payload, "remote");
              if (!synced) { synced = true; resolve(ws); }
            } else if (f.kind === "meta" && f.meta.type === "checkpoint") {
              checkpoints.push(f.meta);
            }
          };
          ws.onerror = reject;
        });
      const wsA = await connect("alice", docA);
      const wsB = await connect("bob", docB);
      expect(docA.getText("markdown").toString()).toBe("Hello");
      expect(docB.getText("markdown").toString()).toBe("Hello");

      // Alice types, update streams over WS to Bob, and server persists debounced checkpoint.
      let updateA!: Uint8Array;
      docA.once("update", (u) => { updateA = u; });
      docA.getText("markdown").insert(5, " world");
      wsA.send(encodeWsSync(WS_SYNC_UPDATE, updateA));

      for (let i = 0; i < 40 && docB.getText("markdown").toString() !== "Hello world"; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(docB.getText("markdown").toString()).toBe("Hello world");

      // Wait for debounced server-side checkpoint broadcast
      for (let i = 0; i < 40 && checkpoints.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(saved.length).toBeGreaterThanOrEqual(1);
      expect(saved[0].markdown).toBe("Hello world");
      expect(saved[0].contributors).toEqual(["alice"]);
      expect(checkpoints.some((c) => c.base === "Composition/p1-draft/_history/2")).toBe(true);

      wsA.close();
      wsB.close();
      docA.destroy();
      docB.destroy();
    } finally {
      svc.stop();
      srv.stop(true);
    }
  });

  test("persist failure schedules exponential-backoff retry and sweep() never destroys a dirty room", async () => {
    const { decodeWsFrame, encodeWsSync, WS_SYNC_UPDATE, WS_SYNC_STEP2 } = await import("./doc");
    let fakeNow = 1_000_000;
    let attempts = 0;
    const saved: string[] = [];
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Notes", markdown: "Start", base: "Composition/p1/_history/1" }),
      persist: async (_doc, snap) => {
        attempts++;
        if (attempts <= 2) throw new Error(`PG blip #${attempts}`);
        saved.push(snap.markdown);
        return { base: "Composition/p1-draft/_history/2", hash: "h-2" };
      },
      saveIdleMs: 15,
      saveMaxMs: 50,
      retryBaseMs: 25,
      retryMaxMs: 100,
      now: () => fakeNow,
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    try {
      const ydoc = new Y.Doc();
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}`);
        s.binaryType = "arraybuffer";
        s.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "sync" && f.subtag === WS_SYNC_STEP2) {
            Y.applyUpdate(ydoc, f.payload, "remote");
            resolve(s);
          }
        };
        s.onerror = reject;
      });
      let upd!: Uint8Array;
      ydoc.once("update", (u) => { upd = u; });
      ydoc.getText("markdown").insert(5, " + unsaved");
      ws.send(encodeWsSync(WS_SYNC_UPDATE, upd));
      await new Promise((r) => setTimeout(r, 10));
      // Close last editor immediately: triggers flushPersist which fails on attempts 1 & 2.
      ws.close();
      for (let i = 0; i < 40 && attempts < 1; i++) await new Promise((r) => setTimeout(r, 10));
      expect(attempts).toBeGreaterThanOrEqual(1);
      expect(svc.session(DOC)?.dirty).toBe(true);

      // Advance clock far past SESSION_IDLE_MS (90s) and call sweep(): dirty room MUST survive!
      fakeNow += 300_000;
      svc.sweep();
      expect(svc.session(DOC)).toBeDefined();
      expect(svc.session(DOC)?.text).toBe("Start + unsaved");

      // Wait for exponential-backoff retries to reach attempt 3 and succeed.
      for (let i = 0; i < 60 && saved.length === 0; i++) await new Promise((r) => setTimeout(r, 15));
      expect(attempts).toBe(3);
      expect(saved).toEqual(["Start + unsaved"]);
      expect(svc.session(DOC)?.dirty).toBe(false);

      // Now that the room is clean and idle past SESSION_IDLE_MS, sweep() reclaims it.
      fakeNow += 300_000;
      svc.sweep();
      expect(svc.session(DOC)).toBeUndefined();
      ydoc.destroy();
    } finally {
      svc.stop();
      srv.stop(true);
    }
  });

  test("LRU-evicts oldest idle 0-socket non-dirty room at maxDocs before rejecting with 503", async () => {
    const { decodeWsFrame, encodeWsSync, WS_SYNC_UPDATE, WS_SYNC_STEP2 } = await import("./doc");
    let fakeNow = 10_000;
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async (doc) => ({ title: doc, markdown: "x", base: `${doc}/_history/1` }),
      persist: async () => { throw new Error("offline"); },
      saveIdleMs: 5_000,
      retryBaseMs: 60_000,
      maxDocs: 3,
      now: () => fakeNow,
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    const openWs = (id: string) =>
      new Promise<{ ws: WebSocket; ydoc: Y.Doc }>((resolve, reject) => {
        const ydoc = new Y.Doc();
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(`Composition/${id}-draft`)}`);
        ws.binaryType = "arraybuffer";
        ws.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "sync" && f.subtag === WS_SYNC_STEP2) {
            Y.applyUpdate(ydoc, f.payload, "remote");
            resolve({ ws, ydoc });
          }
        };
        ws.onerror = reject;
      });
    const sockets: WebSocket[] = [];
    const docs: Y.Doc[] = [];
    try {
      // Open p1 (t=10s), p2 (t=20s), p3 (t=30s). Close p1 & p2 so both are idle (< SESSION_IDLE_MS).
      const d1 = await openWs("p1"); docs.push(d1.ydoc);
      d1.ws.close();
      await new Promise((r) => setTimeout(r, 20));

      fakeNow = 20_000;
      const d2 = await openWs("p2"); docs.push(d2.ydoc);
      d2.ws.close();
      await new Promise((r) => setTimeout(r, 20));

      fakeNow = 30_000;
      const d3 = await openWs("p3"); sockets.push(d3.ws); docs.push(d3.ydoc);
      expect(svc.count()).toBe(3);

      // Opening p4 must LRU-evict oldest idle p1 (not 503), preserving p2 and active p3.
      fakeNow = 40_000;
      const d4 = await openWs("p4"); sockets.push(d4.ws); docs.push(d4.ydoc);
      expect(svc.count()).toBe(3);
      expect(svc.session("Composition/p1-draft")).toBeUndefined();
      expect(svc.session("Composition/p2-draft")).toBeDefined();
      expect(svc.session("Composition/p3-draft")).toBeDefined();
      expect(svc.session("Composition/p4-draft")).toBeDefined();

      // Re-open p2, dirty it, and close -> persist fails so p2 stays dirty.
      const d2b = await openWs("p2"); docs.push(d2b.ydoc);
      let upd!: Uint8Array;
      d2b.ydoc.once("update", (u) => { upd = u; });
      d2b.ydoc.getText("markdown").insert(1, "!");
      d2b.ws.send(encodeWsSync(WS_SYNC_UPDATE, upd));
      await new Promise((r) => setTimeout(r, 15));
      d2b.ws.close();
      await new Promise((r) => setTimeout(r, 30));
      expect(svc.session("Composition/p2-draft")?.dirty).toBe(true);

      // Now p2 is dirty, p3 & p4 have open sockets -> no evictable room -> p5 gets 503!
      const res503 = await fetch(`http://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent("Composition/p5-draft")}`);
      expect(res503.status).toBe(503);
      expect(svc.session("Composition/p2-draft")).toBeDefined();
    } finally {
      sockets.forEach((s) => s.close());
      docs.forEach((d) => d.destroy());
      svc.stop();
      srv.stop(true);
    }
  });

  test("WS DoS hardening sets maxPayloadLength and closes sockets on repeated malformed/oversized frames", async () => {
    const { DOC_MAX_BYTES } = await import("./doc");
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Notes", markdown: "Hello", base: "Composition/p1/_history/1" }),
      maxWsViolations: 3,
    });
    expect(svc.ws.handlers.maxPayloadLength).toBe(DOC_MAX_BYTES + 4096);
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    try {
      // 1) Repeated malformed frames close with 1008 (Policy Violation)
      const malformedClosed = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}`);
        ws.binaryType = "arraybuffer";
        ws.onopen = () => {
          ws.send(new Uint8Array([0xff, 0x01]));
          ws.send(new Uint8Array([0xff, 0x02]));
          ws.send(new Uint8Array([0xff, 0x03]));
        };
        ws.onclose = (ev) => resolve(ev.code);
        ws.onerror = reject;
      });
      expect(malformedClosed).toBe(1008);

      // 2) Repeated oversized frames (> DOC_MAX_BYTES, <= maxPayloadLength) close with 1009 (Message Too Big)
      const oversizedClosed = await new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}`);
        ws.binaryType = "arraybuffer";
        const tooBig = "x".repeat(DOC_MAX_BYTES + 100);
        ws.onopen = () => {
          ws.send(tooBig);
          ws.send(tooBig);
          ws.send(tooBig);
        };
        ws.onclose = (ev) => resolve(ev.code);
        ws.onerror = reject;
      });
      expect(oversizedClosed).toBe(1009);
    } finally {
      svc.stop();
      srv.stop(true);
    }
  });

  test("overlapping same-session reconnect never lets stale socket close clobber live peer or leak ghost awareness", async () => {
    const { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } = await import("y-protocols/awareness");
    const { decodeWsFrame, encodeWsAwareness, WS_SYNC_STEP2 } = await import("./doc");
    const svc = docService({
      publish: () => {},
      facts: { cached: async (r: string) => ({ name: [{ text: r.replace("Practitioner/", "") }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Storm", markdown: "Hello", base: "Composition/p1/_history/1" }),
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        const who = new URL(req.url).searchParams.get("who") ?? "alice";
        return svc.ws.upgrade(req, server, { practitioner: who, method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    const sockets: WebSocket[] = [];
    const docs: Y.Doc[] = [];
    try {
      const obsDoc = new Y.Doc(); docs.push(obsDoc);
      const obsAw = new Awareness(obsDoc);
      const editorCounts: number[] = [];
      const obsWs = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}?who=alice&session=obs-sess-01`);
      obsWs.binaryType = "arraybuffer";
      sockets.push(obsWs);
      await new Promise<void>((resolve, reject) => {
        obsWs.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "sync" && f.subtag === WS_SYNC_STEP2) {
            Y.applyUpdate(obsDoc, f.payload, "remote");
            resolve();
          } else if (f?.kind === "awareness") {
            applyAwarenessUpdate(obsAw, f.payload, "remote");
          } else if (f?.kind === "meta" && (f.meta.type === "editors" || f.meta.type === "welcome")) {
            editorCounts.push(f.meta.editors);
          }
        };
        obsWs.onerror = reject;
      });
      const mkPeer = async (session: string, clientVal: number) => {
        const d = new Y.Doc();
        d.clientID = clientVal;
        docs.push(d);
        const aw = new Awareness(d);
        aw.setLocalState({ editor: true, session, user: { name: "Bob" } });
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}?who=bob&session=${session}`);
        ws.binaryType = "arraybuffer";
        sockets.push(ws);
        await new Promise<void>((resolve, reject) => {
          ws.onopen = () => {
            ws.send(encodeWsAwareness(encodeAwarenessUpdate(aw, [d.clientID])));
            resolve();
          };
          ws.onerror = reject;
        });
        return { ws, d, aw };
      };

      const p1 = await mkPeer("shared-sess-01", 88101);
      await new Promise((r) => setTimeout(r, 30));
      expect(obsAw.getStates().has(88101)).toBe(true);

      // Reconnect p2 with the exact same session id BEFORE p1 closes
      const p2 = await mkPeer("shared-sess-01", 88102);
      await new Promise((r) => setTimeout(r, 30));
      // Old clientId 88101 MUST be evicted immediately when p2 takes over shared-sess-01!
      expect(obsAw.getStates().has(88101)).toBe(false);
      expect(obsAw.getStates().has(88102)).toBe(true);

      // Closing stale p1 must NOT remove live p2's awareness or drop editor count to 1!
      p1.ws.close();
      await new Promise((r) => setTimeout(r, 40));
      expect(obsAw.getStates().has(88102)).toBe(true);
      expect(editorCounts[editorCounts.length - 1]).toBe(2);

      // Closing live p2 removes 88102 and drops editor count cleanly to 1
      p2.ws.close();
      await new Promise((r) => setTimeout(r, 40));
      expect(obsAw.getStates().has(88102)).toBe(false);
      expect(editorCounts[editorCounts.length - 1]).toBe(1);
    } finally {
      sockets.forEach((s) => s.close());
      docs.forEach((d) => d.destroy());
      svc.stop();
      srv.stop(true);
    }
  });

  test("sweep() broadcasts awareness removal and updated editor count when an editor TTL expires", async () => {
    const { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } = await import("y-protocols/awareness");
    const { decodeWsFrame, encodeWsAwareness, WS_SYNC_STEP2 } = await import("./doc");
    let fakeNow = 10_000;
    const svc = docService({
      publish: () => {},
      facts: { cached: async (r: string) => ({ name: [{ text: r.replace("Practitioner/", "") }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "TTL", markdown: "Hello", base: "Composition/p1/_history/1" }),
      now: () => fakeNow,
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        const who = new URL(req.url).searchParams.get("who") ?? "alice";
        return svc.ws.upgrade(req, server, { practitioner: who, method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    const sockets: WebSocket[] = [];
    const docs: Y.Doc[] = [];
    try {
      const obsDoc = new Y.Doc(); docs.push(obsDoc);
      const obsAw = new Awareness(obsDoc);
      let latestEditors = 0;
      const obsWs = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}?who=alice&session=ttl-obs-01`);
      obsWs.binaryType = "arraybuffer";
      sockets.push(obsWs);
      await new Promise<void>((resolve, reject) => {
        obsWs.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "sync" && f.subtag === WS_SYNC_STEP2) resolve();
          else if (f?.kind === "awareness") applyAwarenessUpdate(obsAw, f.payload, "remote");
          else if (f?.kind === "meta" && (f.meta.type === "editors" || f.meta.type === "welcome")) latestEditors = f.meta.editors;
        };
        obsWs.onerror = reject;
      });

      const ghostDoc = new Y.Doc(); ghostDoc.clientID = 99201; docs.push(ghostDoc);
      const ghostAw = new Awareness(ghostDoc);
      ghostAw.setLocalState({ editor: true, session: "ttl-ghost-01", user: { name: "Ghost" } });
      const ghostWs = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}?who=bob&session=ttl-ghost-01`);
      ghostWs.binaryType = "arraybuffer";
      sockets.push(ghostWs);
      await new Promise<void>((resolve, reject) => {
        ghostWs.onopen = () => {
          ghostWs.send(encodeWsAwareness(encodeAwarenessUpdate(ghostAw, [99201])));
          resolve();
        };
        ghostWs.onerror = reject;
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(obsAw.getStates().has(99201)).toBe(true);
      expect(latestEditors).toBe(2);

      // Keep alice alive past bob's EDITOR_TTL_MS, then sweep()
      fakeNow += 30_000;
      const aliceAw = new Awareness(obsDoc);
      aliceAw.setLocalState({ editor: true, session: "ttl-obs-01", user: { name: "Alice" } });
      obsWs.send(encodeWsAwareness(encodeAwarenessUpdate(aliceAw, [obsDoc.clientID])));
      await new Promise((r) => setTimeout(r, 20));
      fakeNow += 20_000; // bob expired (>45s), alice fresh (20s)
      svc.sweep();
      await new Promise((r) => setTimeout(r, 30));
      expect(obsAw.getStates().has(99201)).toBe(false);
      expect(latestEditors).toBe(1);
    } finally {
      sockets.forEach((s) => s.close());
      docs.forEach((d) => d.destroy());
      svc.stop();
      srv.stop(true);
    }
  });

  test("transformLiveMarkdown broadcasts minimal Yjs diff and schedules persist without clobbering concurrent typing", async () => {
    const { decodeWsFrame, encodeWsSync, WS_SYNC_STEP2, WS_SYNC_UPDATE } = await import("./doc");
    const saved: string[] = [];
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Ref", markdown: "See [[Old Title]] and notes.", base: "Composition/p1/_history/1" }),
      persist: async (_doc, snap) => {
        saved.push(snap.markdown);
        return { base: `Composition/p1-draft/_history/${saved.length + 1}`, hash: "h" };
      },
      saveIdleMs: 30,
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    const clientDoc = new Y.Doc();
    let ws!: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}?session=xform-sess-01`);
      ws.binaryType = "arraybuffer";
      await new Promise<void>((resolve, reject) => {
        ws.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "sync" && (f.subtag === WS_SYNC_STEP2 || f.subtag === WS_SYNC_UPDATE)) {
            Y.applyUpdate(clientDoc, f.payload, "remote");
            if (f.subtag === WS_SYNC_STEP2) resolve();
          }
        };
        ws.onerror = reject;
      });
      // Client types concurrently right as server runs transformLiveMarkdown
      let upd!: Uint8Array;
      clientDoc.once("update", (u) => { upd = u; });
      const txt = clientDoc.getText("markdown");
      txt.insert(txt.length, " CLIENT_TYPING");
      ws.send(encodeWsSync(WS_SYNC_UPDATE, upd));

      const changed = svc.transformLiveMarkdown(
        DOC,
        (md) => md.replace("[[Old Title]]", "[[New Title]]"),
        { practitioner: "carol", method: "picked" },
      );
      expect(changed).toBe(true);
      await new Promise((r) => setTimeout(r, 80));
      expect(clientDoc.getText("markdown").toString()).toBe("See [[New Title]] and notes. CLIENT_TYPING");
      expect(saved[saved.length - 1]).toBe("See [[New Title]] and notes. CLIENT_TYPING");
    } finally {
      ws?.close();
      clientDoc.destroy();
      svc.stop();
      srv.stop(true);
    }
  });

  test("C1: reopening a page in the same tab without lineage ALWAYS receives WS_SYNC_STEP2; matching lineage skips it", async () => {
    const { decodeWsFrame, WS_SYNC_STEP1, WS_SYNC_STEP2 } = await import("./doc");
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Notes", markdown: "Hello", base: "Composition/p1/_history/1" }),
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    try {
      const baseUrl = `ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}?session=same-tab-sess`;
      const collectHandshake = (url: string) =>
        new Promise<{ lineage: string; syncTags: number[]; ws: WebSocket }>((resolve, reject) => {
          const syncTags: number[] = [];
          let lineage = "";
          const ws = new WebSocket(url);
          ws.binaryType = "arraybuffer";
          ws.onmessage = (ev) => {
            const f = decodeWsFrame(ev.data as ArrayBuffer);
            if (f?.kind === "meta" && f.meta.type === "welcome") lineage = f.meta.lineage;
            if (f?.kind === "sync") {
              syncTags.push(f.subtag);
              if (f.subtag === WS_SYNC_STEP1) resolve({ lineage, syncTags, ws });
            }
          };
          ws.onerror = reject;
        });

      const first = await collectHandshake(baseUrl);
      expect(first.syncTags).toContain(WS_SYNC_STEP2);
      first.ws.close();
      await new Promise((r) => setTimeout(r, 20));

      // Fresh CoSession in the same tab (same session, NO lineage) MUST receive WS_SYNC_STEP2!
      const reopen = await collectHandshake(baseUrl);
      expect(reopen.lineage).toBe(first.lineage);
      expect(reopen.syncTags).toContain(WS_SYNC_STEP2);
      reopen.ws.close();
      await new Promise((r) => setTimeout(r, 20));

      // Same CoSession reconnecting WITH matching lineage skips WS_SYNC_STEP2!
      const reconnect = await collectHandshake(`${baseUrl}&lineage=${encodeURIComponent(first.lineage)}`);
      expect(reconnect.syncTags).not.toContain(WS_SYNC_STEP2);
      expect(reconnect.syncTags).toContain(WS_SYNC_STEP1);
      reconnect.ws.close();
    } finally {
      svc.stop();
      srv.stop(true);
    }
  });

  test("C2: idle room re-seeds when stored base advances, and flushPersist folds mergedMarkdown back into live Y.Doc", async () => {
    const { decodeWsFrame, encodeWsSync, WS_SYNC_STEP2, WS_SYNC_UPDATE } = await import("./doc");
    let seedVersion = 1;
    let seedText = "v1";
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Notes", markdown: seedText, base: `Composition/p1-draft/_history/${seedVersion}` }),
      persist: async (_doc, snap) => ({
        base: "Composition/p1-draft/_history/3",
        hash: "h3",
        mergedMarkdown: snap.markdown.replace("- [ ] task", "- [x] task"),
      }),
      saveIdleMs: 20,
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    try {
      const openDoc = () =>
        new Promise<{ ws: WebSocket; ydoc: Y.Doc }>((resolve, reject) => {
          const ydoc = new Y.Doc();
          const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}`);
          ws.binaryType = "arraybuffer";
          ws.onmessage = (ev) => {
            const f = decodeWsFrame(ev.data as ArrayBuffer);
            if (f?.kind === "sync" && (f.subtag === WS_SYNC_STEP2 || f.subtag === WS_SYNC_UPDATE)) {
              Y.applyUpdate(ydoc, f.payload, "remote");
              if (f.subtag === WS_SYNC_STEP2) resolve({ ws, ydoc });
            }
          };
          ws.onerror = reject;
        });

      const a = await openDoc();
      expect(a.ydoc.getText("markdown").toString()).toBe("v1");
      a.ws.close();
      await new Promise((r) => setTimeout(r, 20));

      // External edit updates draft while room is idle (< 90s)
      seedVersion = 2;
      seedText = "- [ ] task\nhello";
      const b = await openDoc();
      expect(b.ydoc.getText("markdown").toString()).toBe("- [ ] task\nhello");

      // Typing triggers persist which merges an external tick back into the live room
      let upd!: Uint8Array;
      b.ydoc.once("update", (u) => { upd = u; });
      b.ydoc.getText("markdown").insert(b.ydoc.getText("markdown").length, " world");
      b.ws.send(encodeWsSync(WS_SYNC_UPDATE, upd));
      await new Promise((r) => setTimeout(r, 60));
      expect(b.ydoc.getText("markdown").toString()).toBe("- [x] task\nhello world");
      b.ws.close();
      a.ydoc.destroy();
      b.ydoc.destroy();
    } finally {
      svc.stop();
      srv.stop(true);
    }
  });

  test("C3: forget() invalidates active dirty room, closes sockets with 4009, and never flushes discarded edits", async () => {
    const { decodeWsFrame, encodeWsSync, WS_SYNC_STEP2, WS_SYNC_UPDATE } = await import("./doc");
    let persistCalls = 0;
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Notes", markdown: "Published", base: "Composition/p1/_history/1" }),
      persist: async () => {
        persistCalls++;
        return { base: "Composition/p1-draft/_history/2", hash: "h2" };
      },
      saveIdleMs: 50,
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    try {
      const ydoc = new Y.Doc();
      let closeCode = 0;
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}`);
        s.binaryType = "arraybuffer";
        s.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "sync" && f.subtag === WS_SYNC_STEP2) {
            Y.applyUpdate(ydoc, f.payload, "remote");
            resolve(s);
          }
        };
        s.onclose = (ev) => { closeCode = ev.code; };
        s.onerror = reject;
      });
      let upd!: Uint8Array;
      ydoc.once("update", (u) => { upd = u; });
      ydoc.getText("markdown").insert(9, " DIRTY");
      ws.send(encodeWsSync(WS_SYNC_UPDATE, upd));
      await new Promise((r) => setTimeout(r, 15));
      expect(svc.session(DOC)?.dirty).toBe(true);

      // Discard while socket is connected and room is dirty
      svc.forget(DOC);
      await new Promise((r) => setTimeout(r, 80));
      expect(closeCode).toBe(4009);
      expect(svc.session(DOC)).toBeUndefined();
      expect(persistCalls).toBe(0);
      ydoc.destroy();
    } finally {
      svc.stop();
      srv.stop(true);
    }
  });

  test("H1: edit arriving during a slow save is persisted after the slow save completes (not stranded)", async () => {
    const { decodeWsFrame, encodeWsSync, WS_SYNC_STEP2, WS_SYNC_UPDATE } = await import("./doc");
    const saved: string[] = [];
    let releaseFirst!: () => void;
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Notes", markdown: "A", base: "Composition/p1/_history/1" }),
      persist: async (_doc, snap) => {
        if (saved.length === 0) {
          await new Promise<void>((r) => { releaseFirst = r; });
        }
        saved.push(snap.markdown);
        return { base: `Composition/p1-draft/_history/${saved.length + 1}`, hash: `h${saved.length}` };
      },
      saveIdleMs: 15,
      saveMaxMs: 30,
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    try {
      const ydoc = new Y.Doc();
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}`);
        s.binaryType = "arraybuffer";
        s.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "sync" && f.subtag === WS_SYNC_STEP2) {
            Y.applyUpdate(ydoc, f.payload, "remote");
            resolve(s);
          }
        };
        s.onerror = reject;
      });
      const sendEdit = (ins: string) => {
        let upd!: Uint8Array;
        ydoc.once("update", (u) => { upd = u; });
        ydoc.getText("markdown").insert(ydoc.getText("markdown").length, ins);
        ws.send(encodeWsSync(WS_SYNC_UPDATE, upd));
      };
      sendEdit("1");
      for (let i = 0; i < 40 && !releaseFirst; i++) await new Promise((r) => setTimeout(r, 10));
      expect(releaseFirst).toBeDefined();

      // Second edit arrives mid-save AND its debounce timer fires while save #1 is still in flight
      sendEdit("2");
      await new Promise((r) => setTimeout(r, 50));
      releaseFirst();

      for (let i = 0; i < 40 && saved.length < 2; i++) await new Promise((r) => setTimeout(r, 15));
      expect(saved).toEqual(["A1", "A12"]);
      expect(svc.session(DOC)?.dirty).toBe(false);
      ws.close();
      ydoc.destroy();
    } finally {
      svc.stop();
      srv.stop(true);
    }
  });

  test("H2: transient persist failures keep retrying past 3 attempts without setting persistExhausted", async () => {
    const { decodeWsFrame, encodeWsSync, WS_SYNC_STEP2, WS_SYNC_UPDATE } = await import("./doc");
    let attempts = 0;
    const saved: string[] = [];
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Notes", markdown: "Start", base: "Composition/p1/_history/1" }),
      persist: async (_doc, snap) => {
        attempts++;
        if (attempts <= 5) throw Object.assign(new Error("DB unavailable"), { status: 503 });
        saved.push(snap.markdown);
        return { base: "Composition/p1-draft/_history/2", hash: "h2" };
      },
      saveIdleMs: 10,
      retryBaseMs: 10,
      retryMaxMs: 20,
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    try {
      const ydoc = new Y.Doc();
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}`);
        s.binaryType = "arraybuffer";
        s.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (f?.kind === "sync" && f.subtag === WS_SYNC_STEP2) {
            Y.applyUpdate(ydoc, f.payload, "remote");
            resolve(s);
          }
        };
        s.onerror = reject;
      });
      let upd!: Uint8Array;
      ydoc.once("update", (u) => { upd = u; });
      ydoc.getText("markdown").insert(5, " persisted");
      ws.send(encodeWsSync(WS_SYNC_UPDATE, upd));
      for (let i = 0; i < 60 && saved.length === 0; i++) await new Promise((r) => setTimeout(r, 15));
      expect(attempts).toBe(6);
      expect(saved).toEqual(["Start persisted"]);
      expect(svc.session(DOC)?.persistExhausted).toBe(false);
      ws.close();
      ydoc.destroy();
    } finally {
      svc.stop();
      srv.stop(true);
    }
  });

  test("H10: WS_SYNC_STEP1 triggers bidirectional sync (server replies STEP2 + STEP1) so refused updates resync", async () => {
    const { decodeWsFrame, encodeWsSync, WS_SYNC_STEP1, WS_SYNC_STEP2 } = await import("./doc");
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
      mayWrite: async () => undefined,
      seed: async () => ({ title: "Notes", markdown: "Base", base: "Composition/p1/_history/1" }),
    });
    const srv = Bun.serve({
      port: 0,
      fetch(req, server) {
        return svc.ws.upgrade(req, server, { practitioner: "alice", method: "picked" });
      },
      websocket: svc.ws.handlers,
    });
    try {
      const ydoc = new Y.Doc();
      const replies: number[] = [];
      let ready = false;
      const ws = await new Promise<WebSocket>((resolve, reject) => {
        const s = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(DOC)}`);
        s.binaryType = "arraybuffer";
        s.onmessage = (ev) => {
          const f = decodeWsFrame(ev.data as ArrayBuffer);
          if (!f || f.kind !== "sync") return;
          if (!ready) {
            if (f.subtag === WS_SYNC_STEP2) Y.applyUpdate(ydoc, f.payload, "remote");
            if (f.subtag === WS_SYNC_STEP1) { ready = true; resolve(s); }
            return;
          }
          replies.push(f.subtag);
          if (f.subtag === WS_SYNC_STEP1) {
            const diff = Y.encodeStateAsUpdate(ydoc, f.payload);
            if (diff.length > 2) s.send(encodeWsSync(WS_SYNC_STEP2, diff));
          }
        };
        s.onerror = reject;
      });
      // Simulate an update that was refused (applied locally on client, never reached server)
      ydoc.getText("markdown").insert(4, " RETRIED");
      ws.send(encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(ydoc)));
      for (let i = 0; i < 30 && svc.session(DOC)?.text !== "Base RETRIED"; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(replies).toContain(WS_SYNC_STEP2);
      expect(replies).toContain(WS_SYNC_STEP1);
      expect(svc.session(DOC)?.text).toBe("Base RETRIED");
      ws.close();
      ydoc.destroy();
    } finally {
      svc.stop();
      srv.stop(true);
    }
  });
});

describe("C6: what one account can use", () => {
  const room = (n: number) => `Composition/p${n}-draft`;
  /** A co-editing server whose drafts hold `size` characters. */
  function serve(size: number, opts: Partial<Parameters<typeof docService>[0]> = {}) {
    const svc = docService({
      publish: () => {},
      facts: { cached: async () => undefined } as any,
      mayWrite: async () => undefined,
      seed: async (doc) => ({ title: "T", markdown: "x".repeat(size), base: `${doc.replace("-draft", "")}/_history/1` }),
      ...opts,
    });
    let closed = 0;
    const srv = Bun.serve({
      port: 0,
      fetch: (req, server) => svc.ws.upgrade(req, server, { practitioner: new URL(req.url).searchParams.get("who")!, method: "picked" }),
      websocket: { ...svc.ws.handlers, close(ws) { closed++; svc.ws.handlers.close(ws); } },
    });
    const sockets: WebSocket[] = [];
    const frames: any[] = [];
    /** Whether the connection was accepted. */
    const open = (who: string, n = 1) => new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(room(n))}?who=${who}`);
      ws.binaryType = "arraybuffer";
      ws.onmessage = (ev) => frames.push(decodeWsFrame(ev.data as ArrayBuffer));
      ws.onopen = () => { sockets.push(ws); resolve(true); };
      ws.onerror = () => resolve(false);
    });
    const status = async (who: string, n = 1) => (await fetch(`http://127.0.0.1:${srv.port}/ws/doc/${encodeURIComponent(room(n))}?who=${who}`)).status;
    const until = async (done: () => boolean) => { for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(10); expect(done()).toBe(true); };
    return { svc, srv, sockets, frames, open, status, until, closed: () => closed, stop: () => { sockets.forEach((s) => s.close()); svc.stop(); srv.stop(true); } };
  }

  test("H-1: connections are capped per account, in one room or many and when opened at once, and in total", async () => {
    const s = serve(5, { maxSockets: 20 });
    try {
      const accepted = await Promise.all(Array.from({ length: 30 }, (_, i) => s.open("ann", i % 3)));
      expect(accepted.filter(Boolean)).toHaveLength(MAX_SOCKETS_PER_USER);
      expect(await s.status("ann")).toBe(429);
      for (let i = MAX_SOCKETS_PER_USER; i < 20; i++) expect(await s.open("bob")).toBe(true);
      expect(await s.status("cat")).toBe(503);
      s.sockets[0].close();
      await s.until(() => s.closed() === 1);
      expect(await s.open("ann")).toBe(true); // a closed connection no longer counts
    } finally { s.stop(); }
  });

  test("H-1: asking again and again for a large document is refused; small answers are not", async () => {
    const ask = encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(new Y.Doc()));
    for (const [size, answered] of [[1_900_000, 1], [100, 20]]) {
      const s = serve(size, { now: () => 1_000_000 });
      try {
        await s.open("ann");
        await s.until(() => s.frames.length >= 3); // welcome, document, state vector
        s.frames.length = 0;
        for (let i = 0; i < 20; i++) s.sockets[0].send(ask);
        await s.until(() => s.frames.filter((f) => f.subtag === WS_SYNC_STEP2 || f.meta?.status === 429).length === 20);
        expect(s.frames.filter((f) => f.subtag === WS_SYNC_STEP2)).toHaveLength(answered);
      } finally { s.stop(); }
    }
  });

  test("H-1: a client that never reads is disconnected", async () => {
    let t = 1_000_000;
    const s = serve(1_900_000, { now: () => (t += 10_000) }); // the message allowance never runs out
    expect(s.svc.ws.handlers.closeOnBackpressureLimit).toBe(true);
    expect(s.svc.ws.handlers.backpressureLimit).toBeGreaterThan(MAX_STATE);
    const { connect } = await import("node:net");
    const client = connect(s.srv.port!, "127.0.0.1");
    client.on("error", () => {});
    try {
      client.pause();
      client.write(`GET /ws/doc/${encodeURIComponent(DOC)}?who=ann HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
      await s.until(() => s.svc.session(DOC)?.editors === 1);
      const ask = encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(new Y.Doc()));
      for (let i = 0; i < 30 && !s.closed(); i++) {
        client.write(Buffer.from([0x82, 0x80 | ask.length, 0, 0, 0, 0, ...ask])); // a masked binary frame
        await Bun.sleep(10);
      }
      await s.until(() => s.closed() === 1);
    } finally { client.destroy(); s.stop(); }
  });

  test("M-2: one account can't fill the shared budget, by opening rooms or leaving them", async () => {
    const s = serve(1_900_000);
    try {
      const accepted = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => s.open("ann", n)));
      expect(accepted.filter(Boolean)).toHaveLength(Math.floor(MAX_USER_STATE / 1_900_000));
      expect(await s.status("ann", 8)).toBe(429);
      // The rooms that nobody joined make way for another person's.
      for (const n of [11, 12]) expect(await s.open("bob", n)).toBe(true);
      const y = new Y.Doc();
      y.getText("markdown").insert(0, "typed");
      s.sockets.at(-1)!.send(encodeWsSync(WS_SYNC_UPDATE, Y.encodeStateAsUpdate(y)));
      await s.until(() => s.svc.session(room(12))?.text.includes("typed") === true);
    } finally { s.stop(); }
  });

  test("M-2: a room that would pass the shared budget isn't opened", async () => {
    const s = serve(1_900_000);
    try {
      for (let n = 1; n <= 6; n++) expect(await s.open(`p${n >> 1}`, n)).toBe(true);
      expect(await s.status("zoe", 7)).toBe(503);
      expect(s.svc.session(room(7))).toBeUndefined();
      expect(await s.open("zoe", 1)).toBe(true); // one that is already open is fine
    } finally { s.stop(); }
  });

  test("M-2: typing past an account's budget is refused without a disconnect", async () => {
    const s = serve(1_200_000);
    try {
      for (const n of [1, 2, 3]) expect(await s.open("ann", n)).toBe(true);
      const y = new Y.Doc();
      y.getText("markdown").insert(0, "y".repeat(300_000)); // fits once
      for (const ws of s.sockets.slice(0, 2)) ws.send(encodeWsSync(WS_SYNC_UPDATE, Y.encodeStateAsUpdate(y)));
      await s.until(() => s.frames.some((f) => f.meta?.status === 429));
      expect(s.closed()).toBe(0);
    } finally { s.stop(); }
  });
});
