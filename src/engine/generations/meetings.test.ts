import { SQL } from "bun";
import { afterEach, describe, expect, test } from "bun:test";
import { defaultGeneration18, defaultGeneration19, defaultGeneration20, generation } from "../metadata";
import { Engine, initialize } from "../store";
import { transaction } from "../commit";
import { upgradeMeetings, upgradeMeetingsOnline, meetingsGeneration } from "./meetings";
import {
  affiliationId,
  meetingId,
  organizationId,
  pollId,
  sessionId,
  toMeetingAffiliation,
  toMeetingBasic,
  toMeetingOrganization,
  toPollQuestionnaire,
  toSessionAppointment,
} from "../../meetings/model";
import { toAppointment } from "../../calendar/model";

const url = process.env.ENGINE_TEST_DB;
const active: SQL[] = [];

async function fresh() {
  const name = "meetings_gen20_" + crypto.randomUUID().replaceAll("-", "");
  const admin = new SQL(url!);
  try {
    await admin.unsafe("create database " + name);
  } finally {
    await admin.close();
  }
  const dsn = new URL(url!);
  dsn.pathname = "/" + name;
  const db = new SQL(dsn.href);
  active.push(db);
  await initialize(db);
  return db;
}

afterEach(async () => {
  await Promise.all(active.splice(0).map((db) => db.close()));
});

