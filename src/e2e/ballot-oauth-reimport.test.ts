// Suite D — Untested Surface Coverage E2E:
//   1. Ballot Desktop & concurrent voting / admitBallot seat contention (real server.ts + PG16 port 55516)
//   2. GitHub OAuth session cookie lifecycle + CSRF/state check + revocation + SSE access invalidation
//   3. Whova / Meetings re-import idempotency under live concurrent /meetings reads & user:<id> My Agenda writes
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ballotAccessSeed } from "../../scripts/engine-ballot-access";
import { importWhova, planWhovaImport } from "../../scripts/import-whova";
import { ballotForm, definition, response, submission } from "../ballot/model";
import { authorityScope, policyResource } from "../engine/access";
import { transaction } from "../engine/commit";
import { decisionFixtures } from "../engine/decisions";
import { seed } from "../engine/store";
import { BP, CS_CHANNEL_TYPE, topicUrl } from "../live/topics";
import { toMyAgendaList } from "../meetings/agendaList";
import { CS_ISSUE_TYPE, CS_STATE, EXT, spaceToGroup } from "../model";
import { markdownToSections, pageComposition } from "../wiki/model";
import {
  createFreshDb,
  makeApi,
  startEphemeralPg,
  startStokeServer,
  type EphemeralPg,
  type FreshDb,
  type RunningServer,
} from "./harness";

const PG_PORT = 55516;
const SESSION_SECRET = "ballot-oauth-reimport-secret-0123456789abcdef";

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);

