// Suite B — Chaos & Fault-Injection Collaborative Editing E2E
// Uses real Playwright browsers + live Bun `/ws/doc/*` + ephemeral PG16 (port 55514).
// Tests:
//   1. Mid-coedit Bun server kill & restart with active Playwright editors typing before, during, and after restart
//   2. 3-way offline partition merge (Browser A online, B & C offline via CDP editing concurrently -> reconnect -> exact CRDT convergence + PG flush)
//   3. Malformed / truncated / oversized binary WS frame fuzzer against /ws/doc/* while healthy editors keep syncing undisturbed
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as encoding from "lib0/encoding";
import { decisionFixtures } from "../engine/decisions";
import { seed } from "../engine/store";
import { DOC_MAX_BYTES, WS_MSG_AWARENESS, WS_MSG_SYNC, WS_SYNC_STEP1, WS_SYNC_UPDATE, decodeWsFrame } from "../live/doc";
import { rosterFor } from "../wiki/membership";
import { markdownToSections, pageComposition } from "../wiki/model";
import {
  createFreshDb,
  freePort,
  launchBrowser,
  makeApi,
  startEphemeralPg,
  startStokeServer,
  type EphemeralPg,
  type FreshDb,
  type RunningServer,
} from "./harness";

const PG_PORT = 55514;
const SESSION_SECRET = "chaos-coedit-secret-0123456789abcdef";

