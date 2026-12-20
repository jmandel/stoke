// Permanent Full-Stack Integration Suite:
// Boots the real zero-loopback native-PG `server.ts` against an ephemeral PG16 database
// and exercises every vertical slice end-to-end — including real two-browser Playwright
// collaborative editing over native Bun WebSockets (`/ws/doc/*`).
//
// Run directly against a disposable PG16:
//   ENGINE_TEST_DB=postgres://... bun test src/e2e/full-stack.test.ts
// Or with automatic ephemeral PG16 lifecycle:
//   bun run test:e2e
import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { decisionFixtures } from "../engine/decisions";
import { initialize, seed } from "../engine/store";
import { installEvents } from "../engine/events";
import { authorityScope, policyResource } from "../engine/access";
import { adminRoster } from "../engine/access/policy";
import { answerScope } from "../engine/access/collections";
import { directoryScope } from "../community/account";
import { EXT, NS, SYS_SPACE_KEY, spaceToGroup } from "../model";
import { adminGroup } from "../workflow/access";
import { rosterFor } from "../wiki/membership";
import { pageComposition, markdownToSections, draftComposition, compositionToPage, contentOf } from "../wiki/model";
import { applyData, startDocument } from "../wiki/structured";
import { callScope, toAppointment } from "../calendar/model";
import { EXT_FORM } from "../forms/model";
import { collectionExtension, collectionResource } from "../forms/collection";
import { toMyAgendaList } from "../meetings/agendaList";
import {
  MEETING_APPOINTMENT_CODE,
  MEETING_BASIC_CODE,
  MEETING_EXT,
  CS_APPOINTMENT_TYPE,
} from "../meetings/model";
import { BP, CS_CHANNEL_TYPE, topicUrl } from "../live/topics";

const dsn = process.env.ENGINE_TEST_DB || process.env.STOKE_E2E_DSN;

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
    s.on("error", reject);
  });
}

function findChromium(): string {
  if (process.env.CHROMIUM && existsSync(process.env.CHROMIUM)) return process.env.CHROMIUM;
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"]) {
    if (existsSync(p)) return p;
  }
  throw new Error("Chromium binary not found; set CHROMIUM=/path/to/chromium");
}

function loadPlaywright(): { chromium: any } {
  const req = createRequire(import.meta.url);
  return req("playwright-core");
}

async function waitForServer(origin: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(origin + "/auth/me");
      if (r.ok) return;
    } catch {}
    await Bun.sleep(150);
  }
  throw new Error(`Stoke server at ${origin} did not become ready within ${timeoutMs}ms`);
}

