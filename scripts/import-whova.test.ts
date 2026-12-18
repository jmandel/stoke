import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "bun:test";
import { BinaryFiles } from "../src/engine/blobs";
import { stage } from "../src/engine/access/stage";
import { requireGeneration } from "../src/engine/generations";
import { viewer } from "../src/engine/service";
import { Engine, initialize } from "../src/engine/store";
import { installEvents } from "../src/engine/events";
import {
  MEETING_EXT,
  fromMaterialDocumentReference,
  fromMeetingBasic,
  fromMeetingCommunication,
  fromPhotoMedia,
  fromPollQuestionnaire,
  fromRoomLocation,
  fromRosterList,
  fromSessionAppointment,
} from "../src/meetings/model";
import { sourceKey } from "../src/port/reconciliation";
import { WHOVA_JID_SYSTEM } from "./reconcile-whova";
import {
  WHOVA_PRIVATE_SCOPE,
  assertNoWhovaPublicLeak,
  htmlToMarkdown,
  importWhova,
  planWhovaImport,
  whovaPrivatePractitionerId,
} from "./import-whova";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha256 = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  "base64",
);
const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");
const OLD_PDF_BYTES = Buffer.from("%PDF-1.4\n% older event deck\n%%EOF\n");
const ALT_PNG_BYTES = Buffer.concat([PNG_1X1, Buffer.from("alt-session-speaker-avatar")]);

