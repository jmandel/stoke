import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { encodeWsMeta, encodeWsSync, WS_SYNC_STEP1, WS_SYNC_STEP2 } from "../live/doc";
import { CoSession, seedDoc } from "./coedit";
import { compositionToPage, pageComposition } from "./model";
import { applyData, docHash, richFieldUrl, structuredToSections, type StructuredData } from "./structured";
import { readableStructuredDoc } from "./structuredDoc";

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
    expect(s.fields.get("tags")).toEqual([{ valueString: "alpha" }]);
    s.ydoc.destroy();
  });
});