describe.skipIf(!dsn)("Stoke Full-Stack Integration Suite (PG16 + server.ts + 2-Browser Playwright)", () => {
  const dbName = "e2e_" + crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const rootDir = join(import.meta.dir, "../..");
  let adminDb!: SQL;
  let db!: SQL;
  let dbUrl!: string;
  let port!: number;
  let origin!: string;
  let proc!: Bun.Subprocess;
  let browser: any;
  let fixtureTransitionInput: any;
  const serverStderr: string[] = [];

  async function api(
    path: string,
    opts: { method?: string; actor?: string; bearer?: string; body?: any; headers?: Record<string, string> } = {},
  ) {
    const headers: Record<string, string> = {
      accept: "application/fhir+json, application/json",
      ...(opts.actor ? { "x-stoke-acting-as": opts.actor } : {}),
      ...(opts.bearer ? { authorization: `Bearer ${opts.bearer}` } : {}),
      ...(opts.body !== undefined ? { "content-type": "application/fhir+json" } : {}),
      ...(opts.headers ?? {}),
    };
    return fetch(origin + path, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
      redirect: "manual",
    });
  }

  beforeAll(async () => {
    const parsed = new URL(dsn!);
    adminDb = new SQL(parsed.href);
    await adminDb.unsafe("create database " + dbName);
    parsed.pathname = "/" + dbName;
    dbUrl = parsed.href;
    db = new SQL(dbUrl, { max: 10 });
    await initialize(db);
    await installEvents(db);

    const baseFixture = await decisionFixtures();
    fixtureTransitionInput = {
      transition: "resolve-change",
      questionnaireResponse: baseFixture.submissions.change.bundle.entry[1].resource,
    };
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const tomorrowEnd = new Date(Date.now() + 86_400_000 + 3600_000).toISOString();

    // Structured page template questionnaire (2 prose fields + 1 boolean + 1 choice)
    const structuredQ = {
      resourceType: "Questionnaire",
      id: "e2e-structured-q",
      url: `${NS}/Questionnaire/e2e-structured-q`,
      version: "1",
      status: "active",
      title: "E2E Project Brief",
      extension: [
        { url: EXT_FORM.owner, valueReference: { reference: "Practitioner/drew" } },
      ],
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
      ],
    };
    const initialStructured = startDocument(structuredQ, false, {
      questionnaire: `${structuredQ.url}|1`,
      item: [
        { linkId: "summary", answer: [{ valueString: "Initial summary." }] },
        { linkId: "notes", answer: [{ valueString: "Initial notes." }] },
        { linkId: "approved", answer: [{ valueBoolean: false }] },
        { linkId: "priority", answer: [{ valueString: "Normal" }] },
      ],
    });
    const structuredPage = applyData(
      pageComposition({
        id: "e2e-structured",
        title: "Structured Brief",
        space: "community",
        author: "drew",
        sections: initialStructured.sections,
      }),
      initialStructured.structured,
    );

    const homePage = pageComposition({
      id: "e2e-home",
      title: "FHIRI Space Home",
      space: "community",
      author: "drew",
      home: true,
      sections: markdownToSections("Welcome to the FHIRI working group home page."),
    });
    const freePage = pageComposition({
      id: "e2e-free",
      title: "E2E Free-Text Page",
      space: "community",
      author: "drew",
      sections: markdownToSections("Opening paragraph for collaborative editing.\n\n## Actions\n\n- Action item one."),
    });
    const parentPage = pageComposition({
      id: "e2e-parent",
      title: "Parent Folder",
      space: "community",
      author: "drew",
      sections: markdownToSections("Parent overview."),
    });
    const childPage = pageComposition({
      id: "e2e-child",
      title: "Child Note",
      space: "community",
      author: "drew",
      sections: markdownToSections("Child text."),
    });
    const renameSrc = pageComposition({
      id: "e2e-rename-src",
      title: "Old Target Title",
      space: "community",
      author: "drew",
      sections: markdownToSections("Target body."),
    });
    const renameRef = {
      ...pageComposition({
        id: "e2e-rename-ref",
        title: "Referencing Page",
        space: "community",
        author: "drew",
        sections: markdownToSections("See [[Old Target Title]] for details."),
      }),
      extension: [
        {
          url: EXT.link,
          extension: [
            { url: "type", valueCode: "mentions" },
            { url: "target", valueReference: { reference: "Composition/e2e-rename-src" } },
          ],
        },
      ],
    };

    // Conference calls across public / members / chairs RLS scopes
    const mkCall = (id: string, title: string, audience: "public" | "members" | "chairs") =>
      toAppointment({
        id,
        title,
        owner: "community",
        ownerName: "Community",
        space: "community",
        audience,
        start: tomorrow,
        minutes: 60,
        cancelled: false,
        isTemplate: false,
        version: "",
      });
    const callPub = mkCall("cal-pub", "Public Weekly Sync", "public");
    const callMem = mkCall("cal-mem", "Members Only Sync", "members");
    const callChr = mkCall("cal-chr", "Chairs Strategy Sync", "chairs");

    // Seed public + restricted + authority + directory + calendar + meetings records
    const records: { scope: string; resource: any }[] = [
      ...baseFixture.seed.map((resource) => ({ scope: "public", resource })),
      // Additional practitioners: carol (public non-member), admin (workspace/issue admin)
      { resourceType: "Practitioner", id: "carol", active: true, name: [{ text: "Carol Guest" }] },
      { resourceType: "Practitioner", id: "admin", active: true, name: [{ text: "Alex Admin" }] },
      // Issue admin group (`stoke-issue-admins`) for demo admin + calendar manage
      {
        resourceType: "Group",
        id: adminGroup,
        active: true,
        actual: true,
        type: "practitioner",
        name: "Stoke Issue Admins",
        member: [{ entity: { reference: "Practitioner/admin" } }],
      },
      // Community roster with drew=cochair, sam=member (active today)
      rosterFor("community", [
        { person: "drew", role: "cochair", start: "2020-01-01" },
        { person: "sam", role: "member", start: "2020-01-01" },
      ]),
      // Wiki pages + structured questionnaire
      structuredQ,
      structuredPage,
      homePage,
      freePage,
      parentPage,
      childPage,
      renameSrc,
      renameRef,
      // Private form collection definition (public metadata, private answers in answer-* scopes)
      {
        ...collectionResource({
          id: "fc-priv-e2e",
          title: "Private E2E Collection",
          home: "e2e-free",
          questionnaire: `${NS}/Questionnaire/e2e-structured-q|1`,
          status: "open",
          submit: "signed-in-readers",
          amend: "author",
          visibility: "private",
        }),
        author: { reference: "Practitioner/drew" },
      },
      // Meetings resources
      {
        resourceType: "Basic",
        id: "mtg-e2e",
        code: { coding: [{ system: `${NS}/CodeSystem/kind`, code: MEETING_BASIC_CODE }] },
        extension: [
          { url: MEETING_EXT.title, valueString: "HL7 E2E Working Group Meeting" },
          { url: MEETING_EXT.period, valuePeriod: { start: today, end: tomorrow.slice(0, 10) } },
          { url: MEETING_EXT.timezone, valueString: "America/New_York" },
          { url: MEETING_EXT.sessionCount, valueInteger: 1 },
          { url: MEETING_EXT.slideCount, valueInteger: 1 },
          { url: MEETING_EXT.videoCount, valueInteger: 0 },
        ],
      },
      {
        resourceType: "Appointment",
        id: "sess-e2e-1",
        status: "booked",
        appointmentType: { coding: [{ system: CS_APPOINTMENT_TYPE, code: MEETING_APPOINTMENT_CODE }] },
        description: "Plenary Architecture Session",
        start: tomorrow,
        end: tomorrowEnd,
        minutesDuration: 60,
        extension: [{ url: MEETING_EXT.meeting, valueReference: { reference: "Basic/mtg-e2e" } }],
        participant: [{ actor: { reference: "Practitioner/drew" }, status: "accepted" }],
      },
      {
        resourceType: "Questionnaire",
        id: "poll-e2e-1",
        url: `${NS}/Questionnaire/poll-e2e-1`,
        status: "active",
        title: "Meeting Poll 1",
        extension: [{ url: MEETING_EXT.meeting, valueReference: { reference: "Basic/mtg-e2e" } }],
        item: [{ linkId: "q1", type: "string", text: "Feedback" }],
      },
      {
        resourceType: "Questionnaire",
        id: "poll-other",
        url: `${NS}/Questionnaire/poll-other`,
        status: "active",
        title: "Unrelated Poll",
        item: [{ linkId: "q1", type: "string", text: "Other" }],
      },
      { resourceType: "Organization", id: "org-e2e-1", name: "E2E Sponsor Corp" },
      {
        resourceType: "OrganizationAffiliation",
        id: "oa-e2e-1",
        active: true,
        organization: { reference: "Organization/org-e2e-1" },
        extension: [{ url: MEETING_EXT.meeting, valueReference: { reference: "Basic/mtg-e2e" } }],
      },
      {
        resourceType: "Binary",
        id: "bin-pdf-e2e",
        contentType: "application/pdf",
        data: Buffer.from("%PDF-1.4 E2E test PDF bytes").toString("base64"),
      },
      {
        resourceType: "Binary",
        id: "bin-html-e2e",
        contentType: "text/html",
        data: Buffer.from("<html><script>alert(1)</script></html>").toString("base64"),
      },
      // Public conference call
      callPub,
    ].map((x: any) => ("scope" in x && "resource" in x ? x : { scope: "public", resource: x }));

    // Authority + restricted space (`space-secret`: drew & sam allowed, carol denied)
    const secretScope = "space-secret";
    const authGroup = (id: string, members: string[]) => ({
      resourceType: "Group",
      id,
      active: true,
      actual: true,
      type: "practitioner",
      member: members.map((reference) => ({ entity: { reference } })),
    });
    records.push(
      {
        scope: authorityScope,
        resource: authGroup(adminRoster.replace(/^Group\//, ""), ["Practitioner/admin"]),
      },
      {
        scope: authorityScope,
        resource: authGroup("secret-members", ["Practitioner/drew", "Practitioner/sam"]),
      },
      {
        scope: authorityScope,
        resource: policyResource({
          id: "policy-secret",
          scope: secretScope,
          root: "Group/secret-wg",
          managers: ["Practitioner/drew"],
          readers: [{ kind: "group", reference: "Group/secret-members" }],
        }),
      },
      {
        scope: secretScope,
        resource: spaceToGroup({
          id: "secret-wg",
          key: "PRIV",
          name: "Private Workgroup",
          description: "Restricted E2E space",
          color: "#2f6fb3",
          trackers: ["tracker-fhir"],
          members: ["drew", "sam"],
        }),
      },
      {
        scope: secretScope,
        resource: {
          resourceType: "Task",
          id: "secret-issue-1",
          status: "requested",
          intent: "order",
          description: "Restricted issue one",
          owner: { reference: "Practitioner/drew" },
        },
      },
      {
        scope: secretScope,
        resource: {
          resourceType: "Communication",
          id: "secret-comm-1",
          status: "completed",
          partOf: [{ reference: "Task/secret-issue-1" }],
          sender: { reference: "Practitioner/drew" },
          sent: tomorrow,
          payload: [{ contentString: "Owned comment on secret-issue-1" }],
        },
      },
      {
        scope: secretScope,
        resource: {
          resourceType: "Task",
          id: "secret-issue-2",
          status: "requested",
          intent: "order",
          description: "Restricted issue two (must stay hidden from issue-1 token)",
          owner: { reference: "Practitioner/sam" },
        },
      },
      {
        scope: secretScope,
        resource: {
          resourceType: "Communication",
          id: "secret-comm-2",
          status: "completed",
          partOf: [{ reference: "Task/secret-issue-2" }],
          sender: { reference: "Practitioner/sam" },
          sent: tomorrow,
          payload: [{ contentString: "Owned comment on secret-issue-2" }],
        },
      },
      // Private collection answers in answer-* RLS scopes
      {
        scope: answerScope("fc-priv-e2e", "Practitioner/sam"),
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-priv-sam",
          status: "completed",
          questionnaire: `${NS}/Questionnaire/e2e-structured-q|1`,
          author: { reference: "Practitioner/sam" },
          extension: [collectionExtension("fc-priv-e2e")],
          item: [{ linkId: "summary", answer: [{ valueString: "Sam private answer" }] }],
        },
      },
      {
        scope: answerScope("fc-priv-e2e", "Practitioner/carol"),
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-priv-carol",
          status: "completed",
          questionnaire: `${NS}/Questionnaire/e2e-structured-q|1`,
          author: { reference: "Practitioner/carol" },
          extension: [collectionExtension("fc-priv-e2e")],
          item: [{ linkId: "summary", answer: [{ valueString: "Carol private answer" }] }],
        },
      },
      // Private conference calls in native PG RLS calendar:* scopes
      { scope: callScope({ audience: "members", owner: "community", space: "community" }), resource: callMem },
      { scope: callScope({ audience: "chairs", owner: "community", space: "community" }), resource: callChr },
      // Community directory scope (`identity-directory`) for $community & $profile
      {
        scope: directoryScope,
        resource: {
          resourceType: "PractitionerRole",
          id: "pr-drew",
          active: true,
          practitioner: { reference: "Practitioner/drew" },
          organization: { reference: "Organization/org-e2e-1" },
        },
      },
      {
        scope: directoryScope,
        resource: {
          resourceType: "List",
          id: "dir-list-drew",
          status: "current",
          mode: "working",
          entry: [{ item: { reference: "Practitioner/drew" } }],
        },
      },
    );

    // Deduplicate by resource key (primary key on public.resource is key across scopes)
    const byKey = new Map<string, { scope: string; resource: any }>();
    for (const r of records) {
      byKey.set(`${r.resource.resourceType}/${r.resource.id}`, r);
    }
    await seed(db, [...byKey.values()]);
    await db.unsafe("ANALYZE").simple();

    // Boot real zero-loopback native-PG `server.ts` on an ephemeral port
    port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    proc = Bun.spawn(["bun", "server.ts"], {
      cwd: rootDir,
      env: {
        ...process.env,
        PORT: String(port),
        PUBLIC_URL: origin,
        NODE_ENV: "production",
        STOKE_DEMO: "1",
        STOKE_DEMO_BIND: "127.0.0.1",
        STOKE_ENGINE_DSN: dbUrl,
        STOKE_ENGINE_MIXED: "1",
        STOKE_PUBLIC_PROJECTIONS: "1",
        SESSION_SECRET: "e2e-test-session-secret-0123456789abcdef",
        GITHUB_CLIENT_ID: "",
        GITHUB_CLIENT_SECRET: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    (async () => {
      const stderr = proc.stderr;
      if (!stderr || typeof stderr === "number") return;
      const reader = stderr.getReader();
      const dec = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        serverStderr.push(dec.decode(value));
      }
    })();

    await waitForServer(origin, 30_000);

    const { chromium } = loadPlaywright();
    browser = await chromium.launch({ executablePath: findChromium() });
  }, 60_000);

  afterAll(async () => {
    try { await browser?.close(); } catch {}
    try {
      proc?.kill("SIGTERM");
      await proc?.exited;
    } catch {}
    try { await db?.close(); } catch {}
    try {
      await adminDb?.unsafe("drop database if exists " + dbName + " with (force)");
      await adminDb?.close();
    } catch {}
  }, 30_000);

  // =========================================================================
  // 1. REAL 2-BROWSER PLAYWRIGHT COLLABORATIVE EDITING (Free-Text, Structured, Offline)
  // =========================================================================
  describe("1. Two-Browser Playwright Collaborative Editing & Wiki Lifecycle", () => {
    async function openEditorContext(actor: string, pageId: string) {
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      const errors: string[] = [];
      const badResponses: string[] = [];
      const wsEvents: { url: string; sent: number; received: number }[] = [];
      page.on("pageerror", (e: Error) => errors.push(`pageerror: ${e.message}`));
      page.on("response", (r: any) => {
        const p = new URL(r.url()).pathname;
        if (r.status() >= 400 && !(r.status() === 404 && p.startsWith("/fhir/Basic/pref-"))) {
          badResponses.push(`${r.status()} ${p}`);
        }
      });
      page.on("console", (msg: any) => {
        if (msg.type() === "error" && !msg.text().includes("status of 404")) {
          errors.push(`console.error: ${msg.text()}`);
        }
      });
      page.on("websocket", (ws: any) => {
        const rec = { url: ws.url(), sent: 0, received: 0 };
        wsEvents.push(rec);
        ws.on("framesent", () => { rec.sent++; });
        ws.on("framereceived", () => { rec.received++; });
      });
      await page.addInitScript((id: string) => localStorage.setItem("stoke.person", id), actor);
      await page.goto(`${origin}/pages/${pageId}/edit`);
      return { ctx, page, errors, badResponses, wsEvents };
    }

    test("free-text wiki co-editing: real /ws/doc binary Yjs sync, presence, PG persistence, reload, and zero duplication", async () => {
      const a = await openEditorContext("drew", "e2e-free");
      const b = await openEditorContext("sam", "e2e-free");
      try {
        const cmA = a.page.locator(".folio-canvas .cm-content");
        const cmB = b.page.locator(".folio-canvas .cm-content");
        await Promise.all([cmA.waitFor(), cmB.waitFor()]);

        // Both browsers must show "2 editing" presence badge and active /ws/doc/* WebSocket with binary frames
        await Promise.all([
          a.page.getByText("2 editing", { exact: true }).waitFor(),
          b.page.getByText("2 editing", { exact: true }).waitFor(),
        ]);
        const wsA = a.wsEvents.find((w) => w.url.includes("/ws/doc/"));
        const wsB = b.wsEvents.find((w) => w.url.includes("/ws/doc/"));
        expect(wsA).toBeTruthy();
        expect(wsB).toBeTruthy();
        expect(wsA!.received).toBeGreaterThan(0);
        expect(wsB!.received).toBeGreaterThan(0);

        // Verify NO initial text duplication on join
        const initialTextA = await cmA.innerText();
        expect(initialTextA.split("Opening paragraph for collaborative editing.").length).toBe(2);

        // Concurrent edits in Browser A and Browser B on separate lines
        const tokenA = "ALICE_LIVE_EDIT_901";
        const tokenB = "BOB_LIVE_EDIT_902";
        await a.page.locator(".folio-canvas .cm-line").filter({ hasText: "Opening paragraph" }).first().click();
        await a.page.keyboard.press("End");
        await b.page.locator(".folio-canvas .cm-line").filter({ hasText: "Action item one" }).first().click();
        await b.page.keyboard.press("End");
        await Promise.all([
          a.page.keyboard.insertText(" " + tokenA),
          b.page.keyboard.insertText(" " + tokenB),
        ]);

        // Both DOMs converge in real time over native Bun WebSockets
        for (const p of [a.page, b.page]) {
          await p.locator(".folio-canvas .cm-content").getByText(tokenA, { exact: false }).first().waitFor();
          await p.locator(".folio-canvas .cm-content").getByText(tokenB, { exact: false }).first().waitFor();
          await p.getByText("Draft saved", { exact: true }).waitFor();
        }
        expect(wsA!.sent).toBeGreaterThan(1);
        expect(wsB!.sent).toBeGreaterThan(1);

        // Reload both browsers and verify converged draft survived in PostgreSQL without duplication
        await Promise.all([a.page.reload(), b.page.reload()]);
        await Promise.all([cmA.waitFor(), cmB.waitFor()]);
        for (const cm of [cmA, cmB]) {
          const text = await cm.innerText();
          expect(text).toContain(tokenA);
          expect(text).toContain(tokenB);
          expect(text.split(tokenA).length).toBe(2);
          expect(text.split(tokenB).length).toBe(2);
        }

        // Verify PG draft resource has both collaborators and converged text
        const draftRes = await api("/fhir/Composition/e2e-free-draft", { actor: "drew" });
        expect(draftRes.status).toBe(200);
        const draftJson = await draftRes.json();
        expect(JSON.stringify(draftJson)).toContain(tokenA);
        expect(JSON.stringify(draftJson)).toContain(tokenB);
        expect(draftJson.author?.map((x: any) => x.reference).sort()).toEqual(["Practitioner/drew", "Practitioner/sam"]);

        expect(a.errors).toEqual([]);
        expect(b.errors).toEqual([]);
        expect(a.badResponses).toEqual([]);
        expect(b.badResponses).toEqual([]);
      } finally {
        await Promise.all([a.ctx.close(), b.ctx.close()]);
      }
    }, 60_000);

    test("structured form page co-editing via native Y.Map('fields'), including literal <!-- stoke-field {\"a\":1} -->", async () => {
      const a = await openEditorContext("drew", "e2e-structured");
      const b = await openEditorContext("sam", "e2e-structured");
      try {
        await Promise.all([
          a.page.locator('[data-field="summary"] .cm-content').waitFor(),
          b.page.locator('[data-field="notes"] .cm-content').waitFor(),
        ]);
        await a.page.getByText("2 editing", { exact: true }).waitFor();

        // Browser A types literal HTML comment smuggling marker into prose field "summary"
        // Browser B edits prose field "notes" AND flips typed boolean field "approved" to Yes!
        const literalMarker = '<!-- stoke-field {"a":1} -->';
        const noteEdit = "CONCURRENT_STRUCTURED_NOTE_77";
        await a.page.locator('[data-field="summary"] .cm-content').click();
        await a.page.keyboard.press("End");
        await a.page.keyboard.insertText(" " + literalMarker);

        await b.page.locator('[data-field="notes"] .cm-content').click();
        await b.page.keyboard.press("End");
        await b.page.keyboard.insertText(" " + noteEdit);
        await b.page.locator('[data-field="approved"] select').selectOption({ label: "Yes" });

        // Both browsers converge on BOTH prose fields (with literal comment intact!) and typed select
        await b.page.locator('[data-field="summary"] .cm-content').getByText(literalMarker, { exact: false }).waitFor();
        await a.page.locator('[data-field="notes"] .cm-content').getByText(noteEdit, { exact: false }).waitFor();
        await a.page.waitForFunction(
          () => (document.querySelector('[data-field="approved"] select') as HTMLSelectElement)?.selectedOptions[0]?.text === "Yes",
        );

        // Wait for debounced server-side persistence to PostgreSQL
        await Promise.all([
          a.page.getByText("Draft saved", { exact: true }).waitFor(),
          b.page.getByText("Draft saved", { exact: true }).waitFor(),
        ]);

        // Reload both browsers and verify literal marker + typed answer survived in PG16 without crashing!
        await Promise.all([a.page.reload(), b.page.reload()]);
        await Promise.all([
          a.page.locator('[data-field="summary"] .cm-content').waitFor(),
          b.page.locator('[data-field="summary"] .cm-content').waitFor(),
        ]);
        for (const p of [a.page, b.page]) {
          expect(await p.locator('[data-field="summary"] .cm-content').innerText()).toContain(literalMarker);
          expect(await p.locator('[data-field="notes"] .cm-content').innerText()).toContain(noteEdit);
          const selected = await p.locator('[data-field="approved"] select').evaluate((el: HTMLSelectElement) => el.selectedOptions[0]?.text);
          expect(selected).toBe("Yes");
        }
        expect(a.errors).toEqual([]);
        expect(b.errors).toEqual([]);
        expect(a.badResponses).toEqual([]);
        expect(b.badResponses).toEqual([]);
      } finally {
        await Promise.all([a.ctx.close(), b.ctx.close()]);
      }
    }, 60_000);

    test("disconnect/reconnect offline edit recovery merges cleanly across browsers and persists", async () => {
      const a = await openEditorContext("drew", "e2e-free");
      const b = await openEditorContext("sam", "e2e-free");
      const offlineTok = "SAM_OFFLINE_EDIT_555";
      const onlineTok = "DREW_ONLINE_EDIT_666";
      try {
        const cmA = a.page.locator(".folio-canvas .cm-content");
        const cmB = b.page.locator(".folio-canvas .cm-content");
        await Promise.all([cmA.waitFor(), cmB.waitFor()]);
        await a.page.getByText("2 editing", { exact: true }).waitFor();

        // Take Browser B offline and force-close its active WebSocket
        await b.ctx.setOffline(true);
        // Trigger offline state detection (or close WS via CDP / network drop)
        const cdpB = await b.ctx.newCDPSession(b.page);
        await cdpB.send("Network.emulateNetworkConditions", {
          offline: true,
          latency: 0,
          downloadThroughput: 0,
          uploadThroughput: 0,
        });

        // Edit in Browser B while offline and Browser A while online
        await b.page.locator(".folio-canvas .cm-line").last().click();
        await b.page.keyboard.press("End");
        await b.page.keyboard.insertText(" " + offlineTok);

        await a.page.locator(".folio-canvas .cm-line").first().click();
        await a.page.keyboard.press("End");
        await a.page.keyboard.insertText(" " + onlineTok);

        // Bring Browser B back online and verify automatic reconnect + CRDT merge
        await cdpB.send("Network.emulateNetworkConditions", {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        });
        await b.ctx.setOffline(false);

        for (const p of [a.page, b.page]) {
          await p.locator(".folio-canvas .cm-content").getByText(offlineTok, { exact: false }).first().waitFor({ timeout: 25_000 });
          await p.locator(".folio-canvas .cm-content").getByText(onlineTok, { exact: false }).first().waitFor({ timeout: 25_000 });
          await p.getByText("Draft saved", { exact: true }).waitFor({ timeout: 25_000 });
        }
        expect(a.errors).toEqual([]);
      } finally {
        await Promise.all([a.ctx.close(), b.ctx.close()]);
      }
      // Verify server-side debounced/on-close persistence flushed both merged tokens to PostgreSQL
      let savedDraftText = "";
      for (let i = 0; i < 40; i++) {
        const d = await (await api("/fhir/Composition/e2e-free-draft", { actor: "drew" })).json();
        savedDraftText = JSON.stringify(d);
        if (savedDraftText.includes(offlineTok) && savedDraftText.includes(onlineTok)) break;
        await Bun.sleep(100);
      }
      expect(savedDraftText).toContain(offlineTok);
      expect(savedDraftText).toContain(onlineTok);
    }, 60_000);

    test("wiki operations: $publish, $move, $archive, $restore, $rename", async () => {
      // Wait briefly if last editor close flush is still committing
      const pageBefore = await (await api("/fhir/Composition/e2e-free", { actor: "drew" })).json();
      const draftBefore = await (await api("/fhir/Composition/e2e-free-draft", { actor: "drew" })).json();
      const pubRes = await api("/fhir/Composition/e2e-free/$publish", {
        method: "POST",
        actor: "drew",
        headers: {
          "if-match": `W/"${draftBefore.meta.versionId}"`,
          "x-stoke-page-version": String(pageBefore.meta.versionId),
          "x-stoke-change-summary": encodeURIComponent("E2E published converged draft"),
        },
      });
      if (pubRes.status !== 200) {
        console.error("$publish failed:", pubRes.status, await pubRes.clone().text());
      }
      expect(pubRes.status).toBe(200);
      const published = await pubRes.json();
      expect(published.meta.versionId).toBe("2");
      expect(JSON.stringify(published)).toContain("ALICE_LIVE_EDIT_901");

      // $move e2e-child under e2e-parent
      const childCur = await (await api("/fhir/Composition/e2e-child", { actor: "drew" })).json();
      const moveRes = await api("/fhir/Composition/e2e-child/$move", {
        method: "POST",
        actor: "drew",
        headers: { "if-match": `W/"${childCur.meta.versionId}"` },
        body: {
          resourceType: "Parameters",
          parameter: [{ name: "parent", valueReference: { reference: "Composition/e2e-parent" } }],
        },
      });
      if (moveRes.status !== 200) console.error("$move failed:", moveRes.status, await moveRes.clone().text());
      expect(moveRes.status).toBe(200);

      // $archive then $restore e2e-child
      const movedChild = await (await api("/fhir/Composition/e2e-child", { actor: "drew" })).json();
      const archRes = await api("/fhir/Composition/e2e-child/$archive", {
        method: "POST",
        actor: "drew",
        headers: { "if-match": `W/"${movedChild.meta.versionId}"` },
        body: { resourceType: "Parameters", parameter: [{ name: "count", valueInteger: 1 }] },
      });
      if (archRes.status !== 200) console.error("$archive failed:", archRes.status, await archRes.clone().text());
      expect(archRes.status).toBe(200);
      const archChild = await (await api("/fhir/Composition/e2e-child", { actor: "drew" })).json();
      const restRes = await api("/fhir/Composition/e2e-child/$restore", {
        method: "POST",
        actor: "drew",
        headers: { "if-match": `W/"${archChild.meta.versionId}"` },
        body: { resourceType: "Parameters", parameter: [{ name: "count", valueInteger: 1 }] },
      });
      if (restRes.status !== 200) console.error("$restore failed:", restRes.status, await restRes.clone().text());
      expect(restRes.status).toBe(200);

      // $rename e2e-rename-src (publish new title via draft -> $publish, then $rename updates referencing page)
      const srcCur = await (await api("/fhir/Composition/e2e-rename-src", { actor: "drew" })).json();
      const srcParsed = compositionToPage(srcCur);
      const srcDraft = draftComposition(srcCur, { ...contentOf(srcParsed), title: "New Target Title" });
      const putDraft = await api("/fhir/Composition/e2e-rename-src-draft", {
        method: "PUT",
        actor: "drew",
        body: srcDraft,
      });
      expect([200, 201]).toContain(putDraft.status);
      const savedDraft = await putDraft.json();
      const pubRename = await api("/fhir/Composition/e2e-rename-src/$publish", {
        method: "POST",
        actor: "drew",
        headers: {
          "if-match": `W/"${savedDraft.meta.versionId}"`,
          "x-stoke-page-version": String(srcCur.meta.versionId),
        },
      });
      expect(pubRename.status).toBe(200);
      const renRes = await api("/fhir/Composition/e2e-rename-src/$rename", {
        method: "POST",
        actor: "drew",
        body: {
          resourceType: "Parameters",
          parameter: [{ name: "title", valueString: "Old Target Title" }],
        },
      });
      expect(renRes.status).toBe(200);
      const refAfter = await (await api("/fhir/Composition/e2e-rename-ref", { actor: "drew" })).json();
      expect(JSON.stringify(refAfter)).toContain("[[New Target Title]]");
    }, 30_000);
  });

  // =========================================================================
  // 2. ISSUES / TRACKER ($create, comments, resource_owner_task RLS, counts, $transition)
  // =========================================================================
  describe("2. Issues / Tracker & Restricted resource_owner_task RLS", () => {
    test("$create, comment, task search/counts, workflow $transition, and restricted RLS", async () => {
      // Populate & $create a new FHIR issue
      const popRes = await api("/fhir/Task/$populate?tracker=FHIR&space=Group/community&issueType=change-request", { actor: "drew" });
      if (popRes.status !== 200) console.error("$populate failed:", popRes.status, await popRes.clone().text());
      expect(popRes.status).toBe(200);
      const pop = await popRes.json();
      const qr = pop.parameter.find((p: any) => p.name === "response" || p.name === "questionnaireResponse")?.resource;
      expect(qr).toBeTruthy();
      const fill = (linkId: string, valueString: string) => {
        const it = qr.item.find((x: any) => x.linkId === linkId);
        if (it) it.answer = [{ valueString }];
        else qr.item.push({ linkId, answer: [{ valueString }] });
      };
      fill("summary", "E2E created issue via $create");
      fill("description", "Verifying full-stack $create + counts + transition");
      fill("workgroup", "FHIR Infrastructure");
      fill("specification", "FHIR-core");
      qr.status = "completed";

      const createRes = await api("/fhir/Task/$create", {
        method: "POST",
        actor: "drew",
        headers: { "idempotency-key": "e2e-create-1" },
        body: {
          resourceType: "Parameters",
          parameter: [
            { name: "tracker", valueString: "FHIR" },
            { name: "space", valueString: "Group/community" },
            { name: "issueType", valueCode: "change-request" },
            { name: "questionnaireResponse", resource: qr },
          ],
        },
      });
      if (createRes.status !== 200 && createRes.status !== 201) {
        console.error("$create failed:", createRes.status, await createRes.clone().text());
      }
      expect([200, 201]).toContain(createRes.status);
      const createdBody = await createRes.json();
      const createdTask = createdBody.resourceType === "Task" ? createdBody : createdBody.entry?.[0]?.resource;
      expect(createdTask?.resourceType).toBe("Task");
      const newTaskId = createdTask.id;

      // Post a comment on the created issue
      const commRes = await api("/fhir/Communication", {
        method: "POST",
        actor: "sam",
        body: {
          resourceType: "Communication",
          status: "completed",
          partOf: [{ reference: `Task/${newTaskId}` }],
          sender: { reference: "Practitioner/sam" },
          payload: [{ contentString: "E2E comment on created issue" }],
        },
      });
      expect(commRes.status).toBe(201);

      // Search & count tasks
      const countRes = await api("/fhir/Task?_summary=count", { actor: "carol" });
      expect(countRes.status).toBe(200);
      expect((await countRes.json()).total).toBeGreaterThanOrEqual(2);

      // Restricted space RLS: drew sees secret-issue-1 & 2, carol does NOT!
      const drewSecret = await api("/fhir/Task/secret-issue-1", { actor: "drew" });
      expect(drewSecret.status).toBe(200);
      const carolSecret = await api("/fhir/Task/secret-issue-1", { actor: "carol" });
      expect(carolSecret.status).toBe(404);

      // Delegated issue token (resource_owner_task SQL RLS): sees ONLY secret-issue-1 + secret-comm-1, NOT secret-issue-2!
      const tokRes = await api("/auth/agent-tokens", {
        method: "POST",
        actor: "drew",
        headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
        body: { label: "Issue-1 Bot", scope: "issue:secret-issue-1", expiresInDays: 1 },
      });
      expect(tokRes.status).toBe(201);
      const { token } = await tokRes.json();
      expect((await api("/fhir/Task/secret-issue-1", { bearer: token })).status).toBe(200);
      expect((await api("/fhir/Communication/secret-comm-1", { bearer: token })).status).toBe(200);
      expect((await api("/fhir/Task/secret-issue-2", { bearer: token })).status).toBe(404);
      expect((await api("/fhir/Communication/secret-comm-2", { bearer: token })).status).toBe(404);

      // Workflow $transition on Task/feedback with If-Match & Idempotency-Key (using verified HL7 resolve-change fixture)
      const trRes = await api("/fhir/Task/feedback/$transition", {
        method: "POST",
        actor: "drew",
        headers: { "if-match": 'W/"1"', "idempotency-key": "e2e-tr-1" },
        body: {
          resourceType: "Parameters",
          parameter: [
            { name: "transition", valueCode: fixtureTransitionInput.transition },
            { name: "questionnaireResponse", resource: fixtureTransitionInput.questionnaireResponse },
          ],
        },
      });
      if (trRes.status !== 200) console.error("$transition failed:", trRes.status, await trRes.clone().text());
      expect(trRes.status).toBe(200);
      const trReplay = await api("/fhir/Task/feedback/$transition", {
        method: "POST",
        actor: "drew",
        headers: { "if-match": 'W/"1"', "idempotency-key": "e2e-tr-1" },
        body: {
          resourceType: "Parameters",
          parameter: [
            { name: "transition", valueCode: fixtureTransitionInput.transition },
            { name: "questionnaireResponse", resource: fixtureTransitionInput.questionnaireResponse },
          ],
        },
      });
      expect(trReplay.status).toBe(200);
    }, 30_000);
  });

  // =========================================================================
  // 3. SPACES & ADMIN (CRUD, /api/admin/spaces, shortcuts XSS, private answer-* RLS)
  // =========================================================================
  describe("3. Spaces, Admin & Private Collection RLS", () => {
    test("space CRUD, space.shortcuts XSS rejection, /api/admin/spaces gating, and answer-* RLS", async () => {
      // Reject javascript: XSS in space.shortcuts with 422
      const badSpace = spaceToGroup({
        id: "e2e-xss-space",
        key: "XSS",
        name: "Bad Space",
        description: "Test",
        color: "#2f6fb3",
        trackers: [],
        members: ["drew"],
      });
      badSpace.extension.push({
        url: EXT.spaceShortcut,
        extension: [
          { url: "title", valueString: "Evil" },
          { url: "url", valueUrl: "javascript:alert(1)" },
        ],
      });
      const xssRes = await api("/fhir/Group/e2e-xss-space", { method: "PUT", actor: "drew", body: badSpace });
      expect(xssRes.status).toBe(422);

      // Space member update on Group/community: non-lead/non-admin is denied (403); admin succeeds (200), then restore members so carol stays non-member for calendar test
      const commGroup = await (await api("/fhir/Group/community", { actor: "admin" })).json();
      const origMembers = commGroup.member ?? [];
      const nonAdminRes = await api("/fhir/Group/community", {
        method: "PUT",
        actor: "drew",
        headers: { "if-match": `W/"${commGroup.meta.versionId}"` },
        body: { ...commGroup, member: [...origMembers, { entity: { reference: "Practitioner/carol" } }] },
      });
      expect(nonAdminRes.status).toBe(403);
      const okRes = await api("/fhir/Group/community", {
        method: "PUT",
        actor: "admin",
        headers: { "if-match": `W/"${commGroup.meta.versionId}"` },
        body: { ...commGroup, member: [...origMembers, { entity: { reference: "Practitioner/carol" } }] },
      });
      expect(okRes.status).toBe(200);
      const updatedComm = await okRes.json();
      const restoreRes = await api("/fhir/Group/community", {
        method: "PUT",
        actor: "admin",
        headers: { "if-match": `W/"${updatedComm.meta.versionId}"` },
        body: { ...updatedComm, member: origMembers },
      });
      expect(restoreRes.status).toBe(200);

      // /api/admin/spaces: non-admin denied (403), workspace admin succeeds (200)
      const carolAdmin = await api("/api/admin/spaces", {
        actor: "carol",
        headers: { origin, "sec-fetch-site": "same-origin" },
      });
      expect(carolAdmin.status).toBe(403);
      const okAdmin = await api("/api/admin/spaces", {
        actor: "admin",
        headers: { origin, "sec-fetch-site": "same-origin" },
      });
      expect(okAdmin.status).toBe(200);
      const adminBody = await okAdmin.json();
      expect(Array.isArray(adminBody.spaces)).toBe(true);

      // Private collection answer-* RLS:
      // - sam sees own answer (qr-priv-sam), NOT carol's (qr-priv-carol)
      // - drew (collection author) sees BOTH answers via answerScopes!
      const samAns = await (await api("/fhir/QuestionnaireResponse?collection=Basic/fc-priv-e2e", { actor: "sam" })).json();
      expect((samAns.entry ?? []).map((e: any) => e.resource.id)).toEqual(["qr-priv-sam"]);
      const drewAns = await (await api("/fhir/QuestionnaireResponse?collection=Basic/fc-priv-e2e", { actor: "drew" })).json();
      expect((drewAns.entry ?? []).map((e: any) => e.resource.id).sort()).toEqual(["qr-priv-carol", "qr-priv-sam"]);
    }, 20_000);
  });

  // =========================================================================
  // 4. CONFERENCE CALLS (/calendar): RLS scopes, user:<id> preferences (zero AES-GCM), .ics feed
  // =========================================================================
  describe("4. Conference Calls (/calendar) RLS, Preferences & .ics Feed", () => {
    test("public/members/chairs RLS visibility, user:<id> preferences isolation, and .ics feed", async () => {
      const from = new Date(Date.now() - 86_400_000).toISOString();
      const to = new Date(Date.now() + 7 * 86_400_000).toISOString();
      const qs = `/api/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

      const idsOf = async (actor?: string) => {
        const r = await api(qs, { actor });
        expect(r.status).toBe(200);
        const j = await r.json();
        return { ids: j.calls.map((c: any) => c.id).sort(), personal: j.personal };
      };

      // Anonymous & carol (non-member): public call only
      expect((await idsOf()).ids).toEqual(["cal-pub"]);
      expect((await idsOf("carol")).ids).toEqual(["cal-pub"]);
      // Sam (community member): public + members calls, NOT chairs
      expect((await idsOf("sam")).ids).toEqual(["cal-mem", "cal-pub"]);
      // Drew (community cochair): public + members + chairs calls!
      expect((await idsOf("drew")).ids).toEqual(["cal-chr", "cal-mem", "cal-pub"]);

      // Save calendar preference for sam -> stored in native PG user:sam scope (plain JSON, zero AES-GCM)
      const prefRes = await api("/api/calendar/preferences", {
        method: "POST",
        actor: "sam",
        headers: { "content-type": "application/json" },
        body: { action: "add", kind: "date", id: "cal-pub", version: "" },
      });
      expect(prefRes.status).toBe(200);
      const pref1 = await prefRes.json();
      expect(pref1.personal.dates).toContain("cal-pub");

      // Reload sam's calendar -> preference persisted; carol sees empty preferences (RLS isolated!)
      const samReload = await idsOf("sam");
      expect(samReload.personal.dates).toContain("cal-pub");
      const carolReload = await idsOf("carol");
      expect(carolReload.personal.dates).toEqual([]);

      // Verify in PG directly that preference row sits in user:sam scope as plain JSON (not encrypted)
      const [pgRow] = await db`select r.scope, v.body from resource r join revision v on r.key=v.key and r.current_version=v.version where r.scope='user:sam' and r.kind='Basic'`;
      expect(pgRow?.scope).toBe("user:sam");
      expect(pgRow?.body).toContain("cal-pub");

      // Issue a saved view feed token and fetch .ics feed
      const saveView = await api("/api/calendar/preferences", {
        method: "POST",
        actor: "sam",
        headers: { "content-type": "application/json" },
        body: { action: "save", name: "My Calls", filter: { mine: true }, issue: true, version: samReload.personal.version },
      });
      expect(saveView.status).toBe(200);
      const { url: feedUrl } = await saveView.json();
      expect(feedUrl).toContain("/calendar/feed/");
      const icsRes = await fetch(feedUrl);
      expect(icsRes.status).toBe(200);
      expect(icsRes.headers.get("content-type")).toContain("text/calendar");
      const icsText = await icsRes.text();
      expect(icsText).toContain("BEGIN:VCALENDAR");
      expect(icsText).toContain("Public Weekly Sync");

      // Single public event .ics
      const singleIcs = await api("/api/calendar/event/cal-pub.ics");
      expect(singleIcs.status).toBe(200);
      expect(await singleIcs.text()).toContain("Public Weekly Sync");

      // Browser Playwright verification of /calendar UI (RLS visibility + zero console/page errors)
      const ctxDrew = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
      const ctxCarol = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
      try {
        const pDrew = await ctxDrew.newPage();
        const pCarol = await ctxCarol.newPage();
        const uiErrors: string[] = [];
        for (const p of [pDrew, pCarol]) {
          p.setDefaultTimeout(15_000);
          p.on("pageerror", (e: Error) => uiErrors.push(e.message));
        }
        await pDrew.addInitScript(() => localStorage.setItem("stoke.person", "drew"));
        await pCarol.addInitScript(() => localStorage.setItem("stoke.person", "carol"));
        await Promise.all([pDrew.goto(`${origin}/calendar`), pCarol.goto(`${origin}/calendar`)]);
        await pDrew.getByText("Chairs Strategy Sync", { exact: false }).first().waitFor();
        await pCarol.getByText("Public Weekly Sync", { exact: false }).first().waitFor();
        expect(await pCarol.getByText("Chairs Strategy Sync", { exact: false }).count()).toBe(0);
        expect(uiErrors).toEqual([]);
      } finally {
        await Promise.all([ctxDrew.close(), ctxCarol.close()]);
      }
    }, 30_000);
  });

  // =========================================================================
  // 5. MEETINGS (/meetings): directory, filtered Polls/Affiliations, My Agenda RLS, Binary 200/304/CSP
  // =========================================================================
  describe("5. Meetings, My Agenda RLS & Binary Streaming", () => {
    test("meetings directory, server-filtered Polls & Affiliations, My Agenda user:<id> isolation, Binary 200/304/CSP", async () => {
      // Directory with denormalized counts
      const mtgs = await (await api("/fhir/Basic?code=meeting", { actor: "drew" })).json();
      expect(mtgs.entry?.some((e: any) => e.resource.id === "mtg-e2e")).toBe(true);

      // Server-side filtered Polls & OrganizationAffiliation by meeting=Basic/mtg-e2e
      const polls = await (await api("/fhir/Questionnaire?meeting=Basic/mtg-e2e", { actor: "drew" })).json();
      expect((polls.entry ?? []).map((e: any) => e.resource.id)).toEqual(["poll-e2e-1"]);
      const affs = await (await api("/fhir/OrganizationAffiliation?meeting=Basic/mtg-e2e", { actor: "drew" })).json();
      expect((affs.entry ?? []).map((e: any) => e.resource.id)).toEqual(["oa-e2e-1"]);

      // My Agenda List in user:<id> RLS scope: drew's list is invisible to sam!
      const agendaList = toMyAgendaList({ who: "drew", meetingId: "mtg-e2e", sessionIds: ["sess-e2e-1"] });
      const putAgenda = await api(`/fhir/List/${agendaList.id}`, {
        method: "PUT",
        actor: "drew",
        headers: { "if-none-match": "*" },
        body: agendaList,
      });
      if (putAgenda.status !== 200 && putAgenda.status !== 201) {
        console.error("My Agenda PUT failed:", putAgenda.status, await putAgenda.clone().text());
      }
      expect([200, 201]).toContain(putAgenda.status);
      expect((await api(`/fhir/List/${agendaList.id}`, { actor: "drew" })).status).toBe(200);
      expect((await api(`/fhir/List/${agendaList.id}`, { actor: "sam" })).status).toBe(404);

      // Binary streaming: PDF 200 + ETag + Cache-Control immutable + 304 on If-None-Match
      const pdf1 = await api("/fhir/Binary/bin-pdf-e2e", { headers: { accept: "*/*" } });
      expect(pdf1.status).toBe(200);
      expect(pdf1.headers.get("content-type")).toContain("application/pdf");
      expect(pdf1.headers.get("cache-control")).toContain("immutable");
      const etag = pdf1.headers.get("etag");
      expect(etag).toBeTruthy();
      expect(await pdf1.text()).toContain("%PDF-1.4");

      const pdf304 = await api("/fhir/Binary/bin-pdf-e2e", { headers: { accept: "*/*", "if-none-match": etag! } });
      expect(pdf304.status).toBe(304);

      // HTML Binary must NEVER execute inline (sandbox CSP + Content-Disposition: attachment)
      const htmlBin = await api("/fhir/Binary/bin-html-e2e", { headers: { accept: "*/*" } });
      expect(htmlBin.status).toBe(200);
      expect(htmlBin.headers.get("content-disposition")).toContain("attachment");
      expect(htmlBin.headers.get("content-security-policy")).toContain("sandbox");
    }, 20_000);
  });

  // =========================================================================
  // 6. PEOPLE & DIRECTORY ($directory, $community, $profile)
  // =========================================================================
  describe("6. People & Community Directory", () => {
    test("$directory, $community, and $profile enforce same-origin and return directory records", async () => {
      const dirRes = await api("/fhir/Practitioner/$directory");
      expect(dirRes.status).toBe(200);
      const dirJson = await dirRes.json();
      const accounts = Array.isArray(dirJson) ? dirJson : dirJson.accounts ?? dirJson.entry?.map((e: any) => e.resource) ?? [];
      expect(accounts.some((a: any) => a?.id === "drew")).toBe(true);

      // $community & $profile require Sec-Fetch-Site: same-origin and signed-in practitioner
      const denied = await api("/fhir/Practitioner/$community", { actor: "drew" });
      expect(denied.status).toBe(404);

      const commRes = await api("/fhir/Practitioner/$community", {
        actor: "drew",
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(commRes.status).toBe(200);
      const commJson = await commRes.json();
      expect(commJson.entry?.some((e: any) => e.resource?.resourceType === "PractitionerRole" && e.resource.id === "pr-drew")).toBe(true);

      const profRes = await api("/fhir/Practitioner/$profile?id=drew", {
        actor: "sam",
        headers: { "sec-fetch-site": "same-origin" },
      });
      expect(profRes.status).toBe(200);
      const profJson = await profRes.json();
      expect(profJson.entry?.some((e: any) => e.resource?.id === "drew")).toBe(true);
    }, 15_000);
  });

  // =========================================================================
  // 7. LIVE SSE ($stream), SUBSCRIPTIONS (SSRF + pgSubscriptionHeaderStore) & AGENT TOKENS
  // =========================================================================
  describe("7. Live SSE, Subscriptions & Native PG Agent Tokens", () => {
    test("SSE /fhir/$stream pushes live notifications, rest-hook refuses SSRF, and agent_tokens mint/auth/revoke", async () => {
      // 7a. Mint native PG agent token, verify Bearer auth, then revoke -> 401
      const mintRes = await api("/auth/agent-tokens", {
        method: "POST",
        actor: "drew",
        headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
        body: { label: "E2E Account Bot", scope: "account", expiresInDays: 1 },
      });
      expect(mintRes.status).toBe(201);
      const minted = await mintRes.json();
      expect(minted.token).toBeTruthy();

      // Verify stored in PG public.agent_tokens (not only FHIR Basic)
      const [tokRow] = await db`select id, owner, revoked_at from public.agent_tokens where id=${minted.id}`;
      expect(tokRow?.owner).toBe("drew");
      expect(tokRow?.revoked_at).toBeNull();

      // Bearer works for reading public resources, and cannot access another user's user:<id> scope
      const drewAgendaId = toMyAgendaList({ who: "drew", meetingId: "mtg-e2e", sessionIds: [] }).id;
      expect((await api("/fhir/Practitioner/drew", { bearer: minted.token })).status).toBe(200);
      expect((await api(`/fhir/List/${drewAgendaId}`, { bearer: minted.token })).status).toBe(404);

      // 7b. SSE Subscription + live /fhir/$stream handshake & event push on write!
      const subRes = await api("/fhir/Subscription", {
        method: "POST",
        bearer: minted.token,
        body: {
          resourceType: "Subscription",
          status: "requested",
          reason: "E2E live stream",
          criteria: topicUrl("object-activity"),
          _criteria: { extension: [{ url: BP.filterCriteria, valueString: "focus=Task/feedback" }] },
          channel: {
            type: "rest-hook",
            _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
            payload: "application/fhir+json",
          },
        },
      });
      if (subRes.status !== 201) console.error("Subscription POST failed:", subRes.status, await subRes.clone().text());
      expect(subRes.status).toBe(201);
      const sub = await subRes.json();

      const ac = new AbortController();
      const streamRes = await fetch(`${origin}/fhir/$stream?subscription=${encodeURIComponent(sub.id)}`, {
        headers: { authorization: `Bearer ${minted.token}`, accept: "text/event-stream" },
        signal: ac.signal,
      });
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      // Read handshake
      while (!buf.includes("event: fhir-notification")) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
      }
      expect(buf).toContain("handshake");

      // Post a comment on Task/feedback and confirm live push arrives over SSE!
      await api("/fhir/Communication", {
        method: "POST",
        actor: "sam",
        body: {
          resourceType: "Communication",
          status: "completed",
          partOf: [{ reference: "Task/feedback" }],
          sender: { reference: "Practitioner/sam" },
          payload: [{ contentString: "Triggering SSE push" }],
        },
      });
      const pushDeadline = Date.now() + 8_000;
      while (!buf.includes("event-notification") && Date.now() < pushDeadline) {
        const chunk = await Promise.race([
          reader.read(),
          Bun.sleep(500).then(() => ({ value: undefined, done: false })),
        ]);
        if (chunk.value) buf += dec.decode(chunk.value, { stream: true });
      }
      ac.abort();
      expect(buf).toContain("event-notification");

      // 7c. rest-hook SSRF refusal: loopback & cloud metadata IPs must be rejected!
      for (const badEndpoint of ["http://127.0.0.1:9999/hook", "http://169.254.169.254/latest/meta-data/"]) {
        const ssrfRes = await api("/fhir/Subscription", {
          method: "POST",
          bearer: minted.token,
          body: {
            resourceType: "Subscription",
            status: "requested",
            reason: "SSRF test",
            criteria: topicUrl("object-activity"),
            _criteria: { extension: [{ url: BP.filterCriteria, valueString: "focus=Task/feedback" }] },
            channel: {
              type: "rest-hook",
              endpoint: badEndpoint,
              header: ["X-Secret: top-secret"],
              payload: "application/fhir+json",
            },
          },
        });
        expect(ssrfRes.status).toBeGreaterThanOrEqual(400);
        expect(ssrfRes.status).toBeLessThan(500);
      }

      // 7c-2. pgSubscriptionHeaderStore round-trip (native PG owner-scoped storage, zero SESSION_SECRET encryption)
      const { pgSubscriptionHeaderStore } = await import("../live/server/subscriptions");
      const hdrStore = pgSubscriptionHeaderStore(db);
      await hdrStore.set("sub-e2e-hdr", "drew", ["X-Webhook-Secret: s3cr3t-e2e"]);
      expect(await hdrStore.get("sub-e2e-hdr", "drew")).toEqual(["X-Webhook-Secret: s3cr3t-e2e"]);
      expect(await hdrStore.get("sub-e2e-hdr", "sam")).toEqual([]);
      await hdrStore.delete("sub-e2e-hdr", "drew");
      expect(await hdrStore.get("sub-e2e-hdr", "drew")).toEqual([]);

      // 7d. Revoke agent token -> immediate 401
      const revRes = await api(`/auth/agent-tokens/${minted.id}/revoke`, {
        method: "POST",
        actor: "drew",
        headers: { origin, "sec-fetch-site": "same-origin" },
      });
      expect(revRes.status).toBe(200);
      const afterRevoke = await api("/fhir/Task/feedback", { bearer: minted.token });
      expect(afterRevoke.status).toBe(401);
    }, 30_000);
  });

  // =========================================================================
  // 8. SECURITY & CSRF INVARIANTS (live HTTP against real server.ts)
  // =========================================================================
  describe("8. Security & CSRF Invariants", () => {
    test("same-site CSRF blocked, GET /auth/logout 405, /ops/stats?heap gated in production, malformed % -> 400", async () => {
      // GET /auth/logout -> 405
      const getLogout = await api("/auth/logout", { method: "GET" });
      expect(getLogout.status).toBe(405);

      // POST /auth/logout with same-site Sec-Fetch-Site -> 403 CSRF blocked
      const csrfLogout = await api("/auth/logout", {
        method: "POST",
        headers: {
          cookie: "stoke_session=fake",
          "sec-fetch-site": "same-site",
          origin: "https://sibling.example.com",
        },
      });
      expect(csrfLogout.status).toBe(403);

      // POST /auth/agent-tokens with same-site CSRF -> 403
      const csrfToken = await api("/auth/agent-tokens", {
        method: "POST",
        actor: "drew",
        headers: {
          "content-type": "application/json",
          cookie: "stoke_session=fake",
          "sec-fetch-site": "same-site",
          origin: "https://evil.example.com",
        },
        body: { scope: "account" },
      });
      expect(csrfToken.status).toBe(403);

      // /ops/stats?heap in production (NODE_ENV=production) must NOT expose heap snapshot (or returns stats without heap / 403)
      const opsRes = await api("/ops/stats?heap", { actor: "carol" });
      expect([200, 403]).toContain(opsRes.status);
      if (opsRes.status === 200) {
        const stats = await opsRes.json();
        expect(stats.heap).toBeUndefined();
      }

      // Malformed % escape returns 400 (never 500 URIError!)
      const badFhirPct = await api("/fhir/Task/%E0%A4%A");
      expect(badFhirPct.status).toBe(400);
      const badTokPct = await api("/auth/agent-tokens?q=%E0%A4%A");
      expect(badTokPct.status).toBe(400);
    }, 15_000);

    test("X-Stoke-Acting-As is completely ignored when GitHub OAuth is enabled (even if STOKE_DEMO=1)", async () => {
      const ghPort = await freePort();
      const ghOrigin = `http://127.0.0.1:${ghPort}`;
      const ghProc = Bun.spawn(["bun", "server.ts"], {
        cwd: rootDir,
        env: {
          ...process.env,
          PORT: String(ghPort),
          PUBLIC_URL: ghOrigin,
          NODE_ENV: "production",
          STOKE_DEMO: "1",
          STOKE_DEMO_BIND: "127.0.0.1",
          STOKE_ENGINE_DSN: dbUrl,
          STOKE_ENGINE_MIXED: "1",
          SESSION_SECRET: "e2e-gh-secret-0123456789abcdef01",
          GITHUB_CLIENT_ID: "gh-client-id-test",
          GITHUB_CLIENT_SECRET: "gh-client-secret-test",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        await waitForServer(ghOrigin, 30_000);
        // Header spoofing must NOT grant access to restricted Task/secret-issue-1 or /auth/agent-tokens or /ws/doc!
        const rTask = await fetch(`${ghOrigin}/fhir/Task/secret-issue-1`, {
          headers: { "x-stoke-acting-as": "drew", accept: "application/fhir+json" },
        });
        expect(rTask.status).toBe(404);

        const rTok = await fetch(`${ghOrigin}/auth/agent-tokens`, {
          method: "POST",
          headers: {
            "x-stoke-acting-as": "drew",
            "content-type": "application/json",
            origin: ghOrigin,
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({ scope: "account" }),
        });
        expect(rTok.status).toBe(401);

        // Even WS query param ?actingAs=drew must be rejected with 401 when GitHub OAuth is enabled!
        const rWs = await fetch(`${ghOrigin}/ws/doc/Composition%2Fe2e-free-draft?session=tab-12345678&actingAs=drew`, {
          headers: { upgrade: "websocket", connection: "Upgrade", origin: ghOrigin },
        });
        expect(rWs.status).toBe(401);
      } finally {
        ghProc.kill("SIGTERM");
        await ghProc.exited;
      }
    }, 45_000);
  });

  // =========================================================================
  // 9. FORMS, BALLOT DESKTOP, NATIVE GUIDE & BATCHED SPACE HOME (/s/:space)
  // =========================================================================
  describe("9. Forms, Ballot Desktop, Native Guide & Batched Space Home", () => {
    test("Forms (/forms): $structured-pages, $form-collections, private answer-* RLS & browser render", async () => {
      // 9a. $structured-pages returns seeded structured page + form metadata
      const spRes = await api("/fhir/Composition/$structured-pages");
      expect(spRes.status).toBe(200);
      const spJson = await spRes.json();
      expect(spJson.pages.some((p: any) => p.id === "e2e-structured")).toBe(true);
      expect(spJson.forms.some((f: any) => f.id === "e2e-structured-q")).toBe(true);

      // 9b. $form-collections enforces strict private answer-* RLS counts:
      // - anonymous sees 0 private responses
      // - sam sees only own response (count = 1)
      // - drew (collection author) sees both sam's and carol's responses (count = 2)
      const fcAnon = await (await api("/fhir/Basic/$form-collections?templates=all")).json();
      const privAnon = fcAnon.collections.find((c: any) => c.id === "fc-priv-e2e");
      expect(privAnon).toBeTruthy();
      expect(privAnon.count).toBe(0);

      const fcSam = await (await api("/fhir/Basic/$form-collections?templates=collections", { actor: "sam" })).json();
      const privSam = fcSam.collections.find((c: any) => c.id === "fc-priv-e2e");
      expect(privSam?.count).toBe(1);

      const fcDrew = await (await api("/fhir/Basic/$form-collections?templates=collections", { actor: "drew" })).json();
      const privDrew = fcDrew.collections.find((c: any) => c.id === "fc-priv-e2e");
      expect(privDrew?.count).toBe(2);

      // 9c. Playwright browser render of /forms (anonymous + zero console/HTTP errors)
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
      const page = await ctx.newPage();
      const consoleErrors: string[] = [];
      const httpErrors: string[] = [];
      page.on("console", (msg: any) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      page.on("pageerror", (err: Error) => consoleErrors.push(err.message));
      page.on("response", (res: any) => { if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`); });
      try {
        await page.goto(`${origin}/forms`, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page.waitForSelector("h1", { timeout: 15_000 });
        await page.waitForFunction(() => document.body.textContent?.includes("Structured Brief"), { timeout: 15_000 });
        expect(consoleErrors).toEqual([]);
        expect(httpErrors).toEqual([]);
      } finally {
        await ctx.close();
      }
    }, 30_000);

    test("Ballot Desktop (/ballots): renders cleanly with zero console or HTTP errors", async () => {
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
      const page = await ctx.newPage();
      const consoleErrors: string[] = [];
      const httpErrors: string[] = [];
      page.on("console", (msg: any) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      page.on("pageerror", (err: Error) => consoleErrors.push(err.message));
      page.on("response", (res: any) => { if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`); });
      try {
        await page.goto(`${origin}/ballots`, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page.waitForSelector("main h1", { timeout: 15_000 });
        await page.waitForTimeout(300);
        const heading = await page.locator("main h1").first().textContent();
        expect(heading?.trim().length).toBeGreaterThan(0);
        expect(consoleErrors).toEqual([]);
        expect(httpErrors).toEqual([]);
      } finally {
        await ctx.close();
      }
    }, 25_000);

    test("Native Guide (/guide & /help): 0 FHIR API calls, working /guide-shots/* images & path-traversal rejection", async () => {
      // 9d. /help redirects to /guide
      const helpRes = await fetch(`${origin}/help`, { redirect: "manual" });
      expect([301, 302, 307, 308]).toContain(helpRes.status);
      expect(helpRes.headers.get("location")).toContain("/guide");

      // 9e. Path traversal rejected on /guide-shots/*
      const trav1 = await fetch(`${origin}/guide-shots/..%2F..%2Fpackage.json`);
      expect([400, 404]).toContain(trav1.status);
      const trav2 = await fetch(`${origin}/guide-shots/%2e%2e%2fserver.ts`);
      expect([400, 404]).toContain(trav2.status);

      // 9f. Playwright render of /guide: 0 FHIR API calls, working screenshots, 0 errors
      const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
      const page = await ctx.newPage();
      const consoleErrors: string[] = [];
      const httpErrors: string[] = [];
      const fhirCalls: string[] = [];
      page.on("console", (msg: any) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      page.on("pageerror", (err: Error) => consoleErrors.push(err.message));
      page.on("request", (req: any) => {
        if (req.url().includes("/fhir/")) fhirCalls.push(req.url());
      });
      page.on("response", (res: any) => { if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`); });
      try {
        await page.goto(`${origin}/guide`, { waitUntil: "networkidle", timeout: 20_000 });
        await page.waitForSelector(".ug-article, main h1", { timeout: 15_000 });
        // Trigger lazy images by scrolling through the first few shots and verifying naturalWidth > 0
        const imgStats = await page.evaluate(async () => {
          const imgs = Array.from(document.querySelectorAll<HTMLImageElement>('img[src*="/guide-shots/"]'));
          for (const img of imgs.slice(0, 6)) {
            img.loading = "eager";
            img.scrollIntoView();
          }
          await new Promise((r) => setTimeout(r, 400));
          return imgs.slice(0, 6).map((img) => ({
            src: img.getAttribute("src"),
            complete: img.complete,
            naturalWidth: img.naturalWidth,
          }));
        });
        expect(imgStats.length).toBeGreaterThan(0);
        for (const s of imgStats) {
          expect(s.complete).toBe(true);
          expect(s.naturalWidth).toBeGreaterThan(0);
        }
        expect(fhirCalls).toEqual([]);
        expect(consoleErrors).toEqual([]);
        expect(httpErrors).toEqual([]);
      } finally {
        await ctx.close();
      }
    }, 30_000);

    test("Space Home (/s/:space): batched /api/space/:key/home, SSR spaceHome boot, and restricted space RLS", async () => {
      // Discover public space key for Group/community
      const commGroup = await (await api("/fhir/Group/community")).json();
      const pubKey = commGroup.identifier?.find((i: any) => i.value)?.value;
      expect(pubKey).toBeTruthy();

      // 9g. Anonymous GET /api/space/:key/home returns batched payload + public cache + Vary headers
      const anonHome = await api(`/api/space/${encodeURIComponent(pubKey)}/home`);
      expect(anonHome.status).toBe(200);
      expect(anonHome.headers.get("cache-control")).toContain("public");
      const vary = anonHome.headers.get("vary") ?? "";
      expect(vary).toContain("Cookie");
      expect(vary).toContain("Authorization");
      expect(vary).toContain("X-Stoke-Acting-As");
      expect(anonHome.headers.get("etag")).toBeTruthy();
      const anonJson = await anonHome.json();
      expect(anonJson.spaceKey).toBe(pubKey);
      expect(Array.isArray(anonJson.outline)).toBe(true);

      // 9h. Authenticated GET /api/space/:key/home returns private, no-store
      const authHome = await api(`/api/space/${encodeURIComponent(pubKey)}/home`, { actor: "drew" });
      expect(authHome.status).toBe(200);
      expect(authHome.headers.get("cache-control")).toBe("private, no-store");

      // 9i. Restricted space (PRIV / secret-wg) RLS isolation via /api/space/PRIV/home:
      // - anonymous -> 404 (no existence leak)
      // - non-member carol -> 404
      // - member drew -> 200 with Cache-Control: private, no-store
      const privAnon = await api("/api/space/PRIV/home");
      expect(privAnon.status).toBe(404);
      const privCarol = await api("/api/space/PRIV/home", { actor: "carol" });
      expect(privCarol.status).toBe(404);
      const privDrew = await api("/api/space/PRIV/home", { actor: "drew" });
      expect(privDrew.status).toBe(200);
      expect(privDrew.headers.get("cache-control")).toBe("private, no-store");
      const privDrewJson = await privDrew.json();
      expect(privDrewJson.spaceKey).toBe("PRIV");

      // 9j. SSR HTML for /s/:pubKey embeds window.__stokeSsr with spaceHome & renders cleanly in Playwright
      const ssrHtml = await (await fetch(`${origin}/s/${encodeURIComponent(pubKey)}`, { headers: { accept: "text/html" } })).text();
      expect(ssrHtml).toContain("window.__stokeSsr=");
      expect(ssrHtml).toContain('"spaceHome"');

      const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, serviceWorkers: "block" });
      const page = await ctx.newPage();
      const consoleErrors: string[] = [];
      const httpErrors: string[] = [];
      page.on("console", (msg: any) => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      page.on("pageerror", (err: Error) => consoleErrors.push(err.message));
      page.on("response", (res: any) => { if (res.status() >= 400) httpErrors.push(`${res.status()} ${res.url()}`); });
      try {
        await page.goto(`${origin}/s/${encodeURIComponent(pubKey)}`, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await page.waitForSelector("main h1", { timeout: 15_000 });
        await page.waitForTimeout(300);
        expect(consoleErrors).toEqual([]);
        expect(httpErrors).toEqual([]);
      } finally {
        await ctx.close();
      }
    }, 30_000);
  });
});