function buildFixtureDb(): { dir: string; dbPath: string; pdfSha: string; oldPdfSha: string; pngSha: string; altAvatarSha: string } {
  const dir = mkdtempSync(join(tmpdir(), "whova-import-test-"));
  dirs.push(dir);
  const dbPath = join(dir, "whova.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE attachment_blobs (sha256 TEXT PRIMARY KEY, content_type TEXT, bytes INTEGER, data BLOB, codec TEXT);
    CREATE TABLE attachments (attachment_key TEXT PRIMARY KEY, event_id TEXT, source_kind TEXT, source_id TEXT, session_id TEXT, file_id TEXT, title TEXT, filename TEXT, mime_type TEXT, size_bytes INTEGER, download_kind TEXT, source_url TEXT, sha256 TEXT, download_status TEXT, last_error TEXT, updated_at TEXT);
    CREATE TABLE events (event_id TEXT PRIMARY KEY, encrypted_event_id TEXT, name TEXT, start_date TEXT, end_date TEXT, format_date TEXT, timezone TEXT, city TEXT, address TEXT, gps_lat REAL, gps_lng REAL, event_mode TEXT, is_virtual TEXT, stage TEXT, about_html TEXT, logo_url TEXT, banner_url TEXT, raw_basic_json TEXT);
    CREATE TABLE tracks (event_id TEXT, track_id TEXT, name TEXT, color TEXT, kind TEXT);
    CREATE TABLE sessions (event_id TEXT, session_id TEXT, parent_id TEXT, program_type TEXT, title TEXT, desc_text TEXT, desc_html TEXT, location TEXT, loc_id TEXT, date_str TEXT, start_str TEXT, end_str TEXT, start_unix INTEGER, end_unix INTEGER, tracks_json TEXT, tags_json TEXT, speakers_json TEXT, virtual_meeting_json TEXT, has_slides INTEGER, comment_count INTEGER, like_count INTEGER, add_count INTEGER, question_count INTEGER, detail_fetched INTEGER);
    CREATE TABLE session_slides (event_id TEXT, session_id TEXT, slide_idx INTEGER, title TEXT, description TEXT, doc_type TEXT, size_str TEXT, time_str TEXT, source_url TEXT, file_id TEXT, download_kind TEXT, sha256 TEXT);
    CREATE TABLE session_comments (event_id TEXT, session_id TEXT, comment_uid TEXT, author_pid TEXT, author_name TEXT, author_pic TEXT, body TEXT, ts_str TEXT, ts_unix INTEGER);
    CREATE TABLE people (event_id TEXT, profile_id TEXT, name TEXT, sort_lname TEXT, title TEXT, affiliation TEXT, location TEXT, is_speaker INTEGER, bio TEXT, categories_json TEXT, speaker_sessions_json TEXT, jid TEXT, thread_hash TEXT, pic_url TEXT, user_id TEXT);
    CREATE TABLE community_topics (event_id TEXT, topic_id TEXT, title TEXT, description TEXT, topic_type TEXT, from_organizer TEXT, status TEXT, message_count INTEGER, create_ts INTEGER, last_ts INTEGER, stats_json TEXT);
    CREATE TABLE community_messages (event_id TEXT, topic_id TEXT, message_id TEXT, thread_id TEXT, sender_pid TEXT, sender_user_id TEXT, sender_name TEXT, sender_jid TEXT, ts_unix INTEGER, ts_raw TEXT, body TEXT, html TEXT, special_type TEXT, special_json TEXT, deleted INTEGER, view_count INTEGER, interactions_json TEXT);
    CREATE TABLE session_qa (event_id TEXT, program_id TEXT, question_id TEXT, topic_id TEXT, program_name TEXT, asker_pid TEXT, asker_name TEXT, title TEXT, votes INTEGER, replies INTEGER, speaker_replied INTEGER, answered INTEGER, status TEXT, ts_unix INTEGER);
    CREATE TABLE documents (event_id TEXT, doc_key TEXT, file_id TEXT, session_id TEXT, folder_id TEXT, title TEXT, description TEXT, doc_type TEXT, size_bytes INTEGER, source_url TEXT, download_kind TEXT, sha256 TEXT, time_str TEXT, uploader_user_id TEXT, views INTEGER, source TEXT);
    CREATE TABLE photos (event_id TEXT, slide_id TEXT, sharer_pid TEXT, sharer_name TEXT, caption TEXT, ts_unix INTEGER, full_url TEXT, thumb_url TEXT, total_like INTEGER, total_comment INTEGER, deleted INTEGER);
    CREATE TABLE photo_comments (event_id TEXT, slide_id TEXT, comment_key TEXT, author_pid TEXT, author_name TEXT, body TEXT, ts_unix INTEGER);
    CREATE TABLE exhibitors (event_id TEXT, exhibitor_id TEXT, name TEXT, tier TEXT, slogan TEXT, description TEXT, location TEXT, logo_url TEXT, categories_json TEXT, details_json TEXT);
    CREATE TABLE sponsors (event_id TEXT, sponsor_id TEXT, name TEXT, tier TEXT, description TEXT, logo_url TEXT, details_json TEXT);
    CREATE TABLE polls (event_id TEXT, poll_scope TEXT, poll_id TEXT, category TEXT, title TEXT, help_text TEXT, created_at INTEGER, options_json TEXT, created_by_json TEXT);
    CREATE TABLE videos (event_id TEXT, video_key TEXT, video_scope TEXT, program_id TEXT, program_title TEXT, service TEXT, url TEXT, embed_url TEXT, details_json TEXT);
    CREATE TABLE floormaps (event_id TEXT, map_id TEXT, file_id TEXT, map_name TEXT, map_type TEXT, source_url TEXT, download_kind TEXT, sha256 TEXT, locations_json TEXT);
  `);

  const pdfSha = sha256(PDF_BYTES);
  const oldPdfSha = sha256(OLD_PDF_BYTES);
  const pngSha = sha256(PNG_1X1);

  db.run("INSERT INTO attachment_blobs VALUES (?,?,?,?,?)", [
    pdfSha,
    "application/pdf",
    PDF_BYTES.length,
    Bun.zstdCompressSync(PDF_BYTES),
    "zstd",
  ]);
  db.run("INSERT INTO attachment_blobs VALUES (?,?,?,?,?)", [
    oldPdfSha,
    "application/pdf",
    OLD_PDF_BYTES.length,
    OLD_PDF_BYTES,
    "identity",
  ]);
  const altAvatarSha = sha256(ALT_PNG_BYTES);
  db.run("INSERT INTO attachment_blobs VALUES (?,?,?,?,?)", [pngSha, "image/png", PNG_1X1.length, PNG_1X1, "identity"]);
  db.run("INSERT INTO attachment_blobs VALUES (?,?,?,?,?)", [
    altAvatarSha,
    "image/png",
    ALT_PNG_BYTES.length,
    ALT_PNG_BYTES,
    "identity",
  ]);

  // 3 events ordered by start_date so slideBlobsMaxMeetings=2 keeps ev_new & ev_mid blobs, omits ev_old blobs
  db.run("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "enc1",
    "40th Annual HL7 WGM & Connectathon",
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
    "<p>Welcome\u0000! Join https://hl7-org.zoom.us/j/999?pwd=SECRET or email staff@example.org. Passcode: 123456</p>",
    "https://cdn.example/logo.png",
    null,
    "{}",
  ]);
  db.run("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_mid",
    "enc2",
    "June 2026 FHIR DevDays",
    "2026-06-15",
    "2026-06-18",
    null,
    "America/Chicago",
    "Minneapolis, MN",
    "200 Oak St SE",
    44.974,
    -93.227,
    "in_person",
    "no",
    "published",
    "<p>DevDays overview</p>",
    null,
    null,
    "{}",
  ]);
  db.run("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_old",
    "enc3",
    "2024 HL7 Connectathon Virtual",
    "2024-01-16",
    "2024-01-18",
    null,
    "America/New_York",
    null,
    null,
    null,
    null,
    "virtual",
    "yes",
    "published",
    null,
    null,
    null,
    "{}",
  ]);

  // Attachments for avatars & photos
  db.run("INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "att-avatar-sp",
    "ev_new",
    "avatar",
    "p1",
    null,
    null,
    null,
    "sp.png",
    "image/png",
    PNG_1X1.length,
    "public-cloudfront",
    "https://cdn.example/sp.png",
    pngSha,
    "done",
    null,
    "2026-09-20T00:00:00Z",
  ]);
  db.run("INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "att-avatar-sp-alt",
    "ev_new",
    "avatar",
    "p1-session",
    null,
    null,
    null,
    "sp-session-alt.png",
    "image/png",
    ALT_PNG_BYTES.length,
    "public-cloudfront",
    "https://cdn.example/sp-session-alt.png",
    altAvatarSha,
    "done",
    null,
    "2026-09-20T00:00:00Z",
  ]);
  db.run("INSERT INTO attachments VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "att-photo-1",
    "ev_new",
    "photo",
    "ph1",
    null,
    null,
    null,
    "ph1.png",
    "image/png",
    PNG_1X1.length,
    "public-cloudfront",
    "https://cdn.example/photo1.png",
    pngSha,
    "done",
    null,
    "2026-09-20T00:00:00Z",
  ]);

  // Floormap with Leaflet image-canvas pin (negative lat!)
  db.run("INSERT INTO floormaps VALUES (?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "53739",
    "f1",
    "Hotel Floor Map",
    "png",
    "https://cdn.example/map.png",
    "rest-file-id",
    pngSha,
    JSON.stringify([{ id: "1150711", name: "Brookside A", map_id: "53739", coordination: { lat: "-37.71", lng: "14.95" } }]),
  ]);

  db.run("INSERT INTO tracks VALUES (?,?,?,?,?)", ["ev_new", "t1", "FHIR Core", "#0055aa", "track"]);

  // Sessions: one with Zoom secrets + speakers + valid duration; one with end<=start edge case
  db.run("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "s1",
    null,
    "session",
    "FHIR R5 Update",
    null,
    "<p>Notes with https://zoom.us/j/12345?pwd=topsecret and <a href=\"https://dod.teams.microsoft.us/meet/993922569206?p=zyuwB5Ar0JdjCxT3gE\">https://dod.teams.microsoft.us/meet/993922569206?p=zyuwB5Ar0JdjCxT3gE</a> and alice@example.org</p>",
    "Brookside A",
    "1150711",
    "2026-09-20",
    "09:00",
    "10:00",
    1789894800,
    1789898400,
    JSON.stringify(["t1"]),
    "[]",
    JSON.stringify([
      {
        label: "Speaker",
        list: [{ name: "Alice Speaker", pid: "p1", pic: "https://cdn.example/sp-session-alt.png", jid: "rawjid@whova.internal" }],
      },
    ]),
    JSON.stringify([{ service: "zoom", url: "https://hl7-org.zoom.us/j/12345?pwd=topsecret", meeting_number: "12345", password: "topsecret", type: "live_stream" }]),
    1,
    1,
    5,
    10,
    1,
    1,
  ]);
  db.run("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "s2",
    "s1",
    "session",
    "Sub-session (zero duration)",
    "Plain text notes",
    null,
    "Brookside A",
    "1150711",
    "2026-09-20",
    "10:00",
    "10:00",
    1789898400,
    1789898400, // end === start edge case!
    "[]",
    "[]",
    "[]",
    null,
    1,
    0,
    0,
    0,
    0,
    1,
  ]);

  // Deduplicated document/slide across s1 and s2 in ev_new, plus older doc in ev_old (beyond cap!)
  db.run("INSERT INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "d1",
    "file1",
    "s1",
    null,
    "FHIR R5 Deck",
    "Main slides",
    "pdf",
    PDF_BYTES.length,
    "https://cdn.example/deck.pdf",
    "rest-file-id",
    pdfSha,
    null,
    null,
    10,
    "doc",
  ]);
  db.run("INSERT INTO session_slides VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "s2",
    0,
    "FHIR R5 Deck",
    null,
    "pdf",
    null,
    null,
    "https://cdn.example/deck.pdf",
    "file1",
    "rest-file-id",
    pdfSha,
  ]);
  db.run("INSERT INTO documents VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_old",
    "d_old",
    "file_old",
    null,
    null,
    "2024 Archive Deck",
    null,
    "pdf",
    OLD_PDF_BYTES.length,
    "https://cdn.example/old.pdf",
    "rest-file-id",
    oldPdfSha,
    null,
    null,
    2,
    "doc",
  ]);

  // Videos: Vimeo via details_json.id, YouTube via url, and Zoom stub (must be skipped!)
  db.run("INSERT INTO videos VALUES (?,?,?,?,?,?,?,?,?)", [
    "ev_mid",
    "v_vimeo",
    "program",
    null,
    "Keynote Talk",
    "vimeo",
    null,
    null,
    JSON.stringify({ service: "vimeo", id: "719418781" }),
  ]);
  db.run("INSERT INTO videos VALUES (?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "v_zoom",
    "program",
    "s1",
    "Expired Zoom Recording",
    "zoom",
    null,
    null,
    "{}",
  ]);

  // Exhibitor + Sponsor sharing same org name across events
  db.run("INSERT INTO exhibitors VALUES (?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "ex1",
    "HL7 International",
    "Organizer",
    "Standards for health",
    "<p>Contact us at info@example.org</p>",
    "Booth 1",
    null,
    "[]",
    "{}",
  ]);
  db.run("INSERT INTO sponsors VALUES (?,?,?,?,?,?,?)", [
    "ev_mid",
    "sp1",
    "HL7 International",
    "Platinum",
    "<p>Supporting FHIR</p>",
    null,
    "{}",
  ]);

  // People: 1 speaker + 1 regular attendee (both carrying private JIDs)
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "p1",
    "Alice Speaker",
    "Speaker",
    "Architect",
    "SMART Health IT",
    "Boston, MA",
    1,
    "Reach me at alice@example.org or +1 555-234-5678",
    JSON.stringify(["Speakers"]),
    "[]",
    "rawjid@whova.internal",
    "secret-thread",
    "https://cdn.example/sp.png",
    "u1",
  ]);
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "p2",
    "Bob Attendee",
    "Attendee",
    "Engineer",
    "Clinic",
    "Austin, TX",
    0,
    "Attendee bio",
    JSON.stringify(["All Attendees"]),
    "[]",
    "bob_jid@whova.internal",
    "secret-thread-2",
    null,
    "u2",
  ]);

  // Private woodear content: topics, messages (including reply + missing parent + deleted), Q&A, session comments, photos, photo comments, polls (with & without options)
  db.run("INSERT INTO community_topics VALUES (?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "top1",
    "Carpooling",
    "<p>Share rides</p>",
    "general",
    "no",
    "active",
    2,
    1789890000,
    1789894000,
    "{}",
  ]);
  db.run("INSERT INTO community_messages VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "top1",
    "m1",
    "",
    "p2",
    "u2",
    "Bob Attendee",
    "bob_jid@whova.internal",
    1789891000,
    null,
    "Anyone heading from DCA?",
    null,
    null,
    null,
    0,
    5,
    null,
  ]);
  db.run("INSERT INTO community_messages VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "top1",
    "m2",
    "m1",
    "p1",
    "u1",
    "Alice Speaker",
    "rawjid@whova.internal",
    1789892000,
    null,
    "Yes, at 8am!",
    null,
    null,
    null,
    0,
    2,
    null,
  ]);
  db.run("INSERT INTO community_messages VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "top1",
    "m3",
    "missing_parent",
    "p2",
    "u2",
    "Bob Attendee",
    null,
    1789893000,
    null,
    "Orphan reply still valid without dangling inResponseTo",
    null,
    null,
    null,
    0,
    1,
    null,
  ]);
  db.run("INSERT INTO community_messages VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "top1",
    "m_del",
    "",
    "p2",
    "u2",
    "Bob Attendee",
    null,
    1789893500,
    null,
    "Deleted message",
    null,
    null,
    null,
    1,
    0,
    null,
  ]);
  // Q&A reply stored in community_messages whose topic_id is NOT in community_topics and thread_id = q.question_id
  db.run("INSERT INTO community_messages VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "qa_hidden_topic",
    "m_qa_reply",
    "q1",
    "p1",
    "u1",
    "Alice Speaker",
    null,
    1789895100,
    null,
    "Yes, SearchParameters gain new modifier support in R5.",
    null,
    null,
    null,
    0,
    1,
    null,
  ]);
  db.run("INSERT INTO session_qa VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "s1",
    "q1",
    "top1",
    "FHIR R5 Update",
    "p2",
    "Bob Attendee",
    "Will SearchParameters change?",
    4,
    1,
    1,
    1,
    "normal",
    1789895000,
  ]);
  db.run("INSERT INTO session_comments VALUES (?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "s1",
    "sc1",
    "p2",
    "Bob Attendee",
    null,
    "Great talk!",
    null,
    1789895200,
  ]);
  db.run("INSERT INTO photos VALUES (?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "ph1",
    "p2",
    "Bob Attendee",
    "Plenary room",
    1789896000,
    "https://cdn.example/photo1.png",
    null,
    3,
    1,
    0,
  ]);
  db.run("INSERT INTO photo_comments VALUES (?,?,?,?,?,?,?)", [
    "ev_new",
    "ph1",
    "pc1",
    "p1",
    "Alice Speaker",
    "Nice shot!",
    1789896500,
  ]);
  db.run("INSERT INTO polls VALUES (?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "community",
    "pl1",
    "community",
    "Preferred lunch?",
    "Pick one",
    1789890000,
    JSON.stringify([{ id: "1", text: "Tacos", votes: 12 }, { id: "2", text: "Salad", votes: 7 }]),
    null,
  ]);
  db.run("INSERT INTO polls VALUES (?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "session",
    "pl2",
    "session",
    "Optionless session poll",
    null,
    null,
    null,
    null,
  ]);

  db.close();
  return { dir, dbPath, pdfSha, oldPdfSha, pngSha, altAvatarSha };
}

test("stoke plan enforces strict public redaction, slideBlobsMaxMeetings cap, deduplication, and zero leaks", () => {
  const { dbPath, pdfSha, oldPdfSha, altAvatarSha } = buildFixtureDb();
  const plan = planWhovaImport(dbPath, "stoke");

  expect(plan.eventIds).toEqual(["ev_new", "ev_mid", "ev_old"]);
  expect(plan.blobEventIds).toEqual(["ev_new", "ev_mid"]);
  expect(plan.stats).toMatchObject({
    events: 3,
    venues: 3,
    rooms: 1,
    sessions: 2,
    documents: 2, // s1 + s2 share pdfSha -> deduplicated into 1 doc in ev_new, plus 1 in ev_old!
    videos: 1, // Vimeo kept, Zoom stub skipped!
    skippedZoomVideos: 1,
    floormaps: 1,
    organizations: 1, // HL7 International deduped across exhibitor + sponsor!
    affiliations: 2,
    speakerRosters: 1,
    attendeeRosters: 0,
    topics: 0,
    communications: 0,
    photos: 0,
    polls: 0,
  });

  // All planned resources and blobs are strictly public
  expect(plan.resources.every((r) => r.scope === "public")).toBe(true);
  expect(plan.blobs.every((b) => b.scope === "public")).toBe(true);
  // Only recent 2 events have slide blobs staged (pdfSha + pngSha); oldPdfSha is NOT staged!
  expect(plan.blobs.map((b) => b.sha256).sort()).toEqual([pdfSha, sha256(PNG_1X1)].sort());

  // Check deduplicated DocumentReference in ev_new links BOTH s1 and s2 + uses /fhir/Binary/
  const docs = plan.resources.filter((r) => r.resource.resourceType === "DocumentReference");
  const newDoc = docs.find((d) => d.resource.description?.includes("FHIR R5 Deck"))!.resource;
  expect(newDoc.content[0].attachment.url).toStartWith("/fhir/Binary/whova-b-");
  expect(newDoc.context.related.filter((x: any) => x.reference.startsWith("Appointment/"))).toHaveLength(2);

  // Older event beyond slideBlobsMaxMeetings=2 has metadata-only urn:sha256 (no broken /fhir/Binary/ link!)
  const oldDoc = docs.find((d) => d.resource.description?.includes("2024 Archive Deck"))!.resource;
  expect(oldDoc.content[0].attachment.url).toBe(`urn:sha256:${oldPdfSha}`);
  expect(fromMaterialDocumentReference(oldDoc)?.sha256).toBe(oldPdfSha);

  // Vimeo video resolved from details_json.id
  const video = docs.find((d) => d.resource.description?.includes("Keynote Talk"))!.resource;
  expect(video.content[0].attachment.url).toBe("https://vimeo.com/719418781");

  // Room keeps Leaflet pin in floormapPin extension, NOT Location.position
  const room = plan.resources.find((r) => r.key.startsWith("Location/whova-room-"))!.resource;
  expect(room.position).toBeUndefined();
  expect(fromRoomLocation(room)?.pin).toEqual({ mapDocumentId: "whova-map-ev-new-53739", x: 14.95, y: -37.71 });

  // Zero duration session omits end/minutesDuration; virtualEndpoint stripped on stoke
  const s1 = plan.resources.find((r) => r.key === "Appointment/whova-s-ev-new-s1")!.resource;
  const s2 = plan.resources.find((r) => r.key === "Appointment/whova-s-ev-new-s2")!.resource;
  expect(fromSessionAppointment(s1)?.virtualEndpoints).toBeUndefined();
  expect(s2.end).toBeUndefined();
  expect(s2.minutesDuration).toBeUndefined();

  // Zero secrets, emails, Zoom/DoD Teams URLs, JIDs, or NUL bytes anywhere in stoke output
  const serialized = JSON.stringify(plan.resources);
  expect(serialized).not.toMatch(/topsecret|123456|zoom\.us|dod\.teams\.microsoft\.us|zyuwB5Ar0JdjCxT3gE|alice@example|staff@example|info@example|555-234|rawjid|bob_jid|secret-thread|\u0000/);

  // Zero orphaned Binary blobs (e.g. session-only speaker alt avatar skipped when speaker is already in people)
  expect(plan.blobs.some((b) => b.sha256 === altAvatarSha)).toBe(false);
  for (const b of plan.blobs) {
    expect(serialized).toContain(`/fhir/Binary/${b.id}`);
  }

  // Denormalized sessionCount / slideCount / videoCount stamped on meeting Basic resources
  const evNew = fromMeetingBasic(plan.resources.find((r) => r.key === "Basic/whova-ev-ev-new")!.resource)!;
  expect(evNew.sessionCount).toBe(2);
  expect(evNew.slideCount).toBe(1);
  expect(evNew.videoCount).toBe(0);
  const evMid = fromMeetingBasic(plan.resources.find((r) => r.key === "Basic/whova-ev-ev-mid")!.resource)!;
  expect(evMid.sessionCount).toBe(0);
  expect(evMid.slideCount).toBe(0);
  expect(evMid.videoCount).toBe(1);
  const evOld = fromMeetingBasic(plan.resources.find((r) => r.key === "Basic/whova-ev-ev-old")!.resource)!;
  expect(evOld.sessionCount).toBe(0);
  expect(evOld.slideCount).toBe(0); // ev_old's doc has no session_id -> handout, not slide-deck
  expect(evOld.videoCount).toBe(0);
});

test("htmlToMarkdown skips script/style, separates table cells, and escapes brackets in link text", () => {
  expect(
    htmlToMarkdown(
      '<style>.hidden{color:red}</style><p>Hello</p><script>alert("xss")</script><table><tr><th>Name</th><th>Role</th></tr><tr><td>Alice</td><td>Chair</td></tr></table><p><a href="https://example.org/doc">Deck [Part 1]</a></p>',
    ),
  ).toBe("Hello\n\nName | Role\n\nAlice | Chair\n\n[Deck \\[Part 1\\]](https://example.org/doc)");
});

test("assertNoWhovaPublicLeak fails closed on public leaks while allowing FHIR Location.address/identifier", () => {
  expect(() =>
    assertNoWhovaPublicLeak(
      { resourceType: "Location", id: "whova-venue-1", identifier: [{ system: "https://whova.com/location", value: "1:venue" }], address: { city: "Rockville" } },
      "public",
    ),
  ).not.toThrow();

  for (const [res, scope] of [
    [{ resourceType: "Basic", id: "whova-ev-1" }, WHOVA_PRIVATE_SCOPE],
    [{ resourceType: "Communication", id: "whova-qa-1" }, "public"],
    [{ resourceType: "Media", id: "whova-ph-1" }, "public"],
    [{ resourceType: "Questionnaire", id: "whova-poll-1" }, "public"],
    [{ resourceType: "List", id: "whova-attendees-1" }, "public"],
    [{ resourceType: "Basic", id: "whova-topic-1" }, "public"],
    [{ resourceType: "Appointment", id: "whova-s-1", extension: [{ url: MEETING_EXT.virtualEndpoint }] }, "public"],
    [{ resourceType: "Appointment", id: "whova-s-1", comment: "Join https://zoom.us/j/123" }, "public"],
    [{ resourceType: "Appointment", id: "whova-s-1", comment: "https://dod.teams.microsoft.us/meet/993922569206?p=zyuwB5Ar0JdjCxT3gE" }, "public"],
    [{ resourceType: "Appointment", id: "whova-s-1", comment: "https://example.org/?pwd=abc" }, "public"],
    [{ resourceType: "Appointment", id: "whova-s-1", comment: "Passcode: 999999" }, "public"],
    [{ resourceType: "Appointment", id: "whova-s-1", comment: "user@example.org" }, "public"],
    [{ resourceType: "Appointment", id: "whova-s-1", comment: "abc@whovajidlong12345" }, "public"],
    [{ resourceType: "Practitioner", id: "whova-p-abcdef0123456789abcdef01", active: false }, "public"],
    [
      {
        resourceType: "List",
        id: "whova-speakers-ev",
        entry: [{ item: { reference: "Practitioner/whova-p-abcdef0123456789abcdef01", display: "Private" } }],
      },
      "public",
    ],
  ] as const) {
    expect(() => assertNoWhovaPublicLeak(res, scope)).toThrow();
  }
});

test("woodear plan includes full private content under whova-private scope with zero raw JIDs", () => {
  const { dbPath } = buildFixtureDb();
  const plan = planWhovaImport(dbPath, "woodear");

  expect(plan.stats).toMatchObject({
    attendeeRosters: 1,
    topics: 1,
    communications: 7, // 3 community msgs (deleted skipped) + 1 Q&A + 1 Q&A reply + 1 session comment + 1 photo comment
    photos: 1,
    polls: 2,
    privatePractitioners: 2,
  });

  // Virtual endpoint retained on woodear
  const s1 = plan.resources.find((r) => r.key === "Appointment/whova-s-ev-new-s1")!.resource;
  expect(fromSessionAppointment(s1)?.virtualEndpoints?.[0]?.password).toBe("topsecret");

  // Private content placed strictly in whova-private scope
  const privateResources = plan.resources.filter((r) => r.scope === WHOVA_PRIVATE_SCOPE);
  expect(privateResources.map((r) => r.resource.resourceType).sort()).toEqual([
    "Basic",
    "Communication",
    "Communication",
    "Communication",
    "Communication",
    "Communication",
    "Communication",
    "Communication",
    "List",
    "Media",
    "Practitioner",
    "Practitioner",
    "Questionnaire",
    "Questionnaire",
  ]);

  // Q&A reply stored in community_messages attaches to parent Q&A question with kind "meeting-qa"
  const qaComms = plan.resources
    .map((r) => fromMeetingCommunication(r.resource))
    .filter((c): c is NonNullable<typeof c> => c?.kind === "meeting-qa");
  expect(qaComms).toHaveLength(2);
  const qaReply = qaComms.find((c) => c.inResponseToRef === "Communication/whova-qa-ev-new-q1");
  expect(qaReply).toBeDefined();
  expect(qaReply?.partOfRef).toBe("Appointment/whova-s-ev-new-s1");
  expect(qaReply?.body).toContain("SearchParameters gain new modifier support");

  // Optionless poll round-trips cleanly with empty options
  const optless = plan.resources.find((r) => r.resource.resourceType === "Questionnaire" && r.resource.title === "Optionless session poll")!.resource;
  expect(optless.item).toBeUndefined();
  expect(fromPollQuestionnaire(optless)?.options).toEqual([]);

  // Threaded message links existing parent m1, omits dangling missing_parent
  const msgs = plan.resources.filter((r) => r.key.startsWith("Communication/whova-cm-")).map((r) => r.resource);
  expect(msgs.some((m) => m.inResponseTo?.[0]?.reference?.startsWith("Communication/whova-cm-"))).toBe(true);
  expect(msgs.find((m) => m.payload[0].contentString.includes("Orphan"))?.inResponseTo).toBeUndefined();

  // Raw JIDs never leak even on woodear!
  expect(JSON.stringify(plan.resources)).not.toMatch(/rawjid|bob_jid|secret-thread/);
});

test("reconciled bindings link canonical Practitioners across sessions/rosters/comms/photos, deduplicate multi-JID, and isolate whova-p-*", () => {
  const { dbPath } = buildFixtureDb();
  // Inspect existing fixture people JIDs and add a second JID for the same person in ev_new to verify multi-JID dedup
  const db = new Database(dbPath);
  const rows = db.query<{ profile_id: string; name: string; jid: string | null }, []>("SELECT profile_id, name, jid FROM people WHERE event_id='ev_new' ORDER BY profile_id").all();
  const speakerRow = rows[0]!;
  const attendeeRow = rows[1]!;
  db.run("INSERT INTO people VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [
    "ev_new",
    "dup-pid-99",
    speakerRow.name,
    "Speaker",
    "Co-Chair",
    "HL7",
    "Boston",
    1,
    "Second JID profile",
    "[]",
    "[]",
    "dup-second-jid",
    "secret-thread-dup",
    null,
    null,
  ]);
  db.close();

  const bindings = [
    { key: sourceKey(WHOVA_JID_SYSTEM, speakerRow.jid!), target: "jira-canonical-1", targetName: speakerRow.name, names: [speakerRow.name] },
    { key: sourceKey(WHOVA_JID_SYSTEM, "dup-second-jid"), target: "jira-canonical-1", targetName: speakerRow.name, names: [speakerRow.name] },
  ];

  // Public stoke: links canonical speaker, zero whova-p-* Practitioners or refs, populates List.date
  const stokePlan = planWhovaImport(dbPath, "stoke", { bindings });
  expect(stokePlan.stats.privatePractitioners).toBe(0);
  expect(stokePlan.stats.linkedSpeakerSlots).toBeGreaterThanOrEqual(1);
  expect(stokePlan.stats.linkedRosterSpeakers).toBe(1);
  const stokeSpeakers = fromRosterList(stokePlan.resources.find((r) => r.key === "List/whova-speakers-ev-new")!.resource)!;
  expect(stokeSpeakers.date).toBe("2026-09-19");
  // Multi-JID deduplicated: canonical-1 appears once in speakers list
  expect(stokeSpeakers.people.filter((p) => p.practitionerId === "jira-canonical-1")).toHaveLength(1);
  const stokeS1 = fromSessionAppointment(stokePlan.resources.find((r) => r.key === "Appointment/whova-s-ev-new-s1")!.resource)!;
  expect(stokeS1.speakers.some((s) => s.practitionerId === "jira-canonical-1")).toBe(true);

  // Woodear: links canonical speaker AND mints whova-private Practitioner/whova-p-* for unmatched attendee JID
  const woodearPlan = planWhovaImport(dbPath, "woodear", { bindings });
  const expectedPrivId = whovaPrivatePractitionerId(attendeeRow.jid!);
  expect(woodearPlan.stats.privatePractitioners).toBe(1);
  const privPract = woodearPlan.resources.find((r) => r.key === `Practitioner/${expectedPrivId}`);
  expect(privPract?.scope).toBe(WHOVA_PRIVATE_SCOPE);
  expect(privPract?.resource.active).toBe(false);
  expect(privPract?.resource.name[0].text).toBe(attendeeRow.name);

  const woodearAttendees = fromRosterList(woodearPlan.resources.find((r) => r.key === "List/whova-attendees-ev-new")!.resource)!;
  expect(woodearAttendees.date).toBe("2026-09-19");
  expect(woodearAttendees.people.filter((p) => p.practitionerId === "jira-canonical-1")).toHaveLength(1);
  expect(woodearAttendees.people.some((p) => p.practitionerId === expectedPrivId)).toBe(true);

  // Communications and Photos resolve to canonical or whova-p-* Practitioner
  const linkedComms = woodearPlan.resources
    .map((r) => fromMeetingCommunication(r.resource))
    .filter((c): c is NonNullable<typeof c> => Boolean(c?.senderPractitionerId));
  expect(linkedComms.length).toBeGreaterThan(0);
  const linkedPhotos = woodearPlan.resources
    .map((r) => fromPhotoMedia(r.resource))
    .filter((p): p is NonNullable<typeof p> => Boolean(p?.sharerPractitionerId));
  expect(linkedPhotos.length).toBe(1);
  expect(JSON.stringify(woodearPlan.resources)).not.toContain("dup-second-jid");
});

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "PG16 direct install stages BinaryFiles raw bytes, enforces whova-private RLS, is idempotent, and cleanly purges on woodear->stoke switch",
  async () => {
    const { dir, dbPath, pdfSha } = buildFixtureDb();
    const objectsDir = join(dir, "objects");
    const adminUrl = new URL(process.env.ENGINE_TEST_DB!);
    const name = "journey_" + randomUUID().replaceAll("-", "");
    const admin = new SQL(adminUrl.href, { max: 1 });
    try {
      await admin`create database ${admin(name)} template template0`;
    } finally {
      await admin.close();
    }
    const dbUrl = new URL("/" + name, adminUrl.href);
    const db = new SQL(dbUrl.href, { max: 1 });
    try {
      await initialize(db);
      await installEvents(db);
      // Seed an active public regular user and admin roster to verify real viewer() policy resolution
      await db.begin("isolation level serializable", async (tx) => {
        await requireGeneration(tx, true);
        await stage(
          tx,
          { resourceType: "Practitioner", id: "demo-member", active: true, name: [{ text: "Demo Member" }] },
          "public",
        );
        await stage(
          tx,
          {
            resourceType: "Group",
            id: "stoke-space-admins",
            active: true,
            actual: true,
            type: "practitioner",
            member: [{ entity: { reference: "Practitioner/u-you" } }],
          },
          "authority",
        );
      });

      const woodearPlan = planWhovaImport(dbPath, "woodear");
      const first = await importWhova(db, woodearPlan, { install: true, objectsDir });
      expect(first.create).toBe(woodearPlan.resources.length + woodearPlan.blobs.length);
      expect(first.update).toBe(0);
      expect(first.blobs.staged).toBe(woodearPlan.blobs.length);

      // Idempotent re-check reports 0 creates, 0 updates, 0 deletes
      const recheck = await importWhova(db, woodearPlan, { install: false, objectsDir });
      expect(recheck).toMatchObject({ create: 0, update: 0, deleted: 0, unchanged: first.create });

      // Verify real viewer() access resolution (non-empty managers on Basic/whova-private)
      const [anonAccess, memberAccess] = await db.begin("isolation level repeatable read read only", async (tx) => [
        await viewer(tx, undefined),
        await viewer(tx, "Practitioner/demo-member"),
      ]);
      expect(anonAccess.scopes).toEqual(["public"]);
      expect(memberAccess.scopes).toContain("public");
      expect(memberAccess.scopes).toContain(WHOVA_PRIVATE_SCOPE);

      // Verify raw BinaryFiles streaming & real RLS through native Engine using viewer() access!
      const files = new BinaryFiles(objectsDir);
      const engine = new Engine(db, "http://localhost/fhir", files);
      const pdfBinPath = `Binary/whova-b-${pdfSha.slice(0, 32)}`;
      const binRes = await engine.handle(new Request(`http://localhost/fhir/${pdfBinPath}`), anonAccess);
      expect(binRes.status).toBe(200);
      expect(binRes.headers.get("content-type")).toBe("application/pdf");
      expect(Buffer.from(await binRes.arrayBuffer())).toEqual(PDF_BYTES);

      // RLS: anonymous cannot read whova-private Q&A question or reply; signed-in viewer() can
      const qaKeys = woodearPlan.resources
        .filter((r) => fromMeetingCommunication(r.resource)?.kind === "meeting-qa")
        .map((r) => r.key);
      expect(qaKeys).toHaveLength(2);
      for (const qaKey of qaKeys) {
        const anonQa = await engine.handle(new Request(`http://localhost/fhir/${qaKey}`), anonAccess);
        expect(anonQa.status).toBe(404);
        const memberQa = await engine.handle(new Request(`http://localhost/fhir/${qaKey}`), memberAccess);
        expect(memberQa.status).toBe(200);
      }

      // Verify scope migration with deferred FKs: demote a Binary to whova-private, then re-import to promote back to public
      const pdfKey = `Binary/whova-b-${pdfSha.slice(0, 32)}`;
      await db.begin("isolation level serializable", async (tx) => {
        await tx`set local row_security=off`;
        await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey deferred`;
        await tx`update resource set scope = ${WHOVA_PRIVATE_SCOPE} where key = ${pdfKey}`;
        await tx`update revision set scope = ${WHOVA_PRIVATE_SCOPE} where key = ${pdfKey}`;
        await tx`update indexed_term set scope = ${WHOVA_PRIVATE_SCOPE} where key = ${pdfKey}`;
        await tx`set constraints revision_key_scope_fkey,term_key_scope_fkey immediate`;
      });
      const promoted = await importWhova(db, woodearPlan, { install: true, objectsDir });
      expect(promoted.update).toBe(1);
      const [promotedRow] = await db`select scope from resource where key = ${pdfKey}`;
      expect(promotedRow.scope).toBe("public");
      const promotedRevs = await db`select distinct scope from revision where key = ${pdfKey}`;
      expect(promotedRevs.map((r: any) => r.scope)).toEqual(["public"]);

      // Seed an outbox row on a whova-private resource to verify purge handles outbox + derived tables cleanly
      const anyPrivComm = qaKeys[0]!;
      await db`insert into outbox(key, version) values (${anyPrivComm}, 1) on conflict do nothing`;

      // Switching to stoke purges all whova-private rows cleanly across base & derived tables and converges
      const stokePlan = planWhovaImport(dbPath, "stoke");
      const switched = await importWhova(db, stokePlan, { install: true, objectsDir });
      expect(switched.deleted).toBeGreaterThan(0);
      expect(await db`select key from resource where scope = ${WHOVA_PRIVATE_SCOPE}`).toHaveLength(0);
      expect(await db`select key from revision where scope = ${WHOVA_PRIVATE_SCOPE}`).toHaveLength(0);
      expect(await db`select key from outbox where key = ${anyPrivComm}`).toHaveLength(0);
      for (const tbl of ["appointment_listing", "communication_link", "reference_edge"] as const) {
        const [{ present }] = await db`select to_regclass(${"public." + tbl}) is not null as present`;
        if (present) {
          expect(await db.unsafe(`select key from ${tbl} where scope = '${WHOVA_PRIVATE_SCOPE}'`)).toHaveLength(0);
        }
      }
      const stokeRecheck = await importWhova(db, stokePlan, { install: false, objectsDir });
      expect(stokeRecheck).toMatchObject({ create: 0, update: 0, deleted: 0 });

      // External reference check rejects a dangling canonical Practitioner reference
      const badPlan = planWhovaImport(dbPath, "stoke", {
        bindings: [
          {
            key: sourceKey(WHOVA_JID_SYSTEM, "rawjid@whova.internal"),
            target: "missing-practitioner-xyz",
            targetName: "Alice Speaker",
            names: ["Alice Speaker"],
          },
        ],
      });
      await expect(importWhova(db, badPlan, { install: true, objectsDir })).rejects.toThrow(
        /Missing or unavailable reference/,
      );
    } finally {
      await db.close();
      const cleanup = new SQL(adminUrl.href, { max: 1 });
      try {
        await cleanup`drop database ${cleanup(name)} with (force)`;
      } finally {
        await cleanup.close();
      }
    }
  },
  30_000,
);