describe("Generation 18/19 -> 20 Meetings & Engine upgrade", () => {
  test("meetingsGeneration matches defaultGeneration20", () => {
    expect(meetingsGeneration).toBe(defaultGeneration20);
    expect(generation).toBe(defaultGeneration20);
  });

  test.skipIf(!url)("upgrades a gen-19 database in-place, installs gen-20 schema/indexes, and indexes polls & affiliations", async () => {
    const db = await fresh();
    const writer = { actor: "tester", scope: "public" };
    const evId = "septw_202609";
    const org = toMeetingOrganization({ id: organizationId("Firely"), name: "Firely", kind: "sponsor" });
    const meeting = toMeetingBasic({
      id: meetingId(evId),
      eventId: evId,
      title: "40th WGM",
      kind: "wgm",
      mode: "hybrid",
      startDate: "2026-09-19",
      endDate: "2026-09-24",
      tracks: [],
    });
    const session = toSessionAppointment({
      id: sessionId(evId, "100"),
      eventId: evId,
      sessionId: "100",
      meetingId: meeting.id,
      title: "Plenary",
      status: "booked",
      kind: "wgm",
      start: "2026-09-21T13:00:00Z",
      end: "2026-09-21T14:30:00Z",
      minutesDuration: 90,
      tracks: [],
      speakers: [],
    });
    const aff = toMeetingAffiliation({
      id: affiliationId(evId, "sponsor", "1"),
      eventId: evId,
      meetingId: meeting.id,
      kind: "sponsor",
      organizationId: org.id,
      organizationName: "Firely",
    });
    const poll = toPollQuestionnaire({
      id: pollId(evId, "session", "p1"),
      eventId: evId,
      scope: "session",
      pollId: "p1",
      meetingId: meeting.id,
      subjectRef: `Appointment/${session.id}`,
      title: "Session feedback",
      options: [{ id: "o1", text: "Great", votes: 5 }],
    });
    const wgCall = toAppointment({
      id: "hl7-call-1",
      version: "",
      owner: "147",
      ownerName: "FHIR-I",
      title: "FHIR-I Weekly",
      start: "2026-10-27T16:00:00Z",
      minutes: 60,
      cancelled: false,
      audience: "public",
    });

    await transaction(db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [org, wgCall, meeting, session, aff, poll].map((resource) => ({
        request: { method: "PUT", url: `${resource.resourceType}/${resource.id}` },
        resource,
      })),
    });

    // Simulate a gen-19 database (older definition, legacy sealed column on appointment_listing,
    // missing gen-20 meeting/poll-subject terms, missing current_reference & resource_owner_task).
    await db.begin(async (tx) => {
      await tx`set local row_security=off`;
      const [st] = await tx`select active from index_state`;
      await tx`update index_build set definition=${defaultGeneration19} where slot=${st.active}`;
      await tx`delete from indexed_term where slot=${st.active} and code in ('meeting', 'poll-subject')`;
      await tx`drop table public.current_reference`;
      await tx`drop index if exists public.exact_term`;
      await tx`create index exact_term on public.indexed_term (code, folded_digest, key)`;
      await tx`alter table public.appointment_listing add column sealed boolean not null default false`;
      await tx`insert into public.appointment_listing (slot, key, version, scope, stamp, sealed, body)
        select ${st.active}, r.key, r.current_version, r.scope, now(), false, v.body
        from resource r join revision v on r.key=v.key and r.current_version=v.version
        where r.key=${"Appointment/" + session.id}
        on conflict do nothing`;
    });

    const dry = await db.begin("isolation level repeatable read read only", (tx) => upgradeMeetings(tx, false));
    expect(dry.source).toBe(defaultGeneration19);
    expect(dry.target).toBe(defaultGeneration20);
    expect(dry.changed).toBe(false);
    expect(dry.reprojected.OrganizationAffiliation).toBe(1);
    expect(dry.reprojected.Questionnaire).toBe(1);
    expect(dry.reprojected.Organization).toBe(0);

    const applied = await db.begin((tx) => upgradeMeetings(tx, true));
    expect(applied.changed).toBe(true);
    expect(applied.prunedAppointmentListings).toBe(1);

    // Idempotent second run is a no-op
    const again = await db.begin((tx) => upgradeMeetings(tx, true));
    expect(again.changed).toBe(false);

    // Verify slot-leading exact_term, current_reference backfill, and sealed column removed
    const [exact] = await db`select pg_get_indexdef(to_regclass('public.exact_term')) as def`;
    expect(exact.def).toContain("(slot, code, folded_digest");
    const [curRef] = await db`select count(*)::int as n from public.current_reference where target=${"Basic/" + meeting.id}`;
    expect(curRef.n).toBeGreaterThanOrEqual(3);
    const [sealedCol] = await db`select exists(
      select from pg_attribute where attrelid='public.appointment_listing'::regclass
        and attname='sealed' and not attisdropped
    ) as present`;
    expect(sealedCol.present).toBe(false);

    // Verify new Meetings SearchParameters work server-side
    const engine = new Engine(db, "http://localhost/fhir");
    const reader = { actor: "anonymous", epoch: "1", scopes: ["public"] };
    const affFound = await engine.search(reader, `OrganizationAffiliation?meeting=Basic/${meeting.id}&active=true`);
    expect(affFound.total).toBe(1);
    expect(affFound.entry[0].resource.id).toBe(aff.id);

    const pollByMeeting = await engine.search(reader, `Questionnaire?meeting=Basic/${meeting.id}`);
    expect(pollByMeeting.total).toBe(1);
    expect(pollByMeeting.entry[0].resource.id).toBe(poll.id);

    const pollBySession = await engine.search(reader, `Questionnaire?poll-subject=Appointment/${session.id}`);
    expect(pollBySession.total).toBe(1);
    expect(pollBySession.entry[0].resource.id).toBe(poll.id);
  });

  test.skipIf(!url)("upgrades a gen-18 database in-place through gen-20", async () => {
    const db = await fresh();
    const writer = { actor: "tester", scope: "public" };
    const org = toMeetingOrganization({ id: organizationId("Firely"), name: "Firely", kind: "sponsor" });
    await transaction(db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "PUT", url: `Organization/${org.id}` }, resource: org }],
    });
    await db.begin(async (tx) => {
      await tx`set local row_security=off`;
      const [st] = await tx`select active from index_state`;
      await tx`update index_build set definition=${defaultGeneration18} where slot=${st.active}`;
      await tx`delete from indexed_term where slot=${st.active} and key=${"Organization/" + org.id} and code='type'`;
    });
    const applied = await db.begin((tx) => upgradeMeetings(tx, true));
    expect(applied.changed).toBe(true);
    expect(applied.source).toBe(defaultGeneration18);
    expect(applied.target).toBe(defaultGeneration20);
    const engine = new Engine(db, "http://localhost/fhir");
    const found = await engine.search({ actor: "anonymous", epoch: "1", scopes: ["public"] }, "Organization?type=meeting-sponsor");
    expect(found.total).toBe(1);
  });

  test.skipIf(!url)("upgradeMeetingsOnline upgrades legacy indexes to slim schema without resurrecting owner_terms", async () => {
    const db = await fresh();
    const writer = { actor: "tester", scope: "public" };
    const org = toMeetingOrganization({ id: organizationId("SlimOnline"), name: "SlimOnline", kind: "sponsor" });
    await transaction(db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "PUT", url: `Organization/${org.id}` }, resource: org }],
    });
    // Simulate legacy gen-19 indexes: old exact_term, old PK (slot, key, ordinal), and redundant owner_terms.
    await db.begin(async (tx) => {
      await tx`set local row_security=off`;
      const [st] = await tx`select active from index_state`;
      await tx`update index_build set definition=${defaultGeneration19} where slot=${st.active}`;
      await tx`alter table public.indexed_term drop constraint indexed_term_pkey`;
      await tx`alter table public.indexed_term add primary key (slot, key, ordinal)`;
      await tx`create index owner_terms on public.indexed_term (slot, key, code)`;
      await tx`drop index if exists public.exact_term`;
      await tx`create index exact_term on public.indexed_term (slot, code, folded_digest, key)`;
    });

    const applied = await upgradeMeetingsOnline(db);
    expect(applied.changed).toBe(true);
    expect(applied.target).toBe(defaultGeneration20);

    const [ownerTerms] = await db`select to_regclass('public.owner_terms') is not null as present`;
    expect(ownerTerms.present).toBe(false);

    const [pk] = await db`select pg_get_indexdef(to_regclass('public.indexed_term_pkey')) as def`;
    expect(pk.def).toContain("(slot, key, code, ordinal)");

    const [exact] = await db`select pg_get_indexdef(to_regclass('public.exact_term')) as def`;
    expect(exact.def).toContain("split_part(key");
    expect(exact.def).toContain("WHERE (folded_digest IS NOT NULL)");
  });
});
