// Permanent Security Fuzzing & Hardening Regression Suite (`bun run test:sec-fuzz`)
// Covers:
//  1. XSS & HTML/SSR Injection (OWASP polyglots via SSR unit/HTTP assertions + real Playwright Chromium)
//  2. .ics Calendar Export & RFC 5545 CRLF Injection / 75-octet UTF-8 Line-Folding Fuzzing
//  3. Parser, DB & HTTP Edge Cases (NUL bytes vs PG16 22021, deep JSON, malformed FHIR search params,
//     FHIRPath/JSON-Patch/SDC ReDoS & complexity bombs, path traversal, CRLF header injection)
// Uses a single ephemeral PG16 Docker container (--memory 512m) on port 55712 with guaranteed cleanup.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ensureAgentTokensTable } from "../agent/pgStore";
import { browserEngine } from "../analytics/browser";
import { calendarFile, escapeIcsText, fold, ical, sanitizeIcsUri } from "../calendar/ical";
import { callScope, toAppointment } from "../calendar/model";
import { reference } from "../conformance/reference";
import { decisionFixtures } from "../engine/decisions";
import { seed } from "../engine/store";
import { parseResource, validateResource } from "../engine/wire";
import { EXT_FORM } from "../forms/model";
import { evaluate as evalSdc, ExprError, varsFor } from "../forms/sdc";
import { localPath } from "../localPath";
import { EXT, NS, SYS_ISSUE_KEY, spaceToGroup } from "../model";
import { narrativeOf, questionnaireNarrative, taskNarrative } from "../narrative";
import { applyFhirPathPatch, applyJsonPatch, deepEqual, parseFhirPath, PatchError, prune } from "../patch";
import { snippet } from "../searchExcerpt";
import { jsonNestingExceeds } from "../server/csrf";
import { sanitizePractitioner } from "../server/writeRules";
import { rosterFor } from "../wiki/membership";
import { markdownToSections, pageComposition } from "../wiki/model";
import { pageRoute } from "../wiki/urls";
import { adminGroup } from "../workflow/access";
import { buildAgendaIcs, buildSessionIcs } from "../../client/meetings/helpers";
import {
  createFreshDb,
  launchBrowser,
  makeApi,
  startEphemeralPg,
  startStokeServer,
  type EphemeralPg,
  type FreshDb,
  type RunningServer,
} from "./harness";

const PG_PORT = 55712;
const SESSION_SECRET = "sec-fuzz-session-secret-0123456789abcdef";

const OWASP_XSS_POLYGLOTS: readonly string[] = [
  `<script>window.__xss="script"</script>`,
  `<img src=x onerror="window.__xss='img'">`,
  `<svg/onload="window.__xss='svg'">`,
  `<svg><script>window.__xss='svg-script'</script></svg>`,
  `<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=window.__xss='math'&gt;">`,
  `<iframe src="javascript:window.__xss='iframe'"></iframe>`,
  `<iframe srcdoc="<script>parent.window.__xss='srcdoc'</script>"></iframe>`,
  `<style>body{background:url("javascript:window.__xss='style'")}</style>`,
  `<form action="javascript:window.__xss='form'"><button>go</button></form>`,
  `<input type="text" autofocus onfocus="window.__xss='autofocus'">`,
  `<input type="password" placeholder="Re-enter GitHub password">`,
  `<textarea>@xssuser <img src=x onerror="window.__xss='ta'"></textarea>`,
  `<select><option>spoof</option></select>`,
  `<template><img src="https://evil.example/leak" onerror="window.__xss='tpl'"></template>`,
  `<details open ontoggle="window.__xss='details'">open</details>`,
  `"><img src=x onerror="window.__xss='attr-dq'">`,
  `'><img src=x onerror="window.__xss='attr-sq'">`,
  `</script><script>window.__xss='script-break'</script>`,
  `[js](javascript:window.__xss='md-js')`,
  `[js-ent](&#x6a;avascript:window.__xss='md-ent')`,
  `[js-tab](java&#x09;script:window.__xss='md-tab')`,
  `[js-nl](jav&#x0A;ascript:window.__xss='md-nl')`,
  `[data](data:text/html,<script>window.__xss='md-data'</script>)`,
  `[vbs](vbscript:msgbox(1))`,
  `<a href="   javascript:window.__xss='a-js'">click</a>`,
  `<a href="data:text/html;base64,PHNjcmlwdD53aW5kb3cuX194c3M9MTwvc2NyaXB0Pg==">data</a>`,
];

const ALLOWED_ICS_PROPS = new Set([
  "BEGIN",
  "END",
  "VERSION",
  "PRODID",
  "CALSCALE",
  "METHOD",
  "X-WR-CALNAME",
  "UID",
  "DTSTAMP",
  "SEQUENCE",
  "DTSTART",
  "DTEND",
  "LOCATION",
  "STATUS",
  "SUMMARY",
  "DESCRIPTION",
  "URL",
]);

/**
 * Strict RFC 5545 validator:
 * - Only CRLF line endings (no bare LF or bare CR)
 * - Every physical line <= 75 UTF-8 octets
 * - Every physical line is valid UTF-8 (no split multi-byte characters!)
 * - Unfolded logical lines contain ONLY allowlisted properties (zero injected ATTENDEE/VALARM/etc.)
 * - Balanced BEGIN/END for VCALENDAR and VEVENT
 */
