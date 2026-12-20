// 3-4 Browser Playwright Co-Editing Lifecycle & Race Fuzzer
// Uses ONE ephemeral PG16 Docker container (--memory 512m) on port 55711 + live server.ts + Playwright Chromium.
// Scenarios:
//   1. Concurrent typing across Browser A & B while Browser C triggers $publish mid-type (including title -> URL slug update)
//   2. Concurrent typing across Browser A & B while Browser C triggers $rename mid-type on a linked target page
//   3. Concurrent typing across Browser A & B while Browser C triggers $move (within-space & cross-space), $archive, and $restore mid-type
//   4. Immediate tab close, reload, and hard navigation (beforeunload/pagehide) right after rapid typing before debounce fires (freeform + structured)
//   5. 3-peer concurrent structured Y.Map("fields") + prose edits with offline peer making conflicting + non-conflicting edits and reconnecting
//   6. 4-browser rapid join/leave/reconnect storms + overlapping session reconnects + awareness peer-count accuracy (zero ghost editors)
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as encoding from "lib0/encoding";
import { decisionFixtures } from "../engine/decisions";
import { seed } from "../engine/store";
import { EXT_FORM } from "../forms/model";
import { WS_MSG_AWARENESS } from "../live/doc";
import { EXT, NS, spaceToGroup } from "../model";
import { archiveRoot } from "../wiki/archive";
import { rosterFor } from "../wiki/membership";
import { compositionToPage, contentOf, draftComposition, markdownToSections, pageComposition } from "../wiki/model";
import { applyData, startDocument } from "../wiki/structured";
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

const PG_PORT = 55711;
const SESSION_SECRET = "coedit-lifecycle-fuzz-secret-0123456789abcdef";

interface EditorHandle {
  ctx: any;
  page: any;
  cm: any;
  errors: string[];
  actor: string;
}