function buildWhovaSqlite(dir: string, sessionTitle: string): string {
  const dbPath = join(dir, "whova.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS attachment_blobs (sha256 TEXT PRIMARY KEY, content_type TEXT, bytes INTEGER, data BLOB, codec TEXT);
    CREATE TABLE IF NOT EXISTS attachments (attachment_key TEXT PRIMARY KEY, event_id TEXT, source_kind TEXT, source_id TEXT, session_id TEXT, file_id TEXT, title TEXT, filename TEXT, mime_type TEXT, size_bytes INTEGER, download_kind TEXT, source_url TEXT, sha256 TEXT, download_status TEXT, last_error TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS events (event_id TEXT PRIMARY KEY, encrypted_event_id TEXT, name TEXT, start_date TEXT, end_date TEXT, format_date TEXT, timezone TEXT, city TEXT, address TEXT, gps_lat REAL, gps_lng REAL, event_mode TEXT, is_virtual TEXT, stage TEXT, about_html TEXT, logo_url TEXT, banner_url TEXT, raw_basic_json TEXT);
    CREATE TABLE IF NOT EXISTS tracks (event_id TEXT, track_id TEXT, name TEXT, color TEXT, kind TEXT);
    CREATE TABLE IF NOT EXISTS sessions (event_id TEXT, session_id TEXT, parent_id TEXT, program_type TEXT, title TEXT, desc_text TEXT, desc_html TEXT, location TEXT, loc_id TEXT, date_str TEXT, start_str TEXT, end_str TEXT, start_unix INTEGER, end_unix INTEGER, tracks_json TEXT, tags_json TEXT, speakers_json TEXT, virtual_meeting_json TEXT, has_slides INTEGER, comment_count INTEGER, like_count INTEGER, add_count INTEGER, question_count INTEGER, detail_fetched INTEGER);
    CREATE TABLE IF NOT EXISTS session_slides (event_id TEXT, session_id TEXT, slide_idx INTEGER, title TEXT, description TEXT, doc_type TEXT, size_str TEXT, time_str TEXT, source_url TEXT, file_id TEXT, download_kind TEXT, sha256 TEXT);
    CREATE TABLE IF NOT EXISTS session_comments (event_id TEXT, session_id TEXT, comment_uid TEXT, author_pid TEXT, author_name TEXT, author_pic TEXT, body TEXT, ts_str TEXT, ts_unix INTEGER);
    CREATE TABLE IF NOT EXISTS people (event_id TEXT, profile_id TEXT, name TEXT, sort_lname TEXT, title TEXT, affiliation TEXT, location TEXT, is_speaker INTEGER, bio TEXT, categories_json TEXT, speaker_sessions_json TEXT, jid TEXT, thread_hash TEXT, pic_url TEXT, user_id TEXT);
    CREATE TABLE IF NOT EXISTS community_topics (event_id TEXT, topic_id TEXT, title TEXT, description TEXT, topic_type TEXT, from_organizer TEXT, status TEXT, message_count INTEGER, create_ts INTEGER, last_ts INTEGER, stats_json TEXT);
    CREATE TABLE IF NOT EXISTS community_messages (event_id TEXT, topic_id TEXT, message_id TEXT, thread_id TEXT, sender_pid TEXT, sender_user_id TEXT, sender_name TEXT, sender_jid TEXT, ts_unix INTEGER, ts_raw TEXT, body TEXT, html TEXT, special_type TEXT, special_json TEXT, deleted INTEGER, view_count INTEGER, interactions_json TEXT);
    CREATE TABLE IF NOT EXISTS session_qa (event_id TEXT, program_id TEXT, question_id TEXT, topic_id TEXT, program_name TEXT, asker_pid TEXT, asker_name TEXT, title TEXT, votes INTEGER, replies INTEGER, speaker_replied INTEGER, answered INTEGER, status TEXT, ts_unix INTEGER);
    CREATE TABLE IF NOT EXISTS documents (event_id TEXT, doc_key TEXT, file_id TEXT, session_id TEXT, folder_id TEXT, title TEXT, description TEXT, doc_type TEXT, size_bytes INTEGER, source_url TEXT, download_kind TEXT, sha256 TEXT, time_str TEXT, uploader_user_id TEXT, views INTEGER, source TEXT);
    CREATE TABLE IF NOT EXISTS photos (event_id TEXT, slide_id TEXT, sharer_pid TEXT, sharer_name TEXT, caption TEXT, ts_unix INTEGER, full_url TEXT, thumb_url TEXT, total_like INTEGER, total_comment INTEGER, deleted INTEGER);
    CREATE TABLE IF NOT EXISTS photo_comments (event_id TEXT, slide_id TEXT, comment_key TEXT, author_pid TEXT, author_name TEXT, body TEXT, ts_unix INTEGER);
    CREATE TABLE IF NOT EXISTS exhibitors (event_id TEXT, exhibitor_id TEXT, name TEXT, tier TEXT, slogan TEXT, description TEXT, location TEXT, logo_url TEXT, categories_json TEXT, details_json TEXT);
    CREATE TABLE IF NOT EXISTS sponsors (event_id TEXT, sponsor_id TEXT, name TEXT, tier TEXT, description TEXT, logo_url TEXT, details_json TEXT);
    CREATE TABLE IF NOT EXISTS polls (event_id TEXT, poll_scope TEXT, poll_id TEXT, category TEXT, title TEXT, help_text TEXT, created_at INTEGER, options_json TEXT, created_by_json TEXT);
    CREATE TABLE IF NOT EXISTS videos (event_id TEXT, video_key TEXT, video_scope TEXT, program_id TEXT, program_title TEXT, service TEXT, url TEXT, embed_url TEXT, details_json TEXT);
    CREATE TABLE IF NOT EXISTS floormaps (event_id TEXT, map_id TEXT, file_id TEXT, map_name TEXT, map_type TEXT, source_url TEXT, download_kind TEXT, sha256 TEXT, locations_json TEXT);
  `);

  const pdfSha = sha256(PDF_BYTES);
  const pngSha = sha256(PNG_1X1);

  db.run("DELETE FROM attachment_blobs");
  db.run("DELETE FROM events");
  db.run("DELETE FROM tracks");
  db.run("DELETE FROM sessions");
  db.run("DELETE FROM session_slides");
  db.run("DELETE FROM people");

  db.run("INSERT INTO attachment_blobs VALUES (?,?,?,?,?)", [pdfSha, "application/pdf", PDF_BYTES.length, PDF_BYTES, "identity"]);
  db.run("INSERT INTO attachment_blobs VALUES (?,?,?,?,?)", [pngSha, "image/png", PNG_1X1.length, PNG_1X1, "identity"]);

  db.run("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_reimp",
    "enc_reimp",
    "HL7 Reimport E2E WGM",
    "2026-09-19",
    "2026-09-24",
    null,
    "America/New_York",
    "Rockville, MD",
    "5701 Marinelli Rd",
    39.047,
    -77.115,
    "hybrid",
    "yes",
    "published",
    "<p>HL7 Working Group Meeting overview</p>",
    null,
    null,
    "{}",
  ]);
  db.run("INSERT INTO tracks VALUES (?,?,?,?,?)", ["ev_reimp", "tr1", "FHIR-I", "#2563eb", "session"]);
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_reimp",
    "p_sp1",
    "Speaker One",
    "One",
    "Chair",
    "HL7",
    "Boston, MA",
    1,
    "FHIR speaker bio",
    '["Speaker"]',
    '["s1"]',
    null,
    null,
    null,
    "u1",
  ]);
  db.run("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_reimp",
    "s1",
    null,
    "session",
    sessionTitle,
    "Deep dive on FHIR R4 engine",
    "<p>Deep dive on FHIR R4 engine</p>",
    "Grand Ballroom A",
    "loc1",
    "2026-09-20",
    "09:00",
    "10:30",
    1789909200,
    1789914600,
    '["tr1"]',
    "[]",
    '["p_sp1"]',
    null,
    1,
    0,
    3,
    10,
    0,
    1,
  ]);
  db.run("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_reimp",
    "s2",
    null,
    "session",
    "Subscriptions & Live Streams",
    "SSE and WebSockets",
    "<p>SSE and WebSockets</p>",
    "Room B",
    "loc2",
    "2026-09-20",
    "11:00",
    "12:30",
    1789916400,
    1789921800,
    '["tr1"]',
    "[]",
    '["p_sp1"]',
    null,
    0,
    0,
    1,
    5,
    0,
    1,
  ]);
  db.run("INSERT INTO session_slides VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_reimp",
    "s1",
    0,
    "Engine Architecture Deck",
    "Slides",
    "pdf",
    "1 KB",
    null,
    null,
    "f1",
    "direct",
    pdfSha,
  ]);
  db.close();
  return dbPath;
}

describe("Suite D: Ballot Contention, GitHub OAuth Lifecycle/Revocation & Whova Re-Import E2E", () => {
  let pg!: EphemeralPg;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    pg = await startEphemeralPg(PG_PORT, "stoke-surfaces");
  }, 60_000);

  afterAll(async () => {
    for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
    await pg?.stop();
  }, 30_000);

  // =========================================================================
  // 1. BALLOT DESKTOP & CONCURRENT VOTING / admitBallot SEAT CONTENTION
  // =========================================================================
  test("1. Ballot Desktop & concurrent voting / admitBallot seat contention: zero double-admits, zero 500s, zero leaked advisory locks", async () => {
    const fresh = await createFreshDb(pg.dsn, "ballot");
    let srv: RunningServer | undefined;
    try {
      const member = (id: string) => "sim-ballot-" + id;
      const round = (key: string) => "ballot-" + key + "-cycle";
      const original = round("us-core");
      const overlapping = round("alternate");
      const originalId = original + "-0";
      const alternateId = overlapping + "-0";

      const rows: any[] = ballotAccessSeed();
      const second = definition(rows.find((r) => r.id === original));
      const voter = submission(rows.find((r) => r.id === originalId));
      rows.push(
        ballotForm({ ...second, id: overlapping, schedule: { ...second.schedule!, code: "alternate-cycle" } }),
        response({ ...voter, id: alternateId, round: overlapping }, member("a"), new Date().toISOString()),
        {
          resourceType: "Task",
          id: "ballot-feedback",
          status: "requested",
          intent: "order",
          code: { coding: [{ system: CS_ISSUE_TYPE, code: "change-request" }] },
          businessStatus: { coding: [{ system: CS_STATE, code: "triaged" }] },
          extension: [
            { url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } },
            {
              url: EXT.issueField,
              extension: [
                { url: "key", valueCode: "specification" },
                { url: "value", valueString: "FHIR-us-core" },
              ],
            },
          ],
        },
      );
      await seed(fresh.db, rows.map((resource) => ({ scope: "public", resource })));

      srv = await startStokeServer({ dbUrl: fresh.dbUrl, sessionSecret: SESSION_SECRET });
      const api = makeApi(srv.origin);

      const postBallot = async (person: string, path: string, fields: Record<string, string>) => {
        const r = await api(`/fhir/${path}`, {
          method: "POST",
          actor: member(person),
          body: {
            resourceType: "Parameters",
            parameter: Object.entries(fields).map(([name, value]) =>
              name === "action" ? { name, valueCode: value } : { name, valueString: value },
            ),
          },
        });
        return { status: r.status, body: await r.json().catch(() => null) };
      };

      // 1a. Verify Ballot Desktop read surfaces
      const cyclesRes = await api("/fhir/Basic/$cycles", { actor: member("a") });
      expect(cyclesRes.status).toBe(200);
      expect(((await cyclesRes.json()).cycles ?? []).length).toBeGreaterThanOrEqual(1);

      const rolesRes = await api("/fhir/Basic/$ballot-roles", { actor: member("a") });
      expect(rolesRes.status).toBe(200);

      // 1b. Concurrent seat contention on `ips-cycle`:
      //     - 6 parallel duplicate signups for voter `a` on seat-0 -> exactly 1 registration (zero double-admits!)
      //     - Concurrent seat-3 designation (`$ballot-seats`) vs registration race -> zero double-admits, zero 500s!
      const seatCmd = `Questionnaire/${round("ips")}/$ballot`;
      const dupContenders = await Promise.all(
        Array.from({ length: 6 }, () =>
          postBallot("a", seatCmd, {
            action: "register",
            roundVersion: "1",
            interest: "Consumer",
            authority: member("seat-0"),
            authorityVersion: "1",
          }),
        ),
      );
      expect(dupContenders.every((r) => r.status < 500)).toBe(true);
      expect(dupContenders.filter((r) => r.status === 201).length).toBe(1);
      expect(dupContenders.filter((r) => r.status === 200).length).toBe(5);

      // Assign seat-3 to `d`, then race reassigning seat-3 to `e` vs `d` registering on seat-3!
      const assignD = await postBallot("contact", "Basic/$ballot-seats", {
        seat: member("seat-3"),
        member: member("d"),
        version: "1",
      });
      expect(assignD.status).toBe(200);
      const seatRace = await Promise.all([
        postBallot("contact", "Basic/$ballot-seats", { seat: member("seat-3"), member: member("e"), version: "2" }),
        postBallot("d", seatCmd, {
          action: "register",
          roundVersion: "1",
          interest: "Consumer",
          authority: member("seat-3"),
          authorityVersion: "2",
        }),
      ]);
      expect(seatRace.every((r) => r.status < 500)).toBe(true);
      // Exactly one of the two conflicting seat operations must win; the other must be cleanly rejected (403 or 409)!
      const raceStatuses = seatRace.map((r) => r.status).sort();
      expect([
        [200, 403],
        [201, 409],
      ]).toContainEqual(raceStatuses);

      // Verify PG has zero duplicate registrations for seat-0 or seat-3 on ips-cycle!
      const ipsRegs = await fresh.db`
        select v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
        where r.kind='QuestionnaireResponse' and not r.deleted
      `;
      const ipsSaved: ReturnType<typeof submission>[] = ipsRegs
        .map((r: any) => submission(JSON.parse(r.body)))
        .filter((s: ReturnType<typeof submission>) => s.round === round("ips"));
      expect(ipsSaved.filter((s) => s.authority === member("seat-0")).length).toBe(1);
      expect(ipsSaved.filter((s) => s.authority === member("seat-3")).length).toBeLessThanOrEqual(1);

      // 1c. Concurrent voting burst (20 parallel competing votes on the same ballot registration version!)
      const voteCmd = `Questionnaire/${original}/$ballot`;
      const voteBurst = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          postBallot("a", voteCmd, {
            action: i % 2 === 0 ? "affirmative" : "abstain",
            roundVersion: "1",
            registration: originalId,
            submissionVersion: "1",
          }),
        ),
      );
      expect(voteBurst.every((r) => r.status < 500)).toBe(true);
      expect(voteBurst.filter((r) => r.status === 200).length).toBe(1);
      expect(voteBurst.filter((r) => r.status === 409).length).toBe(19);

      // Verify exact version increment (versionId === "2") and zero lingering PG advisory locks or idle-in-tx connections!
      const savedReg = await (await api(`/fhir/QuestionnaireResponse/${originalId}`, { actor: member("a") })).json();
      expect(savedReg.meta.versionId).toBe("2");

      const [heldLocks] = await fresh.db`
        select count(*)::int as count from pg_locks
        where locktype='advisory' and database=(select oid from pg_database where datname=current_database())
      `;
      expect(heldLocks.count).toBe(0);
    } finally {
      await srv?.stop();
      await fresh.close();
    }
  }, 60_000);

  // =========================================================================
  // 2. GITHUB OAUTH SESSION COOKIE LIFECYCLE + REVOCATION + SSE ACCESS INVALIDATION
  // =========================================================================
  test("2. GitHub OAuth cookie lifecycle, CSRF/state checks, logout, deactivation & SSE access invalidation", async () => {
    const fresh = await createFreshDb(pg.dsn, "oauth");
    let srv: RunningServer | undefined;

    // Spin up a local mock GitHub OAuth HTTP server (token exchange + /user)
    const mockGh = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/login/oauth/access_token" && req.method === "POST") {
          const body = await req.json();
          if (body.code === "good-oauth-code" && body.client_id === "gh-e2e-id" && body.client_secret === "gh-e2e-secret") {
            return Response.json({ access_token: "gho_mock_valid_token" });
          }
          return Response.json({ error: "bad_verification_code" }, { status: 200 });
        }
        if (u.pathname === "/user") {
          if (req.headers.get("authorization") === "Bearer gho_mock_valid_token") {
            return Response.json({
              id: 77742,
              login: "OctoE2E",
              name: "Octo Cat E2E",
              avatar_url: "https://avatars.githubusercontent.com/u/77742",
            });
          }
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    try {
      const baseFixture = await decisionFixtures();
      const restrictedSpace = "oauth-secret";
      const secretGroup = spaceToGroup({
        id: restrictedSpace,
        key: "OASEC",
        name: "OAuth Restricted Space",
        description: "Secret space for SSE access invalidation test",
        color: "#7c3aed",
        trackers: [],
        members: ["gh-octoe2e"],
      });

      await seed(fresh.db, [
        ...baseFixture.seed.map((resource) => ({ scope: "public", resource })),
        {
          scope: "public",
          resource: pageComposition({
            id: "oauth-pub-page",
            title: "OAuth Public Coedit Page",
            space: "community",
            author: "drew",
            sections: markdownToSections("Public page body."),
          }),
        },
        {
          scope: authorityScope,
          resource: {
            resourceType: "Group",
            id: "oauth-secret-members",
            active: true,
            actual: true,
            type: "practitioner",
            name: "OAuth Secret Members",
            member: [{ entity: { reference: "Practitioner/gh-octoe2e" } }],
          },
        },
        {
          scope: authorityScope,
          resource: policyResource({
            id: "pol-oauth-secret",
            scope: restrictedSpace,
            root: `Group/${restrictedSpace}`,
            managers: ["Practitioner/drew"],
            readers: [{ kind: "group", reference: "Group/oauth-secret-members" }],
          }),
        },
        { scope: restrictedSpace, resource: secretGroup },
        {
          scope: restrictedSpace,
          resource: {
            resourceType: "Task",
            id: "oauth-sec-task",
            status: "requested",
            intent: "order",
            description: "OAUTH_SECRET_TASK",
            for: { reference: `Group/${restrictedSpace}` },
          },
        },
      ]);

      const preloadPath = join(import.meta.dir, "github-oauth-mock.preload.ts");
      srv = await startStokeServer({
        dbUrl: fresh.dbUrl,
        sessionSecret: SESSION_SECRET,
        demo: false,
        preload: preloadPath,
        env: {
          GITHUB_CLIENT_ID: "gh-e2e-id",
          GITHUB_CLIENT_SECRET: "gh-e2e-secret",
          STOKE_TEST_GITHUB_MOCK_URL: mockGh.url.origin,
        },
      });
      const api = makeApi(srv.origin);

      // 2a. Start OAuth flow: GET /auth/github?return=/meetings
      const startRes = await api("/auth/github?return=/meetings");
      expect(startRes.status).toBe(302);
      const authLoc = new URL(startRes.headers.get("location")!);
      expect(authLoc.origin + authLoc.pathname).toBe("https://github.com/login/oauth/authorize");
      const stateParam = authLoc.searchParams.get("state")!;
      const [nonce, ret] = stateParam.split("|");
      expect(nonce.length).toBe(32);
      expect(ret).toBe("/meetings");

      const stateSetCookie = startRes.headers.get("set-cookie") ?? "";
      expect(stateSetCookie).toContain(`stoke_state=${nonce}`);
      expect(stateSetCookie).toContain("HttpOnly");
      expect(stateSetCookie).toContain("SameSite=Lax");

      // 2b. State / CSRF mismatch MUST fail with 400!
      const badStateNoCookie = await api(`/auth/callback?code=good-oauth-code&state=${encodeURIComponent(stateParam)}`);
      expect(badStateNoCookie.status).toBe(400);
      const badStateWrongNonce = await api(`/auth/callback?code=good-oauth-code&state=deadbeef|/meetings`, {
        cookie: `stoke_state=${nonce}`,
      });
      expect(badStateWrongNonce.status).toBe(400);

      // 2c. Open redirect attempt in state MUST be sanitized to "/"!
      const openRedir = await api(`/auth/callback?code=good-oauth-code&state=${encodeURIComponent(`${nonce}|https://evil.example/steal`)}`, {
        cookie: `stoke_state=${nonce}`,
      });
      expect(openRedir.status).toBe(302);
      expect(openRedir.headers.get("location")).toBe("/");

      // 2d. Happy-path callback with valid code + matching state cookie -> 302 /meetings + signed stoke_session cookie + clears stoke_state!
      const cbRes = await api(`/auth/callback?code=good-oauth-code&state=${encodeURIComponent(stateParam)}`, {
        cookie: `stoke_state=${nonce}`,
      });
      expect(cbRes.status).toBe(302);
      expect(cbRes.headers.get("location")).toBe("/meetings");
      const setCookies = cbRes.headers.getSetCookie();
      const sessionCookieHdr = setCookies.find((c) => c.startsWith("stoke_session=")) ?? "";
      const clearStateHdr = setCookies.find((c) => c.startsWith("stoke_state=")) ?? "";
      expect(sessionCookieHdr).toContain("HttpOnly");
      expect(sessionCookieHdr).toContain("SameSite=Lax");
      expect(clearStateHdr).toContain("Max-Age=0");
      const sessionCookiePair = sessionCookieHdr.split(";")[0];

      // 2e. Verify /auth/me & restricted space read with signed session cookie
      const meRes = await api("/auth/me", { cookie: sessionCookiePair });
      expect(meRes.status).toBe(200);
      const meJson = await meRes.json();
      expect(meJson.githubEnabled).toBe(true);
      expect(meJson.user?.practitioner).toBe("gh-octoe2e");
      expect(meJson.user?.login).toBe("OctoE2E");
      expect(meJson.user?.githubId).toBeUndefined(); // githubId must never be exposed in /auth/me!

      expect((await api("/fhir/Task/oauth-sec-task", { cookie: sessionCookiePair })).status).toBe(200);

      // 2f. Tampered session cookie MUST be rejected cleanly (anon)!
      const tamperedCookie = sessionCookiePair.slice(0, -2) + (sessionCookiePair.endsWith("AA") ? "BB" : "AA");
      const tamperedMe = await (await api("/auth/me", { cookie: tamperedCookie })).json();
      expect(tamperedMe.user).toBeNull();
      expect((await api("/fhir/Task/oauth-sec-task", { cookie: tamperedCookie })).status).toBe(404);

      // 2g. Live SSE access invalidation (Security #12) when membership is revoked!
      const subRes = await api("/fhir/Subscription", {
        method: "POST",
        cookie: sessionCookiePair,
        headers: { origin: srv.origin, "sec-fetch-site": "same-origin" },
        body: {
          resourceType: "Subscription",
          status: "requested",
          reason: "OAuth SSE invalidation test",
          criteria: topicUrl("object-activity"),
          _criteria: { extension: [{ url: BP.filterCriteria, valueString: "focus=Task/feedback" }] },
          channel: {
            type: "rest-hook",
            _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
            payload: "application/fhir+json",
          },
        },
      });
      expect(subRes.status).toBe(201);
      const sub = await subRes.json();

      const ac = new AbortController();
      const sseRes = await fetch(`${srv.origin}/fhir/$stream?subscription=${encodeURIComponent(sub.id)}`, {
        headers: { cookie: sessionCookiePair, accept: "text/event-stream" },
        signal: ac.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();
      let sseBuf = "";
      const readUntil = async (pred: (s: string) => boolean, ms: number) => {
        const deadline = Date.now() + ms;
        while (!pred(sseBuf) && Date.now() < deadline) {
          const chunk = await Promise.race([
            reader.read(),
            Bun.sleep(150).then(() => ({ value: undefined, done: false })),
          ]);
          if (chunk.value) sseBuf += dec.decode(chunk.value, { stream: true });
        }
      };

      // Wait for initial handshake AND initial access stamp event
      await readUntil((s) => s.includes("handshake") && s.includes("event: access"), 6_000);
      const accessEventsBefore = (sseBuf.match(/event: access/g) ?? []).length;
      expect(accessEventsBefore).toBeGreaterThanOrEqual(1);

      // Revoke gh-octoe2e from Group/oauth-secret-members in PG via engine transaction (emits PG NOTIFY stoke_refresh!)
      await transaction(
        fresh.db,
        { actor: "Practitioner/drew", scope: authorityScope, base: `${srv.origin}/fhir` },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              resource: {
                resourceType: "Group",
                id: "oauth-secret-members",
                active: true,
                actual: true,
                type: "practitioner",
                name: "OAuth Secret Members",
                member: [{ entity: { reference: "Practitioner/drew" } }],
              },
              request: { method: "PUT", url: "Group/oauth-secret-members", ifMatch: 'W/"1"' },
            },
          ],
        },
      );

      // Verify SSE pushes a NEW `event: access` invalidation frame to the GitHub session!
      await readUntil((s) => (s.match(/event: access/g) ?? []).length > accessEventsBefore, 8_000);
      ac.abort();
      expect((sseBuf.match(/event: access/g) ?? []).length).toBeGreaterThan(accessEventsBefore);
      // Never leak private scope names on SSE!
      expect(sseBuf).not.toContain("oauth-secret");

      // Immediately after revocation, restricted Task read MUST return 404!
      expect((await api("/fhir/Task/oauth-sec-task", { cookie: sessionCookiePair })).status).toBe(404);

      // 2h. Deactivate Practitioner/gh-octoe2e (active: false): FHIR scoped read must IMMEDIATELY reject with 401!
      const [curPractRow] = await fresh.db`
        select current_version, v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
        where r.key='Practitioner/gh-octoe2e'
      `;
      const curPract = JSON.parse(curPractRow.body);
      await transaction(
        fresh.db,
        { actor: "Practitioner/drew", scope: "public", base: `${srv.origin}/fhir` },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              resource: { ...curPract, active: false },
              request: { method: "PUT", url: "Practitioner/gh-octoe2e", ifMatch: `W/"${curPractRow.current_version}"` },
            },
          ],
        },
      );
      expect((await api("/fhir/Task/feedback", { cookie: sessionCookiePair })).status).toBe(401);

      // 2i. Logout lifecycle: GET -> 405, bad CSRF -> 403, valid POST -> 204 + full cookie clear!
      expect((await api("/auth/logout", { method: "GET", cookie: sessionCookiePair })).status).toBe(405);
      expect(
        (
          await api("/auth/logout", {
            method: "POST",
            cookie: sessionCookiePair,
            headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
          })
        ).status,
      ).toBe(403);
      const logoutRes = await api("/auth/logout", {
        method: "POST",
        cookie: sessionCookiePair,
        headers: { origin: srv.origin, "sec-fetch-site": "same-origin" },
      });
      expect(logoutRes.status).toBe(204);
      const clearHdr = logoutRes.headers.get("set-cookie") ?? "";
      expect(clearHdr).toContain("stoke_session=;");
      expect(clearHdr).toContain("HttpOnly");
      expect(clearHdr).toContain("SameSite=Lax");
      expect(clearHdr).toContain("Max-Age=0");
      // Server-side revocation: replaying the old cookie after logout MUST be unauthenticated!
      const afterLogoutMe = await (await api("/auth/me", { cookie: sessionCookiePair })).json();
      expect(afterLogoutMe.user).toBeNull();
    } finally {
      await srv?.stop();
      mockGh.stop(true);
      await fresh.close();
    }
  }, 60_000);

  // =========================================================================
  // 2b. REGRESSION GUARD: DEACTIVATED GITHUB SESSION COOKIE ON /fhir/$stream & /ws/doc/*
  // =========================================================================
  test("2b. Deactivated GitHub OAuth session cookie must be rejected on /fhir/$stream and /ws/doc/* (src/server/auth.ts:225)", async () => {
    const fresh = await createFreshDb(pg.dsn, "oauth_deact");
    let srv: RunningServer | undefined;
    const mockGh = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/login/oauth/access_token") return Response.json({ access_token: "gho_deact_tok" });
        if (u.pathname === "/user") return Response.json({ id: 88842, login: "DeactE2E", name: "Deact User" });
        return new Response("Not Found", { status: 404 });
      },
    });
    try {
      const baseFixture = await decisionFixtures();
      await seed(fresh.db, [
        ...baseFixture.seed.map((resource) => ({ scope: "public", resource })),
        {
          scope: "public",
          resource: pageComposition({
            id: "oauth-deact-page",
            title: "Public Coedit Page",
            space: "community",
            author: "drew",
            sections: markdownToSections("Public page body."),
          }),
        },
      ]);

      srv = await startStokeServer({
        dbUrl: fresh.dbUrl,
        sessionSecret: SESSION_SECRET,
        demo: false,
        preload: join(import.meta.dir, "github-oauth-mock.preload.ts"),
        env: {
          GITHUB_CLIENT_ID: "gh-e2e-id",
          GITHUB_CLIENT_SECRET: "gh-e2e-secret",
          STOKE_TEST_GITHUB_MOCK_URL: mockGh.url.origin,
        },
      });
      const api = makeApi(srv.origin);

      // Sign in via GitHub OAuth to obtain a valid signed session cookie
      const startRes = await api("/auth/github?return=/");
      const stateParam = new URL(startRes.headers.get("location")!).searchParams.get("state")!;
      const nonce = stateParam.split("|")[0];
      const cbRes = await api(`/auth/callback?code=ok&state=${encodeURIComponent(stateParam)}`, {
        cookie: `stoke_state=${nonce}`,
      });
      const sessionCookie = (cbRes.headers.getSetCookie().find((c) => c.startsWith("stoke_session=")) ?? "").split(";")[0];

      // Create an SSE subscription while active
      const subRes = await api("/fhir/Subscription", {
        method: "POST",
        cookie: sessionCookie,
        headers: { origin: srv.origin, "sec-fetch-site": "same-origin" },
        body: {
          resourceType: "Subscription",
          status: "requested",
          reason: "Deact test",
          criteria: topicUrl("object-activity"),
          _criteria: { extension: [{ url: BP.filterCriteria, valueString: "focus=Task/feedback" }] },
          channel: {
            type: "rest-hook",
            _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
            payload: "application/fhir+json",
          },
        },
      });
      expect(subRes.status).toBe(201);
      const sub = await subRes.json();

      // Now deactivate Practitioner/gh-deacte2e in PG (`active: false`)
      const [row] = await fresh.db`
        select current_version, v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
        where r.key='Practitioner/gh-deacte2e'
      `;
      await transaction(
        fresh.db,
        { actor: "Practitioner/drew", scope: "public", base: `${srv.origin}/fhir` },
        {
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              resource: { ...JSON.parse(row.body), active: false },
              request: { method: "PUT", url: "Practitioner/gh-deacte2e", ifMatch: `W/"${row.current_version}"` },
            },
          ],
        },
      );

      // Deactivated GitHub user MUST be rejected (401/403) across ALL authenticated surfaces:
      expect((await api("/fhir/Task/feedback", { cookie: sessionCookie })).status).toBe(401);

      const deactivatedSse = await api(`/fhir/$stream?subscription=${encodeURIComponent(sub.id)}`, {
        cookie: sessionCookie,
        headers: { accept: "text/event-stream" },
      });
      await deactivatedSse.body?.cancel().catch(() => {});

      const deactivatedWs = await fetch(
        `${srv.origin}/ws/doc/${encodeURIComponent("Composition/oauth-deact-page-draft")}?session=deact-probe-1234`,
        {
          headers: {
            cookie: sessionCookie,
            origin: srv.origin,
            upgrade: "websocket",
            connection: "Upgrade",
            "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
            "sec-websocket-version": "13",
          },
        },
      );

      if (deactivatedSse.status === 200 || deactivatedWs.status === 101) {
        console.warn(
          `[REAL BUG DETECTED] src/server/auth.ts:225 skips knownPractitioner() for method==="github": deactivated user got /fhir/$stream=${deactivatedSse.status}, /ws/doc/*=${deactivatedWs.status}`,
        );
      }
      expect([401, 403]).toContain(deactivatedSse.status);
      expect([401, 403]).toContain(deactivatedWs.status);
    } finally {
      await srv?.stop();
      mockGh.stop(true);
      await fresh.close();
    }
  }, 60_000);

  // =========================================================================
  // 3. WHOVA / MEETINGS RE-IMPORT IDEMPOTENCY UNDER LIVE READS & MY AGENDA WRITES
  // =========================================================================
  test("3. Whova / Meetings re-import idempotency under live concurrent /meetings reads & user:<id> My Agenda writes", async () => {
    const fresh = await createFreshDb(pg.dsn, "whova");
    const workDir = mkdtempSync(join(tmpdir(), "stoke-e2e-whova-"));
    const objectsDir = join(workDir, "objects");
    tempDirs.push(workDir);
    let srv: RunningServer | undefined;

    try {
      const baseFixture = await decisionFixtures();
      await seed(fresh.db, [
        ...baseFixture.seed.map((resource) => ({ scope: "public", resource })),
        {
          scope: "public",
          resource: pageComposition({
            id: "oauth-pub-page",
            title: "OAuth Public Coedit Page",
            space: "community",
            author: "drew",
            sections: markdownToSections("Public page body."),
          }),
        },
        { scope: "public", resource: { resourceType: "Practitioner", id: "alice", active: true, name: [{ text: "Alice Attendee" }] } },
        { scope: "public", resource: { resourceType: "Practitioner", id: "bob", active: true, name: [{ text: "Bob Attendee" }] } },
      ]);

      // Initial Whova import (v1)
      const sqlitePath = buildWhovaSqlite(workDir, "FHIR R4 Native Engine Session v1");
      const plan1 = planWhovaImport(sqlitePath, "stoke", { allBlobs: true });
      const res1 = await importWhova(fresh.db, plan1, { install: true, objectsDir });
      expect(res1.installed).toBe(true);
      expect(res1.create).toBeGreaterThan(0);

      // Start live server.ts pointing at the same PG16 DB & CAS objectsDir
      srv = await startStokeServer({
        dbUrl: fresh.dbUrl,
        sessionSecret: SESSION_SECRET,
        env: { STOKE_ENGINE_OBJECTS: objectsDir },
      });
      const api = makeApi(srv.origin);

      // Discover imported meeting & session IDs from live /fhir API
      const mtgs = await (await api("/fhir/Basic?code=meeting", { actor: "alice" })).json();
      expect((mtgs.entry ?? []).length).toBe(1);
      const meetingId: string = mtgs.entry[0].resource.id;
      const sessBundle = await (await api(`/fhir/Appointment?supporting-info=Basic/${meetingId}`, { actor: "alice" })).json();
      const sessionIds: string[] = (sessBundle.entry ?? []).map((e: any) => e.resource.id).sort();
      expect(sessionIds.length).toBe(2);

      // Users Alice & Bob save their private user:<id> My Agenda selections BEFORE re-import
      const aliceAgenda = toMyAgendaList({ who: "alice", meetingId, sessionIds: [sessionIds[0]] });
      const bobAgenda = toMyAgendaList({ who: "bob", meetingId, sessionIds: [sessionIds[1]] });

      const putAlice = await api(`/fhir/List/${aliceAgenda.id}`, {
        method: "PUT",
        actor: "alice",
        headers: { "if-none-match": "*" },
        body: aliceAgenda,
      });
      expect([200, 201]).toContain(putAlice.status);
      const putBob = await api(`/fhir/List/${bobAgenda.id}`, {
        method: "PUT",
        actor: "bob",
        headers: { "if-none-match": "*" },
        body: bobAgenda,
      });
      expect([200, 201]).toContain(putBob.status);

      // Re-import #2 (identical SQLite) CONCURRENTLY with 16 live /meetings reads + live My Agenda update!
      const aliceUpdated = toMyAgendaList({ who: "alice", meetingId, sessionIds });
      const concurrentReads = Array.from({ length: 16 }, (_, i) =>
        api(i % 2 === 0 ? "/fhir/Basic?code=meeting" : `/fhir/Appointment?supporting-info=Basic/${meetingId}`, {
          actor: i % 2 === 0 ? "alice" : "bob",
        }),
      );
      const concurrentAgendaWrite = api(`/fhir/List/${aliceAgenda.id}`, {
        method: "PUT",
        actor: "alice",
        headers: { "if-match": 'W/"1"' },
        body: aliceUpdated,
      });

      const [res2, writeRes, ...readResList] = await Promise.all([
        importWhova(fresh.db, plan1, { install: true, objectsDir }),
        concurrentAgendaWrite,
        ...concurrentReads,
      ]);

      // Assert 100% idempotency on identical re-import
      expect(res2.create).toBe(0);
      expect(res2.update).toBe(0);
      expect(res2.deleted).toBe(0);
      expect(res2.unchanged).toBe(res1.create);

      // Assert ZERO 500s on concurrent readers and My Agenda writer!
      for (const r of readResList) expect(r.status).toBe(200);
      // Note: serializable concurrency with concurrent DDL/writes may yield 200 or 409/503 retryable, NEVER 500!
      expect([200, 201, 409, 503]).toContain(writeRes.status);
      if (writeRes.status !== 200 && writeRes.status !== 201) {
        // Retry once cleanly if contended during serializable import
        const cur = await (await api(`/fhir/List/${aliceAgenda.id}`, { actor: "alice" })).json();
        const retry = await api(`/fhir/List/${aliceAgenda.id}`, {
          method: "PUT",
          actor: "alice",
          headers: { "if-match": `W/"${cur.meta.versionId}"` },
          body: aliceUpdated,
        });
        expect(retry.status).toBe(200);
      }

      // Re-import #3 with an updated session title (incremental update) -> updates ONLY the changed session,
      // NEVER clobbers user:alice or user:bob My Agenda Lists!
      buildWhovaSqlite(workDir, "FHIR R4 Native Engine Session v2 (Updated)");
      const plan3 = planWhovaImport(sqlitePath, "stoke", { allBlobs: true });
      const res3 = await importWhova(fresh.db, plan3, { install: true, objectsDir });
      expect(res3.create).toBe(0);
      expect(res3.update).toBe(1);
      expect(res3.deleted).toBe(0);

      // Verify updated session is visible via live server.ts AND both users' My Agenda Lists survived 100% intact!
      const sessAfter = await (await api(`/fhir/Appointment?supporting-info=Basic/${meetingId}`, { actor: "alice" })).json();
      expect(JSON.stringify(sessAfter)).toContain("FHIR R4 Native Engine Session v2 (Updated)");

      const aliceSaved = await (await api(`/fhir/List/${aliceAgenda.id}`, { actor: "alice" })).json();
      expect((aliceSaved.entry ?? []).map((e: any) => e.item.reference).sort()).toEqual(
        sessionIds.map((id) => `Appointment/${id}`),
      );
      const bobSaved = await (await api(`/fhir/List/${bobAgenda.id}`, { actor: "bob" })).json();
      expect((bobSaved.entry ?? []).map((e: any) => e.item.reference)).toEqual([`Appointment/${sessionIds[1]}`]);
      // And RLS isolation still holds after re-import!
      expect((await api(`/fhir/List/${bobAgenda.id}`, { actor: "alice" })).status).toBe(404);
    } finally {
      await srv?.stop();
      await fresh.close();
    }
  }, 60_000);
});