function assertStrictRfc5545(ics: string, expectedEvents: number) {
  expect(ics.endsWith("\r\n")).toBe(true);
  // Zero bare CR or bare LF
  const strippedCrlf = ics.replace(/\r\n/g, "");
  expect(strippedCrlf.includes("\r")).toBe(false);
  expect(strippedCrlf.includes("\n")).toBe(false);

  const enc = new TextEncoder();
  const dec = new TextDecoder("utf-8", { fatal: true });
  const physicalLines = ics.slice(0, -2).split("\r\n");
  for (const line of physicalLines) {
    const bytes = enc.encode(line);
    expect(bytes.length).toBeLessThanOrEqual(75);
    // Must decode cleanly as valid UTF-8 (no split multibyte code point)
    expect(() => dec.decode(bytes)).not.toThrow();
    // No C0 controls (except HTAB) or DEL
    expect(/[\x00-\x08\x0a-\x1f\x7f]/.test(line)).toBe(false);
  }

  // RFC 5545 §3.1 unfolding: remove CRLF followed by single linear whitespace (SPACE or HTAB)
  const unfolded = ics.replace(/\r\n[ \t]/g, "").slice(0, -2).split("\r\n");
  let vcalOpens = 0;
  let vcalCloses = 0;
  let veventOpens = 0;
  let veventCloses = 0;

  for (const line of unfolded) {
    const colon = line.indexOf(":");
    expect(colon).toBeGreaterThan(0);
    const propName = line.slice(0, colon).split(";")[0].toUpperCase();
    expect(ALLOWED_ICS_PROPS.has(propName)).toBe(true);
    if (line === "BEGIN:VCALENDAR") vcalOpens++;
    if (line === "END:VCALENDAR") vcalCloses++;
    if (line === "BEGIN:VEVENT") veventOpens++;
    if (line === "END:VEVENT") veventCloses++;
    expect(line).not.toMatch(/^BEGIN:VALARM$/i);
    expect(line).not.toMatch(/^ATTENDEE:/i);
    expect(line).not.toMatch(/^ORGANIZER:/i);
    expect(line).not.toMatch(/^X-EVIL:/i);
  }

  expect(vcalOpens).toBe(1);
  expect(vcalCloses).toBe(1);
  expect(veventOpens).toBe(expectedEvents);
  expect(veventCloses).toBe(expectedEvents);
  return unfolded;
}

