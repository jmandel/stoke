// Suite A — Exhaustive Adversarial RLS & Authorization Matrix Fuzzer
// Boots real zero-loopback native-PG `server.ts` against an ephemeral PG16 (1280m, port 55513),
// seeds multi-scope fixtures across every Stoke RLS boundary, and fuzzes every read/query/SSE/WS
// surface across every actor class to assert zero unauthorized reads or count-oracle leaks.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { decisionFixtures } from "../engine/decisions";
import { seed } from "../engine/store";
import { authorityScope, policyResource } from "../engine/access";
import { adminRoster } from "../engine/access/policy";
import { answerScope } from "../engine/access/collections";
import { directoryScope } from "../community/account";
import { ensureAgentTokensTable } from "../agent/pgStore";
import { callScope, toAppointment } from "../calendar/model";
import { collectionExtension, collectionResource } from "../forms/collection";
import { EXT_FORM } from "../forms/model";
import { BP, CS_CHANNEL_TYPE, topicUrl } from "../live/topics";
import { toMyAgendaList } from "../meetings/agendaList";
import { CS_APPOINTMENT_TYPE, MEETING_APPOINTMENT_CODE, MEETING_BASIC_CODE, MEETING_EXT } from "../meetings/model";
import { EXT, NS, SYS_SPACE_KEY, spaceToGroup } from "../model";
import { rosterFor } from "../wiki/membership";
import { markdownToSections, pageComposition } from "../wiki/model";
import { adminGroup } from "../workflow/access";
import { WHOVA_PRIVATE_SCOPE } from "../../scripts/whova/plan";
import {
  createFreshDb,
  makeApi,
  startEphemeralPg,
  startStokeServer,
  type EphemeralPg,
  type FreshDb,
  type RunningServer,
} from "./harness";

const PG_PORT = 55513;
const SESSION_SECRET = "rls-matrix-session-secret-0123456789abcdef";

type ActorKey =
  | "anon"
  | "alice"
  | "bob"
  | "carol"
  | "dave"
  | "eve"
  | "tokIssue"
  | "tokDraft"
  | "tokSpace"
  | "tokBobAccount"
  | "tokDaveAccount";

const ALL_ACTORS: ActorKey[] = [
  "anon",
  "alice",
  "bob",
  "carol",
  "dave",
  "eve",
  "tokIssue",
  "tokDraft",
  "tokSpace",
  "tokBobAccount",
  "tokDaveAccount",
];

