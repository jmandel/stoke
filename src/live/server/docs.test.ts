import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { docService } from "./docs";
import { decodeWsFrame, encodeWsSync, WS_SYNC_STEP1, WS_SYNC_UPDATE } from "../doc";
import { richFieldUrl } from "../../wiki/structured";
import { readStructuredDoc } from "../../wiki/structuredDoc";

function makeDocs(opts: {
  persist?: (doc: string, snap: any) => Promise<{ base: string; hash: string } | undefined>;
  saveIdleMs?: number;
  saveMaxMs?: number;
}) {
  return docService({
    facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
    mayWrite: async () => undefined,
    publish: () => {},
    seed: async () => ({ title: "Initial", markdown: "Hello", base: "1" }),
    persist: opts.persist,
    saveIdleMs: opts.saveIdleMs ?? 60_000,
    saveMaxMs: opts.saveMaxMs ?? 120_000,
  });
}

describe("docService graceful shutdown flush", () => {
  test("awaits flushPersist on all dirty rooms and closes active WebSockets with 1012", async () => {
    const persisted: Array<{ doc: string; markdown: string; title: string }> = [];
    const docs = makeDocs({
      persist: async (doc, snap) => {
        await Bun.sleep(15);
        persisted.push({ doc, markdown: snap.markdown, title: snap.title });
        return { base: "2", hash: "h2" };
      },
    });

    const docId = "Composition/p-graceful-draft";
    const actor = { practitioner: "alice", method: "picked" as const };
    // Open a room via transformLiveMarkdown after seeding via WS open.
    const sent: Uint8Array[] = [];
    const closed: Array<{ code?: number; reason?: string }> = [];
    const fakeWs: any = {
      data: { kind: "doc", doc: docId, session: "sess1", principal: actor, whoName: "Alice" },
      send: (buf: Uint8Array) => sent.push(buf),
      close: (code?: number, reason?: string) => closed.push({ code, reason }),
    };

    // Seed session via wsUpgrade with a mock server.
    await docs.ws.upgrade(
      new Request(`http://127.0.0.1/ws/doc/${encodeURIComponent(docId)}?session=sess1`),
      { upgrade: () => true } as any,
      actor,
    );
    docs.ws.handlers.open(fakeWs);

    // Make the room dirty (debounce timer is 60s, so it will NOT flush on its own).
    const changed = docs.transformLiveMarkdown(docId, (md) => md + " world!", actor);
    expect(changed).toBe(true);
    expect(docs.session(docId)?.dirty).toBe(true);
    expect(persisted.length).toBe(0);

    // Graceful stop MUST close active WS with 1012 and flush dirty room to persistence.
    await docs.stop(2_000);

    expect(closed).toEqual([{ code: 1012, reason: "Service Restart" }]);
    expect(persisted.length).toBe(1);
    expect(persisted[0]).toEqual({ doc: docId, markdown: "Hello world!", title: "Initial" });
    expect(docs.count()).toBe(0);
  });

  test("bounds shutdown flush by timeoutMs when persistence stalls", async () => {
    const docs = makeDocs({
      persist: () => new Promise(() => {}), // never resolves
    });
    const docId = "Composition/p-stall-draft";
    const actor = { practitioner: "alice", method: "picked" as const };
    await docs.ws.upgrade(
      new Request(`http://127.0.0.1/ws/doc/${encodeURIComponent(docId)}?session=sess2`),
      { upgrade: () => true } as any,
      actor,
    );
    docs.transformLiveMarkdown(docId, () => "Stalled edit", actor);
    expect(docs.session(docId)?.dirty).toBe(true);

    const t0 = performance.now();
    await docs.stop(60);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(1_000);
    expect(docs.count()).toBe(0);
  });
});