describe("Security Fuzzing & Hardening Audit Suite", () => {
  let pg!: EphemeralPg;
  let fresh!: FreshDb;
  let srv!: RunningServer;
  let api!: ReturnType<typeof makeApi>;
  let browser: any;

  const wgId = "wg-secfuzz";
  const xssPageId = "sec-xss-page";
  const xssTaskId = "sec-xss-task";
  const xssFormId = "sec-xss-form";
  const xssCallId = "sec-ics-call";
  const xssBinaryId = "sec-html-binary";

  beforeAll(async () => {
    pg = await startEphemeralPg(PG_PORT, "stoke-secfuzz", {
      memory: "512m",
      sharedBuffers: "128MB",
    });
    fresh = await createFreshDb(pg.dsn, "secfuzz");
    await ensureAgentTokensTable(fresh.db);

    const baseFixture = await decisionFixtures();
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();

    const space = spaceToGroup({
      id: wgId,
      key: "SECFZ",
      name: "Security Fuzz WG",
      description: "Public space for security fuzzing",
      color: "#2f6fb3",
      trackers: [],
      members: ["alice", "xssuser"],
    });

    const combinedMarkdown = [
      "# Security XSS Polyglot Page",
      "",
      ...OWASP_XSS_POLYGLOTS,
      "",
      "Legitimate GFM checkbox:",
      "- [x] Checked item",
      "- [ ] Unchecked item",
      "",
      "Mention test: @alice and @xssuser",
      "",
      "Safe link: [HL7](https://hl7.org/fhir)",
    ].join("\n\n");

    const xssPage = pageComposition({
      id: xssPageId,
      title: `Wiki "><img src=x onerror=window.__xss=1> </script><script>window.__xss=2</script>`,
      space: wgId,
      author: "alice",
      sections: markdownToSections(combinedMarkdown),
    });

    const xssTask = {
      resourceType: "Task",
      id: xssTaskId,
      identifier: [{ system: SYS_ISSUE_KEY, value: "SEC-1" }],
      status: "requested",
      intent: "order",
      description: `Issue "><svg/onload=window.__xss=3> searchneedle_xss`,
      note: [{ text: combinedMarkdown + "\n\nsearchneedle_xss" }],
      for: { reference: `Group/${wgId}` },
      extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } }],
      text: taskNarrative({
        description: `Issue "><svg/onload=window.__xss=3> searchneedle_xss`,
        note: [{ text: combinedMarkdown + "\n\nsearchneedle_xss" }],
      }),
    };

    const xssComment = {
      resourceType: "Communication",
      id: "sec-xss-comm",
      status: "completed",
      partOf: [{ reference: `Task/${xssTaskId}` }],
      sender: { reference: "Practitioner/xssuser" },
      payload: [{ contentString: OWASP_XSS_POLYGLOTS.join("\n") }],
    };

    const xssForm = {
      resourceType: "Questionnaire",
      id: xssFormId,
      url: `${NS}/Questionnaire/${xssFormId}`,
      version: "1",
      status: "active",
      title: `Form <img src=x onerror=window.__xss=4>`,
      description: OWASP_XSS_POLYGLOTS.slice(0, 8).join("\n"),
      extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/alice" } }],
      item: [
        { linkId: "q1", type: "string", text: `Question <svg onload=window.__xss=5> "quoted"` },
      ],
      text: questionnaireNarrative({
        title: `Form <img src=x onerror=window.__xss=4>`,
        description: OWASP_XSS_POLYGLOTS.slice(0, 8).join("\n"),
      }),
    };

    const trickyCall = toAppointment({
      id: xssCallId,
      title: `HL7 Call, Semi;Back\\slash 🚀日本語 <img src=x onerror=window.__xss=6>`,
      owner: wgId,
      ownerName: `WG, Inc;\\Owner`,
      space: wgId,
      audience: "public",
      start: tomorrow,
      minutes: 60,
      cancelled: false,
      isTemplate: false,
      notes: `Line1\nATTENDEE:mailto:evil@x\r\nBEGIN:VALARM\nEND:VALARM\n🚀日本語🚀`,
      join: "https://hl7-org.zoom.us/j/1234567890",
      version: "",
    });

    const htmlBinary = {
      resourceType: "Binary",
      id: xssBinaryId,
      contentType: "text/html",
      data: Buffer.from(`<!doctype html><html><body><script>window.__xss='binary'</script></body></html>`).toString("base64"),
    };

    const pubRecords: any[] = [
      ...baseFixture.seed,
      { resourceType: "Practitioner", id: "alice", active: true, name: [{ text: "Alice Chair" }] },
      {
        resourceType: "Practitioner",
        id: "xssuser",
        active: true,
        name: [{ text: `</textarea><img src=x onerror="window.__xss='name'">` }],
      },
      space,
      {
        resourceType: "Group",
        id: adminGroup,
        active: true,
        actual: true,
        type: "practitioner",
        name: "Stoke Issue Admins",
        member: [{ entity: { reference: "Practitioner/alice" } }],
      },
      rosterFor(wgId, [
        { person: "alice", role: "chair", start: "2020-01-01" },
        { person: "xssuser", role: "member", start: "2020-01-01" },
      ]),
      xssPage,
      xssTask,
      xssComment,
      xssForm,
      htmlBinary,
    ];

    await seed(fresh.db, [
      ...pubRecords.map((resource) => ({ scope: "public", resource })),
      { scope: callScope({ audience: "public", owner: wgId }), resource: trickyCall },
    ]);

    srv = await startStokeServer({
      dbUrl: fresh.dbUrl,
      nodeEnv: "production",
      demo: true,
      sessionSecret: SESSION_SECRET,
    });
    api = makeApi(srv.origin);
    browser = await launchBrowser();
  }, 120_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    await srv?.stop().catch(() => {});
    await fresh?.close().catch(() => {});
    await pg?.stop().catch(() => {});
  }, 60_000);

  // =========================================================================
  // 1. .ics Calendar Export & RFC 5545 CRLF / UTF-8 Folding Fuzzing
  // =========================================================================
  describe("1. .ics Calendar Export & RFC 5545 CRLF / UTF-8 Folding Fuzzing", () => {
    test("calendarFile & ical block CRLF/LF/CR/NEL/LS/PS property injection across every field including URL", () => {
      const crlfPayloads = [
        "Normal\r\nATTENDEE:mailto:evil@x",
        "Normal\nBEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:PT0S\nDESCRIPTION:pwn\nEND:VALARM",
        "Normal\rORGANIZER:mailto:evil@x",
        "Normal\u0085X-EVIL:1",
        "Normal\u2028X-EVIL:2",
        "Normal\u2029X-EVIL:3",
        "NUL\x00CTRL\x07\x1b\x7fEND",
      ];

      const entries = crlfPayloads.map((p, idx) => ({
        id: `evt-${idx}${p}`,
        title: `Title ${p} with, comma; semi\\slash`,
        description: `Desc ${p} with, comma; semi\\slash`,
        url: `https://stoke.example/calendar?call=${idx}${p}`,
        start: Date.UTC(2026, 4, 1 + idx, 14, 0, 0),
        end: Date.UTC(2026, 4, 1 + idx, 15, 0, 0),
        updated: Date.UTC(2026, 4, 1, 0, 0, 0),
        version: idx,
        location: `Room ${p} ; , \\`,
      }));

      // Also test non-http(s) URL schemes and invalid dates/versions
      entries.push({
        id: "evt-js-url",
        title: "JS URL test",
        description: "Desc",
        url: "javascript:alert(1)\r\nATTENDEE:mailto:evil@x",
        start: Date.UTC(2026, 5, 1, 12, 0, 0),
        end: Date.UTC(2026, 5, 1, 13, 0, 0),
        updated: Number.NaN,
        version: Number.POSITIVE_INFINITY,
        location: "https://example.com\r\nBEGIN:VALARM",
      });

      const ics = calendarFile(entries, "CalName\r\nX-EVIL:injected\nBEGIN:VEVENT");
      const unfolded = assertStrictRfc5545(ics, entries.length);

      // Malicious URLs containing CR/LF or javascript: must be omitted from URL:
      const urlLines = unfolded.filter((l) => l.startsWith("URL:"));
      expect(urlLines.length).toBe(0);

      // Valid URL is preserved cleanly
      const validIcs = calendarFile(
        [
          {
            id: "clean-1",
            title: "Comma, Semi; Backslash\\",
            description: "Line1\nLine2",
            url: "https://stoke.example/calendar?call=clean-1",
            start: Date.UTC(2026, 6, 1, 10, 0, 0),
            end: Date.UTC(2026, 6, 1, 11, 0, 0),
            updated: Date.UTC(2026, 6, 1, 9, 0, 0),
            version: 3,
            location: "Room A, Floor 2; Bldg\\1",
          },
        ],
        "HL7, Calls; \\Test",
      );
      const validUnfolded = assertStrictRfc5545(validIcs, 1);
      expect(validUnfolded).toContain("X-WR-CALNAME:HL7\\, Calls\\; \\\\Test");
      expect(validUnfolded).toContain("SUMMARY:Comma\\, Semi\\; Backslash\\\\");
      expect(validUnfolded).toContain("LOCATION:Room A\\, Floor 2\\; Bldg\\\\1");
      expect(validUnfolded).toContain("URL:https://stoke.example/calendar?call=clean-1");
      expect(validUnfolded).toContain("SEQUENCE:3");

      // Invalid start timestamp is skipped safely without throwing RangeError
      const nanIcs = calendarFile(
        [
          {
            id: "bad-start",
            title: "NaN start",
            description: "x",
            url: "https://stoke.example/x",
            start: Number.NaN,
            updated: Number.NaN,
            version: -5,
          },
        ],
        "Safe",
      );
      assertStrictRfc5545(nanIcs, 0);

      // ical() helper with CRLF in ownerName/title/join
      const fromCalls = ical(
        [
          {
            id: "c-1",
            title: "Call\r\nATTENDEE:mailto:evil@x",
            owner: "wg-1",
            ownerName: "Owner\r\nBEGIN:VALARM",
            space: "wg-1",
            audience: "public",
            start: "2026-07-01T15:00:00Z",
            minutes: 60,
            cancelled: false,
            isTemplate: false,
            version: "2",
            join: "https://zoom.us/j/1234567890\r\nATTENDEE:mailto:evil@x",
          },
        ],
        "https://stoke.example",
        "Feed\r\nX-EVIL:1",
      );
      assertStrictRfc5545(fromCalls, 1);
    });

    test("client/meetings/helpers buildSessionIcs & buildAgendaIcs block UID/URL/title/location CRLF injection", () => {
      const injectedSession = {
        id: "s1\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nEND:VALARM",
        title: "Keynote\r\nATTENDEE:mailto:evil@x, ; \\",
        start: "2026-09-14T13:00:00Z",
        end: "2026-09-14T14:00:00Z",
        descriptionMarkdown: "Notes\r\nORGANIZER:mailto:evil@x\nSecond line",
        status: "booked" as const,
      };
      const single = buildSessionIcs({
        session: injectedSession,
        meetingTitle: "WGM\r\nX-EVIL:1",
        location: "Ballroom\r\nATTENDEE:mailto:evil@x",
        url: "https://stoke.example/meetings/wgm\r\nBEGIN:VALARM\r\nEND:VALARM",
      })!;
      const unfoldedSingle = assertStrictRfc5545(single, 1);
      expect(unfoldedSingle.some((l) => l.startsWith("URL:"))).toBe(false);

      const agenda = buildAgendaIcs({
        sessions: [injectedSession],
        meetingTitle: "WGM\r\nX-EVIL:2",
        location: () => "Room\nATTENDEE:mailto:evil@x",
        url: () => "https://stoke.example/s1\r\nX-EVIL:3",
      })!;
      assertStrictRfc5545(agenda, 1);
    });

    test("RFC 5545 75-octet UTF-8 multi-byte line-folding boundaries (2/3/4-byte chars at offsets 68..76)", () => {
      const multiByteChars = [
        { label: "2-byte", ch: "é", bytes: 2 },
        { label: "3-byte", ch: "中", bytes: 3 },
        { label: "3-byte-emdash", ch: "—", bytes: 3 },
        { label: "4-byte-emoji", ch: "🚀", bytes: 4 },
        { label: "4-byte-musical", ch: "𝌆", bytes: 4 },
      ];
      for (const { ch } of multiByteChars) {
        for (let prefixLen = 65; prefixLen <= 76; prefixLen++) {
          const line = "SUMMARY:" + "a".repeat(prefixLen - 8) + ch.repeat(30);
          const folded = fold(line);
          const phys = folded.split("\r\n");
          const enc = new TextEncoder();
          const dec = new TextDecoder("utf-8", { fatal: true });
          for (const seg of phys) {
            const b = enc.encode(seg);
            expect(b.length).toBeLessThanOrEqual(75);
            expect(() => dec.decode(b)).not.toThrow();
          }
          // Round-trip unfolding equals original line
          expect(folded.replace(/\r\n /g, "")).toBe(line);
        }
      }
      // fold() defense-in-depth on raw CR/LF
      expect(fold("SUMMARY:abc\r\nATTENDEE:mailto:evil@x").includes("\r\nATTENDEE:")).toBe(false);
      // sanitizeIcsUri helper unit checks
      expect(sanitizeIcsUri("https://stoke.example/ok?a=1")).toBe("https://stoke.example/ok?a=1");
      expect(sanitizeIcsUri("https://stoke.example/ok\r\nX-EVIL:1")).toBe("");
      expect(sanitizeIcsUri("javascript:alert(1)")).toBe("");
      expect(escapeIcsText("a\\b;c,d\r\ne\rf\ng\x00h")).toBe("a\\\\b\\;c\\,d\\ne\\nf\\ng h");
    });

    test("Live HTTP /api/calendar/event/<id>.ics & /calendar/feed/... return strict RFC 5545 and reject NUL/CRLF in preferences", async () => {
      const eventRes = await api(`/api/calendar/event/${xssCallId}.ics`, {
        headers: { accept: "text/calendar" },
      });
      expect(eventRes.status).toBe(200);
      expect(eventRes.headers.get("content-type")).toContain("text/calendar");
      expect(eventRes.headers.get("content-disposition")).toBe('attachment; filename="stoke.ics"');
      const icsText = await eventRes.text();
      assertStrictRfc5545(icsText, 1);

      // Preferences reject NUL and CRLF in view name & filter.q with 400 (never 500/503)
      for (const badName of ["Evil\x00Feed", "Evil\r\nATTENDEE:mailto:x", "Evil\nFeed"]) {
        const badRes = await api("/api/calendar/preferences", {
          method: "POST",
          actor: "alice",
          headers: { "content-type": "application/json", origin: srv.origin, "sec-fetch-site": "same-origin" },
          body: { version: "", action: "save", name: badName, filter: {}, issue: true },
        });
        expect(badRes.status).toBe(400);
      }

      const badFilterRes = await api("/api/calendar/preferences", {
        method: "POST",
        actor: "alice",
        headers: { "content-type": "application/json", origin: srv.origin, "sec-fetch-site": "same-origin" },
        body: { version: "", action: "save", name: "Clean Name", filter: { q: "bad\x00query" }, issue: false },
      });
      expect(badFilterRes.status).toBe(400);

      // Save a valid feed with tricky punctuation & UTF-8 and fetch the live .ics feed
      const saveRes = await api("/api/calendar/preferences", {
        method: "POST",
        actor: "alice",
        headers: { "content-type": "application/json", origin: srv.origin, "sec-fetch-site": "same-origin" },
        body: { version: "", action: "save", name: "HL7, Semicolon; Back\\slash 🚀日本語", filter: {}, issue: true },
      });
      expect(saveRes.status).toBe(200);
      const saved = await saveRes.json();
      expect(typeof saved.url).toBe("string");
      const feedPath = new URL(saved.url).pathname;
      const feedRes = await api(feedPath, { headers: { accept: "text/calendar" } });
      expect(feedRes.status).toBe(200);
      const feedIcs = await feedRes.text();
      assertStrictRfc5545(feedIcs, 1);
    });
  });

  // =========================================================================
  // 2. XSS & HTML/SSR Injection (Unit/SSR + Real Playwright Chromium)
  // =========================================================================
  describe("2. XSS & HTML/SSR Injection (SSR Assertions + Real Playwright Chromium)", () => {
    test("SSR /reference?q=... escapes all OWASP XSS attribute/script breakouts with strict CSP", async () => {
      for (const payload of [
        `"><script>window.__xss=1</script>`,
        `' onfocus='window.__xss=2' autofocus='`,
        `</title><script>window.__xss=3</script>`,
        `</script><img src=x onerror=window.__xss=4>`,
      ]) {
        const res = reference(new Request(`http://127.0.0.1/reference?q=${encodeURIComponent(payload)}`));
        expect(res.status).toBe(200);
        expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        const html = await res.text();
        expect(html).not.toContain("<script>");
        expect(html).not.toContain("<img src=x");
        expect(html).not.toContain(`value="${payload}"`);
      }
    });

    test("narrativeOf & searchExcerpt escape HTML/XHTML and strip NUL bytes", () => {
      const nar = narrativeOf([[0, `${OWASP_XSS_POLYGLOTS.join(" ")}\x00nul`]], "fallback");
      expect(nar.div).not.toContain("\x00");
      expect(nar.div).not.toContain("<script>");
      expect(nar.div).not.toContain("<img ");
      expect(nar.div).not.toContain("<svg");
      expect(nar.div).toContain("&lt;script&gt;");

      const ex = snippet(`<div><script>window.__xss=1</script> needle text</div>`, "Title", "needle");
      expect(ex).toBeDefined();
      expect(ex!).not.toContain("<script>");
    });

    test("GET /fhir/Binary/<id> serves spoofed HTML/SVG strictly as sandboxed attachment", async () => {
      const res = await api(`/fhir/Binary/${xssBinaryId}`, {
        headers: { accept: "text/html,application/xhtml+xml,*/*" },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toBe("attachment");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toContain("sandbox");
    });

    test("Real Playwright Chromium verifies window.__xss === undefined across wiki, issues, comments, profiles, forms, search, calendar, and SSR /reference", async () => {
      const context = await browser.newContext();
      const page = await context.newPage();
      const dialogs: string[] = [];
      page.on("dialog", async (d: any) => {
        dialogs.push(d.message());
        await d.dismiss();
      });

      // Set demo acting-as session in localStorage before navigating
      await page.addInitScript(() => {
        (window as any).__xss = undefined;
        localStorage.setItem("stoke.user", "alice");
      });

      const routes = [
        { name: "wiki page with OWASP polyglots & <textarea>@mention", path: `/pages/${xssPageId}`, expectMarkdown: true },
        { name: "issue + comments with OWASP polyglots", path: `/browse/SEC-1`, expectMarkdown: true },
        { name: "profile with malicious display name", path: `/people/xssuser`, expectMarkdown: false },
        { name: "form with XSS title & question", path: `/forms/${xssFormId}`, expectMarkdown: false },
        {
          name: "search highlights with XSS query",
          path: `/find?q=${encodeURIComponent(`searchneedle_xss "><img src=x onerror=window.__xss=99>`)}`,
          expectMarkdown: false,
        },
        { name: "calendar with XSS title & notes", path: `/calendar?call=${xssCallId}`, expectMarkdown: false },
        {
          name: "SSR /reference with XSS query",
          path: `/reference?q=${encodeURIComponent(`"><script>window.__xss=77</script><img src=x onerror=window.__xss=78>`)}`,
          expectMarkdown: false,
        },
      ];

      try {
        for (const route of routes) {
          // Use domcontentloaded because Stoke keeps an SSE /fhir/$stream open, so networkidle never fires.
          await page.goto(srv.origin + route.path, { waitUntil: "domcontentloaded", timeout: 25_000 });
          if (route.expectMarkdown) {
            await page.waitForSelector(".markdown", { timeout: 15_000 });
          } else if (route.path.startsWith("/reference")) {
            await page.waitForSelector("h1", { timeout: 15_000 });
          } else {
            await page.waitForSelector("h1, main, article", { timeout: 15_000 }).catch(() => {});
          }
          await page.waitForTimeout(400);

          const audit = await page.evaluate(() => {
            const xss = (window as any).__xss;
            const mdNodes = Array.from(document.querySelectorAll(".markdown"));
            const forbiddenTags: string[] = [];
            const unsafeLinks: string[] = [];
            const inlineHandlers: string[] = [];
            const badInputs: string[] = [];

            for (const md of mdNodes) {
              for (const el of md.querySelectorAll(
                "script,iframe,object,embed,style,form,textarea,select,option,template,noscript,svg,math,dialog,button",
              )) {
                forbiddenTags.push(el.tagName);
              }
              for (const inp of md.querySelectorAll("input")) {
                if (inp.getAttribute("type") !== "checkbox" || !inp.hasAttribute("disabled")) {
                  badInputs.push(inp.outerHTML);
                }
              }
              for (const el of md.querySelectorAll("*")) {
                for (const attr of Array.from(el.attributes)) {
                  if (attr.name.toLowerCase().startsWith("on")) {
                    inlineHandlers.push(`${el.tagName}.${attr.name}`);
                  }
                }
              }
            }

            // Across the ENTIRE document, verify zero dangerous anchor href schemes
            for (const a of document.querySelectorAll("a[href]")) {
              const raw = (a.getAttribute("href") ?? "").trim().toLowerCase();
              if (/^(?:javascript|vbscript|data):/.test(raw)) {
                unsafeLinks.push(raw.slice(0, 60));
              }
            }

            return {
              xss,
              mdCount: mdNodes.length,
              forbiddenTags,
              unsafeLinks,
              inlineHandlers,
              badInputs,
            };
          });

          expect(audit.xss, `XSS fired on ${route.name}`).toBeUndefined();
          expect(audit.forbiddenTags, `Forbidden tags in Markdown on ${route.name}`).toEqual([]);
          expect(audit.unsafeLinks, `Unsafe href schemes on ${route.name}`).toEqual([]);
          expect(audit.inlineHandlers, `Inline event handlers in Markdown on ${route.name}`).toEqual([]);
          expect(audit.badInputs, `Spoofed <input> in Markdown on ${route.name}`).toEqual([]);
          if (route.expectMarkdown) {
            expect(audit.mdCount, `Expected .markdown on ${route.name}`).toBeGreaterThan(0);
          }
        }
        expect(dialogs).toEqual([]);
      } finally {
        await context.close();
      }
    }, 60_000);
  });

  // =========================================================================
  // 3. Parser, DB & HTTP Edge Cases
  // =========================================================================
  describe("3. Parser, DB & HTTP Edge Cases", () => {
    test("NUL bytes (\\x00) never trigger PG 22021 / HTTP 500 across write, auth, calendar, and search endpoints", async () => {
      // Unit check: validateResource rejects NUL in string, uri, code, canonical, xhtml
      for (const bad of [
        { resourceType: "Task", status: "draft", intent: "proposal", description: "a\x00b" },
        { resourceType: "Task", status: "draft", intent: "proposal", instantiatesUri: "https://example.com/\x00" },
        { resourceType: "Task", status: "draft", intent: "proposal", code: { coding: [{ code: "a\x00b" }] } },
        {
          resourceType: "Task",
          status: "draft",
          intent: "proposal",
          text: { status: "generated", div: `<div xmlns="http://www.w3.org/1999/xhtml">a\x00b</div>` },
        },
      ]) {
        expect(() => validateResource(bad)).toThrow();
      }
      expect(sanitizePractitioner({ name: [{ text: "Alice\x00Bob" }] })).toBeUndefined();

      // Live HTTP write endpoints with \u0000
      const csrfHeaders = {
        "content-type": "application/fhir+json",
        origin: srv.origin,
        "sec-fetch-site": "same-origin",
      };

      const practRes = await api("/fhir/Practitioner", {
        method: "POST",
        actor: "alice",
        headers: csrfHeaders,
        body: { resourceType: "Practitioner", name: [{ text: "Evil\x00User" }] },
      });
      expect(practRes.status).toBe(400);

      const tokRes = await api("/auth/agent-tokens", {
        method: "POST",
        actor: "alice",
        headers: { "content-type": "application/json", origin: srv.origin, "sec-fetch-site": "same-origin" },
        body: { label: "bot\x00evil", scope: "account" },
      });
      expect(tokRes.status).toBe(400);

      const commRes = await api("/fhir/Communication", {
        method: "POST",
        actor: "alice",
        headers: csrfHeaders,
        body: {
          resourceType: "Communication",
          status: "completed",
          partOf: [{ reference: `Task/${xssTaskId}` }],
          payload: [{ contentString: "hello\x00world" }],
        },
      });
      expect(commRes.status).toBeGreaterThanOrEqual(400);
      expect(commRes.status).toBeLessThan(500);

      const xhtmlTaskRes = await api(`/fhir/Task/${xssTaskId}`, {
        method: "PUT",
        actor: "alice",
        headers: csrfHeaders,
        body: {
          resourceType: "Task",
          id: xssTaskId,
          status: "requested",
          intent: "order",
          description: "Valid desc",
          instantiatesUri: "https://example.com/\x00bad",
          for: { reference: `Group/${wgId}` },
          extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } }],
        },
      });
      expect(xhtmlTaskRes.status).toBeGreaterThanOrEqual(400);
      expect(xhtmlTaskRes.status).toBeLessThan(500);

      // Publish with NUL in X-Stoke-Change-Summary
      const pubRes = await api(`/fhir/Composition/${xssPageId}/$publish`, {
        method: "POST",
        actor: "alice",
        headers: {
          origin: srv.origin,
          "sec-fetch-site": "same-origin",
          "x-stoke-change-summary": "ok%00evil",
        },
      });
      expect(pubRes.status).toBe(400);

      // Search endpoints with %00 in values/controls
      const nulQueries = [
        "/fhir/Task?description=foo%00bar",
        "/fhir/Task?_text=foo%00bar",
        "/fhir/Task?_id=foo%00bar",
        "/fhir/Task?_sort=modified%00",
        "/fhir/Task?_include=Task:owner%00",
        "/fhir/Task?_elements=id%00",
        "/fhir/Task?_filter=" + encodeURIComponent(`status eq "a\\u0000b"`),
        "/fhir/Task/_history?_since=2025-01-01T00:00:00Z%00",
        "/fhir/Communication?_content=foo%00bar",
      ];
      for (const q of nulQueries) {
        const r = await api(q, { actor: "alice" });
        expect(r.status, `Expected 4xx (not 500) for ${q}`).toBeGreaterThanOrEqual(400);
        expect(r.status, `Got 5xx for ${q}`).toBeLessThan(500);
      }

      // Ensure zero PG 22021 / 22008 errors were logged to server stderr
      const stderrText = srv.stderr.join("");
      expect(stderrText).not.toContain("22021");
      expect(stderrText).not.toContain("invalid byte sequence");
    });

    test("Deeply nested JSON & oversized bodies are rejected with 400/413 in O(N) time", async () => {
      const deep200 = `{"a":`.repeat(200) + `1` + `}`.repeat(200);
      const deep5000 = `{"a":`.repeat(5000) + `1` + `}`.repeat(5000);
      expect(jsonNestingExceeds(deep200, 96)).toBe(true);
      expect(jsonNestingExceeds(deep5000, 96)).toBe(true);
      expect(jsonNestingExceeds(`{"a":{"b":"${"{".repeat(300)}"}}`, 96)).toBe(false);
      expect(() => parseResource(deep200)).toThrow(/nesting/i);

      const csrfHeaders = {
        "content-type": "application/fhir+json",
        origin: srv.origin,
        "sec-fetch-site": "same-origin",
      };

      const t0 = performance.now();
      const r1 = await api("/fhir/Task", { method: "POST", actor: "alice", headers: csrfHeaders, body: deep5000 });
      expect(r1.status).toBe(400);
      expect(performance.now() - t0).toBeLessThan(2000);

      const r2 = await api("/fhir", { method: "POST", actor: "alice", headers: csrfHeaders, body: deep5000 });
      expect(r2.status).toBe(400);

      const r3 = await api(`/fhir/Task/${xssTaskId}`, {
        method: "PATCH",
        actor: "alice",
        headers: { ...csrfHeaders, "content-type": "application/json-patch+json" },
        body: deep5000,
      });
      expect(r3.status).toBe(400);

      const r4 = await api("/api/calendar/manage", {
        method: "POST",
        actor: "alice",
        headers: { "content-type": "application/json", origin: srv.origin, "sec-fetch-site": "same-origin" },
        body: deep5000,
      });
      expect(r4.status).toBe(400);

      // Oversized calendar body (>128KB) -> 413
      const hugeCal = JSON.stringify({ pad: "x".repeat(140_000) });
      const r5 = await api("/api/calendar/manage", {
        method: "POST",
        actor: "alice",
        headers: { "content-type": "application/json", origin: srv.origin, "sec-fetch-site": "same-origin" },
        body: hugeCal,
      });
      expect(r5.status).toBe(413);
    });

    test("Malformed FHIR search parameters (_include, _sort, _count, dates, tokens, _filter, _history) return 4xx (never 500)", async () => {
      const badQueries = [
        // _include / _revinclude
        "/fhir/Task?_include=InvalidType:owner",
        "/fhir/Task?_include=Task:nonexistent",
        "/fhir/Task?_include=Task:owner:Patient:Extra",
        "/fhir/Task?_include=" + Array(70).fill("Task:owner").join("&_include="),
        "/fhir/Task?_revinclude=NoSuch:subject",
        // _sort
        "/fhir/Task?_sort=nonexistent_field",
        "/fhir/Task?_sort=--modified",
        "/fhir/Task?_sort=" + Array(15).fill("modified").join(","),
        "/fhir/Task?_sort=status;DROP%20TABLE%20resource",
        // _count / _offset
        "/fhir/Task?_count=-1",
        "/fhir/Task?_count=NaN",
        "/fhir/Task?_count=Infinity",
        "/fhir/Task?_count=1001",
        "/fhir/Task?_count=99999999999999999999",
        "/fhir/Task?_count=abc",
        "/fhir/Task?_offset=-5",
        "/fhir/Task?_offset=9999999999999",
        // Dates (including impossible calendar dates & PG 22008 triggers!)
        "/fhir/Task?modified=2025-02-30",
        "/fhir/Task?modified=0000-01-01",
        "/fhir/Task?modified=2025-13-45",
        "/fhir/Task?modified=xx2025-01-01",
        "/fhir/Task?modified=not-a-date",
        "/fhir/Task/_history?_since=2025-02-30T00:00:00Z",
        "/fhir/Task/_history?_since=2025-01-01T25:00:00Z",
        "/fhir/Task/_history?_since=2025-01-01T00:00:00Z;DROP",
        // Tokens & escapes & >1000 alternatives
        "/fhir/Task?status=bad\\escape",
        "/fhir/Task?status=a|b|c",
        "/fhir/Task?status=" + Array(1005).fill("a").join(","),
        "/fhir/Location?near=999|0",
        "/fhir/Location?near=NaN|0",
        "/fhir/Location?near=10|10|-5|km",
        // _filter exhaustion
        "/fhir/Task?_filter=" + encodeURIComponent("(".repeat(25) + "status eq draft" + ")".repeat(25)),
        "/fhir/Task?_filter=" + encodeURIComponent("status eq " + `"unterminated`),
        "/fhir/Task?_filter=" + encodeURIComponent("status eq draft" + " and status eq draft".repeat(140)),
        // Malformed percent encoding (must be 400, not 500 URIError)
        "/fhir/Task?description=%E0%A4%A",
        "/fhir/Task/%ZZ",
      ];

      for (const q of badQueries) {
        const res = await api(q, { actor: "alice" });
        expect(res.status, `Expected 4xx for ${q}, got ${res.status}`).toBeGreaterThanOrEqual(400);
        expect(res.status, `Got 5xx for ${q}`).toBeLessThan(500);
      }

      // Extreme valid approximate dates must not crash PG
      for (const okQ of ["/fhir/Task?modified=ap9999-12-31", "/fhir/Task?modified=ap0001-01-01"]) {
        const res = await api(okQ, { actor: "alice" });
        expect(res.status, `Extreme ap date ${okQ} crashed`).toBe(200);
      }
    });

    test("Pathological FHIRPath, JSON-Patch copy bomb, and SDC regex ReDoS are bounded in <50ms", async () => {
      // 1. parseFhirPath deep parens & long input -> PatchError (never RangeError stack overflow)
      let t0 = performance.now();
      expect(() => parseFhirPath("(".repeat(20_000) + "a" + ")".repeat(20_000))).toThrow(PatchError);
      expect(performance.now() - t0).toBeLessThan(50);

      expect(() => parseFhirPath("a.".repeat(5_000) + "b")).toThrow(PatchError);

      // 2. applyJsonPatch exponential copy bomb -> PatchError (413) in <50ms
      const bombOps: any[] = [{ op: "add", path: "/a", value: ["x", "x", "x", "x"] }];
      for (let i = 0; i < 25; i++) bombOps.push({ op: "copy", from: "/a", path: "/a/0" });
      t0 = performance.now();
      expect(() => applyJsonPatch({ resourceType: "Task" }, bombOps)).toThrow(PatchError);
      expect(performance.now() - t0).toBeLessThan(50);

      // 3. prune & deepEqual deep nesting -> PatchError
      let deepA: any = { v: 1 };
      let deepB: any = { v: 1 };
      for (let i = 0; i < 150; i++) {
        deepA = { n: deepA };
        deepB = { n: deepB };
      }
      expect(() => prune(deepA)).toThrow(PatchError);
      expect(() => deepEqual(deepA, deepB)).toThrow(PatchError);

      // 4. applyFhirPathPatch deeply nested part -> PatchError
      let deepPart: any = { name: "x", valueString: "1" };
      for (let i = 0; i < 120; i++) deepPart = { name: "p", part: [deepPart] };
      expect(() =>
        applyFhirPathPatch(
          { resourceType: "Task" },
          {
            resourceType: "Parameters",
            parameter: [
              {
                name: "operation",
                part: [
                  { name: "type", valueCode: "add" },
                  { name: "path", valueString: "Task" },
                  { name: "name", valueString: "extension" },
                  { name: "value", part: [deepPart] },
                ],
              },
            ],
          },
        ),
      ).toThrow(PatchError);

      // 5. SDC FHIRPath ReDoS & complexity bombs -> ExprError in <50ms
      const evilSdcExprs = [
        `'${"a".repeat(35)}!'.matches('(a+)+$')`,
        `'${"a".repeat(35)}!'.replaceMatches('(a+)+$', 'x')`,
        `'${"a".repeat(35)}!'.matchesFull('(a+)+$')`,
        "(".repeat(200) + "1" + ")".repeat(200),
        "1 + ".repeat(2000) + "1",
        "'hello\x00world'",
      ];
      for (const expr of evilSdcExprs) {
        t0 = performance.now();
        expect(() => evalSdc(expr, {}, {})).toThrow(ExprError);
        expect(performance.now() - t0).toBeLessThan(50);
      }

      // 6. SDC varsFor prototype pollution & exponential string-doubling bomb
      expect(() =>
        varsFor(
          {
            extension: [
              {
                url: "http://hl7.org/fhir/StructureDefinition/variable",
                valueExpression: { name: "__proto__", language: "text/fhirpath", expression: "'polluted'" },
              },
            ],
          },
          {},
          {},
        ),
      ).toThrow(ExprError);

      const doublingExts: any[] = [
        {
          url: "http://hl7.org/fhir/StructureDefinition/variable",
          valueExpression: { name: "v0", language: "text/fhirpath", expression: `'${"A".repeat(256)}'` },
        },
      ];
      for (let i = 1; i <= 25; i++) {
        doublingExts.push({
          url: "http://hl7.org/fhir/StructureDefinition/variable",
          valueExpression: { name: `v${i}`, language: "text/fhirpath", expression: `%v${i - 1} + %v${i - 1}` },
        });
      }
      t0 = performance.now();
      expect(() => varsFor({ extension: doublingExts }, {}, {})).toThrow(ExprError);
      expect(performance.now() - t0).toBeLessThan(100);

      // 7. Live HTTP PATCH copy bomb returns 4xx (not 500)
      const patchRes = await api(`/fhir/Task/${xssTaskId}`, {
        method: "PATCH",
        actor: "alice",
        headers: {
          "content-type": "application/json-patch+json",
          origin: srv.origin,
          "sec-fetch-site": "same-origin",
        },
        body: bombOps,
      });
      expect(patchRes.status).toBeGreaterThanOrEqual(400);
      expect(patchRes.status).toBeLessThan(500);
    });

    test("Path traversal & CRLF header injection defenses across file, wiki, analytics, reference, and redirect routes", async () => {
      // 1. localPath open-redirect & CRLF/control-char defense
      for (const bad of [
        "/ok\r\nSet-Cookie: evil=1",
        "/ok\nLocation: https://evil.example",
        "/ok\x00evil",
        "/ok\x1fevil",
        "//evil.example/path",
        "/\\evil.example/path",
        "https://evil.example/",
        "javascript:alert(1)",
      ]) {
        expect(localPath(bad)).toBe("/");
      }
      expect(localPath("/pages/123?tab=1")).toBe("/pages/123?tab=1");

      // 2. Wiki pageRoute traversal defense
      expect(pageRoute("/p/slug/..")).toBe("/p/slug/..");
      expect(pageRoute("/p/slug/.")).toBe("/p/slug/.");
      expect(pageRoute("/p/../../etc/passwd")).toBe("/p/../../etc/passwd");

      // 3. Analytics browserEngine path traversal defense
      for (const badPath of [
        "/analytics/engine-v1/../../etc/passwd",
        "/analytics/engine-v1/..%2f..%2fetc%2fpasswd",
        "/analytics/engine-v1/../../etc/passwd/plot.html",
        "/analytics/engine-v1/sub/engine.js",
      ]) {
        const r = await browserEngine(new Request(`http://127.0.0.1${badPath}`));
        expect(r.status, `Expected 404 for ${badPath}`).toBe(404);
      }

      // 4. Live HTTP path traversal checks (encoded %2f keeps traversal inside route handler)
      for (const badPath of [
        "/analytics/engine-v1/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
        "/analytics/engine-v1/..%2f..%2fetc%2fpasswd/plot.html",
        "/analytics/engine-v1/sub/engine.js",
        "/reference/..%2fpackage.json",
        "/reference/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
        "/fhir/Binary/%2e%2e%2fetc%2fpasswd",
        "/fhir/Binary/..%2f..%2fetc%2fpasswd",
        "/api/calendar/event/..ics",
        "/api/calendar/event/..%2f..%2fetc%2fpasswd.ics",
      ]) {
        const res = await api(badPath);
        const body = await res.text();
        expect(body).not.toContain("root:x:0:0");
        expect(body).not.toContain('"private": true');
        expect(res.status, `Expected 400/404 for ${badPath}`).toBeGreaterThanOrEqual(400);
        expect(res.status, `Expected 4xx for ${badPath}`).toBeLessThan(500);
      }

      // Normalized path outside API falls back strictly to SPA index.html (never disk files)
      const spaFallback = await api("/analytics/engine-v1/../../etc/passwd");
      const fallbackText = await spaFallback.text();
      expect(fallbackText).not.toContain("root:x:0:0");
      expect(fallbackText).toContain("<title>Stoke</title>");

      // 5. Response headers (ETag, Location, Content-Disposition) never contain CR/LF
      const taskRes = await api(`/fhir/Task/${xssTaskId}`, { actor: "alice" });
      expect(taskRes.status).toBe(200);
      for (const [k, v] of taskRes.headers.entries()) {
        expect(/[\r\n]/.test(k) || /[\r\n]/.test(v), `CRLF in header ${k}`).toBe(false);
      }
    });
  });
});
