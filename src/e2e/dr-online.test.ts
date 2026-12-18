// Permanent Automated DR & Zero-Downtime Online Migration Verification Suite (`bun run test:dr-online`)
//
// Spins up two isolated ephemeral PG16 containers (--memory=512m, ports 55721 & 55722)
// with guaranteed `docker rm -fv` cleanup traps and executes:
//  - Online primitives verification: real PG lock_timeout retry under lock contention + INVALID index auto-cleanup
//  - Drill 1: Zero-Downtime Concurrent Migration (`scripts/engine-upgrade-perf.ts --install`) under
//             sustained live FHIR reads, Task writes, Communication comments, and SSE `$stream` fanout
//  - Drill 2: Full `pg_dump` -> fresh PG16 `pg_restore` -> `engine-restore-projections` checks ->
//             100% per-table/per-type/per-scope/drafts/RLS SHA-256 checksum parity ->
//             live HTTP/FHIR/RLS/history/Bearer-auth smoke comparison + tamper detection
import { SQL } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toAppointment } from "../calendar/model";
import { directoryScope } from "../community/account";
import { contact as dirContact, source as dirSource } from "../community/directoryRead";
import { intakePolicy } from "../community/intake";
import { authorityScope, policyResource } from "../engine/access/policy";
import { decisionFixtures } from "../engine/decisions";
import { transaction } from "../engine/commit";
import { createTelemetry, withLockTimeoutRetry } from "../engine/generations/online";
import { upgradePerfOnline } from "../engine/generations/perf";
import { runLiveHttpSmoke } from "../engine/recovery/drVerify";
import { seed } from "../engine/store";
import { responseFrom } from "../forms/model";
import { BP, CS_CHANNEL_TYPE, topicUrl } from "../live/topics";
import { pgSubscriptionHeaderStore } from "../live/server/subscriptions";
import { toMeetingBasic, toSessionAppointment } from "../meetings/model";
import { EXT, SYS_SPACE_KEY, spaceToGroup } from "../model";
import { listingLabel } from "../profileMembership";
import { CS_WIKI, contentOf, compositionToPage, draftComposition, markdownToSections, pageComposition } from "../wiki/model";
import {
  createFreshDb,
  makeApi,
  ROOT_DIR,
  startEphemeralPg,
  startStokeServer,
  type EphemeralPg,
  type FreshDb,
  type RunningServer,
} from "./harness";

const SRC_PG_PORT = 55721;
const DST_PG_PORT = 55722;

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