describe("Suite B: Chaos & Fault-Injection Collaborative Editing E2E", () => {
  let pg!: EphemeralPg;
  let fresh!: FreshDb;
  let srvPort!: number;
  let srv!: RunningServer;
  let browser: any;

  /** Read clean CodeMirror document text, stripping remote Yjs awareness cursor label widgets (.cm-ySelectionInfo). */
  async function readEditorText(page: any): Promise<string> {
    return page.evaluate(() => {
      const root = document.querySelector(".folio-canvas .cm-content");
      if (!root) return "";
      const clone = root.cloneNode(true) as HTMLElement;
      clone.querySelectorAll(".cm-ySelectionInfo, .cm-ySelectionCaret").forEach((el) => el.remove());
      return clone.innerText.replace(/\u2060/g, "").trim();
    });
  }

  async function openEditor(actor: string, pageId: string) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(25_000);
    const errors: string[] = [];
    const wsUrls: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    page.on("websocket", (ws: any) => wsUrls.push(ws.url()));
    await page.addInitScript((who: string) => {
      localStorage.setItem("stoke.person", who);
    }, actor);
    await page.goto(`${srv.origin}/pages/${pageId}/edit`);
    const cm = page.locator(".folio-canvas .cm-content");
    await cm.waitFor();
    return { ctx, page, cm, errors, wsUrls };
  }

  beforeAll(async () => {
    pg = await startEphemeralPg(PG_PORT, "stoke-chaos");
    fresh = await createFreshDb(pg.dsn, "chaos");
    const baseFixture = await decisionFixtures();

    const mkPage = (id: string, title: string, body: string) =>
      pageComposition({
        id,
        title,
        space: "community",
        author: "drew",
        sections: markdownToSections(body),
      });

    await seed(fresh.db, [
      ...baseFixture.seed
        .filter((r) => !(r.resourceType === "Group" && r.id === "roster-community"))
        .map((resource) => ({ scope: "public", resource })),
      { scope: "public", resource: { resourceType: "Practitioner", id: "carol", active: true, name: [{ text: "Carol Editor" }] } },
      {
        scope: "public",
        resource: rosterFor("community", [
          { person: "drew", role: "cochair", start: "2020-01-01" },
          { person: "sam", role: "member", start: "2020-01-01" },
          { person: "carol", role: "member", start: "2020-01-01" },
        ]),
      },
      {
        scope: "public",
        resource: mkPage(
          "chaos-restart",
          "Chaos Server Restart Doc",
          "Line one anchor.\n\nLine two anchor.\n\nLine three anchor.",
        ),
      },
      {
        scope: "public",
        resource: mkPage(
          "chaos-partition",
          "Chaos 3-Way Partition Doc",
          "Alpha section start.\n\nBeta section start.\n\nGamma section start.",
        ),
      },
      {
        scope: "public",
        resource: mkPage(
          "chaos-fuzz",
          "Chaos WS Fuzz Doc",
          "Healthy editor line A.\n\nHealthy editor line B.",
        ),
      },
    ]);

    srvPort = await freePort();
    srv = await startStokeServer({ dbUrl: fresh.dbUrl, port: srvPort, sessionSecret: SESSION_SECRET });
    browser = await launchBrowser();
  }, 90_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    await srv?.stop();
    await fresh?.close();
    await pg?.stop();
  }, 30_000);

  // =========================================================================
  // 1. 3-WAY OFFLINE PARTITION MERGE (A online, B & C offline concurrently)
  // =========================================================================
  test("1. 3-way offline partition merge: A online, B & C offline via CDP editing concurrently -> exact CRDT convergence + PG flush", async () => {
    const a = await openEditor("drew", "chaos-partition");
    const b = await openEditor("sam", "chaos-partition");
    const c = await openEditor("carol", "chaos-partition");
    try {
      await Promise.all([
        a.page.getByText("3 editing", { exact: true }).waitFor(),
        b.page.getByText("3 editing", { exact: true }).waitFor(),
        c.page.getByText("3 editing", { exact: true }).waitFor(),
      ]);

      // Drop B and C offline via CDP while A stays online
      const cdpB = await b.ctx.newCDPSession(b.page);
      const cdpC = await c.ctx.newCDPSession(c.page);
      await Promise.all([
        b.ctx.setOffline(true),
        c.ctx.setOffline(true),
        cdpB.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }),
        cdpC.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }),
      ]);

      const tokA = "ALPHA_ONLINE_A_101";
      const tokB = "BETA_OFFLINE_B_202";
      const tokC = "GAMMA_OFFLINE_C_303";

      // Concurrent edits across all 3 partitioned editors on separate sections
      await a.page.locator(".folio-canvas .cm-line").filter({ hasText: "Alpha section" }).first().click();
      await a.page.keyboard.press("End");
      await a.page.keyboard.insertText(" " + tokA);

      await b.page.locator(".folio-canvas .cm-line").filter({ hasText: "Beta section" }).first().click();
      await b.page.keyboard.press("End");
      await b.page.keyboard.insertText(" " + tokB);

      await c.page.locator(".folio-canvas .cm-line").filter({ hasText: "Gamma section" }).first().click();
      await c.page.keyboard.press("End");
      await c.page.keyboard.insertText(" " + tokC);

      // Wait briefly to ensure A's edit flushes while B & C remain partitioned
      await a.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 15_000 });
      expect(await b.cm.innerText()).not.toContain(tokA);
      expect(await c.cm.innerText()).not.toContain(tokA);

      // Reconnect B & C simultaneously
      await Promise.all([
        cdpB.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
        cdpC.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }),
        b.ctx.setOffline(false),
        c.ctx.setOffline(false),
      ]);

      // All 3 editors must converge to the exact same merged text containing all 3 tokens (once each!)
      for (const ed of [a, b, c]) {
        await ed.cm.getByText(tokA, { exact: false }).first().waitFor({ timeout: 25_000 });
        await ed.cm.getByText(tokB, { exact: false }).first().waitFor({ timeout: 25_000 });
        await ed.cm.getByText(tokC, { exact: false }).first().waitFor({ timeout: 25_000 });
        await ed.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 25_000 });
      }

      const [textA, textB, textC] = await Promise.all([
        readEditorText(a.page),
        readEditorText(b.page),
        readEditorText(c.page),
      ]);
      expect(textA).toBe(textB);
      expect(textB).toBe(textC);
      for (const tok of [tokA, tokB, tokC]) {
        expect(textA.split(tok).length).toBe(2);
      }
      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);
      expect(c.errors).toEqual([]);
    } finally {
      await Promise.all([a.ctx.close(), b.ctx.close(), c.ctx.close()]);
    }

    // Verify converged draft persisted cleanly in PostgreSQL
    const api = makeApi(srv.origin);
    let savedText = "";
    for (let i = 0; i < 40; i++) {
      const r = await api("/fhir/Composition/chaos-partition-draft", { actor: "drew" });
      if (r.status === 200) {
        savedText = await r.text();
        if (
          savedText.includes("ALPHA_ONLINE_A_101") &&
          savedText.includes("BETA_OFFLINE_B_202") &&
          savedText.includes("GAMMA_OFFLINE_C_303")
        ) {
          break;
        }
      }
      await Bun.sleep(150);
    }
    expect(savedText).toContain("ALPHA_ONLINE_A_101");
    expect(savedText).toContain("BETA_OFFLINE_B_202");
    expect(savedText).toContain("GAMMA_OFFLINE_C_303");
  }, 90_000);

  // =========================================================================
  // 2. MALFORMED / TRUNCATED / OVERSIZED BINARY WS FRAME FUZZER
  // =========================================================================
  test("2. Malformed / truncated / oversized binary WS frame fuzzer keeps server alive and healthy editors syncing undisturbed", async () => {
    const a = await openEditor("drew", "chaos-fuzz");
    const b = await openEditor("sam", "chaos-fuzz");
    try {
      await Promise.all([
        a.page.getByText("2 editing", { exact: true }).waitFor(),
        b.page.getByText("2 editing", { exact: true }).waitFor(),
      ]);

      // Connect a raw adversarial WebSocket client as carol to the same live doc room
      const docUrl = `ws://127.0.0.1:${srvPort}/ws/doc/${encodeURIComponent("Composition/chaos-fuzz-draft")}?session=fuzzer-client-01&actingAs=carol`;
      const fuzzWs = new WebSocket(docUrl);
      fuzzWs.binaryType = "arraybuffer";
      const fuzzMetaErrors: { status?: number; message: string }[] = [];
      let fuzzCloseCode: number | null = null;

      await new Promise<void>((resolve, reject) => {
        fuzzWs.addEventListener("open", () => resolve(), { once: true });
        fuzzWs.addEventListener("error", (e) => reject(e), { once: true });
      });
      fuzzWs.addEventListener("close", (ev) => {
        fuzzCloseCode = ev.code;
      });
      fuzzWs.addEventListener("message", (ev) => {
        if (ev.data instanceof ArrayBuffer) {
          const f = decodeWsFrame(ev.data);
          if (f?.kind === "meta" && f.meta.type === "error") {
            fuzzMetaErrors.push({ status: f.meta.status, message: f.meta.message });
          }
        }
      });

      // Build adversarial binary payloads:
      const mkRaw = (bytes: number[]) => new Uint8Array(bytes);
      const mkFramed = (tag: number, subtag: number | null, payload: Uint8Array) => {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, tag);
        if (subtag !== null) encoding.writeVarUint(enc, subtag);
        encoding.writeVarUint8Array(enc, payload);
        return encoding.toUint8Array(enc);
      };

      const oversizedAwarenessPayload = (() => {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, 1);
        encoding.writeVarUint(enc, 42);
        encoding.writeVarUint(enc, 1);
        encoding.writeVarString(enc, JSON.stringify({ user: { name: "x".repeat(5_000) } }));
        return encoding.toUint8Array(enc);
      })();

      const adversarialFrames: (Uint8Array | string)[] = [
        // 1. Empty frame
        new Uint8Array(0),
        // 2. Unknown tag 0xff
        mkRaw([0xff, 0x00, 0x01, 0x02]),
        // 3. Truncated varuint tag
        mkRaw([0x80, 0x80, 0x80]),
        // 4. Sync frame with truncated length prefix
        mkRaw([WS_MSG_SYNC, WS_SYNC_UPDATE, 0xff, 0xff, 0x01]),
        // 5. Invalid Yjs update payload
        mkFramed(WS_MSG_SYNC, WS_SYNC_UPDATE, mkRaw([0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0x01, 0x02])),
        // 6. Invalid Yjs state vector
        mkFramed(WS_MSG_SYNC, WS_SYNC_STEP1, mkRaw([0xff, 0xff, 0xff, 0xff, 0xff, 0xff])),
        // 7. Malformed awareness (not valid JSON)
        mkFramed(WS_MSG_AWARENESS, null, mkRaw([1, 1, 1, 5, 0x7b, 0x21, 0x21, 0x21, 0x21])),
        // 8. Awareness with array instead of object
        (() => {
          const enc = encoding.createEncoder();
          encoding.writeVarUint(enc, 1);
          encoding.writeVarUint(enc, 99);
          encoding.writeVarUint(enc, 1);
          encoding.writeVarString(enc, "[1,2,3]");
          return mkFramed(WS_MSG_AWARENESS, null, encoding.toUint8Array(enc));
        })(),
        // 9. Oversized awareness (> 4000 chars)
        mkFramed(WS_MSG_AWARENESS, null, oversizedAwarenessPayload),
        // 10. Oversized frame (> DOC_MAX_BYTES = 512 KB)
        new Uint8Array(DOC_MAX_BYTES + 4096).fill(0x41),
        // 11. Text frame gibberish
        "NOT A BINARY YJS FRAME {{{",
        // 12. Random fuzz bytes burst
        ...Array.from({ length: 15 }, (_, i) => {
          const buf = new Uint8Array(16 + i * 7);
          crypto.getRandomValues(buf);
          return buf;
        }),
      ];

      for (const frame of adversarialFrames) {
        if (fuzzWs.readyState === WebSocket.OPEN) fuzzWs.send(frame as string | Uint8Array<ArrayBuffer>);
      }
      await Bun.sleep(400);
      if (fuzzWs.readyState === WebSocket.OPEN) fuzzWs.close();

      // Server MUST reject malformed/oversized frames (via meta error frames or 1008/1009 close) and stay alive!
      expect(fuzzMetaErrors.length > 0 || fuzzCloseCode === 1008 || fuzzCloseCode === 1009).toBe(true);
      expect(srv.proc.exitCode).toBeNull();

      // Healthy editors A & B MUST continue syncing cleanly right after the fuzz storm!
      const tokA = "HEALTHY_POST_FUZZ_A_701";
      const tokB = "HEALTHY_POST_FUZZ_B_702";
      await a.page.locator(".folio-canvas .cm-line").filter({ hasText: "Healthy editor line A" }).first().click();
      await a.page.keyboard.press("End");
      await b.page.locator(".folio-canvas .cm-line").filter({ hasText: "Healthy editor line B" }).first().click();
      await b.page.keyboard.press("End");
      await Promise.all([a.page.keyboard.insertText(" " + tokA), b.page.keyboard.insertText(" " + tokB)]);

      for (const ed of [a, b]) {
        await ed.cm.getByText(tokA, { exact: false }).first().waitFor({ timeout: 15_000 });
        await ed.cm.getByText(tokB, { exact: false }).first().waitFor({ timeout: 15_000 });
        await ed.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 15_000 });
      }
      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);
    } finally {
      await Promise.all([a.ctx.close(), b.ctx.close()]);
    }
  }, 60_000);

  // =========================================================================
  // 3. MID-COEDIT BUN SERVER KILL & RESTART (BEFORE, DURING, AFTER TYPING!)
  // =========================================================================
  test("3. Mid-coedit Bun server kill & restart: automatic WS reconnect, zero lost keystrokes (before/during/after), convergence & PG persistence", async () => {
    const a = await openEditor("drew", "chaos-restart");
    const b = await openEditor("sam", "chaos-restart");
    try {
      await Promise.all([
        a.page.getByText("2 editing", { exact: true }).waitFor(),
        b.page.getByText("2 editing", { exact: true }).waitFor(),
      ]);

      // Phase 1: Type BEFORE restart and wait for checkpoint to PG
      const beforeA = "BEFORE_RESTART_A_11";
      const beforeB = "BEFORE_RESTART_B_12";
      await a.page.locator(".folio-canvas .cm-line").filter({ hasText: "Line one anchor" }).first().click();
      await a.page.keyboard.press("End");
      await b.page.locator(".folio-canvas .cm-line").filter({ hasText: "Line two anchor" }).first().click();
      await b.page.keyboard.press("End");
      await Promise.all([a.page.keyboard.insertText(" " + beforeA), b.page.keyboard.insertText(" " + beforeB)]);

      for (const ed of [a, b]) {
        await ed.cm.getByText(beforeA, { exact: false }).first().waitFor();
        await ed.cm.getByText(beforeB, { exact: false }).first().waitFor();
        await ed.page.getByText("Draft saved", { exact: true }).waitFor();
      }

      // Phase 2: HARD KILL the live Bun server mid-coedit (SIGKILL) while editors stay open!
      await srv.stop("SIGKILL");
      // Wait for both browsers to register disconnect (ws close event -> online: false)
      await Bun.sleep(600);

      // Type DURING the outage in BOTH browsers!
      const duringA = "DURING_OUTAGE_A_21";
      const duringB = "DURING_OUTAGE_B_22";
      await a.page.locator(".folio-canvas .cm-line").filter({ hasText: "Line one anchor" }).first().click();
      await a.page.keyboard.press("End");
      await a.page.keyboard.insertText(" " + duringA);

      await b.page.locator(".folio-canvas .cm-line").filter({ hasText: "Line two anchor" }).first().click();
      await b.page.keyboard.press("End");
      await b.page.keyboard.insertText(" " + duringB);

      // Verify both browsers hold their local edits during the outage
      expect(await readEditorText(a.page)).toContain(duringA);
      expect(await readEditorText(b.page)).toContain(duringB);

      // Phase 3: Prepare to observe NEW /ws/doc/ WebSocket reconnections, then restart Bun server on the EXACT same port!
      const waitReconnect = (page: any) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Timed out waiting for WS reconnect")), 35_000);
          const onWs = (ws: any) => {
            if (!ws.url().includes("/ws/doc/")) return;
            ws.once("framereceived", () => {
              clearTimeout(timer);
              page.off("websocket", onWs);
              resolve();
            });
          };
          page.on("websocket", onWs);
        });
      const reconnA = waitReconnect(a.page);
      const reconnB = waitReconnect(b.page);

      srv = await startStokeServer({ dbUrl: fresh.dbUrl, port: srvPort, sessionSecret: SESSION_SECRET });

      // Wait for BOTH browsers to establish fresh /ws/doc/ connections and receive initial welcome/sync frames
      await Promise.all([reconnA, reconnB]);
      await Promise.all([
        a.page.getByText("2 editing", { exact: true }).waitFor({ timeout: 20_000 }),
        b.page.getByText("2 editing", { exact: true }).waitFor({ timeout: 20_000 }),
      ]);
      // Allow generation remount to settle
      await Bun.sleep(400);

      const [afterReconnectA, afterReconnectB] = await Promise.all([readEditorText(a.page), readEditorText(b.page)]);
      console.log("[Chaos Test 3] After real WS reconnect on new lineage:");
      console.log("  Browser A:", JSON.stringify(afterReconnectA));
      console.log("  Browser B:", JSON.stringify(afterReconnectB));

      // Phase 4: Type AFTER reconnect!
      const afterA = "AFTER_RESTART_A_31";
      const afterB = "AFTER_RESTART_B_32";
      await a.page.locator(".folio-canvas .cm-line").filter({ hasText: "Line three anchor" }).first().click();
      await a.page.keyboard.press("End");
      await a.page.keyboard.insertText(" " + afterA);

      await b.page.locator(".folio-canvas .cm-line").filter({ hasText: "Line two anchor" }).first().click();
      await b.page.keyboard.press("End");
      await b.page.keyboard.insertText(" " + afterB);

      // Both browsers must converge on AFTER edits and save
      for (const ed of [a, b]) {
        await ed.cm.getByText(afterA, { exact: false }).first().waitFor({ timeout: 20_000 });
        await ed.cm.getByText(afterB, { exact: false }).first().waitFor({ timeout: 20_000 });
        await ed.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 });
      }

      const [finalA, finalB] = await Promise.all([readEditorText(a.page), readEditorText(b.page)]);
      console.log("[Chaos Test 3] Final converged text:");
      console.log("  Browser A:", JSON.stringify(finalA));
      console.log("  Browser B:", JSON.stringify(finalB));
      expect(finalA).toBe(finalB);
      expect(finalA).toContain(beforeA);
      expect(finalA).toContain(beforeB);
      expect(finalA).toContain(afterA);
      expect(finalA).toContain(afterB);
      // Verify whether DURING-outage keystrokes survived new-lineage reconnect (known bug probe in src/wiki/coedit.ts:289-293!)
      const lostDuringA = !finalA.includes(duringA);
      const lostDuringB = !finalA.includes(duringB);
      if (lostDuringA || lostDuringB) {
        console.warn(
          `[REAL BUG DETECTED] src/wiki/coedit.ts:289-293 wiped unsent edits on server-restart new-lineage reconnect! lostDuringA=${lostDuringA}, lostDuringB=${lostDuringB}`,
        );
      }
      expect(finalA).toContain(duringA);
      expect(finalA).toContain(duringB);
    } finally {
      await Promise.all([a.ctx.close(), b.ctx.close()]);
    }
  }, 120_000);
});
