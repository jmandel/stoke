// My agenda Lists on real PostgreSQL 16 row-level security: each List lives in its
// owner's "user:<id>" scope, readable and writable only by that person's own session.
import { SQL } from "bun";
import type { TransactionSQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { initialize, scopedRead, seed } from "../store";
import { resolveAccess, userScope } from "../access";
import { adminRoster } from "../access/policy";
import { myAgendaListId, toMyAgendaList } from "../../meetings/agendaList";
import { CS_MEETING_LIST } from "../../meetings/model";
import { ScopedService } from "./index";
import { checkMyAgendaList } from "./meetingAgenda";

const url = process.env.ENGINE_TEST_DB;
const base = "http://localhost/fhir";
const A = "Practitioner/user-a", B = "Practitioner/user-b", ADMIN = "Practitioner/admin-1";
const MEETING = "whova-ev-test-202609";
const idA = myAgendaListId(A, MEETING);
const search = `List?code=${encodeURIComponent(CS_MEETING_LIST + "|meeting-my-agenda")}`;

const put = (path: string, body: any, headers: Record<string, string>) =>
  new Request(`${base}/${path}`, {
    method: "PUT",
    headers: { "content-type": "application/fhir+json", accept: "application/fhir+json", ...headers },
    body: JSON.stringify(body),
  });
const get = (path: string, headers: Record<string, string> = {}) =>
  new Request(`${base}/${path}`, { headers: { accept: "application/fhir+json", ...headers } });

describe.skipIf(!url)("My agenda Lists under per-user row-level security", () => {
  let db: SQL;
  let admin: SQL;
  let name: string;
  let service: ScopedService;

  beforeAll(async () => {
    const dsn = new URL(url!);
    name = "agenda_" + crypto.randomUUID().replaceAll("-", "");
    admin = new SQL(url!);
    await admin.unsafe("create database " + name);
    dsn.pathname = "/" + name;
    db = new SQL(dsn.href);
    await initialize(db);
    const appt = (id: string) => ({
      scope: "public",
      resource: {
        resourceType: "Appointment", id, status: "booked",
        participant: [{ status: "accepted", actor: { reference: A } }],
      },
    });
    await seed(db, [
      ...[A, B, ADMIN].map((p) => ({ scope: "public", resource: { resourceType: "Practitioner", id: p.slice(13), active: true } })),
      { scope: "public", resource: { resourceType: "Basic", id: MEETING, code: { text: "Meeting" } } },
      appt("s1"), appt("s2"), appt("s3"),
      // A private Appointment elsewhere must not be referenceable.
      { scope: "authority", resource: {
        resourceType: "Group", id: adminRoster.slice(6), active: true, actual: true, type: "practitioner",
        member: [{ entity: { reference: ADMIN } }],
      } },
    ]);
    service = new ScopedService(db, base, "test-pepper");
  });
  afterAll(async () => {
    await db?.close();
    await admin?.unsafe("drop database if exists " + name + " with (force)");
    await admin?.close();
  });

  const as = (who: string | undefined) => (req: Request) => service.handle(req, who, "picked");
  const total = async (who: string | undefined) => (await (await as(who)(get(search))).json()).total ?? (await (await as(who)(get(search))).json()).entry?.length ?? 0;

  test("user scopes: own undelegated session only; never anonymous, delegated or account-token principals", async () => {
    await db.begin(async (tx: TransactionSQL) => {
      const own = await resolveAccess(tx, { actor: A, practitioner: A, epoch: "1" });
      expect(own.scopes).toContain(userScope(A));
      expect(own.scopes.filter((s) => s.startsWith("user:"))).toEqual(["user:user-a"]);
      const other = await resolveAccess(tx, { actor: B, practitioner: B, epoch: "1" });
      expect(other.scopes).not.toContain(userScope(A));
      const adminAccess = await resolveAccess(tx, { actor: ADMIN, practitioner: ADMIN, epoch: "1" });
      expect(adminAccess.workspaceAdmin).toBe(true);
      expect(adminAccess.scopes.filter((s) => s.startsWith("user:"))).toEqual(["user:admin-1"]);
      expect((await resolveAccess(tx, null)).scopes).toEqual(["public"]);
      const delegated = await resolveAccess(tx, { actor: "Basic/tok", practitioner: A, epoch: "1", delegation: { scope: "public", issue: "Task/x" } });
      expect(delegated.scopes.some((s) => s.startsWith("user:"))).toBe(false);
      const accountToken = await resolveAccess(tx, { actor: "Basic/tok", practitioner: A, epoch: "1" });
      expect(accountToken.scopes.some((s) => s.startsWith("user:"))).toBe(false);
    });
    expect(userScope("user-a")).toBe("user:user-a");
    expect(() => userScope("Practitioner/../x")).toThrow();
  });

  test("A creates, reads (by id and by search) and updates their own List", async () => {
    const list = toMyAgendaList({ who: A, meetingId: MEETING, sessionIds: ["s2", "s1"] });
    const created = await as(A)(put("List/" + idA, list, { "if-none-match": "*" }));
    expect(created.status).toBe(201);
    expect(created.headers.get("etag")).toBe('W/"1"');
    expect(created.headers.get("cache-control")).toBe("private, no-store");
    const [row] = await db`select scope from resource where key=${"List/" + idA}`;
    expect(row.scope).toBe("user:user-a");
    const [prov] = await db`select scope from resource where kind='Provenance' and scope like 'user:%'`;
    expect(prov.scope).toBe("user:user-a");

    const read = await as(A)(get("List/" + idA));
    expect(read.status).toBe(200);
    const body = await read.json();
    expect(body.entry.map((e: any) => e.item.reference)).toEqual(["Appointment/s1", "Appointment/s2"]);
    expect(body.meta.versionId).toBe("1");
    expect(await total(A)).toBe(1);

    const updated = await as(A)(put("List/" + idA, toMyAgendaList({ who: A, meetingId: MEETING, sessionIds: ["s3"] }), { "if-match": 'W/"1"' }));
    expect(updated.status).toBe(200);
    expect(updated.headers.get("etag")).toBe('W/"2"');
  });

  test("B, anonymous and a workspace admin cannot see A's List (404 by id, 0 by search)", async () => {
    for (const who of [B, undefined, ADMIN]) {
      expect((await as(who)(get("List/" + idA))).status).toBe(404);
      expect(await total(who)).toBe(0);
    }
    // Same for a reader whose access was resolved for a delegated token.
    const seen = await scopedRead(
      db,
      (tx) => resolveAccess(tx, { actor: "Basic/tok", practitioner: A, epoch: "1", delegation: { scope: "public", issue: "Task/x" } }),
      async (tx) => tx`select key from resource where kind='List'`,
    );
    expect(seen.length).toBe(0);
    const own = await scopedRead(db, (tx) => resolveAccess(tx, { actor: A, practitioner: A, epoch: "1" }), async (tx) =>
      tx`select key from resource where kind='List'`);
    expect(own.map((r: any) => r.key)).toEqual(["List/" + idA]);
  });

  test("B cannot overwrite A's List; stale If-Match is 412; tokens and bad bodies are refused", async () => {
    const mine = toMyAgendaList({ who: A, meetingId: MEETING, sessionIds: ["s1"] });
    // B sending A's List (A's subject, A's id) or B's subject at A's id.
    expect((await as(B)(put("List/" + idA, mine, { "if-match": 'W/"2"' }))).status).toBe(403);
    expect((await as(B)(put("List/" + idA, { ...toMyAgendaList({ who: B, meetingId: MEETING, sessionIds: ["s1"] }), id: idA }, { "if-match": 'W/"2"' }))).status).toBe(403);
    expect((await as(undefined)(put("List/" + idA, mine, { "if-match": 'W/"2"' }))).status).toBeGreaterThanOrEqual(401);
    // Stale version.
    expect((await as(A)(put("List/" + idA, mine, { "if-match": 'W/"1"' }))).status).toBe(412);
    // Create over an existing List.
    expect((await as(A)(put("List/" + idA, mine, { "if-none-match": "*" }))).status).toBe(412);
    // No precondition.
    expect((await as(A)(put("List/" + idA, mine, {}))).status).toBe(428);
    // Agent tokens never write a personal agenda.
    const token = await as(A)(put("List/" + idA, mine, { "if-match": 'W/"2"', authorization: "Bearer jft_" + "a".repeat(43) }));
    expect(token.ok).toBe(false);
    // Unknown session, unknown meeting, extra elements, duplicates.
    expect((await as(A)(put("List/" + idA, toMyAgendaList({ who: A, meetingId: MEETING, sessionIds: ["nope"] }), { "if-match": 'W/"2"' }))).status).toBe(422);
    const ghost = toMyAgendaList({ who: A, meetingId: "whova-ev-ghost", sessionIds: [] });
    expect((await as(A)(put("List/" + ghost.id, ghost, { "if-none-match": "*" }))).status).toBe(422);
    expect((await as(A)(put("List/" + idA, { ...mine, title: "x" }, { "if-match": 'W/"2"' }))).status).toBe(422);
    expect((await as(A)(put("List/" + idA, { ...mine, entry: [...mine.entry!, ...mine.entry!] }, { "if-match": 'W/"2"' }))).status).toBe(422);
    // B's own List is independent and invisible to A.
    const theirs = toMyAgendaList({ who: B, meetingId: MEETING, sessionIds: ["s2"] });
    expect((await as(B)(put("List/" + theirs.id, theirs, { "if-none-match": "*" }))).status).toBe(201);
    expect(await total(A)).toBe(1);
    expect(await total(B)).toBe(1);
    expect((await as(A)(get("List/" + theirs.id))).status).toBe(404);
    // A's List is unchanged by every refused attempt.
    const after = await (await as(A)(get("List/" + idA))).json();
    expect(after.meta.versionId).toBe("2");
    expect(after.entry.map((e: any) => e.item.reference)).toEqual(["Appointment/s3"]);
  });
});

describe("My agenda writer: pure checks and no encryption", () => {
  test("canonical form and ownership", () => {
    const l = toMyAgendaList({ who: A, meetingId: MEETING, sessionIds: ["s2", "s1"] });
    expect(checkMyAgendaList(JSON.stringify(l), "List/" + idA, A).list).toEqual(l);
    expect(() => checkMyAgendaList(JSON.stringify(l), "List/" + idA, B)).toThrow();
    expect(() => checkMyAgendaList(JSON.stringify({ ...l, status: "retired" }), "List/" + idA, A)).toThrow();
    expect(() => checkMyAgendaList(JSON.stringify({ ...l, modifierExtension: [{ url: "x", valueString: "y" }] }), "List/" + idA, A)).toThrow();
  });
  test("no SESSION_SECRET or calendar crypto anywhere in the agenda path", () => {
    for (const f of ["./meetingAgenda.ts", "../../meetings/agendaList.ts", "../../../client/meetings/myAgenda.ts"]) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      expect(src).not.toContain("SESSION_SECRET");
      expect(src).not.toContain("calendar/crypto");
      expect(src).not.toContain("/api/meetings/agenda");
    }
  });
});