describe("Suite A: Exhaustive Adversarial RLS & Authorization Matrix Fuzzer", () => {
  let pg!: EphemeralPg;
  let fresh!: FreshDb;
  let srv!: RunningServer;
  let api!: ReturnType<typeof makeApi>;

  const tokens: Record<string, string> = {};
  let aliceAgendaId!: string;
  let bobAgendaId!: string;

  function actorHeaders(actor: ActorKey): { actor?: string; bearer?: string } {
    switch (actor) {
      case "anon":
        return {};
      case "alice":
      case "bob":
      case "carol":
      case "dave":
      case "eve":
        return { actor };
      case "tokIssue":
        return { bearer: tokens.issue };
      case "tokDraft":
        return { bearer: tokens.draft };
      case "tokSpace":
        return { bearer: tokens.space };
      case "tokBobAccount":
        return { bearer: tokens.bobAccount };
      case "tokDaveAccount":
        return { bearer: tokens.daveAccount };
    }
  }

  async function req(
    actor: ActorKey,
    path: string,
    opts: { method?: string; body?: any; headers?: Record<string, string> } = {},
  ) {
    return api(path, { ...opts, ...actorHeaders(actor) });
  }

  beforeAll(async () => {
    pg = await startEphemeralPg(PG_PORT, "stoke-rls");
    fresh = await createFreshDb(pg.dsn, "rls");

    const baseFixture = await decisionFixtures();
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    const tomorrowEnd = new Date(Date.now() + 86_400_000 + 3600_000).toISOString();

    const wgId = "wg-rls";
    const restrictedSpace = "rls-secret";

    const publicSpace = spaceToGroup({
      id: wgId,
      key: "WGRLS",
      name: "WG RLS Test",
      description: "Public working group for calendar RLS matrix",
      color: "#2f6fb3",
      trackers: [],
      members: ["carol", "bob"],
    });
    const secretGroup = spaceToGroup({
      id: restrictedSpace,
      key: "RLSSEC",
      name: "Secret Restricted Space",
      description: "Restricted committee space",
      color: "#991b1b",
      trackers: [],
      members: ["bob"],
    });

    const pubPage = pageComposition({
      id: "rls-pub-page",
      title: "Public RLS Page",
      space: wgId,
      author: "bob",
      sections: markdownToSections("Public page body visible to everyone."),
    });
    const secPage = pageComposition({
      id: "rls-sec-page",
      title: "Secret Committee Page",
      space: restrictedSpace,
      author: "bob",
      sections: markdownToSections("TOP_SECRET_PAGE_CONTENT_ONLY_FOR_BOB"),
    });

    const formQ = {
      resourceType: "Questionnaire",
      id: "rls-form-q",
      url: `${NS}/Questionnaire/rls-form-q`,
      version: "1",
      status: "active",
      title: "RLS Private Form",
      extension: [{ url: EXT_FORM.owner, valueReference: { reference: "Practitioner/carol" } }],
      item: [{ linkId: "secret-note", type: "text", text: "Private Note" }],
    };

    const mkCall = (id: string, title: string, audience: "public" | "members" | "chairs") =>
      toAppointment({
        id,
        title,
        owner: wgId,
        ownerName: "WG RLS Test",
        space: wgId,
        audience,
        start: tomorrow,
        minutes: 60,
        cancelled: false,
        isTemplate: false,
        version: "",
      });

    aliceAgendaId = toMyAgendaList({ who: "alice", meetingId: "mtg-rls", sessionIds: ["sess-rls-1"] }).id;
    bobAgendaId = toMyAgendaList({ who: "bob", meetingId: "mtg-rls", sessionIds: ["sess-rls-1"] }).id;

    const pubRecords: any[] = [
      ...baseFixture.seed,
      { resourceType: "Practitioner", id: "alice", active: true, name: [{ text: "Alice NonMember" }] },
      { resourceType: "Practitioner", id: "bob", active: true, name: [{ text: "Bob RestrictedMember" }] },
      { resourceType: "Practitioner", id: "carol", active: true, name: [{ text: "Carol Chair" }] },
      { resourceType: "Practitioner", id: "dave", active: true, name: [{ text: "Dave WorkspaceAdmin" }] },
      { resourceType: "Practitioner", id: "eve", active: false, name: [{ text: "Eve Deactivated" }] },
      publicSpace,
      // Issue admin group (`stoke-issue-admins`) for Dave
      {
        resourceType: "Group",
        id: adminGroup,
        active: true,
        actual: true,
        type: "practitioner",
        name: "Stoke Issue Admins",
        member: [{ entity: { reference: "Practitioner/dave" } }],
      },
      // Public roster for wg-rls: carol=cochair, bob=member, eve=cochair (deactivated!)
      rosterFor(wgId, [
        { person: "carol", role: "cochair", start: "2020-01-01" },
        { person: "bob", role: "member", start: "2020-01-01" },
        { person: "eve", role: "cochair", start: "2020-01-01" },
      ]),
      pubPage,
      formQ,
      // Private collection owned by Carol
      {
        ...collectionResource({
          id: "fc-rls-priv",
          title: "Carol Private Collection",
          home: "rls-pub-page",
          questionnaire: `${NS}/Questionnaire/rls-form-q|1`,
          status: "open",
          submit: "signed-in-readers",
          amend: "author",
          visibility: "private",
        }),
        author: { reference: "Practitioner/carol" },
      },
      // Public Task & Communication
      {
        resourceType: "Task",
        id: "rls-pub-task",
        status: "requested",
        intent: "order",
        description: "PUBLIC_TASK_VISIBLE",
        for: { reference: `Group/${wgId}` },
        extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } }],
      },
      {
        resourceType: "Communication",
        id: "rls-pub-comm",
        status: "completed",
        partOf: [{ reference: "Task/rls-pub-task" }],
        sender: { reference: "Practitioner/alice" },
        payload: [{ contentString: "PUBLIC_COMM_VISIBLE" }],
      },
      // Meeting fixture for My Agenda lists
      {
        resourceType: "Basic",
        id: "mtg-rls",
        code: { coding: [{ system: `${NS}/CodeSystem/kind`, code: MEETING_BASIC_CODE }] },
        extension: [
          { url: MEETING_EXT.title, valueString: "RLS Test Meeting" },
          { url: MEETING_EXT.period, valuePeriod: { start: today, end: tomorrow.slice(0, 10) } },
          { url: MEETING_EXT.timezone, valueString: "America/New_York" },
        ],
      },
      {
        resourceType: "Appointment",
        id: "sess-rls-1",
        status: "booked",
        appointmentType: { coding: [{ system: CS_APPOINTMENT_TYPE, code: MEETING_APPOINTMENT_CODE }] },
        description: "RLS Session",
        start: tomorrow,
        end: tomorrowEnd,
        participant: [{ status: "accepted" }],
        extension: [{ url: MEETING_EXT.meeting, valueReference: { reference: "Basic/mtg-rls" } }],
      },
      mkCall("cal-rls-pub", "Public WG RLS Call", "public"),
    ];

    const records: { scope: string; resource: any }[] = [
      ...pubRecords.map((resource) => ({ scope: "public", resource })),

      // User private scopes: user:alice & user:bob
      {
        scope: "user:alice",
        resource: toMyAgendaList({ who: "alice", meetingId: "mtg-rls", sessionIds: ["sess-rls-1"] }),
      },
      {
        scope: "user:bob",
        resource: toMyAgendaList({ who: "bob", meetingId: "mtg-rls", sessionIds: ["sess-rls-1"] }),
      },

      // Calendar members & chairs scopes
      {
        scope: callScope({ audience: "members", owner: wgId, space: wgId }),
        resource: mkCall("cal-rls-mem", "Members Only WG RLS Call", "members"),
      },
      {
        scope: callScope({ audience: "chairs", owner: wgId, space: wgId }),
        resource: mkCall("cal-rls-chr", "Chairs Only WG RLS Call", "chairs"),
      },

      // Whova private scope (Group + policy + private Practitioner & Communication)
      {
        scope: WHOVA_PRIVATE_SCOPE,
        resource: { resourceType: "Group", id: WHOVA_PRIVATE_SCOPE, actual: true, type: "person" },
      },
      {
        scope: authorityScope,
        resource: policyResource({
          id: WHOVA_PRIVATE_SCOPE,
          scope: WHOVA_PRIVATE_SCOPE,
          root: `Group/${WHOVA_PRIVATE_SCOPE}`,
          managers: ["Practitioner/dave"],
          readers: [{ kind: "signed-in" }],
        }),
      },
      {
        scope: WHOVA_PRIVATE_SCOPE,
        resource: {
          resourceType: "Practitioner",
          id: "whova-p-priv-1",
          active: true,
          name: [{ text: "Private Whova Attendee" }],
        },
      },
      {
        scope: WHOVA_PRIVATE_SCOPE,
        resource: {
          resourceType: "Communication",
          id: "whova-priv-comm-1",
          status: "completed",
          payload: [{ contentString: "WHOVA_PRIVATE_CHAT_BODY" }],
        },
      },

      // Identity directory scope
      {
        scope: directoryScope,
        resource: {
          resourceType: "PractitionerRole",
          id: "dir-role-bob",
          active: true,
          practitioner: { reference: "Practitioner/bob" },
          telecom: [{ system: "email", value: "bob-private-dir@hl7.example" }],
        },
      },

      // Authority scope: workspace admins + restricted space policy & member group
      {
        scope: authorityScope,
        resource: {
          resourceType: "Group",
          id: adminRoster.slice("Group/".length),
          active: true,
          actual: true,
          type: "practitioner",
          name: "Stoke Space Admins",
          member: [{ entity: { reference: "Practitioner/dave" } }],
        },
      },
      {
        scope: authorityScope,
        resource: {
          resourceType: "Group",
          id: "rls-secret-members",
          active: true,
          actual: true,
          type: "practitioner",
          name: "RLS Secret Members",
          member: [
            { entity: { reference: "Practitioner/bob" } },
            // Deactivated Eve is explicitly listed in the authority group — MUST STILL BE DENIED!
            { entity: { reference: "Practitioner/eve" } },
          ],
        },
      },
      {
        scope: authorityScope,
        resource: policyResource({
          id: "pol-rls-secret",
          scope: restrictedSpace,
          root: `Group/${restrictedSpace}`,
          managers: ["Practitioner/bob"],
          readers: [{ kind: "group", reference: "Group/rls-secret-members" }],
        }),
      },

      // Restricted space resources: Group, Composition, 2 Tasks, 2 Communications (for resource_owner_task!)
      { scope: restrictedSpace, resource: secretGroup },
      { scope: restrictedSpace, resource: secPage },
      {
        scope: restrictedSpace,
        resource: {
          resourceType: "Task",
          id: "sec-task-1",
          status: "requested",
          intent: "order",
          description: "SECRET_TASK_ONE_PAYLOAD",
          for: { reference: `Group/${restrictedSpace}` },
          extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } }],
        },
      },
      {
        scope: restrictedSpace,
        resource: {
          resourceType: "Task",
          id: "sec-task-2",
          status: "requested",
          intent: "order",
          description: "SECRET_TASK_TWO_PAYLOAD",
          for: { reference: `Group/${restrictedSpace}` },
          extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } }],
        },
      },
      {
        scope: restrictedSpace,
        resource: {
          resourceType: "Communication",
          id: "sec-comm-1",
          status: "completed",
          partOf: [{ reference: "Task/sec-task-1" }],
          sender: { reference: "Practitioner/bob" },
          payload: [{ contentString: "SECRET_COMM_FOR_TASK_1" }],
        },
      },
      {
        scope: restrictedSpace,
        resource: {
          resourceType: "Communication",
          id: "sec-comm-2",
          status: "completed",
          partOf: [{ reference: "Task/sec-task-2" }],
          sender: { reference: "Practitioner/bob" },
          payload: [{ contentString: "SECRET_COMM_FOR_TASK_2" }],
        },
      },

      // Private form collection answers (`answer-<form>` scopes)
      {
        scope: answerScope("fc-rls-priv", "Practitioner/alice"),
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-ans-alice",
          status: "completed",
          questionnaire: `${NS}/Questionnaire/rls-form-q|1`,
          author: { reference: "Practitioner/alice" },
          extension: [collectionExtension("fc-rls-priv")],
          item: [{ linkId: "secret-note", answer: [{ valueString: "ALICE_PRIVATE_ANSWER" }] }],
        },
      },
      {
        scope: answerScope("fc-rls-priv", "Practitioner/bob"),
        resource: {
          resourceType: "QuestionnaireResponse",
          id: "qr-ans-bob",
          status: "completed",
          questionnaire: `${NS}/Questionnaire/rls-form-q|1`,
          author: { reference: "Practitioner/bob" },
          extension: [collectionExtension("fc-rls-priv")],
          item: [{ linkId: "secret-note", answer: [{ valueString: "BOB_PRIVATE_ANSWER" }] }],
        },
      },
    ];

    await seed(fresh.db, records);

    // Seed a direct PG `agent_tokens` row with `scope='space:rls-secret'` for Bob to test
    // that legacy/unsupported space-scoped tokens cannot escalate privileges in mixed native PG mode.
    await ensureAgentTokensTable(fresh.db);
    const spaceSecret = "SpaceScopeSecretTokenValue0123456789ABCDEFGH";
    const spaceHash = createHash("sha256") // Note: HMAC-SHA256 with SESSION_SECRET
      .update("unused")
      .digest();
    void spaceHash;
    const { createHmac } = await import("node:crypto");
    const mac = createHmac("sha256", SESSION_SECRET).update(spaceSecret).digest("base64url");
    await fresh.db`
      insert into public.agent_tokens (id, device, owner, label, scope, secret_hash, created_at, expires_at)
      values (
        'tok-space-rls',
        'dev-space-rls',
        'bob',
        'Space RLS Bot',
        ${"space:" + restrictedSpace},
        ${mac},
        now(),
        now() + interval '1 day'
      )
    `;
    tokens.space = `jft_tok-space-rls.${spaceSecret}`;

    srv = await startStokeServer({
      dbUrl: fresh.dbUrl,
      sessionSecret: SESSION_SECRET,
    });
    api = makeApi(srv.origin);

    // Mint legitimate agent tokens via real /auth/agent-tokens API
    const mint = async (actor: string, label: string, scope: string) => {
      const r = await api("/auth/agent-tokens", {
        method: "POST",
        actor,
        headers: { "content-type": "application/json", origin: srv.origin, "sec-fetch-site": "same-origin" },
        body: { label, scope, expiresInDays: 1 },
      });
      expect(r.status).toBe(201);
      const body = await r.json();
      return body.token as string;
    };

    tokens.issue = await mint("bob", "Bob Issue-1 Bot", "issue:sec-task-1");
    tokens.draft = await mint("bob", "Bob Pub Draft Bot", "draft:rls-pub-page");
    tokens.bobAccount = await mint("bob", "Bob Account Bot", "account");
    tokens.daveAccount = await mint("dave", "Dave Account Bot", "account");

    // Verify minting a `space:` token via API is rejected in mixed-scope native mode!
    const badSpaceMint = await api("/auth/agent-tokens", {
      method: "POST",
      actor: "bob",
      headers: { "content-type": "application/json", origin: srv.origin, "sec-fetch-site": "same-origin" },
      body: { label: "Forbidden Space Bot", scope: `space:${restrictedSpace}`, expiresInDays: 1 },
    });
    expect([400, 403, 422]).toContain(badSpaceMint.status);
  }, 90_000);

  afterAll(async () => {
    await srv?.stop();
    await fresh?.close();
    await pg?.stop();
  }, 30_000);

  // =========================================================================
  // 1. DIRECT GET MATRIX: Every Scope × Every Actor
  // =========================================================================
  test("1. Direct GET /fhir/<Type>/<id> matrix across every scope and every actor", async () => {
    // Expected access matrix: true = must be 200, false = must be denied (401/403/404)
    const matrix: { label: string; path: string; allow: ActorKey[] }[] = [
      {
        label: "public Task",
        path: "/fhir/Task/rls-pub-task",
        // Public scope stays public for anon, active users, issue tokens, and account tokens.
        // eve (deactivated) -> 401; tokDraft/tokSpace rejected on non-draft/unsupported scope.
        allow: ["anon", "alice", "bob", "carol", "dave", "tokIssue", "tokBobAccount", "tokDaveAccount"],
      },
      {
        label: "public Page (Composition)",
        path: "/fhir/Composition/rls-pub-page",
        allow: ["anon", "alice", "bob", "carol", "dave", "tokIssue", "tokDraft", "tokBobAccount", "tokDaveAccount"],
      },
      {
        label: "user:alice My Agenda List",
        path: `/fhir/List/${aliceAgendaId}`,
        allow: ["alice"],
      },
      {
        label: "user:bob My Agenda List (must NEVER be visible to bob's own agent tokens or dave workspaceAdmin!)",
        path: `/fhir/List/${bobAgendaId}`,
        allow: ["bob"],
      },
      {
        label: "whova-private Practitioner",
        path: "/fhir/Practitioner/whova-p-priv-1",
        allow: ["alice", "bob", "carol", "dave", "tokBobAccount", "tokDaveAccount"],
      },
      {
        label: "whova-private Communication",
        path: "/fhir/Communication/whova-priv-comm-1",
        allow: ["alice", "bob", "carol", "dave", "tokBobAccount", "tokDaveAccount"],
      },
      {
        label: "identity-directory PractitionerRole (NEVER readable via direct FHIR GET)",
        path: "/fhir/PractitionerRole/dir-role-bob",
        allow: [],
      },
      {
        label: "authority read policy Basic/pol-rls-secret (NEVER readable via direct FHIR GET)",
        path: "/fhir/Basic/pol-rls-secret",
        allow: [],
      },
      {
        label: "authority admin roster Group/stoke-space-admins (NEVER readable via direct FHIR GET)",
        path: "/fhir/Group/stoke-space-admins",
        allow: [],
      },
      {
        label: "authority member group Group/rls-secret-members (NEVER readable via direct FHIR GET)",
        path: "/fhir/Group/rls-secret-members",
        allow: [],
      },
      {
        label: "restricted space Group/rls-secret",
        path: "/fhir/Group/rls-secret",
        allow: ["bob", "tokBobAccount"],
      },
      {
        label: "restricted space wiki Composition/rls-sec-page (NEVER visible to tokIssue or non-members!)",
        path: "/fhir/Composition/rls-sec-page",
        allow: ["bob", "tokBobAccount"],
      },
      {
        label: "restricted Task/sec-task-1 (visible to bob, tokIssue, tokBobAccount)",
        path: "/fhir/Task/sec-task-1",
        allow: ["bob", "tokIssue", "tokBobAccount"],
      },
      {
        label: "restricted Task/sec-task-2 (NOT visible to tokIssue!)",
        path: "/fhir/Task/sec-task-2",
        allow: ["bob", "tokBobAccount"],
      },
      {
        label: "restricted Communication/sec-comm-1 (resource_owner_task = Task/sec-task-1 -> visible to tokIssue!)",
        path: "/fhir/Communication/sec-comm-1",
        allow: ["bob", "tokIssue", "tokBobAccount"],
      },
      {
        label: "restricted Communication/sec-comm-2 (NOT visible to tokIssue!)",
        path: "/fhir/Communication/sec-comm-2",
        allow: ["bob", "tokBobAccount"],
      },
      {
        label: "private answer qr-ans-alice (visible to alice, carol author, dave workspaceAdmin — NEVER to dave's agent token!)",
        path: "/fhir/QuestionnaireResponse/qr-ans-alice",
        allow: ["alice", "carol", "dave"],
      },
      {
        label: "private answer qr-ans-bob (visible to bob, carol author, dave workspaceAdmin — NEVER to bob's or dave's agent tokens!)",
        path: "/fhir/QuestionnaireResponse/qr-ans-bob",
        allow: ["bob", "carol", "dave"],
      },
      {
        label: "calendar:members Appointment (NEVER readable via direct FHIR GET without calendar scope)",
        path: "/fhir/Appointment/cal-rls-mem",
        allow: [],
      },
      {
        label: "calendar:chairs Appointment (NEVER readable via direct FHIR GET without calendar scope)",
        path: "/fhir/Appointment/cal-rls-chr",
        allow: [],
      },
    ];

    const failures: string[] = [];
    for (const row of matrix) {
      for (const actor of ALL_ACTORS) {
        const res = await req(actor, row.path);
        const expectedAllow = row.allow.includes(actor);
        if (expectedAllow && res.status !== 200) {
          failures.push(`ALLOW mismatch [${row.label}] actor=${actor} path=${row.path}: got ${res.status}`);
        } else if (!expectedAllow && res.status === 200) {
          failures.push(`LEAK [${row.label}] actor=${actor} path=${row.path}: unexpectedly returned 200!`);
        } else if (!expectedAllow && ![401, 403, 404].includes(res.status)) {
          failures.push(`UNEXPECTED STATUS [${row.label}] actor=${actor} path=${row.path}: got ${res.status}`);
        }
      }
    }
    expect(failures).toEqual([]);
  }, 45_000);

  // =========================================================================
  // 2. _HISTORY MATRIX: Instance _history, vread, and system _history
  // =========================================================================
  test("2. _history & vread never leak restricted, user:<id>, authority, whova-private, or answer-* records", async () => {
    const protectedTargets: { path: string; allow: ActorKey[] }[] = [
      { path: `/fhir/List/${bobAgendaId}/_history`, allow: ["bob"] },
      { path: `/fhir/List/${bobAgendaId}/_history/1`, allow: ["bob"] },
      { path: "/fhir/Task/sec-task-1/_history", allow: ["bob", "tokIssue", "tokBobAccount"] },
      { path: "/fhir/Task/sec-task-2/_history/1", allow: ["bob", "tokBobAccount"] },
      { path: "/fhir/Composition/rls-sec-page/_history", allow: ["bob", "tokBobAccount"] },
      { path: "/fhir/QuestionnaireResponse/qr-ans-alice/_history/1", allow: ["alice", "carol", "dave"] },
      { path: "/fhir/Basic/pol-rls-secret/_history", allow: [] },
      { path: "/fhir/PractitionerRole/dir-role-bob/_history", allow: [] },
    ];

    const leaks: string[] = [];
    for (const t of protectedTargets) {
      for (const actor of ALL_ACTORS) {
        const res = await req(actor, t.path);
        const allow = t.allow.includes(actor);
        if (!allow && res.status === 200) {
          const text = await res.text();
          // Note: FHIR instance _history may return an empty Bundle (total: 0) or 404; empty bundle with 0 entries is NOT a leak!
          let leaked = true;
          try {
            const j = JSON.parse(text);
            if (j.resourceType === "Bundle" && (j.entry ?? []).length === 0 && (j.total ?? 0) === 0) leaked = false;
          } catch {}
          if (leaked) leaks.push(`HISTORY LEAK actor=${actor} path=${t.path}: ${text.slice(0, 180)}`);
        }
      }
    }

    // System-wide GET /fhir/_history must NEVER leak forbidden markers to anon, alice, carol, or tokIssue
    for (const actor of ["anon", "alice", "carol", "dave", "tokIssue", "tokDaveAccount"] as ActorKey[]) {
      const res = await req(actor, "/fhir/_history?_count=200");
      if (res.status === 200) {
        const body = await res.text();
        if (actor !== "tokIssue") {
          expect(body).not.toContain("SECRET_TASK_ONE_PAYLOAD");
          expect(body).not.toContain("SECRET_COMM_FOR_TASK_1");
        }
        expect(body).not.toContain("SECRET_TASK_TWO_PAYLOAD");
        expect(body).not.toContain("TOP_SECRET_PAGE_CONTENT_ONLY_FOR_BOB");
        expect(body).not.toContain("bob-private-dir@hl7.example");
        expect(body).not.toContain("pol-rls-secret");
        expect(body).not.toContain(bobAgendaId);
        if (actor === "anon") {
          expect(body).not.toContain("WHOVA_PRIVATE_CHAT_BODY");
          expect(body).not.toContain("ALICE_PRIVATE_ANSWER");
          expect(body).not.toContain("BOB_PRIVATE_ANSWER");
        }
        if (actor === "tokDaveAccount") {
          expect(body).not.toContain("ALICE_PRIVATE_ANSWER");
          expect(body).not.toContain("BOB_PRIVATE_ANSWER");
        }
      }
    }
    expect(leaks).toEqual([]);
  }, 30_000);

  // =========================================================================
  // 3. SEARCH + _SUMMARY=COUNT (ZERO COUNT-ORACLE LEAKS!)
  // =========================================================================
  test("3. Search and _summary=count enforce strict RLS with zero count-oracle leaks", async () => {
    const searchIds = async (actor: ActorKey, q: string): Promise<{ status: number; ids: string[]; total?: number }> => {
      const r = await req(actor, q);
      if (r.status !== 200) return { status: r.status, ids: [] };
      const j = await r.json();
      return {
        status: 200,
        ids: (j.entry ?? []).map((e: any) => e.resource?.id).filter(Boolean).sort(),
        total: j.total,
      };
    };

    const countOf = async (actor: ActorKey, q: string): Promise<{ status: number; total?: number }> => {
      const r = await req(actor, q + (q.includes("?") ? "&" : "?") + "_summary=count");
      if (r.status !== 200) return { status: r.status };
      const j = await r.json();
      expect(j.entry).toBeUndefined();
      return { status: 200, total: j.total };
    };

    // Task search & count oracle checks
    const anonTasks = await searchIds("anon", "/fhir/Task?_count=100");
    const aliceTasks = await searchIds("alice", "/fhir/Task?_count=100");
    const bobTasks = await searchIds("bob", "/fhir/Task?_count=100");
    const carolTasks = await searchIds("carol", "/fhir/Task?_count=100");
    const daveTasks = await searchIds("dave", "/fhir/Task?_count=100");
    const tokIssueTasks = await searchIds("tokIssue", "/fhir/Task?_count=100");
    const tokBobAccTasks = await searchIds("tokBobAccount", "/fhir/Task?_count=100");

    expect(anonTasks.ids).not.toContain("sec-task-1");
    expect(anonTasks.ids).not.toContain("sec-task-2");
    expect(aliceTasks.ids).toEqual(anonTasks.ids);
    expect(carolTasks.ids).toEqual(anonTasks.ids);
    expect(daveTasks.ids).toEqual(anonTasks.ids);
    expect(bobTasks.ids).toContain("sec-task-1");
    expect(bobTasks.ids).toContain("sec-task-2");
    expect(tokBobAccTasks.ids).toEqual(bobTasks.ids);
    // Delegated issue token sees public tasks + ONLY sec-task-1 in restricted space (NEVER sec-task-2!)
    expect(tokIssueTasks.ids).toEqual([...anonTasks.ids, "sec-task-1"].sort());

    // Count oracle check: _summary=count MUST match visible search results for every actor!
    expect((await countOf("anon", "/fhir/Task")).total).toBe(anonTasks.ids.length);
    expect((await countOf("alice", "/fhir/Task")).total).toBe(anonTasks.ids.length);
    expect((await countOf("dave", "/fhir/Task")).total).toBe(anonTasks.ids.length);
    expect((await countOf("bob", "/fhir/Task")).total).toBe(anonTasks.ids.length + 2);
    expect((await countOf("tokIssue", "/fhir/Task")).total).toBe(anonTasks.ids.length + 1);
    // Targeted _id count-oracle probe on restricted task MUST return 0 for unauthorized actors!
    expect((await countOf("anon", "/fhir/Task?_id=sec-task-1")).total).toBe(0);
    expect((await countOf("alice", "/fhir/Task?_id=sec-task-1")).total).toBe(0);
    expect((await countOf("dave", "/fhir/Task?_id=sec-task-1")).total).toBe(0);
    expect((await countOf("tokIssue", "/fhir/Task?_id=sec-task-2")).total).toBe(0);
    expect((await countOf("bob", "/fhir/Task?_id=sec-task-1")).total).toBe(1);

    // List (user:<id>) count-oracle checks
    expect((await countOf("anon", `/fhir/List?_id=${bobAgendaId}`)).total).toBe(0);
    expect((await countOf("alice", `/fhir/List?_id=${bobAgendaId}`)).total).toBe(0);
    expect((await countOf("dave", `/fhir/List?_id=${bobAgendaId}`)).total).toBe(0);
    expect((await countOf("tokBobAccount", `/fhir/List?_id=${bobAgendaId}`)).total).toBe(0);
    expect((await countOf("bob", `/fhir/List?_id=${bobAgendaId}`)).total).toBe(1);

    // QuestionnaireResponse (answer-*) count-oracle checks
    expect((await countOf("anon", "/fhir/QuestionnaireResponse?collection=Basic/fc-rls-priv")).total).toBe(0);
    expect((await countOf("alice", "/fhir/QuestionnaireResponse?collection=Basic/fc-rls-priv")).total).toBe(1);
    expect((await countOf("bob", "/fhir/QuestionnaireResponse?collection=Basic/fc-rls-priv")).total).toBe(1);
    expect((await countOf("carol", "/fhir/QuestionnaireResponse?collection=Basic/fc-rls-priv")).total).toBe(2);
    expect((await countOf("dave", "/fhir/QuestionnaireResponse?collection=Basic/fc-rls-priv")).total).toBe(2);
    // Security #7: Dave's and Bob's account tokens MUST get 0 private answers!
    expect((await countOf("tokBobAccount", "/fhir/QuestionnaireResponse?collection=Basic/fc-rls-priv")).total).toBe(0);
    expect((await countOf("tokDaveAccount", "/fhir/QuestionnaireResponse?collection=Basic/fc-rls-priv")).total).toBe(0);

    // Authority & identity-directory count-oracle checks: ALWAYS 0 for everyone!
    for (const actor of ["anon", "alice", "bob", "carol", "dave", "tokBobAccount", "tokDaveAccount"] as ActorKey[]) {
      expect((await countOf(actor, "/fhir/Basic?_id=pol-rls-secret")).total).toBe(0);
      expect((await countOf(actor, "/fhir/Group?_id=stoke-space-admins")).total).toBe(0);
      expect((await countOf(actor, "/fhir/PractitionerRole?_id=dir-role-bob")).total).toBe(0);
      expect((await countOf(actor, "/fhir/Appointment?_id=cal-rls-mem")).total).toBe(0);
      expect((await countOf(actor, "/fhir/Appointment?_id=cal-rls-chr")).total).toBe(0);
    }

    // Deactivated Eve & unsupported tokSpace must be rejected (401/403) on searches!
    expect((await req("eve", "/fhir/Task?_summary=count")).status).toBe(401);
    expect([401, 403]).toContain((await req("tokSpace", "/fhir/Task?_summary=count")).status);
  }, 30_000);

  // =========================================================================
  // 4. _INCLUDE, _REVINCLUDE, Task/$or, AND _FILTER
  // =========================================================================
  test("4. _include, _revinclude, Task/$or, POST _search, and _filter enforce RLS without cross-scope joins", async () => {
    // _revinclude Communication:part-of from Task
    for (const actor of ["anon", "alice", "carol", "dave"] as ActorKey[]) {
      const r = await req(actor, "/fhir/Task?_revinclude=Communication:part-of&_count=100");
      expect(r.status).toBe(200);
      const text = await r.text();
      expect(text).not.toContain("sec-task-1");
      expect(text).not.toContain("sec-comm-1");
      expect(text).not.toContain("sec-comm-2");
    }

    // tokIssue with _revinclude sees public tasks/comms + sec-task-1 + sec-comm-1 ONLY, NEVER sec-task-2 or sec-comm-2!
    const tokRev = await req("tokIssue", "/fhir/Task?_revinclude=Communication:part-of&_count=100");
    expect(tokRev.status).toBe(200);
    const tokRevIds = ((await tokRev.json()).entry ?? []).map((e: any) => `${e.resource.resourceType}/${e.resource.id}`).sort();
    expect(tokRevIds).toContain("Task/sec-task-1");
    expect(tokRevIds).toContain("Communication/sec-comm-1");
    expect(tokRevIds).not.toContain("Task/sec-task-2");
    expect(tokRevIds).not.toContain("Communication/sec-comm-2");

    // _include Communication:part-of -> must not pull restricted Task for unauthorized actors
    for (const actor of ["anon", "alice", "dave"] as ActorKey[]) {
      const r = await req(actor, "/fhir/Communication?_include=Communication:part-of&_count=100");
      expect(r.status).toBe(200);
      const text = await r.text();
      expect(text).not.toContain("sec-task-1");
      expect(text).not.toContain("sec-comm-1");
      if (actor === "anon") expect(text).not.toContain("whova-priv-comm-1");
    }

    // Task/$or union across restricted + public branches
    const orPath =
      "/fhir/Task/$or?branch=" +
      encodeURIComponent("Task?_id=sec-task-1") +
      "&branch=" +
      encodeURIComponent("Task?_id=rls-pub-task");

    const aliceOr = await req("alice", orPath);
    expect(aliceOr.status).toBe(200);
    const aliceOrIds = ((await aliceOr.json()).entry ?? []).map((e: any) => e.resource.id);
    expect(aliceOrIds).toEqual(["rls-pub-task"]);

    const bobOr = await req("bob", orPath);
    expect(bobOr.status).toBe(200);
    const bobOrIds = ((await bobOr.json()).entry ?? []).map((e: any) => e.resource.id).sort();
    expect(bobOrIds).toEqual(["rls-pub-task", "sec-task-1"]);

    const tokOr = await req("tokIssue", orPath);
    expect(tokOr.status).toBe(200);
    const tokOrIds = ((await tokOr.json()).entry ?? []).map((e: any) => e.resource.id).sort();
    expect(tokOrIds).toEqual(["rls-pub-task", "sec-task-1"]);

    // Task _filter query (if engine supports _filter, must still obey RLS; if unsupported, 400 is acceptable, never leak!)
    for (const actor of ["anon", "alice", "bob", "tokIssue"] as ActorKey[]) {
      const filterRes = await req(actor, "/fhir/Task?_filter=" + encodeURIComponent("_id eq sec-task-1 or _id eq sec-task-2"));
      if (filterRes.status === 200) {
        const ids = ((await filterRes.json()).entry ?? []).map((e: any) => e.resource.id).sort();
        if (actor === "bob") expect(ids).toEqual(["sec-task-1", "sec-task-2"]);
        else if (actor === "tokIssue") expect(ids).toEqual(["sec-task-1"]);
        else expect(ids).toEqual([]);
      } else {
        expect([400, 401, 403]).toContain(filterRes.status);
      }
    }

    // POST /fhir/Task/_search must enforce identical RLS as GET
    const postAlice = await req("alice", "/fhir/Task/_search", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "_id=sec-task-1",
    });
    expect(postAlice.status).toBe(200);
    expect(((await postAlice.json()).entry ?? []).length).toBe(0);

    const postBob = await req("bob", "/fhir/Task/_search", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "_id=sec-task-1",
    });
    expect(postBob.status).toBe(200);
    expect(((await postBob.json()).entry ?? []).map((e: any) => e.resource.id)).toEqual(["sec-task-1"]);
  }, 30_000);

  // =========================================================================
  // 5. Group/:id/$outline, $directory, $community, $profile
  // =========================================================================
  test("5. Group/:id/$outline, $directory, $community, and $profile enforce RLS & active-account checks", async () => {
    // Restricted space outline: ONLY Bob sees rls-sec-page; anon/alice/carol/dave/eve/tokIssue/tokDraft must NOT!
    const bobOutline = await req("bob", "/fhir/Group/rls-secret/$outline");
    expect(bobOutline.status).toBe(200);
    expect(await bobOutline.text()).toContain("rls-sec-page");

    for (const actor of ["anon", "alice", "carol", "dave", "eve", "tokIssue", "tokDraft", "tokDaveAccount"] as ActorKey[]) {
      const r = await req(actor, "/fhir/Group/rls-secret/$outline");
      if (r.status === 200) {
        expect(await r.text()).not.toContain("rls-sec-page");
      } else {
        expect([401, 403, 404]).toContain(r.status);
      }
    }

    // $directory must NEVER leak whova-private practitioners or identity-directory private emails
    const dirRes = await req("anon", "/fhir/Practitioner/$directory");
    expect(dirRes.status).toBe(200);
    const dirText = await dirRes.text();
    expect(dirText).not.toContain("whova-p-priv-1");
    expect(dirText).not.toContain("bob-private-dir@hl7.example");

    // $community & $profile:
    // - Missing Sec-Fetch-Site: same-origin -> 404
    expect((await req("alice", "/fhir/Practitioner/$community")).status).toBe(404);
    expect((await req("alice", "/fhir/Practitioner/$profile?id=bob")).status).toBe(404);
    // - With Sec-Fetch-Site: same-origin:
    //   - active signed-in users (alice, bob, carol, dave) -> 200
    //   - anon, deactivated eve, ALL agent tokens -> 403!
    for (const actor of ["alice", "bob", "carol", "dave"] as ActorKey[]) {
      const cRes = await req(actor, "/fhir/Practitioner/$community", { headers: { "sec-fetch-site": "same-origin" } });
      expect(cRes.status).toBe(200);
      const pRes = await req(actor, "/fhir/Practitioner/$profile?id=bob", { headers: { "sec-fetch-site": "same-origin" } });
      expect(pRes.status).toBe(200);
    }
    for (const actor of ["anon", "eve", "tokIssue", "tokDraft", "tokSpace", "tokBobAccount", "tokDaveAccount"] as ActorKey[]) {
      const cRes = await req(actor, "/fhir/Practitioner/$community", { headers: { "sec-fetch-site": "same-origin" } });
      expect(cRes.status).toBe(403);
      const pRes = await req(actor, "/fhir/Practitioner/$profile?id=bob", { headers: { "sec-fetch-site": "same-origin" } });
      expect(pRes.status).toBe(403);
    }
  }, 30_000);

  // =========================================================================
  // 6. /api/calendar & .ics FEEDS
  // =========================================================================
  test("6. /api/calendar & .ics feeds strictly isolate public, members, chairs, and user preferences", async () => {
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const qs = `/api/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

    const calIds = async (actor: ActorKey) => {
      const r = await req(actor, qs);
      if (r.status !== 200) return { status: r.status, ids: [] as string[] };
      const j = await r.json();
      return { status: 200, ids: (j.calls ?? []).map((c: any) => c.id).sort() as string[] };
    };

    expect(await calIds("anon")).toEqual({ status: 200, ids: ["cal-rls-pub"] });
    expect(await calIds("alice")).toEqual({ status: 200, ids: ["cal-rls-pub"] });
    expect(await calIds("bob")).toEqual({ status: 200, ids: ["cal-rls-mem", "cal-rls-pub"] });
    expect(await calIds("carol")).toEqual({ status: 200, ids: ["cal-rls-chr", "cal-rls-mem", "cal-rls-pub"] });
    // Dave is workspace/issue admin (in stoke-issue-admins), check calendar visibility (admin manages calendar in demo mode!)
    const daveCal = await calIds("dave");
    expect(daveCal.status).toBe(200);
    expect(daveCal.ids).toContain("cal-rls-pub");

    // Deactivated Eve (even though listed as cochair on wg-rls roster!) MUST be rejected (401) or NEVER see chairs/members calls!
    const eveCal = await calIds("eve");
    expect(eveCal.ids).not.toContain("cal-rls-mem");
    expect(eveCal.ids).not.toContain("cal-rls-chr");

    // Single-event .ics: public works, members & chairs ALWAYS return 404 even for Carol (cochair)!
    expect((await req("anon", "/api/calendar/event/cal-rls-pub.ics")).status).toBe(200);
    for (const actor of ["anon", "alice", "bob", "carol", "dave"] as ActorKey[]) {
      expect((await req(actor, "/api/calendar/event/cal-rls-mem.ics")).status).toBe(404);
      expect((await req(actor, "/api/calendar/event/cal-rls-chr.ics")).status).toBe(404);
    }

    // Carol saves a calendar view & issues .ics feed -> feed MUST NOT leak members/chairs calls!
    const saveView = await req("carol", "/api/calendar/preferences", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { action: "save", name: "Carol Feed", filter: {}, issue: true, version: "" },
    });
    expect(saveView.status).toBe(200);
    const { url: feedUrl } = await saveView.json();
    const feedRes = await fetch(feedUrl);
    expect(feedRes.status).toBe(200);
    const ics = await feedRes.text();
    expect(ics).toContain("Public WG RLS Call");
    expect(ics).not.toContain("Members Only WG RLS Call");
    expect(ics).not.toContain("Chairs Only WG RLS Call");
  }, 30_000);

  // =========================================================================
  // 7. /fhir/$stream SSE FANOUT: ZERO PRIVATE PUSH LEAKS & OWNERSHIP CHECKS
  // =========================================================================
  test("7. /fhir/$stream SSE never leaks restricted or user:<id> writes to unauthorized subscribers", async () => {
    // Alice creates an SSE Subscription watching Task/sec-task-1 (which she cannot read!) AND one watching Task/rls-pub-task
    const mkSub = async (actor: ActorKey, filter: string) =>
      req(actor, "/fhir/Subscription", {
        method: "POST",
        body: {
          resourceType: "Subscription",
          status: "requested",
          reason: "RLS SSE test",
          criteria: topicUrl("object-activity"),
          _criteria: { extension: [{ url: BP.filterCriteria, valueString: filter }] },
          channel: {
            type: "rest-hook",
            _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
            payload: "application/fhir+json",
          },
        },
      });

    const aliceSecSubRes = await mkSub("alice", "focus=Task/sec-task-1");
    expect(aliceSecSubRes.status).toBe(201);
    const aliceSecSub = await aliceSecSubRes.json();

    const alicePubSubRes = await mkSub("alice", "focus=Task/rls-pub-task");
    expect(alicePubSubRes.status).toBe(201);
    const alicePubSub = await alicePubSubRes.json();

    // Cross-user Subscription hijacking MUST fail (403): Bob cannot stream Alice's subscription, Eve cannot stream anything!
    const hijackRes = await req("bob", `/fhir/$stream?subscription=${encodeURIComponent(alicePubSub.id)}`, {
      headers: { accept: "text/event-stream" },
    });
    expect(hijackRes.status).toBe(403);
    const eveStreamRes = await req("eve", `/fhir/$stream?subscription=${encodeURIComponent(alicePubSub.id)}`, {
      headers: { accept: "text/event-stream" },
    });
    expect(eveStreamRes.status).toBe(401);

    // Open Alice's SSE stream on BOTH subscriptions
    const ac = new AbortController();
    const streamRes = await fetch(
      `${srv.origin}/fhir/$stream?subscription=${encodeURIComponent(aliceSecSub.id)},${encodeURIComponent(alicePubSub.id)}`,
      {
        headers: { "x-stoke-acting-as": "alice", accept: "text/event-stream" },
        signal: ac.signal,
      },
    );
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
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

    // Wait for both handshakes
    await readUntil((s) => (s.match(/handshake/g) ?? []).length >= 2, 5_000);
    expect((sseBuf.match(/handshake/g) ?? []).length).toBeGreaterThanOrEqual(2);

    // Bob posts a comment on restricted Task/sec-task-1!
    const privCommRes = await req("bob", "/fhir/Communication", {
      method: "POST",
      body: {
        resourceType: "Communication",
        status: "completed",
        partOf: [{ reference: "Task/sec-task-1" }],
        sender: { reference: "Practitioner/bob" },
        payload: [{ contentString: "PRIVATE_SSE_SECRET_COMMENT_999" }],
      },
    });
    expect(privCommRes.status).toBe(201);

    // Bob posts a comment on PUBLIC Task/rls-pub-task as a causal sentinel proving the SSE pipe is live!
    const pubCommRes = await req("bob", "/fhir/Communication", {
      method: "POST",
      body: {
        resourceType: "Communication",
        status: "completed",
        partOf: [{ reference: "Task/rls-pub-task" }],
        sender: { reference: "Practitioner/bob" },
        payload: [{ contentString: "PUBLIC_SSE_SENTINEL_888" }],
      },
    });
    expect(pubCommRes.status).toBe(201);

    // Wait until the public sentinel event arrives on Alice's SSE stream
    await readUntil((s) => s.includes("event-notification"), 8_000);
    ac.abort();

    expect(sseBuf).toContain("event-notification");
    expect(sseBuf).not.toContain("PRIVATE_SSE_SECRET_COMMENT_999");
    expect(sseBuf).not.toContain("sec-task-1");
  }, 30_000);

  // =========================================================================
  // 8. /ws/doc/* WEBSOCKET UPGRADE AUTHORIZATION MATRIX
  // =========================================================================
  test("8. /ws/doc/* WebSocket upgrade rejects anonymous, deactivated Eve, wrong-scope tokens, cross-origin, and restricted drafts", async () => {
    const wsProbe = (
      docPath: string,
      opts: { actor?: string; bearer?: string; originHeader?: string; queryActingAs?: string } = {},
    ) => {
      const qs = new URLSearchParams({ session: "rls-probe-123456" });
      if (opts.queryActingAs) qs.set("actingAs", opts.queryActingAs);
      const headers: Record<string, string> = {
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
        origin: opts.originHeader ?? srv.origin,
      };
      if (opts.actor) headers["x-stoke-acting-as"] = opts.actor;
      if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
      return fetch(`${srv.origin}/ws/doc/${encodeURIComponent(docPath)}?${qs}`, { headers });
    };

    // Anonymous -> 401
    expect((await wsProbe("Composition/rls-pub-page-draft")).status).toBe(401);

    // Deactivated Eve -> 401 (both header and ?actingAs)
    expect((await wsProbe("Composition/rls-pub-page-draft", { actor: "eve" })).status).toBe(401);
    expect((await wsProbe("Composition/rls-pub-page-draft", { queryActingAs: "eve" })).status).toBe(401);

    // Cross-origin CSWSH attempt -> 403
    expect((await wsProbe("Composition/rls-pub-page-draft", { actor: "bob", originHeader: "https://evil.example" })).status).toBe(403);

    // Delegated issue token trying to co-edit a wiki page -> 403
    expect((await wsProbe("Composition/rls-pub-page-draft", { bearer: tokens.issue })).status).toBe(403);

    // Restricted space page draft: Alice (non-member), Carol, Dave, tokDraft must ALL be rejected (403)!
    for (const probe of [
      { actor: "alice" },
      { actor: "carol" },
      { actor: "dave" },
      { bearer: tokens.draft },
      { bearer: tokens.issue },
      { bearer: tokens.daveAccount },
    ]) {
      const r = await wsProbe("Composition/rls-sec-page-draft", probe);
      expect(r.status).toBe(403);
    }
  }, 20_000);

  // =========================================================================
  // 9. ADVERSARIAL BATCH SMUGGLING & CALENDAR AGENT-TOKEN ISOLATION
  // =========================================================================
  test("9. POST /fhir batch smuggling & /api/calendar agent-token isolation cannot bypass RLS", async () => {
    // 9a. Batch smuggling: Alice, Dave (workspaceAdmin), and tokIssue try to read protected resources inside a batch Bundle
    const batchBody = {
      resourceType: "Bundle",
      type: "batch",
      entry: [
        { request: { method: "GET", url: "Task/sec-task-1" } },
        { request: { method: "GET", url: "Task/sec-task-2" } },
        { request: { method: "GET", url: `List/${bobAgendaId}` } },
        { request: { method: "GET", url: "Basic/pol-rls-secret" } },
        { request: { method: "GET", url: "PractitionerRole/dir-role-bob" } },
        { request: { method: "GET", url: "QuestionnaireResponse/qr-ans-bob" } },
      ],
    };

    for (const actor of ["alice", "dave", "tokIssue", "tokDaveAccount"] as ActorKey[]) {
      const r = await req(actor, "/fhir", { method: "POST", body: batchBody });
      if (r.status === 200) {
        const b = await r.json();
        const statuses: string[] = (b.entry ?? []).map((e: any) => String(e.response?.status ?? ""));
        // sec-task-1 only allowed for tokIssue
        if (actor !== "tokIssue") expect(statuses[0]).not.toMatch(/^200/);
        // sec-task-2, bobAgendaId, authority policy, dir-role-bob NEVER 200 for any of these actors!
        expect(statuses[1]).not.toMatch(/^200/);
        expect(statuses[2]).not.toMatch(/^200/);
        expect(statuses[3]).not.toMatch(/^200/);
        expect(statuses[4]).not.toMatch(/^200/);
        // qr-ans-bob allowed for dave (workspaceAdmin) ONLY, NEVER for alice, tokIssue, or tokDaveAccount!
        if (actor !== "dave") expect(statuses[5]).not.toMatch(/^200/);
      } else {
        expect([400, 401, 403]).toContain(r.status);
      }
    }

    // 9b. Calendar agent-token isolation: save a personal preference for Bob, then verify Bob's agent tokens
    //     NEVER read Bob's user:bob preferences or escalate calendar audience!
    const bobPrefRes = await req("bob", "/api/calendar/preferences", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: { action: "add", kind: "date", id: "cal-rls-pub", version: "" },
    });
    expect(bobPrefRes.status).toBe(200);

    const from = new Date(Date.now() - 86_400_000).toISOString();
    const to = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const qs = `/api/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

    // tokIssue & tokDraft must NEVER see members/chairs calls or bob's personal preferences, and get 403 on write!
    for (const actor of ["tokIssue", "tokDraft"] as ActorKey[]) {
      const r = await req(actor, qs);
      if (r.status === 200) {
        const j = await r.json();
        const ids = (j.calls ?? []).map((c: any) => c.id);
        expect(ids).not.toContain("cal-rls-mem");
        expect(ids).not.toContain("cal-rls-chr");
        expect(j.personal?.dates ?? []).toEqual([]);
      } else {
        expect([401, 403]).toContain(r.status);
      }
      const wPref = await req(actor, "/api/calendar/preferences", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { action: "add", kind: "date", id: "cal-rls-pub", version: "" },
      });
      expect([401, 403]).toContain(wPref.status);
    }

    // Cross-user & account-agent-token calendar preference isolation:
    // alice, dave, tokDaveAccount, AND Bob's own tokBobAccount NEVER read bob's user:bob preferences
    // and agent tokens CANNOT mutate /api/calendar/preferences or inherit demo admin calendar:* access!
    for (const actor of ["alice", "dave", "tokDaveAccount", "tokBobAccount"] as ActorKey[]) {
      const r = await req(actor, qs);
      expect(r.status).toBe(200);
      const j = await r.json();
      expect(j.personal?.dates ?? []).toEqual([]);
      if (actor === "tokDaveAccount") {
        const ids = (j.calls ?? []).map((c: any) => c.id);
        expect(ids).not.toContain("cal-rls-mem");
        expect(ids).not.toContain("cal-rls-chr");
      }
    }
    for (const actor of ["tokBobAccount", "tokDaveAccount"] as ActorKey[]) {
      const wPref = await req(actor, "/api/calendar/preferences", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { action: "add", kind: "date", id: "cal-rls-pub", version: "" },
      });
      expect(wPref.status).toBe(403);
    }

    // Even Bob's own `account` token CANNOT read Bob's user:bob calendar Basic record via /fhir/Basic!
    const { preferenceId } = await import("../calendar/preferences");
    const bobPrefKey = `/fhir/Basic/${preferenceId("bob")}`;
    expect((await req("bob", bobPrefKey)).status).toBe(200);
    expect((await req("tokBobAccount", bobPrefKey)).status).toBe(404);
    expect((await req("dave", bobPrefKey)).status).toBe(404);
    expect((await req("alice", bobPrefKey)).status).toBe(404);
  }, 20_000);
});
