import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { docService } from "./docs";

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