async function runCli(args: string[], envExtra: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", "--no-env-file", ...args], {
    cwd: ROOT_DIR,
    env: { ...process.env, ...envExtra },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

describe("DR & Zero-Downtime Online Migrations (Ephemeral PG16 55721 & 55722)", () => {
  let pgSrc!: EphemeralPg;
  let pgDst!: EphemeralPg;
  const tempDirs: string[] = [];
  const openDbs: FreshDb[] = [];
  const openServers: RunningServer[] = [];

  beforeAll(async () => {
    [pgSrc, pgDst] = await Promise.all([
      startEphemeralPg(SRC_PG_PORT, "stoke-dr-src", { memory: "512m", sharedBuffers: "128MB" }),
      startEphemeralPg(DST_PG_PORT, "stoke-dr-dst", { memory: "512m", sharedBuffers: "128MB" }),
    ]);
  }, 60_000);

  afterAll(async () => {
    await Promise.all(openServers.splice(0).map((s) => s.stop().catch(() => {})));
    await Promise.all(openDbs.splice(0).map((d) => d.close().catch(() => {})));
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
    await Promise.all([pgSrc?.stop().catch(() => {}), pgDst?.stop().catch(() => {})]);
  }, 30_000);

  test("Online primitives: withLockTimeoutRetry retries real PG lock timeouts and upgradePerfOnline recovers INVALID indexes", async () => {
    const fresh = await createFreshDb(pgSrc.dsn, "dr_prim");
    openDbs.push(fresh);
    const holder = new SQL(fresh.dbUrl, { max: 1 });
    try {
      // 1. Hold an ACCESS SHARE lock on task_listing for 250ms while withLockTimeoutRetry requests ACCESS EXCLUSIVE
      //    with lockTimeoutMs=60 -> must hit PG 55P03, retry with backoff, and succeed once holder releases.
      const telemetry = createTelemetry();
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((res) => {
        void holder.begin(async (tx) => {
          await tx`select count(*) from public.task_listing`;
          res();
          await new Promise<void>((done) => {
            releaseHolder = done;
          });
        });
      });
      await holderReady;
      setTimeout(() => releaseHolder(), 220);

      const acquired = await withLockTimeoutRetry(
        fresh.db,
        async (tx) => {
          await tx`lock table public.task_listing in access exclusive mode`;
          return true;
        },
        { lockTimeoutMs: 60, maxAttempts: 15, baseDelayMs: 30, maxDelayMs: 80, telemetry },
      );
      expect(acquired).toBe(true);
      expect(telemetry.lockTimeouts).toBeGreaterThanOrEqual(1);
      expect(telemetry.lockRetries).toBeGreaterThanOrEqual(1);

      // 2. Simulate an INVALID index left behind by an interrupted CREATE INDEX CONCURRENTLY and verify
      //    upgradePerfOnline automatically detects, drops concurrently, and rebuilds it cleanly.
      await fresh.db`update pg_catalog.pg_index set indisvalid = false
        where indexrelid = 'public.task_all_updated'::regclass`;
      const [beforeInvalid] = await fresh.db`select indisvalid from pg_catalog.pg_index
        where indexrelid = 'public.task_all_updated'::regclass`;
      expect(beforeInvalid.indisvalid).toBe(false);

      const healed = await upgradePerfOnline(fresh.db, { lockTimeoutMs: 2000 });
      expect(healed.online).toBe(true);
      expect(healed.changed).toBe(true);
      expect(healed.invalidIndexesPresent).toContain("task_all_updated");
      expect(healed.invalidIndexesCleaned).toBeGreaterThanOrEqual(1);

      const [afterValid] = await fresh.db`select indisvalid, indisready from pg_catalog.pg_index
        where indexrelid = 'public.task_all_updated'::regclass`;
      expect(afterValid.indisvalid).toBe(true);
      expect(afterValid.indisready).toBe(true);
    } finally {
      await holder.close().catch(() => {});
    }
  }, 45_000);

  test("Drill 1: Zero-Downtime Concurrent Migration under live FHIR reads, Task writes, comments, and SSE streams", async () => {
    const fresh = await createFreshDb(pgSrc.dsn, "dr_online");
    openDbs.push(fresh);

    const baseFixtures = await decisionFixtures();
    for (const r of baseFixtures.seed) {
      if (r.resourceType === "Practitioner") r.active = true;
    }
    const seedItems: Array<{ scope: string; resource: any }> = [
      ...baseFixtures.seed.map((resource) => ({ scope: "public", resource })),
      {
        scope: authorityScope,
        resource: intakePolicy("Basic/tracker-fhir", ["Practitioner/drew", "Practitioner/dr-alice"]),
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "dr-alice",
          active: true,
          name: [{ text: "Dr Alice" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "dr-bob",
          active: true,
          name: [{ text: "Dr Bob" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Group",
          id: "cf-oo",
          type: "person",
          actual: true,
          name: "Orders & Observations",
          identifier: [{ system: SYS_SPACE_KEY, value: "OO" }],
          member: [
            { entity: { reference: "Practitioner/dr-alice" } },
            { entity: { reference: "Practitioner/dr-bob" } },
          ],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "dr-sse-anchor",
          status: "requested",
          intent: "order",
          description: "Zero-downtime migration SSE anchor task",
          for: { reference: "Group/cf-oo" },
          extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } }],
          lastModified: "2026-01-15T12:00:00Z",
          meta: { lastUpdated: "2026-01-15T12:00:00Z" },
        },
      },
    ];

    // 1,500 Tasks so batched backfill (batchSize=250) runs 6+ separate short transactions with yields.
    const TASK_COUNT = 1_500;
    for (let i = 0; i < TASK_COUNT; i++) {
      const id = String(i).padStart(4, "0");
      seedItems.push({
        scope: "public",
        resource: {
          resourceType: "Task",
          id: `dr-t-${id}`,
          status: i % 3 === 0 ? "completed" : "requested",
          intent: "order",
          description: i % 10 === 0 ? `Zero-downtime drill issue ${id}` : `Routine backlog ticket ${id}`,
          lastModified: new Date(Date.UTC(2025, 0, 1) + i * 3_600_000).toISOString(),
          meta: { lastUpdated: new Date(Date.UTC(2026, 0, 1) + (TASK_COUNT - i) * 3_600_000).toISOString() },
        },
      });
    }

    // 40 Wiki pages for Group/cf-oo/$outline covering index swap verification.
    for (let i = 0; i < 40; i++) {
      const id = String(i).padStart(3, "0");
      seedItems.push({
        scope: "public",
        resource: {
          resourceType: "Composition",
          id: `dr-pg-${id}`,
          type: { coding: [{ system: CS_WIKI, code: "wiki-page" }] },
          subject: { reference: "Group/cf-oo" },
          title: `Drill Wiki Page ${id}`,
          status: "final",
          date: "2026-02-01",
          author: [{ reference: "Practitioner/dr-alice" }],
        },
      });
    }

    // WG Appointment & Communication fixtures.
    seedItems.push({
      scope: "public",
      resource: toAppointment({
        id: "dr-wg-call-1",
        version: "",
        owner: "147",
        ownerName: "OO",
        title: "OO Weekly Call",
        start: "2026-10-27T16:00:00Z",
        minutes: 60,
        cancelled: false,
        audience: "public",
      }),
    });

    await seed(fresh.db, seedItems, 256);

    // Simulate an authentic pre-perf Gen-20 DB state (non-covering outline_by_space, missing perf indexes,
    // pre-updated_at task_listing + pre-updated_at task_terms view + pre-updated_at refresh_task_listing(), and dead indexes).
    await fresh.db.begin(async (tx) => {
      await tx`set local row_security=off`;
      await tx`drop index if exists public.outline_by_space`;
      await tx`create index outline_by_space on public.indexed_term(slot,system) where code='@outline'`;
      await tx`drop index if exists public.resource_scope_nonpublic`;
      await tx`drop index if exists public.task_all_modified`;
      await tx`drop index if exists public.task_all_updated`;
      await tx`drop view if exists public.task_terms`;
      await tx`alter table public.task_listing drop column if exists updated_at`;
      // Restore pre-perf task_terms view (without updated_at) and pre-perf refresh_task_listing() so live
      // Task writes succeed seamlessly BEFORE Phase 1 adds updated_at and upgrades the view & trigger!
      await tx.unsafe(`
        create or replace view public.task_terms as
          select h.slot,h.key,h.version,
            coalesce(array_agg(split_part(t.value,'/_history/',1)) filter(where t.code='tracker'),'{}') as trackers,
            coalesce(array_agg(distinct t.value) filter(where t.code='status'),'{}') as statuses,
            max(t.date_low) filter(where t.code='modified') as modified, r.scope, r.deleted,
            coalesce(array_agg(distinct case when t.code='business-status'
              then row(t.system,t.value)::public.task_coding
              else row(t.system,null::text)::public.task_coding end)
              filter(where t.code='business-status' or (t.code='@system' and t.value='business-status')),'{}') as business_status,
            public.fold_string(max(t.value) filter(where t.code='summary')) as summary,
            max(t.value::numeric) filter(where t.code='priority-order') as priority_rank,
            max(t.value::numeric) filter(where t.code='status-order') as status_rank,
            max(public.task_date_start(t.value)) filter(where t.code='authored-on') as created_at,
            max(public.task_date_start(t.value)) filter(where t.code='due') as due_at,
            min(t.value) filter(where t.code='code') as code_min,
            max(t.value) filter(where t.code='code') as code_max,
            min(t.value) filter(where t.code='identifier') as identifier_min,
            max(t.value) filter(where t.code='identifier') as identifier_max,
            array_agg(t.value) filter(where t.system='https://stoke.exe.xyz/fhir/field/workgroup' and t.code='field') as workgroups,
            array_agg(t.value) filter(where t.system='https://stoke.exe.xyz/fhir/field/specification' and t.code='field') as specifications,
            coalesce(array_agg(split_part(t.value,'/_history/',1)) filter(where t.code='space'),'{}') as spaces
          from index_head h join resource r on r.key=h.key
          left join indexed_term t on h.slot=t.slot and h.key=t.key and (t.code in ('tracker','space','status','modified','business-status','summary',
            'priority-order','status-order','authored-on','due','code','identifier')
            or (t.code='@system' and t.value='business-status')
            or (t.code='field' and t.system in
              ('https://stoke.exe.xyz/fhir/field/workgroup','https://stoke.exe.xyz/fhir/field/specification')))
          where h.key like 'Task/%'
          group by h.slot,h.key,r.key;
        create or replace function public.refresh_task_listing() returns trigger language plpgsql security definer
        set plan_cache_mode = force_generic_plan
        set search_path = pg_catalog,pg_temp as $$
        begin
          insert into public.task_listing (
            slot,key,version,trackers,statuses,modified,scope,deleted,business_status,
            summary,priority_rank,status_rank,created_at,due_at,code_min,code_max,
            identifier_min,identifier_max,workgroups,specifications,spaces
          )
            select t.slot,t.key,t.version,t.trackers,t.statuses,t.modified,t.scope,t.deleted,t.business_status,
              t.summary,t.priority_rank,t.status_rank,t.created_at,t.due_at,t.code_min,t.code_max,
              t.identifier_min,t.identifier_max,t.workgroups,t.specifications,t.spaces
            from unnest(new.keys) as b(key)
            cross join lateral (select * from public.task_terms l
              where l.slot=new.slot and l.key=b.key collate "C" offset 0) t
            on conflict(slot,key) do update set version=excluded.version,
              trackers=excluded.trackers,spaces=excluded.spaces,statuses=excluded.statuses,modified=excluded.modified,
              deleted=excluded.deleted,business_status=excluded.business_status,summary=excluded.summary,
              priority_rank=excluded.priority_rank,status_rank=excluded.status_rank,
              created_at=excluded.created_at,due_at=excluded.due_at,
              code_min=excluded.code_min,code_max=excluded.code_max,
              workgroups=excluded.workgroups,specifications=excluded.specifications,
              identifier_min=excluded.identifier_min,identifier_max=excluded.identifier_max;
          delete from public.task_listing_batch where ctid=new.ctid;
          if not found then raise exception 'Missing Task listing batch'; end if;
          return null;
        end $$;
      `).simple();
      await tx`create index if not exists resource_owner_task_owner on public.resource_owner_task (scope, owner_task, key) where owner_task is not null and live`;
      await tx`create index if not exists task_facet_values on public.indexed_term(slot,code,key) include(scope,system,value) where key >= 'Task/' and key < 'Task0' and code not in ('_text','_content','summary')`;
      await tx`with sample as (select * from public.task_count_delta limit 1)
        insert into public.task_count_delta
        select slot,scope,trackers,statuses,business_status,workgroups,specifications,weight from sample
        union all
        select slot,scope,trackers,statuses,business_status,workgroups,specifications,-weight from sample`;
    });

    // Verify --check detects all pending pre-perf migration items before starting.
    const preCheck = await runCli(["scripts/engine-upgrade-perf.ts", "--check"], {
      STOKE_ENGINE_DSN: fresh.dbUrl,
    });
    expect(preCheck.exitCode).toBe(0);
    const preReport = JSON.parse(preCheck.stdout);
    expect(preReport.needsOutlineCovering).toBe(true);
    expect(preReport.needsResourceScopeNonpublic).toBe(true);
    expect(preReport.needsTaskAllModified).toBe(true);
    expect(preReport.needsTaskUpdatedColumn).toBe(true);
    expect(preReport.needsTaskAllUpdated).toBe(true);
    expect(preReport.deadIndexesPresent).toEqual(["resource_owner_task_owner", "task_facet_values"]);

    // Boot live Stoke server against the pre-perf DB.
    const srv = await startStokeServer({ dbUrl: fresh.dbUrl, demo: true });
    openServers.push(srv);
    const api = makeApi(srv.origin);

    // Mint agent token and open a live SSE `$stream` watching Task/dr-sse-anchor.
    const mintRes = await api("/auth/agent-tokens", {
      method: "POST",
      actor: "dr-alice",
      headers: { "content-type": "application/json", origin: srv.origin, "sec-fetch-site": "same-origin" },
      body: { label: "DR SSE Watcher", scope: "account", expiresInDays: 1 },
    });
    expect(mintRes.status).toBe(201);
    const minted = await mintRes.json();

    const subRes = await api("/fhir/Subscription", {
      method: "POST",
      bearer: minted.token,
      body: {
        resourceType: "Subscription",
        status: "requested",
        reason: "DR online migration stream",
        criteria: topicUrl("object-activity"),
        _criteria: { extension: [{ url: BP.filterCriteria, valueString: "focus=Task/dr-sse-anchor" }] },
        channel: {
          type: "rest-hook",
          _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
          payload: "application/fhir+json",
        },
      },
    });
    expect(subRes.status).toBe(201);
    const sub = await subRes.json();

    const sseAbort = new AbortController();
    const streamRes = await fetch(`${srv.origin}/fhir/$stream?subscription=${encodeURIComponent(sub.id)}`, {
      headers: { authorization: `Bearer ${minted.token}`, accept: "text/event-stream" },
      signal: sseAbort.signal,
    });
    expect(streamRes.status).toBe(200);

    const sseReader = streamRes.body!.getReader();
    const dec = new TextDecoder();
    let sseBuf = "";
    let sseHandshake = false;
    let sseEventNotifications = 0;
    let sseError: string | null = null;

    // Wait for initial SSE handshake before starting load.
    const handshakeDeadline = Date.now() + 8_000;
    while (!sseBuf.includes("handshake") && Date.now() < handshakeDeadline) {
      const { value, done } = await sseReader.read();
      if (done) break;
      sseBuf += dec.decode(value, { stream: true });
    }
    sseHandshake = sseBuf.includes("handshake");
    expect(sseHandshake).toBe(true);

    // Background SSE pump running throughout the entire migration.
    let stopLoad = false;
    const ssePump = (async () => {
      try {
        while (!stopLoad) {
          const { value, done } = await sseReader.read();
          if (done) {
            if (!stopLoad) sseError = "SSE stream ended prematurely during migration";
            break;
          }
          const chunk = dec.decode(value, { stream: true });
          const matches = chunk.match(/event-notification/g);
          if (matches) sseEventNotifications += matches.length;
        }
      } catch (err) {
        if (!stopLoad) sseError = String(err);
      }
    })();

    // Record baseline PG deadlocks counter for this database.
    const [dlBefore] = await fresh.db`select deadlocks::bigint as n from pg_stat_database where datname = current_database()`;

    const readLatencies: number[] = [];
    const writeLatencies: number[] = [];
    const failures: Array<{ kind: string; status: number; detail: string }> = [];
    let readCount = 0;
    let taskWriteCount = 0;
    let commentWriteCount = 0;

    const readPaths = [
      "/fhir/Task?_sort=-modified&_count=20",
      "/fhir/Task?summary:contains=drill&_count=20",
      "/fhir/Composition?_count=20",
      "/fhir/Group/cf-oo/$outline",
      "/fhir/Appointment?_count=20",
      "/fhir/Practitioner?_count=20",
    ];

    const readWorkers = Array.from({ length: 6 }, (_, idx) =>
      (async () => {
        let i = idx;
        while (!stopLoad) {
          const path = readPaths[i++ % readPaths.length];
          const t0 = performance.now();
          try {
            const res = await api(path);
            const ms = performance.now() - t0;
            await res.text();
            readLatencies.push(ms);
            readCount++;
            if (res.status !== 200) {
              failures.push({ kind: `read:${path}`, status: res.status, detail: `HTTP ${res.status}` });
            }
          } catch (err) {
            failures.push({ kind: `read:${path}`, status: 0, detail: String(err) });
          }
          await Bun.sleep(10);
        }
      })(),
    );

    // Pre-fetch a valid Task/$create Questionnaire template via $populate.
    const popRes = await api("/fhir/Task/$populate?tracker=FHIR&transition=create", {
      actor: "drew",
    });
    if (popRes.status !== 200) console.error("$populate failed:", popRes.status, await popRes.clone().text());
    expect(popRes.status).toBe(200);
    const popParams = await popRes.json();
    const createQuestionnaire = popParams.parameter.find((p: any) => p.name === "questionnaire")?.resource;
    expect(createQuestionnaire).toBeTruthy();

    const makeCreatePayload = (seqId: string) => {
      const qr = responseFrom(createQuestionnaire, {
        summary: `Live concurrent Task ${seqId}`,
        description: `Created via Task/$create during zero-downtime migration (${seqId})`,
        type: "change-request",
        specification: ["FHIR-core"],
      });
      qr.authored = new Date().toISOString();
      return {
        resourceType: "Parameters",
        parameter: [
          { name: "tracker", valueString: "FHIR" },
          { name: "transition", valueCode: "create" },
          { name: "questionnaireResponse", resource: qr },
        ],
      };
    };

    const taskWriteWorkers = Array.from({ length: 2 }, (_, w) =>
      (async () => {
        let seq = 0;
        while (!stopLoad) {
          const seqId = `dr-live-${w}-${seq++}`;
          const t0 = performance.now();
          try {
            const res = await api("/fhir/Task/$create", {
              method: "POST",
              actor: "drew",
              headers: { "idempotency-key": `idem-${seqId}` },
              body: makeCreatePayload(seqId),
            });
            const ms = performance.now() - t0;
            const text = await res.text();
            writeLatencies.push(ms);
            taskWriteCount++;
            if (res.status !== 200 && res.status !== 201) {
              failures.push({ kind: `task-write:${seqId}`, status: res.status, detail: text.slice(0, 200) });
            }
          } catch (err) {
            failures.push({ kind: `task-write:${seqId}`, status: 0, detail: String(err) });
          }
          await Bun.sleep(30);
        }
      })(),
    );

    const commentWriteWorkers = Array.from({ length: 2 }, (_, w) =>
      (async () => {
        let seq = 0;
        while (!stopLoad) {
          const t0 = performance.now();
          try {
            const res = await api("/fhir/Communication", {
              method: "POST",
              actor: "dr-bob",
              body: {
                resourceType: "Communication",
                status: "completed",
                partOf: [{ reference: "Task/dr-sse-anchor" }],
                sender: { reference: "Practitioner/dr-bob" },
                payload: [{ contentString: `Live comment w${w}-${seq++} during migration` }],
              },
            });
            const ms = performance.now() - t0;
            const text = await res.text();
            writeLatencies.push(ms);
            commentWriteCount++;
            if (res.status !== 201) {
              failures.push({ kind: `comment-write`, status: res.status, detail: text.slice(0, 200) });
            }
          } catch (err) {
            failures.push({ kind: `comment-write`, status: 0, detail: String(err) });
          }
          await Bun.sleep(40);
        }
      })(),
    );

    // Let live traffic warm up, then execute zero-downtime migration while traffic pounds the server!
    await Bun.sleep(350);
    const migStart = performance.now();
    const migRes = await runCli(
      [
        "scripts/engine-upgrade-perf.ts",
        "--install",
        "--batch-size",
        "250",
        "--lock-timeout-ms",
        "2000",
        "--yield-ms",
        "5",
      ],
      { STOKE_ENGINE_DSN: fresh.dbUrl },
    );
    const migMs = Math.round(performance.now() - migStart);

    // Continue traffic briefly after migration finishes to verify post-migration live serving
    // (wait at least 350ms and ensure >=5 Task/$create writes complete even when the migration is very fast).
    const postStart = performance.now();
    while (performance.now() - postStart < 350 || (taskWriteCount < 5 && performance.now() - postStart < 3000)) {
      await Bun.sleep(50);
    }
    stopLoad = true;
    sseAbort.abort();
    await Promise.all([...readWorkers, ...taskWriteWorkers, ...commentWriteWorkers, ssePump]);

    if (migRes.exitCode !== 0) {
      console.error("Migration stderr:", migRes.stderr);
    }
    expect(migRes.exitCode).toBe(0);
    const migReport = JSON.parse(migRes.stdout);

    const [dlAfter] = await fresh.db`select deadlocks::bigint as n from pg_stat_database where datname = current_database()`;
    const pgDeadlocks = Number(dlAfter.n) - Number(dlBefore.n);

    readLatencies.sort((a, b) => a - b);
    writeLatencies.sort((a, b) => a - b);
    const readP50 = percentile(readLatencies, 50);
    const readP95 = percentile(readLatencies, 95);
    const writeP50 = percentile(writeLatencies, 50);
    const writeP95 = percentile(writeLatencies, 95);

    console.log(
      JSON.stringify({
        drill: "1-zero-downtime-online-migration",
        migrationMs: migMs,
        backfilledUpdatedAt: migReport.backfilledUpdatedAt,
        backfillBatches: migReport.backfillBatches,
        lockRetries: migReport.lockRetries,
        readCount,
        taskWriteCount,
        commentWriteCount,
        sseEventNotifications,
        failures: failures.length,
        pgDeadlocks,
        readP50Ms: readP50,
        readP95Ms: readP95,
        writeP50Ms: writeP50,
        writeP95Ms: writeP95,
      }),
    );

    expect(failures).toEqual([]);
    expect(pgDeadlocks).toBe(0);
    expect(sseError).toBeNull();
    expect(sseEventNotifications).toBeGreaterThanOrEqual(2);
    expect(readCount).toBeGreaterThanOrEqual(20);
    expect(taskWriteCount).toBeGreaterThanOrEqual(5);
    expect(commentWriteCount).toBeGreaterThanOrEqual(5);
    expect(readP95).toBeLessThan(1500);
    expect(writeP95).toBeLessThan(2000);

    // Migration report assertions.
    expect(migReport.online).toBe(true);
    expect(migReport.changed).toBe(true);
    expect(migReport.backfilledUpdatedAt).toBeGreaterThanOrEqual(TASK_COUNT);
    expect(migReport.backfillBatches).toBeGreaterThanOrEqual(6);

    // Every managed index must be valid & ready; dead indexes must be dropped.
    const idxCheck = await fresh.db`
      select c.relname as name, i.indisvalid as valid, i.indisready as ready, pg_get_indexdef(c.oid) as def
      from pg_catalog.pg_class c
      join pg_catalog.pg_index i on i.indexrelid = c.oid
      where c.relnamespace = 'public'::regnamespace
        and c.relname in (
          'outline_by_space', 'resource_scope_nonpublic', 'task_all_modified', 'task_all_updated',
          'resource_owner_task_owner', 'task_facet_values', 'task_facet_overflow',
          'outline_by_space_new', 'outline_by_space_old'
        )
      order by c.relname
    `;
    const idxMap = new Map(idxCheck.map((r: any) => [r.name, r]));
    for (const required of ["outline_by_space", "resource_scope_nonpublic", "task_all_modified", "task_all_updated"]) {
      const row: any = idxMap.get(required);
      expect(row?.valid).toBe(true);
      expect(row?.ready).toBe(true);
    }
    expect((idxMap.get("outline_by_space") as any).def).toContain("INCLUDE (scope, value)");
    for (const gone of ["resource_owner_task_owner", "task_facet_values", "task_facet_overflow", "outline_by_space_new", "outline_by_space_old"]) {
      expect(idxMap.has(gone)).toBe(false);
    }

    // Live ALREADY-RUNNING server must serve `_sort=-_lastUpdated` seamlessly without restart!
    const updRes = await api("/fhir/Task?_sort=-_lastUpdated&_count=10&_total=accurate");
    expect(updRes.status).toBe(200);
    const updBundle = await updRes.json();
    expect(updBundle.total).toBeGreaterThanOrEqual(TASK_COUNT + 1);
    expect(updBundle.entry.length).toBe(10);

    // Idempotency: second --check and --install are clean no-ops.
    const postCheck = await runCli(["scripts/engine-upgrade-perf.ts", "--check"], {
      STOKE_ENGINE_DSN: fresh.dbUrl,
    });
    expect(postCheck.exitCode).toBe(0);
    const postReport = JSON.parse(postCheck.stdout);
    expect(postReport.needsOutlineCovering).toBe(false);
    expect(postReport.needsResourceScopeNonpublic).toBe(false);
    expect(postReport.needsTaskAllModified).toBe(false);
    expect(postReport.needsTaskUpdatedColumn).toBe(false);
    expect(postReport.needsTaskUpdatedBackfill).toBe(false);
    expect(postReport.needsTaskAllUpdated).toBe(false);
    expect(postReport.deadIndexesPresent).toEqual([]);
    expect(postReport.invalidIndexesPresent).toEqual([]);

    const secondInstall = await runCli(["scripts/engine-upgrade-perf.ts", "--install"], {
      STOKE_ENGINE_DSN: fresh.dbUrl,
    });
    expect(secondInstall.exitCode).toBe(0);
    expect(JSON.parse(secondInstall.stdout).changed).toBe(false);

    await srv.stop();
  }, 120_000);

  test("Drill 2: Full Backup -> Fresh PG16 Restore -> 100% SHA-256 Checksum Parity + Live HTTP/FHIR/RLS/History Smoke", async () => {
    const srcFresh = await createFreshDb(pgSrc.dsn, "dr_src");
    openDbs.push(srcFresh);

    // Create a completely empty target database on the second PG16 container (55722).
    const dstParsed = new URL(pgDst.dsn);
    const dstDbName = `dr_dst_${randomBytes(6).toString("hex")}`;
    const dstAdmin = new SQL(dstParsed.href, { max: 2 });
    await dstAdmin.unsafe(`create database ${dstDbName}`);
    await dstAdmin.close();
    dstParsed.pathname = "/" + dstDbName;
    const dstDbUrl = dstParsed.href;

    const baseFixtures = await decisionFixtures();
    const restrictedSpace = "dr-secret-space";
    const secretGroup = spaceToGroup({
      id: restrictedSpace,
      key: "DRSEC",
      name: "Restricted DR Space",
      description: "Restricted space for DR RLS parity verification",
      color: "#991b1b",
      trackers: [],
      members: ["dr-alice"],
    });
    const publishedPage = pageComposition({
      id: "dr-wiki-pub",
      title: "DR Published Wiki Page",
      space: "cf-oo",
      author: "dr-alice",
      sections: markdownToSections("# Overview\n\nPublished content for disaster recovery parity drill."),
      date: "2026-03-10",
    });
    const activeDraft = draftComposition(publishedPage, {
      ...contentOf(compositionToPage(publishedPage)),
      title: "DR Active Wiki Draft",
      sections: markdownToSections("# Overview\n\nActive co-edit draft content in progress."),
    });

    const meeting = toMeetingBasic({
      id: "whova-m-dr1",
      eventId: "dr1",
      title: "HL7 DR Verification WGM",
      kind: "wgm",
      mode: "hybrid",
      startDate: "2026-09-19",
      endDate: "2026-09-24",
      timezone: "America/New_York",
      tracks: [],
      sessionCount: 1,
      slideCount: 0,
      videoCount: 0,
    });
    const session = toSessionAppointment({
      id: "whova-s-dr1-1",
      eventId: "dr1",
      sessionId: "1",
      meetingId: meeting.id,
      title: "DR Plenary Session",
      status: "booked",
      kind: "wgm",
      start: "2026-09-20T13:00:00Z",
      end: "2026-09-20T14:30:00Z",
      minutesDuration: 90,
      tracks: [],
      speakers: [],
    });

    await seed(srcFresh.db, [
      ...baseFixtures.seed.map((resource) => ({ scope: "public", resource })),
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "dr-alice",
          active: true,
          name: [{ text: "Alice Member" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Practitioner",
          id: "dr-eve",
          active: true,
          name: [{ text: "Eve Outsider" }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "Group",
          id: "cf-oo",
          type: "person",
          actual: true,
          name: "Orders & Observations",
          identifier: [{ system: SYS_SPACE_KEY, value: "OO" }],
          member: [{ entity: { reference: "Practitioner/dr-alice" } }],
        },
      },
      // Authority scope: restricted space membership & policy (exercises authority_member & authority_policy).
      {
        scope: authorityScope,
        resource: {
          resourceType: "Group",
          id: "dr-secret-members",
          active: true,
          actual: true,
          type: "practitioner",
          name: "DR Secret Members",
          member: [{ entity: { reference: "Practitioner/dr-alice" } }],
        },
      },
      {
        scope: authorityScope,
        resource: policyResource({
          id: "pol-dr-secret",
          scope: restrictedSpace,
          root: `Group/${restrictedSpace}`,
          managers: ["Practitioner/dr-alice"],
          readers: [{ kind: "group", reference: "Group/dr-secret-members" }],
        }),
      },
      { scope: restrictedSpace, resource: secretGroup },
      // Restricted space scope Task (visible to dr-alice, hidden from public & dr-eve).
      {
        scope: restrictedSpace,
        resource: {
          resourceType: "Task",
          id: "dr-secret-task",
          status: "requested",
          intent: "order",
          description: "Confidential DR task inside restricted space",
          for: { reference: `Group/${restrictedSpace}` },
          lastModified: "2026-04-01T10:00:00Z",
          meta: { lastUpdated: "2026-04-01T10:00:00Z" },
        },
      },
      // User-private scope resource (`user:dr-alice`).
      {
        scope: "user:dr-alice",
        resource: {
          resourceType: "List",
          id: "dr-alice-private",
          status: "current",
          mode: "working",
          title: "Alice Private DR Checklist",
          subject: { reference: "Practitioner/dr-alice" },
        },
      },
      // Directory scope (`identity-directory`).
      {
        scope: directoryScope,
        resource: {
          resourceType: "List",
          id: "dr-dir-list",
          meta: { tag: [dirSource] },
          status: "current",
          mode: "snapshot",
          title: "DR Directory",
          source: { display: "HL7 International" },
          entry: [
            {
              item: { reference: "Practitioner/dr-alice" },
              extension: [
                { url: listingLabel, valueString: "HL7 DR Org" },
                { url: dirContact, valueContactPoint: { system: "email", value: "alice@dr.example" } },
              ],
            },
          ],
        },
      },
      // Public Tasks, Appointments, Wiki page + active draft, DocumentReference, Meeting.
      {
        scope: "public",
        resource: {
          resourceType: "Task",
          id: "dr-pub-task-1",
          status: "requested",
          intent: "order",
          description: "Public DR Task One",
          lastModified: "2026-02-01T09:00:00Z",
          meta: { lastUpdated: "2026-04-10T09:00:00Z" },
        },
      },
      {
        scope: "public",
        resource: toAppointment({
          id: "dr-wg-appt-1",
          version: "",
          owner: "147",
          ownerName: "OO",
          title: "DR Weekly WG Call",
          start: "2026-10-20T15:00:00Z",
          minutes: 60,
          cancelled: false,
          audience: "public",
        }),
      },
      { scope: "public", resource: meeting },
      { scope: "public", resource: session },
      { scope: "public", resource: publishedPage },
      { scope: "public", resource: activeDraft },
      {
        scope: "public",
        resource: {
          resourceType: "DocumentReference",
          id: "dr-doc-1",
          status: "current",
          description: "DR Architecture Spec PDF",
          content: [{ attachment: { contentType: "text/plain", title: "spec.txt", data: Buffer.from("DR spec body").toString("base64") } }],
        },
      },
      {
        scope: "public",
        resource: {
          resourceType: "DocumentReference",
          id: "dr-doc-dehydrated",
          status: "current",
          description: "DR Large Dehydrated Spec v1",
          content: [
            {
              attachment: {
                contentType: "text/plain",
                title: "large-spec-v1.txt",
                data: Buffer.from("DR dehydrated attachment payload v1 — ".repeat(24)).toString("base64"),
              },
            },
          ],
        },
      },
    ]);

    // Boot source Stoke server so we create multi-version history, tombstones, comments, agent_tokens, and subscription_headers through real HTTP paths!
    const srcSrv = await startStokeServer({ dbUrl: srcFresh.dbUrl, demo: true });
    openServers.push(srcSrv);
    const srcApi = makeApi(srcSrv.origin);

    // Multi-version Task history (v1 -> v2 -> v3) + deleted tombstone via engine transaction().
    const writer = { actor: "Practitioner/dr-alice", scope: "public" };
    for (const rev of [1, 2, 3]) {
      await transaction(srcFresh.db, writer, {
        resourceType: "Bundle",
        type: "transaction",
        entry: [
          {
            request: { method: "PUT", url: "Task/dr-hist-task" },
            resource: {
              resourceType: "Task",
              id: "dr-hist-task",
              status: rev === 3 ? "completed" : "requested",
              intent: "order",
              description: `DR multi-version task revision ${rev}`,
              for: { reference: "Group/cf-oo" },
              extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } }],
              lastModified: `2026-04-0${rev}T12:00:00Z`,
            },
          },
        ],
      });
    }

    // Multi-version dehydrated DocumentReference (v1 -> v2 sharing/adding attachment_blob CAS rows).
    await transaction(srcFresh.db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: "DocumentReference/dr-doc-dehydrated" },
          resource: {
            resourceType: "DocumentReference",
            id: "dr-doc-dehydrated",
            status: "current",
            description: "DR Large Dehydrated Spec v2",
            content: [
              {
                attachment: {
                  contentType: "text/plain",
                  title: "large-spec-v2.txt",
                  data: Buffer.from("DR dehydrated attachment payload v2 — ".repeat(24)).toString("base64"),
                },
              },
            ],
          },
        },
      ],
    });
    const [blobCountRow] = await srcFresh.db`select count(*)::int as n from public.attachment_blob`;
    expect(Number(blobCountRow?.n ?? 0)).toBeGreaterThanOrEqual(2);

    // Comment linked to Task/dr-hist-task via live HTTP proxy.
    const commRes = await srcApi("/fhir/Communication", {
      method: "POST",
      actor: "dr-alice",
      body: {
        resourceType: "Communication",
        status: "completed",
        partOf: [{ reference: "Task/dr-hist-task" }],
        sender: { reference: "Practitioner/dr-alice" },
        payload: [{ contentString: "Comment surviving backup/restore" }],
      },
    });
    expect(commRes.status).toBe(201);

    // Create + Delete tombstone resource (v1 create -> v2 tombstone delete).
    await transaction(srcFresh.db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [
        {
          request: { method: "PUT", url: "Task/dr-deleted-task" },
          resource: {
            resourceType: "Task",
            id: "dr-deleted-task",
            status: "requested",
            intent: "order",
            description: "Task to be deleted for tombstone history parity",
            for: { reference: "Group/cf-oo" },
            extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/tracker-fhir" } }],
          },
        },
      ],
    });
    await transaction(srcFresh.db, writer, {
      resourceType: "Bundle",
      type: "transaction",
      entry: [{ request: { method: "DELETE", url: "Task/dr-deleted-task" } }],
    });

    // Mint real PG agent_tokens row via /auth/agent-tokens.
    const mintRes = await srcApi("/auth/agent-tokens", {
      method: "POST",
      actor: "dr-alice",
      headers: { "content-type": "application/json", origin: srcSrv.origin, "sec-fetch-site": "same-origin" },
      body: { label: "DR Parity Bot", scope: "account", expiresInDays: 7 },
    });
    expect(mintRes.status).toBe(201);
    const minted = await mintRes.json();

    // Populate native PG subscription_headers table.
    const hdrStore = pgSubscriptionHeaderStore(srcFresh.db);
    await hdrStore.set("dr-sub-1", "dr-alice", ["X-DR-Webhook-Secret: parity-check-token"]);

    // 1. Run real `pg_dump` backup + manifest checksum via CLI!
    const backupDir = await mkdtemp(join(tmpdir(), "stoke-dr-backup-"));
    tempDirs.push(backupDir);

    const backupCli = await runCli([
      "scripts/engine-backup-verify.ts",
      "--backup",
      backupDir,
      "--source-url",
      srcFresh.dbUrl,
    ]);
    if (backupCli.exitCode !== 0) console.error("Backup stderr:", backupCli.stderr);
    expect(backupCli.exitCode).toBe(0);
    const backupOut = JSON.parse(backupCli.stdout);
    expect(backupOut.ok).toBe(true);
    expect(backupOut.backup.drafts).toBeGreaterThanOrEqual(1);
    expect(backupOut.backup.scopes).toBeGreaterThanOrEqual(4);

    // 2. Run real `pg_restore` -> `engine-restore-projections` checks -> manifest checksum parity into PG16 #2 (55722)!
    const restoreCli = await runCli([
      "scripts/engine-backup-verify.ts",
      "--restore",
      backupDir,
      "--target-url",
      dstDbUrl,
    ]);
    if (restoreCli.exitCode !== 0) console.error("Restore stderr:", restoreCli.stderr);
    expect(restoreCli.exitCode).toBe(0);
    const restoreOut = JSON.parse(restoreCli.stdout);
    expect(restoreOut.ok).toBe(true);
    expect(restoreOut.restore.manifestVerified).toBe(true);
    expect(restoreOut.restore.projections.ok).toBe(true);
    expect(restoreOut.restore.parity.ok).toBe(true);
    expect(restoreOut.restore.parity.mismatches).toEqual([]);

    // 3. Boot a freshly started Stoke server against the restored PG16 #2 database!
    const dstSrv = await startStokeServer({ dbUrl: dstDbUrl, demo: true });
    openServers.push(dstSrv);

    // 4. Run `--verify --source-url ... --target-url ...` with live HTTP smoke parity!
    const verifyCli = await runCli([
      "scripts/engine-backup-verify.ts",
      "--verify",
      "--source-url",
      srcFresh.dbUrl,
      "--target-url",
      dstDbUrl,
      "--smoke-source-origin",
      srcSrv.origin,
      "--smoke-target-origin",
      dstSrv.origin,
    ]);
    if (verifyCli.exitCode !== 0) console.error("Verify stderr:", verifyCli.stderr);
    expect(verifyCli.exitCode).toBe(0);
    const verifyOut = JSON.parse(verifyCli.stdout);
    expect(verifyOut.ok).toBe(true);
    expect(verifyOut.verify.projections.ok).toBe(true);
    expect(verifyOut.verify.parity.ok).toBe(true);
    expect(verifyOut.verify.parity.mismatches).toEqual([]);
    expect(verifyOut.verify.parity.sourceOverallDigest).toBe(verifyOut.verify.parity.targetOverallDigest);
    expect(verifyOut.verify.smoke.ok).toBe(true);

    // Confirm all core tables & operational tables were verified with 100% parity.
    const verifiedTables = new Set(verifyOut.verify.parity.tables.map((t: any) => t.table));
    for (const tbl of [
      "resource",
      "revision",
      "attachment_blob",
      "resource_history",
      "task_listing",
      "task_counts",
      "appointment_listing",
      "composition_listing",
      "composition_header",
      "text_listing",
      "resource_owner_task",
      "agent_tokens",
      "subscription_headers",
    ]) {
      expect(verifiedTables.has(tbl)).toBe(true);
    }

    // 5. Exhaustive live HTTP/FHIR/RLS/History/Bearer smoke comparison across source vs restored Stoke servers!
    const deepSmoke = await runLiveHttpSmoke({
      sourceOrigin: srcSrv.origin,
      targetOrigin: dstSrv.origin,
      queries: [
        { name: "metadata", path: "/fhir/metadata", expectStatus: 200 },
        { name: "tasks_updated", path: "/fhir/Task?_sort=-_lastUpdated&_count=50&_total=accurate", expectStatus: 200 },
        { name: "tasks_modified", path: "/fhir/Task?_sort=-modified&_count=50&_total=accurate", expectStatus: 200 },
        { name: "task_history_3_versions", path: "/fhir/Task/dr-hist-task/_history", expectStatus: 200 },
        { name: "deleted_tombstone_410", path: "/fhir/Task/dr-deleted-task", expectStatus: 410 },
        { name: "appointments", path: "/fhir/Appointment?_count=50&_total=accurate", expectStatus: 200 },
        { name: "compositions_and_drafts", path: "/fhir/Composition?_count=50&_total=accurate", expectStatus: 200 },
        { name: "documents", path: "/fhir/DocumentReference?_count=50&_total=accurate", expectStatus: 200 },
        { name: "dehydrated_doc_read", path: "/fhir/DocumentReference/dr-doc-dehydrated", expectStatus: 200 },
        { name: "dehydrated_doc_history", path: "/fhir/DocumentReference/dr-doc-dehydrated/_history", expectStatus: 200 },
        { name: "dehydrated_doc_vread_1", path: "/fhir/DocumentReference/dr-doc-dehydrated/_history/1", expectStatus: 200 },
        { name: "outline_covering", path: "/fhir/Group/cf-oo/$outline", expectStatus: 200 },
        // RLS enforcement parity: restricted space task & user-private list
        { name: "rls_restricted_denied_anon", path: "/fhir/Task/dr-secret-task", expectStatus: 404 },
        { name: "rls_restricted_denied_eve", path: "/fhir/Task/dr-secret-task", actor: "dr-eve", expectStatus: 404 },
        { name: "rls_restricted_allowed_alice", path: "/fhir/Task/dr-secret-task", actor: "dr-alice", expectStatus: 200 },
        { name: "rls_user_scope_denied_eve", path: "/fhir/List/dr-alice-private", actor: "dr-eve", expectStatus: 404 },
        { name: "rls_user_scope_allowed_alice", path: "/fhir/List/dr-alice-private", actor: "dr-alice", expectStatus: 200 },
        // Agent token Bearer auth parity on restored PG16!
        {
          name: "agent_token_bearer_auth",
          path: "/fhir/Task/dr-hist-task",
          headers: { authorization: `Bearer ${minted.token}` },
          expectStatus: 200,
        },
      ],
    });
    expect(deepSmoke.ok).toBe(true);
    for (const c of deepSmoke.checks) {
      expect(c.match).toBe(true);
    }

    // Verify restored server transparently hydrates dehydrated DocumentReference payloads bit-for-bit!
    const hydratedV2 = await (await fetch(`${dstSrv.origin}/fhir/DocumentReference/dr-doc-dehydrated`)).json();
    expect(Buffer.from(hydratedV2.content[0].attachment.data, "base64").toString("utf8")).toBe(
      "DR dehydrated attachment payload v2 — ".repeat(24),
    );
    expect(hydratedV2.content[0].attachment._data).toBeUndefined();
    const hydratedV1 = await (await fetch(`${dstSrv.origin}/fhir/DocumentReference/dr-doc-dehydrated/_history/1`)).json();
    expect(Buffer.from(hydratedV1.content[0].attachment.data, "base64").toString("utf8")).toBe(
      "DR dehydrated attachment payload v1 — ".repeat(24),
    );
    expect(hydratedV1.content[0].attachment._data).toBeUndefined();

    // 6. Negative tamper verification: mutate 1 character on target DB and confirm `--verify` exits 2 and catches it!
    const dstDb = new SQL(dstDbUrl, { max: 2 });
    try {
      await dstDb`update public.revision set body = replace(body, 'Public DR Task One', 'Tampered DR Task!')
        where key = 'Task/dr-pub-task-1'`;
    } finally {
      await dstDb.close();
    }
    const tamperCli = await runCli([
      "scripts/engine-backup-verify.ts",
      "--verify",
      "--source-url",
      srcFresh.dbUrl,
      "--target-url",
      dstDbUrl,
    ]);
    expect(tamperCli.exitCode).toBe(2);
    const tamperOut = JSON.parse(tamperCli.stdout);
    expect(tamperOut.ok).toBe(false);
    expect(tamperOut.verify.parity.ok).toBe(false);
    const mismatchKeys = tamperOut.verify.parity.mismatches.map((m: any) => `${m.category}:${m.name}`);
    expect(mismatchKeys).toContain("table:revision");
    expect(mismatchKeys).toContain("table:resource_history");
    expect(mismatchKeys).toContain("resourceType:Task");
    expect(mismatchKeys).toContain("scope:public");

    console.log(
      JSON.stringify({
        drill: "2-backup-restore-checksum-parity",
        overallDigest: verifyOut.verify.parity.sourceOverallDigest,
        tablesChecked: verifyOut.verify.parity.tablesChecked,
        resourceTypesChecked: verifyOut.verify.parity.resourceTypesChecked,
        scopesChecked: verifyOut.verify.parity.scopesChecked,
        smokeChecksPassed: deepSmoke.checks.length,
        tamperDetectedMismatches: mismatchKeys,
      }),
    );

    await Promise.all([srcSrv.stop(), dstSrv.stop()]);
  }, 120_000);
});