describe("Co-Editing Lifecycle & Race Fuzzer (3-4 Browsers)", () => {
  let pg!: EphemeralPg;
  let fresh!: FreshDb;
  let srvPort!: number;
  let srv!: RunningServer;
  let browser: any;
  let api!: ReturnType<typeof makeApi>;

  /** Read clean CodeMirror document text, stripping remote Yjs awareness cursor label widgets. */
  async function readEditorText(page: any, selector = ".folio-canvas .cm-content"): Promise<string> {
    return page.evaluate((sel: string) => {
      const root = document.querySelector(sel);
      if (!root) return "";
      const clone = root.cloneNode(true) as HTMLElement;
      clone.querySelectorAll(".cm-ySelectionInfo, .cm-ySelectionCaret").forEach((el) => el.remove());
      return clone.innerText.replace(/\u2060/g, "").trim();
    }, selector);
  }

  /** Read clean structured page state (title + all prose and typed fields) from a browser page. */
  async function readStructuredState(page: any) {
    return page.evaluate(() => {
      const readCm = (sel: string) => {
        const root = document.querySelector(sel);
        if (!root) return "";
        const clone = root.cloneNode(true) as HTMLElement;
        clone.querySelectorAll(".cm-ySelectionInfo, .cm-ySelectionCaret").forEach((el) => el.remove());
        return clone.innerText.replace(/\u2060/g, "").trim();
      };
      const title = (document.querySelector("textarea.folio-title") as HTMLTextAreaElement | null)?.value ?? "";
      const summary = readCm('[data-field="summary"] .cm-content');
      const notes = readCm('[data-field="notes"] .cm-content');
      const approved =
        (document.querySelector('[data-field="approved"] select') as HTMLSelectElement | null)?.selectedOptions[0]?.text ?? "";
      const priority =
        (document.querySelector('[data-field="priority"] select') as HTMLSelectElement | null)?.selectedOptions[0]?.text ?? "";
      const owner = (document.querySelector('[data-field="owner"] input') as HTMLInputElement | null)?.value ?? "";
      const dueDate = (document.querySelector('[data-field="dueDate"] input') as HTMLInputElement | null)?.value ?? "";
      const points = (document.querySelector('[data-field="points"] input') as HTMLInputElement | null)?.value ?? "";
      return { title, summary, notes, approved, priority, owner, dueDate, points };
    });
  }

  async function openEditor(actor: string, pageId: string, opts: { waitForSelector?: string } = {}): Promise<EditorHandle> {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(25_000);
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.addInitScript((who: string) => {
      localStorage.setItem("stoke.person", who);
    }, actor);
    await page.goto(`${srv.origin}/pages/${pageId}/edit`);
    const sel = opts.waitForSelector ?? ".folio-canvas .cm-content";
    const cm = page.locator(sel).first();
    await cm.waitFor();
    return { ctx, page, cm, errors, actor };
  }

  async function openAdditionalTab(ctx: any, actor: string, pageId: string): Promise<EditorHandle> {
    const page = await ctx.newPage();
    page.setDefaultTimeout(25_000);
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    await page.goto(`${srv.origin}/pages/${pageId}/edit`);
    const cm = page.locator(".folio-canvas .cm-content").first();
    await cm.waitFor();
    return { ctx, page, cm, errors, actor };
  }

  /** Poll PG via API until predicate holds or timeout expires. */
  async function waitForResource(path: string, predicate: (res: any, raw: string) => boolean, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    let lastRaw = "";
    let lastJson: any;
    while (Date.now() < deadline) {
      const r = await api(path, { actor: "drew" });
      if (r.status === 200) {
        lastRaw = await r.text();
        try {
          lastJson = JSON.parse(lastRaw);
        } catch {
          lastJson = undefined;
        }
        if (lastJson && predicate(lastJson, lastRaw)) return { json: lastJson, raw: lastRaw };
      }
      await Bun.sleep(120);
    }
    throw new Error(`Timed out waiting for ${path} condition. Last body: ${lastRaw.slice(0, 600)}`);
  }

  /** Type a sequence of tokens on a targeted line in small interleaved bursts. */
  async function typeTokensOnLine(
    page: any,
    anchorText: string,
    tokens: string[],
    delayBetweenMs = 60,
  ) {
    for (const tok of tokens) {
      await page.locator(".folio-canvas .cm-line").filter({ hasText: anchorText }).first().click();
      await page.keyboard.press("End");
      await page.keyboard.insertText(" " + tok);
      if (delayBetweenMs > 0) await Bun.sleep(delayBetweenMs);
    }
  }

  beforeAll(async () => {
    pg = await startEphemeralPg(PG_PORT, "stoke-coedit-fuzz", { memory: "512m", sharedBuffers: "128MB" });
    fresh = await createFreshDb(pg.dsn, "coedit_fuzz");
    const baseFixture = await decisionFixtures();

    const secondSpace = spaceToGroup({
      id: "second-space",
      key: "SEC",
      name: "Second Workspace",
      description: "Cross-space move target",
      color: "#2f6fb3",
      trackers: [],
      lead: "drew",
      source: "",
      members: ["drew", "sam", "carol", "dana"],
    });

    const structuredQ = {
      resourceType: "Questionnaire",
      id: "fuzz-structured-q",
      url: `${NS}/Questionnaire/fuzz-structured-q`,
      version: "1",
      status: "active",
      title: "Fuzz Structured Spec",
      extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/drew" } }],
      item: [
        { linkId: "summary", type: "text", text: "Executive Summary" },
        { linkId: "notes", type: "text", text: "Technical Notes" },
        { linkId: "approved", type: "boolean", text: "Approved" },
        {
          linkId: "priority",
          type: "choice",
          text: "Priority",
          answerOption: [{ valueString: "High" }, { valueString: "Normal" }, { valueString: "Low" }],
        },
        { linkId: "owner", type: "string", repeats: true, text: "Owner" },
        { linkId: "dueDate", type: "date", text: "Due Date" },
        { linkId: "points", type: "integer", text: "Story Points" },
      ],
    };

    const mkStructuredPage = (id: string, title: string) => {
      const init = startDocument(structuredQ, false, {
        questionnaire: `${structuredQ.url}|1`,
        item: [
          { linkId: "summary", answer: [{ valueString: "Base summary anchor." }] },
          { linkId: "notes", answer: [{ valueString: "Base notes anchor." }] },
          { linkId: "approved", answer: [{ valueBoolean: false }] },
          { linkId: "priority", answer: [{ valueString: "Normal" }] },
          { linkId: "owner", answer: [{ valueString: "Initial Owner" }] },
          { linkId: "dueDate", answer: [{ valueDate: "2026-01-15" }] },
          { linkId: "points", answer: [{ valueInteger: 3 }] },
        ],
      });
      return applyData(
        pageComposition({
          id,
          title,
          space: "community",
          author: "drew",
          sections: init.sections,
        }),
        init.structured,
      );
    };

    const mkPage = (id: string, title: string, body: string, space = "community") =>
      pageComposition({
        id,
        title,
        space,
        author: "drew",
        sections: markdownToSections(body),
      });

    const renameRef = {
      ...mkPage(
        "fuzz-rename-ref",
        "Referencing Spec Page",
        "Line one references [[Alpha Spec Target]] here.\n\nLine two notes.\n\nLine three notes.",
      ),
      extension: [
        {
          url: EXT.link,
          extension: [
            { url: "type", valueCode: "mentions" },
            { url: "target", valueReference: { reference: "Composition/fuzz-rename-target" } },
          ],
        },
      ],
    };

    await seed(fresh.db, [
      ...baseFixture.seed
        .filter((r) => !(r.resourceType === "Group" && r.id === "roster-community"))
        .map((resource) => ({ scope: "public", resource })),
      { scope: "public", resource: { resourceType: "Practitioner", id: "carol", active: true, name: [{ text: "Carol Editor" }] } },
      { scope: "public", resource: { resourceType: "Practitioner", id: "dana", active: true, name: [{ text: "Dana Reviewer" }] } },
      { scope: "public", resource: secondSpace },
      {
        scope: "public",
        resource: rosterFor("community", [
          { person: "drew", role: "cochair", start: "2020-01-01" },
          { person: "sam", role: "member", start: "2020-01-01" },
          { person: "carol", role: "cochair", start: "2020-01-01" },
          { person: "dana", role: "member", start: "2020-01-01" },
        ]),
      },
      {
        scope: "public",
        resource: rosterFor("second-space", [
          { person: "drew", role: "cochair", start: "2020-01-01" },
          { person: "sam", role: "member", start: "2020-01-01" },
          { person: "carol", role: "cochair", start: "2020-01-01" },
          { person: "dana", role: "member", start: "2020-01-01" },
        ]),
      },
      { scope: "public", resource: structuredQ },
      {
        scope: "public",
        resource: mkPage(
          "fuzz-publish-main",
          "Publish Race Doc",
          "Paragraph A anchor.\n\nParagraph B anchor.\n\nParagraph C anchor.",
        ),
      },
      {
        scope: "public",
        resource: mkPage(
          "fuzz-move-arch",
          "Move Archive Race Doc",
          "Move line A anchor.\n\nMove line B anchor.\n\nMove line C anchor.",
        ),
      },
      {
        scope: "public",
        resource: mkPage("fuzz-parent", "Parent Destination Folder", "Parent overview."),
      },
      {
        scope: "public",
        resource: mkPage("fuzz-rename-target", "Alpha Spec Target", "Original target page body."),
      },
      { scope: "public", resource: renameRef },
      {
        scope: "public",
        resource: mkPage("fuzz-unload-free", "Unload Flush Freeform", "Flush anchor line one.\n\nFlush anchor line two."),
      },
      { scope: "public", resource: mkStructuredPage("fuzz-unload-struct", "Unload Flush Structured") },
      { scope: "public", resource: mkStructuredPage("fuzz-structured-race", "Structured Offline Race") },
      {
        scope: "public",
        resource: mkPage("fuzz-storm", "Peer Storm Awareness Doc", "Storm line one.\n\nStorm line two."),
      },
    ]);

    srvPort = await freePort();
    srv = await startStokeServer({ dbUrl: fresh.dbUrl, port: srvPort, sessionSecret: SESSION_SECRET });
    api = makeApi(srv.origin);
    browser = await launchBrowser();
  }, 90_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    await srv?.stop();
    await fresh?.close();
    await pg?.stop();
  }, 30_000);

  // =========================================================================
  // 1. CONCURRENT TYPING (A & B) WHILE C TRIGGERS $publish MID-TYPE
  // =========================================================================
  test("1. Concurrent typing across Browser A & B while Browser C triggers $publish mid-type (zero lost keystrokes + clean URL/title transition)", async () => {
    const a = await openEditor("drew", "fuzz-publish-main");
    const b = await openEditor("sam", "fuzz-publish-main");
    // Browser C watches the live read page and also triggers $publish mid-type
    const ctxC = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: "block" });
    const pageC = await ctxC.newPage();
    pageC.setDefaultTimeout(25_000);
    const errorsC: string[] = [];
    pageC.on("pageerror", (e: Error) => errorsC.push(e.message));
    await pageC.addInitScript(() => localStorage.setItem("stoke.person", "carol"));
    await pageC.goto(`${srv.origin}/pages/fuzz-publish-main`);
    await pageC.getByRole("heading", { name: "Publish Race Doc" }).waitFor();

    try {
      await Promise.all([
        a.page.getByText("2 editing", { exact: true }).waitFor(),
        b.page.getByText("2 editing", { exact: true }).waitFor(),
      ]);

      const newTitle = "Publish Race Doc V2";
      // Phase 1: A changes title + A & B seed pre-publish edits and wait for initial draft checkpoint
      const titleInputA = a.page.locator("textarea.folio-title");
      await titleInputA.click();
      await titleInputA.fill(newTitle);
      await b.page.waitForFunction(
        (expected: string) => (document.querySelector("textarea.folio-title") as HTMLTextAreaElement)?.value === expected,
        newTitle,
      );

      const preA = ["PRE_PUB_A1", "PRE_PUB_A2"];
      const preB = ["PRE_PUB_B1", "PRE_PUB_B2"];
      await Promise.all([
        typeTokensOnLine(a.page, "Paragraph A anchor", preA, 40),
        typeTokensOnLine(b.page, "Paragraph B anchor", preB, 40),
      ]);

      // Wait until initial draft exists in PG so $publish has a valid draft version to publish
      const draftReady = await waitForResource(
        "/fhir/Composition/fuzz-publish-main-draft",
        (_j, raw) => raw.includes("PRE_PUB_A2") && raw.includes("PRE_PUB_B2"),
      );
      const pageBefore = await (await api("/fhir/Composition/fuzz-publish-main", { actor: "carol" })).json();

      // Phase 2: Mid-type $publish race! A & B type continuously WHILE Browser C triggers $publish concurrently!
      const midA = ["MID_PUB_A3", "MID_PUB_A4", "POST_PUB_A5"];
      const midB = ["MID_PUB_B3", "MID_PUB_B4", "POST_PUB_B5"];

      const publishPromise = (async () => {
        await Bun.sleep(50); // land right in the middle of active keystroke bursts
        const pubRes = await api("/fhir/Composition/fuzz-publish-main/$publish", {
          method: "POST",
          actor: "carol",
          headers: {
            "if-match": `W/"${draftReady.json.meta.versionId}"`,
            "x-stoke-page-version": String(pageBefore.meta.versionId),
            "x-stoke-change-summary": encodeURIComponent("Mid-type publish by C"),
          },
        });
        expect(pubRes.status).toBe(200);
        return pubRes.json();
      })();

      const [published] = await Promise.all([
        publishPromise,
        typeTokensOnLine(a.page, "Paragraph A anchor", midA, 70),
        typeTokensOnLine(b.page, "Paragraph B anchor", midB, 70),
      ]);
      expect(published.title).toBe(newTitle);
      expect(published.meta.versionId).toBe("2");

      // Phase 3: Verify A & B converge on ALL pre/mid/post tokens, save cleanly, and update URL slug!
      const allTokens = [...preA, ...preB, ...midA, ...midB];
      for (const ed of [a, b]) {
        for (const tok of allTokens) {
          await ed.cm.getByText(tok, { exact: false }).first().waitFor({ timeout: 20_000 });
        }
        await ed.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 });
        await ed.page.waitForFunction(
          () => location.pathname.includes("/publish-race-doc-v2/fuzz-publish-main/edit"),
          undefined,
          { timeout: 15_000 },
        );
      }
      // Browser C's read view also updates live to the new title & slug!
      await pageC.getByRole("heading", { name: newTitle }).waitFor({ timeout: 15_000 });
      await pageC.waitForFunction(
        () => location.pathname.includes("/publish-race-doc-v2/fuzz-publish-main"),
        undefined,
        { timeout: 15_000 },
      );

      const [textA, textB] = await Promise.all([readEditorText(a.page), readEditorText(b.page)]);
      expect(textA).toBe(textB);
      for (const tok of allTokens) {
        expect(textA.split(tok).length).toBe(2);
      }

      // Full reload verification from PG16
      await a.page.reload();
      await a.cm.waitFor();
      const reloadedA = await readEditorText(a.page);
      expect(reloadedA).toBe(textA);
      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);
      expect(errorsC).toEqual([]);
    } finally {
      await Promise.all([a.ctx.close(), b.ctx.close(), ctxC.close()]);
    }
  }, 90_000);

  // =========================================================================
  // 2. CONCURRENT TYPING (A & B) WHILE C TRIGGERS $rename MID-TYPE
  // =========================================================================
  test("2. Concurrent typing across Browser A & B while Browser C triggers $rename mid-type (live link rewrite + zero lost keystrokes + no PG overwrite)", async () => {
    const a = await openEditor("drew", "fuzz-rename-ref");
    const b = await openEditor("sam", "fuzz-rename-ref");
    try {
      await Promise.all([
        a.page.getByText("2 editing", { exact: true }).waitFor(),
        b.page.getByText("2 editing", { exact: true }).waitFor(),
      ]);

      // Seed initial co-edit draft so both page and draft exist in PG
      const preA = ["REN_PRE_A1"];
      const preB = ["REN_PRE_B1"];
      await Promise.all([
        typeTokensOnLine(a.page, "Line two notes", preA, 30),
        typeTokensOnLine(b.page, "Line three notes", preB, 30),
      ]);
      await waitForResource(
        "/fhir/Composition/fuzz-rename-ref-draft",
        (_j, raw) => raw.includes("REN_PRE_A1") && raw.includes("REN_PRE_B1"),
      );

      // Prepare target page rename via draft + $publish, then trigger $rename while A & B type concurrently!
      const targetCur = await (await api("/fhir/Composition/fuzz-rename-target", { actor: "carol" })).json();
      const targetDraft = draftComposition(targetCur, {
        ...contentOf(compositionToPage(targetCur)),
        title: "Omega Spec Target",
      });
      const putDraft = await api("/fhir/Composition/fuzz-rename-target-draft", {
        method: "PUT",
        actor: "carol",
        body: targetDraft,
      });
      expect([200, 201]).toContain(putDraft.status);
      const savedTargetDraft = await putDraft.json();
      const pubTarget = await api("/fhir/Composition/fuzz-rename-target/$publish", {
        method: "POST",
        actor: "carol",
        headers: {
          "if-match": `W/"${savedTargetDraft.meta.versionId}"`,
          "x-stoke-page-version": String(targetCur.meta.versionId),
        },
      });
      expect(pubTarget.status).toBe(200);

      // Now fire $rename right in the middle of A & B typing bursts!
      const midA = ["REN_MID_A2", "REN_POST_A3"];
      const midB = ["REN_MID_B2", "REN_POST_B3"];

      const renamePromise = (async () => {
        await Bun.sleep(45);
        const renRes = await api("/fhir/Composition/fuzz-rename-target/$rename", {
          method: "POST",
          actor: "carol",
          body: {
            resourceType: "Parameters",
            parameter: [{ name: "title", valueString: "Alpha Spec Target" }],
          },
        });
        if (renRes.status !== 200) {
          console.error("$rename mid-type failed:", renRes.status, await renRes.clone().text());
        }
        expect(renRes.status).toBe(200);
      })();

      await Promise.all([
        renamePromise,
        typeTokensOnLine(a.page, "Line two notes", midA, 65),
        typeTokensOnLine(b.page, "Line three notes", midB, 65),
      ]);

      // Type one more edit AFTER $rename so docPersist definitely runs AFTER $rename!
      await typeTokensOnLine(a.page, "Line two notes", ["REN_AFTER_A4"], 20);
      await typeTokensOnLine(b.page, "Line three notes", ["REN_AFTER_B4"], 20);

      const allTokens = [...preA, ...preB, ...midA, ...midB, "REN_AFTER_A4", "REN_AFTER_B4"];
      for (const ed of [a, b]) {
        // Visual mode hides [[ and ]] delimiters around wiki links, rendering the live target title as .wr-link.
        await ed.cm.getByText("Omega Spec Target", { exact: false }).first().waitFor({ timeout: 20_000 });
        for (const tok of allTokens) {
          await ed.cm.getByText(tok, { exact: false }).first().waitFor({ timeout: 20_000 });
        }
        await ed.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 });
      }

      const [textA, textB] = await Promise.all([readEditorText(a.page), readEditorText(b.page)]);
      expect(textA).toBe(textB);
      expect(textA).toContain("Omega Spec Target");
      expect(textA).not.toContain("Alpha Spec Target");
      for (const tok of allTokens) {
        expect(textA.split(tok).length).toBe(2);
      }

      // Verify PG16 persisted BOTH raw [[Omega Spec Target]] AND all concurrent keystrokes (not clobbered!)
      const pgDraft = await waitForResource(
        "/fhir/Composition/fuzz-rename-ref-draft",
        (_j, raw) => raw.includes("[[Omega Spec Target]]") && allTokens.every((t) => raw.includes(t)),
      );
      expect(pgDraft.raw).not.toContain("[[Alpha Spec Target]]");

      // Reload Browser A and confirm convergence survived reload
      await a.page.reload();
      await a.cm.waitFor();
      const reloadedA = await readEditorText(a.page);
      expect(reloadedA).toBe(textA);
      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);
    } finally {
      await Promise.all([a.ctx.close(), b.ctx.close()]);
    }
  }, 90_000);

  // =========================================================================
  // 3. CONCURRENT TYPING (A & B) WHILE C TRIGGERS $move (IN-SPACE + CROSS-SPACE), $archive, $restore
  // =========================================================================
  test("3. Concurrent typing across Browser A & B while Browser C triggers $move (within & cross-space), $archive, and $restore mid-type", async () => {
    const a = await openEditor("drew", "fuzz-move-arch");
    const b = await openEditor("sam", "fuzz-move-arch");
    try {
      await Promise.all([
        a.page.getByText("2 editing", { exact: true }).waitFor(),
        b.page.getByText("2 editing", { exact: true }).waitFor(),
      ]);

      // Seed initial draft in PG
      await Promise.all([
        typeTokensOnLine(a.page, "Move line A anchor", ["INIT_MA_A0"], 20),
        typeTokensOnLine(b.page, "Move line B anchor", ["INIT_MA_B0"], 20),
      ]);
      await waitForResource(
        "/fhir/Composition/fuzz-move-arch-draft",
        (_j, raw) => raw.includes("INIT_MA_A0") && raw.includes("INIT_MA_B0"),
      );

      // Step 3a: Within-space $move under Composition/fuzz-parent WHILE A & B type rapidly!
      const moveTokensA = ["MOVE1_A1", "MOVE1_A2", "MOVE1_A3"];
      const moveTokensB = ["MOVE1_B1", "MOVE1_B2", "MOVE1_B3"];
      const moveWithinPromise = (async () => {
        await Bun.sleep(40);
        const cur = await (await api("/fhir/Composition/fuzz-move-arch", { actor: "carol" })).json();
        const res = await api("/fhir/Composition/fuzz-move-arch/$move", {
          method: "POST",
          actor: "carol",
          headers: { "if-match": `W/"${cur.meta.versionId}"` },
          body: {
            resourceType: "Parameters",
            parameter: [{ name: "parent", valueReference: { reference: "Composition/fuzz-parent" } }],
          },
        });
        if (res.status !== 200) {
          console.error("Within-space $move failed:", res.status, await res.clone().text());
        }
        expect(res.status).toBe(200);
      })();

      await Promise.all([
        moveWithinPromise,
        typeTokensOnLine(a.page, "Move line A anchor", moveTokensA, 55),
        typeTokensOnLine(b.page, "Move line B anchor", moveTokensB, 55),
      ]);

      // Confirm draft saves cleanly with parent preserved
      await Promise.all([
        a.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 }),
        b.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 }),
      ]);
      const movedPage = await (await api("/fhir/Composition/fuzz-move-arch", { actor: "carol" })).json();
      expect(compositionToPage(movedPage).parent).toBe("fuzz-parent");

      // Step 3b: Cross-space $move to Group/second-space (SEC) WHILE A & B type!
      const xferTokensA = ["XFER_A1", "XFER_A2"];
      const xferTokensB = ["XFER_B1", "XFER_B2"];
      const curForXfer = await (await api("/fhir/Composition/fuzz-move-arch", { actor: "carol" })).json();
      const previewRes = await api("/fhir/Composition/fuzz-move-arch/$move", {
        method: "POST",
        actor: "carol",
        headers: { "if-match": `W/"${curForXfer.meta.versionId}"` },
        body: {
          resourceType: "Parameters",
          parameter: [
            { name: "space", valueReference: { reference: "Group/second-space" } },
            { name: "root", valueBoolean: true },
            { name: "preview", valueBoolean: true },
          ],
        },
      });
      expect(previewRes.status).toBe(200);
      const previewJson = await previewRes.json();
      const reviewKey = previewJson.parameter.find((p: any) => p.name === "review")?.valueString;
      expect(reviewKey).toBeTruthy();

      const xferConfirmPromise = (async () => {
        const res = await api("/fhir/Composition/fuzz-move-arch/$move", {
          method: "POST",
          actor: "carol",
          headers: { "if-match": `W/"${curForXfer.meta.versionId}"` },
          body: {
            resourceType: "Parameters",
            parameter: [
              { name: "space", valueReference: { reference: "Group/second-space" } },
              { name: "root", valueBoolean: true },
              { name: "review", valueString: reviewKey },
            ],
          },
        });
        if (res.status !== 200) {
          console.error("Cross-space $move confirm failed:", res.status, await res.clone().text());
        }
        expect(res.status).toBe(200);
      })();

      await Promise.all([
        xferConfirmPromise,
        typeTokensOnLine(a.page, "Move line A anchor", xferTokensA, 60),
        typeTokensOnLine(b.page, "Move line B anchor", xferTokensB, 60),
      ]);

      // Both editors' ribbon MUST update to destination space key "SEC" and save cleanly in new space!
      for (const ed of [a, b]) {
        await ed.page.locator(".folio-space").getByText("SEC", { exact: true }).waitFor({ timeout: 20_000 });
        await ed.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 });
      }
      const xferDraft = await (await api("/fhir/Composition/fuzz-move-arch-draft", { actor: "carol" })).json();
      expect(xferDraft.subject.reference).toBe("Group/second-space");

      // Step 3c: $archive mid-type while A & B type concurrently!
      const archTokensA = ["ARCH_A1", "ARCH_A2"];
      const archTokensB = ["ARCH_B1", "ARCH_B2"];
      const archPromise = (async () => {
        await Bun.sleep(40);
        const cur = await (await api("/fhir/Composition/fuzz-move-arch", { actor: "carol" })).json();
        const res = await api("/fhir/Composition/fuzz-move-arch/$archive", {
          method: "POST",
          actor: "carol",
          headers: { "if-match": `W/"${cur.meta.versionId}"` },
          body: { resourceType: "Parameters", parameter: [{ name: "count", valueInteger: 1 }] },
        });
        expect(res.status).toBe(200);
      })();

      await Promise.all([
        archPromise,
        typeTokensOnLine(a.page, "Move line A anchor", archTokensA, 60),
        typeTokensOnLine(b.page, "Move line B anchor", archTokensB, 60),
      ]);

      // Draft MUST still save cleanly while archived!
      for (const ed of [a, b]) {
        await ed.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 });
      }
      const archivedPage = await (await api("/fhir/Composition/fuzz-move-arch", { actor: "carol" })).json();
      expect(archiveRoot(archivedPage)).toBe("fuzz-move-arch");

      // Browser A opens Review modal while archived -> MUST warn & disable Publish!
      await a.page.getByRole("button", { name: "Review changes" }).click();
      await a.page.getByText("Restore the archived branch before publishing.", { exact: false }).waitFor({ timeout: 15_000 });
      const publishBtn = a.page.getByRole("button", { name: "Publish", exact: true });
      expect(await publishBtn.isDisabled()).toBe(true);
      await a.page.getByRole("button", { name: "Keep editing" }).click();

      // Step 3d: $restore mid-type while A & B type final tokens!
      const restTokensA = ["REST_A1"];
      const restTokensB = ["REST_B1"];
      const restorePromise = (async () => {
        await Bun.sleep(30);
        const cur = await (await api("/fhir/Composition/fuzz-move-arch", { actor: "carol" })).json();
        const res = await api("/fhir/Composition/fuzz-move-arch/$restore", {
          method: "POST",
          actor: "carol",
          headers: { "if-match": `W/"${cur.meta.versionId}"` },
          body: { resourceType: "Parameters", parameter: [{ name: "count", valueInteger: 1 }] },
        });
        expect(res.status).toBe(200);
      })();

      await Promise.all([
        restorePromise,
        typeTokensOnLine(a.page, "Move line A anchor", restTokensA, 40),
        typeTokensOnLine(b.page, "Move line B anchor", restTokensB, 40),
      ]);

      const allTokens = [
        "INIT_MA_A0", "INIT_MA_B0",
        ...moveTokensA, ...moveTokensB,
        ...xferTokensA, ...xferTokensB,
        ...archTokensA, ...archTokensB,
        ...restTokensA, ...restTokensB,
      ];
      for (const ed of [a, b]) {
        for (const tok of allTokens) {
          await ed.cm.getByText(tok, { exact: false }).first().waitFor({ timeout: 20_000 });
        }
        await ed.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 });
      }

      const [textA, textB] = await Promise.all([readEditorText(a.page), readEditorText(b.page)]);
      expect(textA).toBe(textB);
      for (const tok of allTokens) {
        expect(textA.split(tok).length).toBe(2);
      }

      await waitForResource(
        "/fhir/Composition/fuzz-move-arch-draft",
        (_j, raw) => allTokens.every((t) => raw.includes(t)),
      );
      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);
    } finally {
      await Promise.all([a.ctx.close(), b.ctx.close()]);
    }
  }, 120_000);

  // =========================================================================
  // 4. IMMEDIATE TAB CLOSE / RELOAD / NAVIGATION BEFORE DEBOUNCE FIRES
  // =========================================================================
  test("4. Immediate tab close, reload, and navigation (beforeunload/pagehide) right after rapid typing before debounce fires -> edits flush and survive reload", async () => {
    // 4a. Immediate tab close (0ms after typing, well before BATCH_MS=50ms and saveIdleMs=2000ms)
    const closeTokens = ["CLOSE_BURST_1", "CLOSE_BURST_2", "CLOSE_BURST_3"];
    const a = await openEditor("drew", "fuzz-unload-free");
    try {
      await a.page.locator(".folio-canvas .cm-line").filter({ hasText: "Flush anchor line one" }).first().click();
      await a.page.keyboard.press("End");
      await a.page.keyboard.insertText(" " + closeTokens.join(" "));
      // Immediately close tab with ZERO sleep!
      await a.page.close({ runBeforeUnload: true });
    } finally {
      await a.ctx.close();
    }

    // Verify edits flushed to PG16 and survive fresh open!
    await waitForResource(
      "/fhir/Composition/fuzz-unload-free-draft",
      (_j, raw) => closeTokens.every((t) => raw.includes(t)),
    );

    // 4b. Immediate full page reload (0ms after rapid typing) -> survives reload with NO spurious recovery banner!
    const reloadTokens = ["RELOAD_BURST_1", "RELOAD_BURST_2", "RELOAD_BURST_3"];
    const b = await openEditor("sam", "fuzz-unload-free");
    try {
      for (const tok of closeTokens) {
        await b.cm.getByText(tok, { exact: false }).first().waitFor();
      }
      await b.page.locator(".folio-canvas .cm-line").filter({ hasText: "Flush anchor line two" }).first().click();
      await b.page.keyboard.press("End");
      await b.page.keyboard.insertText(" " + reloadTokens.join(" "));
      // Immediately reload with ZERO sleep!
      await b.page.reload();
      await b.cm.waitFor();

      for (const tok of [...closeTokens, ...reloadTokens]) {
        await b.cm.getByText(tok, { exact: false }).first().waitFor({ timeout: 20_000 });
      }
      await b.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 });
      // Must NOT show a spurious "Unsaved changes on this device" banner for edits already in the live doc!
      await Bun.sleep(400);
      expect(await b.page.getByText("Review local changes", { exact: false }).count()).toBe(0);
      expect(b.errors).toEqual([]);
    } finally {
      await b.ctx.close();
    }

    // 4c. Immediate hard navigation away (page.goto("about:blank")) right after structured page edits (0ms sleep)!
    const structProseTok = "STRUCT_UNLOAD_PROSE_99";
    const s1 = await openEditor("drew", "fuzz-unload-struct", { waitForSelector: '[data-field="summary"] .cm-content' });
    try {
      await s1.page.locator('[data-field="summary"] .cm-content').click();
      await s1.page.keyboard.press("End");
      await s1.page.keyboard.insertText(" " + structProseTok);
      await s1.page.locator('[data-field="priority"] select').selectOption({ label: "High" });
      await s1.page.locator('[data-field="owner"] input').first().fill("Grace Unload");
      await s1.page.locator('[data-field="points"] input').fill("8");
      // Immediate cross-document navigation with ZERO sleep!
      await s1.page.goto("about:blank");
    } finally {
      await s1.ctx.close();
    }

    // Verify structured edits flushed to PG16 and load cleanly in a brand-new browser context!
    await waitForResource(
      "/fhir/Composition/fuzz-unload-struct-draft",
      (_j, raw) => raw.includes(structProseTok) && raw.includes("High") && raw.includes("Grace Unload") && raw.includes("8"),
    );
    const s2 = await openEditor("carol", "fuzz-unload-struct", { waitForSelector: '[data-field="summary"] .cm-content' });
    try {
      const state = await readStructuredState(s2.page);
      expect(state.summary).toContain(structProseTok);
      expect(state.priority).toBe("High");
      expect(state.owner).toBe("Grace Unload");
      expect(state.points).toBe("8");
      expect(s2.errors).toEqual([]);
    } finally {
      await s2.ctx.close();
    }

    // 4d. Revert-to-baseHash + immediate close (pending.length > 0 while isDirty() === false!)
    // Peer A inserts a temporary token, waits for Peer B to receive it (before PG checkpoint!),
    // then immediately deletes the token back to baseHash and closes tab with 0ms delay.
    // Peer B MUST receive the deletion (must NOT be skipped by leave() checking isDirty()!).
    const rA = await openEditor("drew", "fuzz-unload-free");
    const rB = await openEditor("sam", "fuzz-unload-free");
    try {
      await Promise.all([
        rA.page.getByText("2 editing", { exact: true }).waitFor(),
        rB.page.getByText("2 editing", { exact: true }).waitFor(),
      ]);
      const tempTok = "REVERT_TEMP_999";
      await rA.page.locator(".folio-canvas .cm-line").filter({ hasText: "Flush anchor line one" }).first().click();
      await rA.page.keyboard.press("End");
      await rA.page.keyboard.insertText(" " + tempTok);
      // Wait for B to receive tempTok BEFORE server's 2s saveIdleMs checkpoints it (baseHash still excludes tempTok!)
      await rB.cm.getByText(tempTok, { exact: false }).first().waitFor({ timeout: 5_000 });
      // Immediately revert by deleting the exact token length (back to baseHash) and closing tab with 0ms sleep!
      for (let i = 0; i < tempTok.length + 1; i++) {
        await rA.page.keyboard.press("Backspace");
      }
      await rA.page.close({ runBeforeUnload: true });

      // Peer B MUST observe tempTok disappear!
      await rB.page.waitForFunction(
        (tok: string) => !(document.querySelector(".folio-canvas .cm-content")?.textContent ?? "").includes(tok),
        tempTok,
        { timeout: 10_000 },
      );
      expect(rB.errors).toEqual([]);
    } finally {
      await Promise.all([rA.ctx.close().catch(() => {}), rB.ctx.close().catch(() => {})]);
    }
  }, 120_000);

  // =========================================================================
  // 5. 3-PEER CONCURRENT STRUCTURED Y.Map("fields") + PROSE + OFFLINE CONFLICT MERGE
  // =========================================================================
  test("5. 3-peer concurrent structured Y.Map('fields') + prose edits with offline peer making conflicting & independent edits -> deterministic convergence with zero silent field drops", async () => {
    const waitSel = '[data-field="summary"] .cm-content';
    const a = await openEditor("drew", "fuzz-structured-race", { waitForSelector: waitSel });
    const b = await openEditor("sam", "fuzz-structured-race", { waitForSelector: waitSel });
    const c = await openEditor("carol", "fuzz-structured-race", { waitForSelector: waitSel });
    try {
      await Promise.all([
        a.page.getByText("3 editing", { exact: true }).waitFor(),
        b.page.getByText("3 editing", { exact: true }).waitFor(),
        c.page.getByText("3 editing", { exact: true }).waitFor(),
      ]);

      // Probe Bug 6: focused field remote-overwrite-then-revert must NOT silently drop the revert!
      await a.page.locator('[data-field="points"] input').focus();
      await b.page.locator('[data-field="points"] input').fill("9");
      await a.page.waitForFunction(
        () => (document.querySelector('[data-field="points"] input') as HTMLInputElement)?.value === "9",
      );
      // While still focused (acquired.current === '[{"valueInteger":3}]'), A explicitly reverts back to "3".
      // H9 conflict guard prompts "Two people changed this field. Choose the value to keep." so concurrent
      // typed-field edits never silently overwrite each other; choosing "3" commits the revert.
      await a.page.locator('[data-field="points"] input').fill("3");
      const resolve3 = a.page.locator('[data-field="points"] .sf-resolve button', { hasText: /^3$/ });
      await resolve3.waitFor({ timeout: 5_000 });
      await resolve3.click();
      await b.page.waitForFunction(
        () => (document.querySelector('[data-field="points"] input') as HTMLInputElement)?.value === "3",
        undefined,
        { timeout: 10_000 },
      );

      // Take Peer C offline via Playwright + CDP
      const cdpC = await c.ctx.newCDPSession(c.page);
      await c.ctx.setOffline(true);
      await cdpC.send("Network.emulateNetworkConditions", {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      });

      // Online Peer A edits: prose summary + boolean approved=Yes + owner="Alice Lead" + points=5
      const tokA = "ONLINE_SUM_A_101";
      await a.page.locator('[data-field="summary"] .cm-content').click();
      await a.page.keyboard.press("End");
      await a.page.keyboard.insertText(" " + tokA);
      await a.page.locator('[data-field="approved"] select').selectOption({ label: "Yes" });
      await a.page.locator('[data-field="owner"] input').first().fill("Alice Lead");
      await a.page.locator('[data-field="points"] input').fill("5");

      // Online Peer B edits: prose notes + prose summary + conflicting choice priority="High"
      const tokBSum = "ONLINE_SUM_B_202";
      const tokBNote = "ONLINE_NOTE_B_203";
      await b.page.locator('[data-field="notes"] .cm-content').click();
      await b.page.keyboard.press("End");
      await b.page.keyboard.insertText(" " + tokBNote);
      await b.page.locator('[data-field="priority"] select').selectOption({ label: "High" });
      await b.page.locator('[data-field="summary"] .cm-content').click();
      await b.page.keyboard.press("End");
      await b.page.keyboard.insertText(" " + tokBSum);

      // Wait for A & B to converge and checkpoint while C is still offline
      await Promise.all([
        a.page.locator('[data-field="notes"] .cm-content').getByText(tokBNote, { exact: false }).waitFor(),
        b.page.locator('[data-field="summary"] .cm-content').getByText(tokA, { exact: false }).waitFor(),
        a.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 }),
        b.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 }),
      ]);

      // Offline Peer C makes BOTH conflicting (summary, notes, priority="Low") AND independent (dueDate="2026-09-30") edits!
      const tokCSum = "OFFLINE_SUM_C_301";
      const tokCNote = "OFFLINE_NOTE_C_302";
      await c.page.locator('[data-field="summary"] .cm-content').click();
      await c.page.keyboard.press("End");
      await c.page.keyboard.insertText(" " + tokCSum);
      await c.page.locator('[data-field="notes"] .cm-content').click();
      await c.page.keyboard.press("End");
      await c.page.keyboard.insertText(" " + tokCNote);
      await c.page.locator('[data-field="priority"] select').selectOption({ label: "Low" });
      await c.page.locator('[data-field="dueDate"] input').fill("2026-09-30");

      // Verify C is still truly partitioned before reconnect
      const cOffline = await readStructuredState(c.page);
      expect(cOffline.summary).not.toContain(tokA);
      expect(cOffline.owner).toBe("Initial Owner");

      // Reconnect Peer C
      await cdpC.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      await c.ctx.setOffline(false);

      // All 3 peers MUST converge to identical state on EVERY single field!
      for (const ed of [a, b, c]) {
        await ed.page.locator('[data-field="summary"] .cm-content').getByText(tokA, { exact: false }).waitFor({ timeout: 25_000 });
        await ed.page.locator('[data-field="summary"] .cm-content').getByText(tokBSum, { exact: false }).waitFor({ timeout: 25_000 });
        await ed.page.locator('[data-field="summary"] .cm-content').getByText(tokCSum, { exact: false }).waitFor({ timeout: 25_000 });
        await ed.page.locator('[data-field="notes"] .cm-content').getByText(tokBNote, { exact: false }).waitFor({ timeout: 25_000 });
        await ed.page.locator('[data-field="notes"] .cm-content').getByText(tokCNote, { exact: false }).waitFor({ timeout: 25_000 });
        await ed.page.waitForFunction(
          () => (document.querySelector('[data-field="dueDate"] input') as HTMLInputElement)?.value === "2026-09-30",
          undefined,
          { timeout: 25_000 },
        );
        await ed.page.waitForFunction(
          () => (document.querySelector('[data-field="owner"] input') as HTMLInputElement)?.value === "Alice Lead",
          undefined,
          { timeout: 25_000 },
        );
        await ed.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 25_000 });
      }

      const [stateA, stateB, stateC] = await Promise.all([
        readStructuredState(a.page),
        readStructuredState(b.page),
        readStructuredState(c.page),
      ]);
      expect(stateA).toEqual(stateB);
      expect(stateB).toEqual(stateC);
      expect(stateA.approved).toBe("Yes");
      expect(stateA.owner).toBe("Alice Lead");
      expect(stateA.dueDate).toBe("2026-09-30");
      expect(stateA.points).toBe("5");
      // Conflicting priority must converge deterministically to either High or Low across all 3 peers
      expect(["High", "Low"]).toContain(stateA.priority);
      for (const tok of [tokA, tokBSum, tokCSum]) {
        expect(stateA.summary.split(tok).length).toBe(2);
      }
      for (const tok of [tokBNote, tokCNote]) {
        expect(stateA.notes.split(tok).length).toBe(2);
      }

      // Reload all 3 browsers and verify PG16 persisted the EXACT converged structured state
      await Promise.all([a.page.reload(), b.page.reload(), c.page.reload()]);
      await Promise.all([
        a.page.locator(waitSel).waitFor(),
        b.page.locator(waitSel).waitFor(),
        c.page.locator(waitSel).waitFor(),
      ]);
      const [relA, relB, relC] = await Promise.all([
        readStructuredState(a.page),
        readStructuredState(b.page),
        readStructuredState(c.page),
      ]);
      expect(relA).toEqual(stateA);
      expect(relB).toEqual(stateA);
      expect(relC).toEqual(stateA);
      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);
      expect(c.errors).toEqual([]);
    } finally {
      await Promise.all([a.ctx.close(), b.ctx.close(), c.ctx.close()]);
    }
  }, 120_000);

  // =========================================================================
  // 6. 4-BROWSER RAPID JOIN/LEAVE/RECONNECT STORMS & AWARENESS PEER-COUNT ACCURACY
  // =========================================================================
  test("6. 4-browser rapid join/leave/reconnect storms and awareness peer-count accuracy (zero stale ghost editors)", async () => {
    const a = await openEditor("drew", "fuzz-storm");
    let b: EditorHandle | undefined;
    let c: EditorHandle | undefined;
    let d: EditorHandle | undefined;
    let bTab2: EditorHandle | undefined;

    try {
      // Wave 1: Simultaneous 4-peer join storm
      [b, c, d] = await Promise.all([
        openEditor("sam", "fuzz-storm"),
        openEditor("carol", "fuzz-storm"),
        openEditor("dana", "fuzz-storm"),
      ]);
      await Promise.all([
        a.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 20_000 }),
        b.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 20_000 }),
        c.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 20_000 }),
        d.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 20_000 }),
      ]);

      // Wave 2: Abrupt simultaneous close of C and D while B types -> A & B MUST drop cleanly to "2 editing" (no ghosts!)
      await typeTokensOnLine(b.page, "Storm line one", ["STORM_W2_B"], 20);
      await Promise.all([c.ctx.close(), d.ctx.close()]);
      c = undefined;
      d = undefined;
      await Promise.all([
        a.page.getByText("2 editing", { exact: true }).waitFor({ timeout: 15_000 }),
        b.page.getByText("2 editing", { exact: true }).waitFor({ timeout: 15_000 }),
      ]);

      // Wave 3: C & D immediately rejoin while B performs rapid offline/online reconnect flaps (same session ID!)
      const cdpB = await b.ctx.newCDPSession(b.page);
      const flapB = (async () => {
        for (let i = 0; i < 3; i++) {
          await b!.ctx.setOffline(true);
          await cdpB.send("Network.emulateNetworkConditions", {
            offline: true,
            latency: 0,
            downloadThroughput: 0,
            uploadThroughput: 0,
          });
          await Bun.sleep(120);
          await cdpB.send("Network.emulateNetworkConditions", {
            offline: false,
            latency: 0,
            downloadThroughput: -1,
            uploadThroughput: -1,
          });
          await b!.ctx.setOffline(false);
          await Bun.sleep(250);
        }
      })();

      const [newC, newD] = await Promise.all([
        openEditor("carol", "fuzz-storm"),
        openEditor("dana", "fuzz-storm"),
        flapB,
      ]);
      c = newC;
      d = newD;

      await Promise.all([
        a.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 20_000 }),
        b.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 20_000 }),
        c.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 20_000 }),
        d.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 20_000 }),
      ]);
      // Wait past one tick() interval to ensure count stays stable at 4 editing (no stale close clobbering B!)
      await Bun.sleep(1_200);
      for (const ed of [a, b, c, d]) {
        expect(await ed.page.getByText("4 editing", { exact: true }).count()).toBe(1);
      }

      // Wave 4: Same-user multi-tab deduplication (sam opens tab 2, then closes tab 1 -> MUST stay "4 editing"!)
      bTab2 = await openAdditionalTab(b.ctx, "sam", "fuzz-storm");
      await bTab2.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 15_000 });
      await Bun.sleep(600);
      expect(await a.page.getByText("4 editing", { exact: true }).count()).toBe(1);
      // Close B's original tab while B's tab 2 stays open -> count MUST stay 4!
      await b.page.close();
      await Bun.sleep(1_200);
      expect(await a.page.getByText("4 editing", { exact: true }).count()).toBe(1);
      expect(await bTab2.page.getByText("4 editing", { exact: true }).count()).toBe(1);

      // Wave 4b: Overlapping same-session WS reconnect probe (simulates half-open TCP socket closing AFTER fresh reconnect!)
      // Connect ws1 with session "overlap-peer-01", then connect ws2 with the EXACT same session, then close ws1!
      // Remaining editor A MUST still see the live editor count including overlap-peer-01 (carol/dana already there -> use a 5th practitioner or check after B/C/D close!)
      await Promise.all([b.ctx.close(), c.ctx.close(), d.ctx.close()]);
      b = undefined;
      bTab2 = undefined;
      c = undefined;
      d = undefined;
      await a.page.waitForFunction(() => document.querySelectorAll(".folio-presence").length === 0, undefined, { timeout: 15_000 });

      // Now open overlapping same-session WS sockets as sam ("overlap-sess-01") while A watches!
      const wsUrl = `ws://127.0.0.1:${srvPort}/ws/doc/${encodeURIComponent("Composition/fuzz-storm-draft")}?session=overlap-sess-01&actingAs=sam`;
      const ws1 = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws1.addEventListener("open", () => resolve(), { once: true });
        ws1.addEventListener("error", (e) => reject(e), { once: true });
      });
      // Send a valid awareness state on ws1 (clientID 777001)
      const encAw = (client: number, clock: number, state: any) => {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, WS_MSG_AWARENESS);
        const inner = encoding.createEncoder();
        encoding.writeVarUint(inner, 1);
        encoding.writeVarUint(inner, client);
        encoding.writeVarUint(inner, clock);
        encoding.writeVarString(inner, JSON.stringify(state));
        encoding.writeVarUint8Array(enc, encoding.toUint8Array(inner));
        return encoding.toUint8Array(enc);
      };
      ws1.send(encAw(777001, 1, { editor: true, session: "overlap-sess-01", user: { name: "Sam" } }));
      await a.page.getByText("2 editing", { exact: true }).waitFor({ timeout: 10_000 });

      // Now reconnect ws2 with the EXACT SAME session BEFORE ws1 closes!
      const ws2 = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws2.addEventListener("open", () => resolve(), { once: true });
        ws2.addEventListener("error", (e) => reject(e), { once: true });
      });
      ws2.send(encAw(777002, 1, { editor: true, session: "overlap-sess-01", user: { name: "Sam" } }));
      await Bun.sleep(150);

      // Now the OLD half-open ws1 finally closes! ws2 is STILL alive -> A MUST stay at "2 editing"!
      ws1.close();
      await Bun.sleep(1_200);
      expect(await a.page.getByText("2 editing", { exact: true }).count()).toBe(1);

      // Now close ws2 -> A MUST drop immediately to solo (0 .folio-presence badges, zero ghost editors!)
      ws2.close();
      await a.page.waitForFunction(
        () => document.querySelectorAll(".folio-presence").length === 0,
        undefined,
        { timeout: 15_000 },
      );

      // Wave 5: Final 3-peer abrupt-close typing burst!
      [b, c, d] = await Promise.all([
        openEditor("sam", "fuzz-storm"),
        openEditor("carol", "fuzz-storm"),
        openEditor("dana", "fuzz-storm"),
      ]);
      await a.page.getByText("4 editing", { exact: true }).waitFor({ timeout: 15_000 });
      await Promise.all([
        typeTokensOnLine(b.page, "Storm line one", ["STORM_FINAL_B"], 10),
        typeTokensOnLine(c.page, "Storm line two", ["STORM_FINAL_C"], 10),
        typeTokensOnLine(d.page, "Storm line two", ["STORM_FINAL_D"], 10),
      ]);
      await Promise.all([b.ctx.close(), c.ctx.close(), d.ctx.close()]);
      b = undefined;
      c = undefined;
      d = undefined;

      // Anchor A must see ALL final tokens AND drop to solo (no .folio-presence "N editing" badge!)
      for (const tok of ["STORM_W2_B", "STORM_FINAL_B", "STORM_FINAL_C", "STORM_FINAL_D"]) {
        await a.cm.getByText(tok, { exact: false }).first().waitFor({ timeout: 20_000 });
      }
      await a.page.waitForFunction(
        () => document.querySelectorAll(".folio-presence").length === 0,
        undefined,
        { timeout: 15_000 },
      );
      await a.page.getByText("Draft saved", { exact: true }).waitFor({ timeout: 20_000 });

      // Confirm zero ghost editors after another tick cycle
      await Bun.sleep(1_000);
      expect(await a.page.locator(".folio-presence").count()).toBe(0);
      expect(a.errors).toEqual([]);
    } finally {
      await Promise.all([
        a.ctx.close().catch(() => {}),
        b?.ctx.close().catch(() => {}),
        c?.ctx.close().catch(() => {}),
        d?.ctx.close().catch(() => {}),
      ]);
    }
  }, 120_000);
});