describe("docService Cycle 2 regressions", () => {
  const DOC = "Composition/p1-draft";
  const actor = { practitioner: "alice", method: "picked" as const };
  const deps = {
    facts: { cached: async () => ({ name: [{ text: "Alice" }] }) } as any,
    mayWrite: async () => undefined,
    publish: () => {},
  };
  const upgrade = (docs: ReturnType<typeof docService>) =>
    docs.ws.upgrade(new Request(`http://x/ws/doc/${encodeURIComponent(DOC)}`), { upgrade: () => true } as any, actor);
  const open = (docs: ReturnType<typeof docService>) => {
    const ydoc = new Y.Doc();
    docs.ws.handlers.open({
      data: { kind: "doc", doc: DOC, session: "tab-00001", principal: actor, whoName: "Alice" },
      send(buf: Uint8Array) {
        const f = decodeWsFrame(buf);
        if (f?.kind === "sync" && f.subtag !== WS_SYNC_STEP1) Y.applyUpdate(ydoc, f.payload);
      },
      close() {},
    } as any);
    return ydoc;
  };
  const structured = (notes: string, tags: string[] = []) => ({
    form: "f",
    qr: {
      resourceType: "QuestionnaireResponse", questionnaire: "http://example.org/f",
      item: [
        { linkId: "notes", text: "Notes", extension: [{ url: richFieldUrl, valueBoolean: true }], answer: [{ valueString: notes }] },
        { linkId: "tags", text: "Tags", answer: tags.map((valueString) => ({ valueString })) },
      ],
    },
  });

  test("H3: forget() during a pending seed never installs the discarded draft", async () => {
    const seeds: ((v: any) => void)[] = [];
    const docs = docService({ ...deps, seed: () => new Promise((r) => { seeds.push(r); }) });
    const opening = upgrade(docs);
    const joining = upgrade(docs); // a second editor shares the same seed
    for (let i = 0; i < 20 && !seeds.length; i++) await Bun.sleep(1);
    docs.forget(DOC);
    seeds[0]({ title: "T", markdown: "discarded", base: `${DOC}/_history/2` });
    for (let i = 0; i < 20 && seeds.length < 2; i++) await Bun.sleep(1);
    expect(docs.session(DOC)).toBeUndefined();
    seeds[1]({ title: "T", markdown: "published", base: "Composition/p1/_history/1" });
    await Promise.all([opening, joining]);
    expect(seeds).toHaveLength(2);
    expect(docs.session(DOC)).toMatchObject({ text: "published", base: "Composition/p1/_history/1" });
    await docs.stop();
  });

  test("H3: a seed still pending at shutdown opens no room", async () => {
    let seed!: (v: any) => void;
    const docs = docService({ ...deps, seed: () => new Promise((r) => { seed = r; }) });
    const opening = upgrade(docs);
    for (let i = 0; i < 20 && !seed; i++) await Bun.sleep(1);
    await docs.stop();
    seed({ title: "T", markdown: "late", base: "Composition/p1/_history/1" });
    expect((await opening)?.status).toBe(503);
    expect(docs.count()).toBe(0);
  });

  test("H5: a transform reaches the Markdown before and after a form, as one update to every editor", async () => {
    const docs = docService({
      ...deps,
      seed: async () => ({ title: "T", markdown: "", structured: structured("see Old"), before: "Old intro\n\n", after: "\n\nOld end\n", base: "Composition/p1/_history/1" }),
      persist: async () => ({ base: `${DOC}/_history/1`, hash: "h" }),
      saveIdleMs: 60_000, saveMaxMs: 60_000,
    });
    await upgrade(docs);
    const peer = open(docs);
    let updates = 0;
    peer.on("update", () => { updates++; });
    expect(docs.transformLiveMarkdown(DOC, (md) => md.replaceAll("Old", "New"), actor)).toBe(true);
    expect(updates).toBe(1);
    const read = readStructuredDoc(peer)!;
    expect([read.before, read.after]).toEqual(["New intro\n\n", "\n\nNew end\n"]);
    expect(read.data.qr.item[0].answer).toEqual([{ valueString: "see New" }]);
    expect(docs.transformLiveMarkdown(DOC, (md) => md.replaceAll("Old", "New"), actor)).toBe(false);
    await docs.stop();
  });

  test("H5 + H4: what a save merged is folded into the room over typing that arrived meanwhile", async () => {
    let finish!: (v: any) => void;
    const docs = docService({
      ...deps,
      seed: async () => ({ title: "T", markdown: "", structured: structured("Notes"), before: "- [ ] box\n\n", after: "", repeats: { tags: true }, base: "Composition/p1/_history/1" }),
      persist: () => new Promise((r) => { finish = r; }),
      saveIdleMs: 1, saveMaxMs: 1,
    });
    await upgrade(docs);
    const peer = open(docs);
    const edit = (change: () => void) => {
      let u!: Uint8Array;
      peer.once("update", (x: Uint8Array) => { u = x; });
      peer.transact(change);
      docs.ws.handlers.message({ data: { doc: DOC, session: "tab-00001", principal: actor, whoName: "Alice" }, send() {}, close() {} } as any, encodeWsSync(WS_SYNC_UPDATE, u));
    };
    edit(() => { (peer.getMap("fields").get("notes") as Y.Text).insert(5, " typed"); });
    for (let i = 0; i < 50 && !finish; i++) await Bun.sleep(2);
    edit(() => { peer.getMap("fields").set("tags", [{ valueString: "B" }]); });
    finish({ base: `${DOC}/_history/3`, hash: "h", mergedStructured: structured("Notes typed, external", ["A"]), mergedBefore: "- [x] box\n\n", mergedAfter: "" });
    await Bun.sleep(1);
    const read = readStructuredDoc(peer)!;
    expect(read.before).toBe("- [x] box\n\n");
    expect(read.data.qr.item[0].answer).toEqual([{ valueString: "Notes typed, external" }]);
    expect(read.data.qr.item[1].answer).toEqual([{ valueString: "A" }, { valueString: "B" }]);
    docs.forget(DOC);
    await docs.stop();
  });

  test("L2: a merge that changes nothing leaves no update listener behind", async () => {
    const listeners: number[] = [];
    const once = Y.Doc.prototype.once, on = Y.Doc.prototype.on, off = Y.Doc.prototype.off;
    let live = 0;
    Y.Doc.prototype.once = function (this: any, n: any, f: any) { if (n === "update") live++; return once.call(this, n, f); } as any;
    Y.Doc.prototype.on = function (this: any, n: any, f: any) { if (n === "update") live++; return on.call(this, n, f); } as any;
    Y.Doc.prototype.off = function (this: any, n: any, f: any) { if (n === "update") live--; return off.call(this, n, f); } as any;
    const docs = docService({
      ...deps,
      seed: async () => ({ title: "T", markdown: "Hello", base: "Composition/p1/_history/1" }),
      persist: async (_doc, snap) => { listeners.push(live); return { base: `${DOC}/_history/2`, hash: "h", mergedMarkdown: snap.markdown }; },
      saveIdleMs: 1, saveMaxMs: 1,
    });
    try {
      await upgrade(docs);
      for (let i = 1; i <= 3; i++) {
        docs.transformLiveMarkdown(DOC, (md) => md + i, actor);
        for (let n = 0; n < 50 && listeners.length < i; n++) await Bun.sleep(2);
        await Bun.sleep(2);
      }
      expect(listeners).toHaveLength(3);
      expect(new Set([...listeners, live]).size).toBe(1);
    } finally {
      Object.assign(Y.Doc.prototype, { once, on, off });
      await docs.stop();
    }
  });
});
