import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { docService, DocError, MAX_STATE, MAX_TOTAL_STATE } from "./server/docs";
import { docBundle, docParams, fromBase64 } from "./doc";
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
    const s = docService({ publish: () => {}, facts: { cached: async () => undefined } as any, mayWrite: async () => undefined });
    s.stop();
    const update = seedDoc("T", "x".repeat(300000), "lin-aaaaaaaa");
    const state = Y.encodeStateVectorFromUpdate(update);
    for (let i = 0; i < 24; i++) {
      const join = msg("join", { doc: `Composition/p${i}-draft`, update, state });
      for (let k = 0; k < 6; k++)
        await s.process(join, { practitioner: "ann" });
    }
    expect(s.count()).toBe(24);
  });

  test("all docs' state together is capped, not just each doc's", async () => {
    // Each doc stays under its own 2 MB cap; together they would pass MAX_TOTAL_STATE.
    const s = docService({ publish: () => {}, facts: { cached: async () => undefined } as any, mayWrite: async () => undefined });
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
});
