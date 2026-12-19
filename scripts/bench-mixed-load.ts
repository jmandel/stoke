#!/usr/bin/env bun
/**
 * Permanent, comprehensive mixed-load performance benchmark suite for Stoke.
 *
 * Exercises ALL Stoke site functionality simultaneously against a realistic
 * PG16 1280m / shared_buffers=256MB instance via the zero-loopback native-PG server.ts:
 *
 *   Readers:
 *     - /fhir/Task search, sort, _include, _summary=count (task_counts), _filter, $or, _content
 *     - /meetings, /meetings/:id, Meetings Basic, Sessions, server-filtered Polls & OrganizationAffiliation
 *     - /calendar, /api/calendar (anon + auth), /calendar/feed/*.ics
 *     - /people, /fhir/Practitioner/$directory, $community, $profile
 *     - /spaces, /fhir/Group, Group/:id/$outline, Composition/:id/$render & reads
 *     - /fhir/Binary raw streaming + If-None-Match 304
 *
 *   Writers:
 *     - Concurrent Task/$create + Communication comments
 *     - Wiki REST edits + live Bun WebSocket /ws/doc/* binary Yjs updates & awareness
 *     - Presence heartbeats (POST /fhir/$process-message)
 *     - My Agenda (user:<id> RLS scope) toggles
 *     - Calendar preferences (user:<id> RLS scope) saves
 *     - Space/Group member updates
 *     - Agent-token authenticated writes (all-issues & account scopes)
 *     - Subscription registration / $status / delete lifecycle
 *
 *   Live Fanout:
 *     - 50+ concurrent open /fhir/$stream SSE connections receiving live push notifications
 *
 *   Telemetry & Audits:
 *     - Per-operation count, throughput (req/s), error count & rate, p50 / p95 / p99 / max ms
 *     - PG16 health: container peak RSS, shared_buffers cache hit ratio, lock waits, deadlocks, 40001 retries
 *     - EXPLAIN (ANALYZE, BUFFERS) for all 8 critical hot queries
 *     - Bun server health: peak & trajectory RSS/heap (leak check), event-loop lag p50/p95/p99/max, WS/SSE counts
 *
 * Usage:
 *   bun scripts/bench-mixed-load.ts [options]
 *     --dsn <postgres-url>    Use existing PG16 database instead of auto-spawning Docker container
 *     --no-seed               Skip seeding (discover existing resources from populated snapshot)
 *     --pg-port <port>        Host port for auto-spawned PG16 container (default: 55498)
 *     --container <name>      Docker container name for RSS sampling when using external --dsn
 *     --duration <seconds>    Steady-state duration after warmup (default: 30; CI smoke: 10)
 *     --warmup <seconds>      Warmup duration before measurement (default: 3)
 *     --concurrency <n>       Worker concurrency multiplier (default: 1)
 *     --sse <n>               Concurrent open /fhir/$stream SSE clients (default: 56)
 *     --ws <n>                Concurrent live /ws/doc/* Yjs WebSocket editors (default: 6)
 *     --scale <s|m|l>         Seed corpus size: small | medium | large (default: medium)
 *     --json <path>           Write JSON report to path (use "-" for stdout only)
 */

import { SQL } from "bun";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import * as Y from "yjs";
import * as encoding from "lib0/encoding";
import { initialize, seed } from "../src/engine/store";
import { plan } from "../src/engine/query";
import { authorityScope, policyResource } from "../src/engine/access";
import { directoryScope } from "../src/community/account";
import { intakePolicy } from "../src/community/intake";
import { decisionFixtures } from "../src/engine/decisions";
import {
  EXT,
  NS,
  SYS_SPACE_KEY,
  basicToTracker,
  issueToTask,
  joinTracker,
  spaceToGroup,
  trackerToBasic,
} from "../src/model";
import { FHIR_FEEDBACK } from "../src/workflow/hl7";
import { responseFrom } from "../src/forms/model";
import { collectionExtension, collectionResource } from "../src/forms/collection";
import { answerScope } from "../src/engine/access/collections";
import { pageComposition, markdownToSections, draftComposition, draftIdOf } from "../src/wiki/model";
import { toAppointment } from "../src/calendar/model";
import {
  MEETING_EXT,
  affiliationId,
  meetingId as buildMeetingId,
  organizationId,
  pollId,
  roomLocationId,
  sessionId,
  toMeetingAffiliation,
  toMeetingBasic,
  toMeetingOrganization,
  toPollQuestionnaire,
  toRoomLocation,
  toSessionAppointment,
  toVenueLocation,
  venueLocationId,
} from "../src/meetings/model";
import { myAgendaListId, toMyAgendaList } from "../src/meetings/agendaList";
import { profileDestination } from "../src/personLinks";
import {
  WS_SYNC_STEP2,
  WS_SYNC_UPDATE,
  decodeWsFrame,
  encodeWsAwareness,
  encodeWsSync,
} from "../src/live/doc";
import { presenceBundle } from "../src/live/presence";
import { BP, CS_CHANNEL_TYPE, topicUrl } from "../src/live/topics";
import { wikiSeed } from "./engine-wiki";
import { operatorRoster, previewAdmin } from "./engine-preview-admin";
import {
  createWgmSurgeOverlay,
  linearSlopeMBPerMin,
  startPgContentionSampler,
  startSlowClients,
  type PgContentionSummary,
  type SlowClientHandle,
  type SlowClientStats,
  type WgmSurgeHandle,
  type WgmSurgeStats,
} from "./bench-wgm-stress";

interface ServerMemSample {
  t: number;
  rssMB: number;
  heapUsedMB: number;
  heapTotalMB: number;
  openFds: number;
  activeTimers: number;
  jscObjects: number;
}

// ---------------------------------------------------------------------------
// Internal server child mode (--internal-serve)
// Runs server.ts in an isolated Bun process with native event-loop lag + RSS IPC.
// ---------------------------------------------------------------------------
if (process.argv.includes("--internal-serve")) {
  const jsc: any = require("bun:jsc");
  const lagSamples: number[] = [];
  const memSamples: ServerMemSample[] = [];
  const intervalMs = 20;
  let expected = performance.now() + intervalMs;
  const lagTimer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - expected);
    if (lagSamples.length < 100_000) lagSamples.push(lag);
    expected = now + intervalMs;
  }, intervalMs);
  (lagTimer as any).unref?.();

  const readMemPoint = (): ServerMemSample => {
    const m = process.memoryUsage();
    let openFds = 0;
    try {
      openFds = readdirSync("/proc/self/fd").length;
    } catch {
      openFds = 0;
    }
    let activeTimers = 0;
    let jscObjects = 0;
    try {
      const h = jsc.heapStats();
      jscObjects = Number(h?.objectCount ?? 0);
      activeTimers = Number(h?.objectTypeCounts?.Timeout ?? 0);
    } catch {
      // ignore if unavailable
    }
    return {
      t: Date.now(),
      rssMB: +(m.rss / 2 ** 20).toFixed(2),
      heapUsedMB: +(m.heapUsed / 2 ** 20).toFixed(2),
      heapTotalMB: +(m.heapTotal / 2 ** 20).toFixed(2),
      openFds,
      activeTimers,
      jscObjects,
    };
  };

  const sampleMem = () => {
    memSamples.push(readMemPoint());
  };
  sampleMem();
  const memTimer = setInterval(sampleMem, 500);
  (memTimer as any).unref?.();

  const mod = await import("../server");

  process.on("message", async (msg: any) => {
    if (msg?.type === "reset-samples") {
      lagSamples.length = 0;
      memSamples.length = 0;
      sampleMem();
      process.send?.({ type: "reset-ack" });
    } else if (msg?.type === "probe") {
      process.send?.({ type: "probe", sample: readMemPoint() });
    } else if (msg?.type === "snapshot") {
      sampleMem();
      process.send?.({
        type: "snapshot",
        lagSamples: lagSamples.slice(),
        memSamples: memSamples.slice(),
      });
    } else if (msg?.type === "gc-and-snapshot") {
      try {
        Bun.gc(true);
      } catch {
        // ignore
      }
      process.send?.({ type: "gc-snapshot", sample: readMemPoint() });
    } else if (msg?.type === "stop") {
      clearInterval(lagTimer);
      clearInterval(memTimer);
      try {
        await mod.stopApplication();
      } catch {
        // ignore shutdown races
      }
      process.send?.({ type: "stopped" });
      process.exit(0);
    }
  });

  process.send?.({ type: "ready" });
  // Keep alive until stop message
  await new Promise(() => {});
}

// ---------------------------------------------------------------------------
// Types & CLI Parsing
// ---------------------------------------------------------------------------
type Scale = "small" | "medium" | "large";
type Scenario = "mixed" | "wgm-surge";

interface Config {
  dsn?: string;
  noSeed: boolean;
  pgPort: number;
  container?: string;
  scenario: Scenario;
  durationSec: number;
  warmupSec: number;
  concurrency: number;
  sseClients: number;
  wsClients: number;
  slowSseClients: number;
  slowPdfClients: number;
  slowRateKbps: number;
  soak: boolean;
  hotCommenters: number;
  agendaPollWriters: number;
  surgeRooms?: number;
  scale: Scale;
  jsonOut?: string;
}

function parseArgs(argv: string[]): Config {
  const cfg: Config = {
    noSeed: false,
    pgPort: 55498,
    scenario: "mixed",
    durationSec: 30,
    warmupSec: 3,
    concurrency: 1,
    sseClients: 56,
    wsClients: 6,
    slowSseClients: 0,
    slowPdfClients: 0,
    slowRateKbps: 16,
    soak: false,
    hotCommenters: 36,
    agendaPollWriters: 100,
    scale: "medium",
  };
  let warmupExplicit = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Missing value for ${a}`);
      return v;
    };
    if (a === "--dsn") cfg.dsn = next();
    else if (a === "--no-seed") cfg.noSeed = true;
    else if (a === "--pg-port") cfg.pgPort = Number(next());
    else if (a === "--container") cfg.container = next();
    else if (a === "--scenario") {
      const sc = next();
      if (sc === "mixed" || sc === "wgm-surge") cfg.scenario = sc;
      else throw new Error(`Invalid --scenario: ${sc} (expected mixed | wgm-surge)`);
    } else if (a === "--duration") cfg.durationSec = Number(next());
    else if (a === "--warmup") {
      cfg.warmupSec = Number(next());
      warmupExplicit = true;
    } else if (a === "--concurrency") cfg.concurrency = Number(next());
    else if (a === "--sse") cfg.sseClients = Number(next());
    else if (a === "--ws") cfg.wsClients = Number(next());
    else if (a === "--slow-sse") cfg.slowSseClients = Number(next());
    else if (a === "--slow-pdf") cfg.slowPdfClients = Number(next());
    else if (a === "--slow-rate-kbps") cfg.slowRateKbps = Number(next());
    else if (a === "--soak") cfg.soak = true;
    else if (a === "--hot-commenters") cfg.hotCommenters = Number(next());
    else if (a === "--agenda-poll-writers") cfg.agendaPollWriters = Number(next());
    else if (a === "--surge-rooms") cfg.surgeRooms = Number(next());
    else if (a === "--scale") {
      const s = next();
      if (s === "s" || s === "small") cfg.scale = "small";
      else if (s === "m" || s === "medium") cfg.scale = "medium";
      else if (s === "l" || s === "large") cfg.scale = "large";
      else throw new Error(`Invalid --scale: ${s}`);
    } else if (a === "--json") cfg.jsonOut = next();
    else if (a === "--help" || a === "-h") {
      console.log(`Usage: bun scripts/bench-mixed-load.ts [options]
  --dsn <pg-url>              Existing PG16 DSN (otherwise auto-spawns 1280m PG16 container)
  --no-seed                   Skip seeding; auto-discover targets from existing DB/Woodear snapshot
  --pg-port <port>            Port for auto-spawned PG16 container (default 55498)
  --container <name>          Docker container name for RSS & PG log sampling with external --dsn
  --scenario <mixed|wgm-surge> Workload scenario (default mixed)
  --duration <sec>            Steady-state measurement duration (default 30)
  --warmup <sec>              Warmup duration (default 3, or 2 if duration<=10)
  --concurrency <n>           Concurrency multiplier (default 1)
  --sse <n>                   Concurrent /fhir/$stream SSE clients (default 56)
  --ws <n>                    Concurrent /ws/doc/* Yjs WebSocket editors (default 6)
  --slow-sse <n>              Throttled/paused slow-LTE /fhir/$stream SSE clients (default 0)
  --slow-pdf <n>              Throttled slow-LTE Binary PDF download clients (default 0)
  --slow-rate-kbps <n>        Target throttle rate for slow-LTE clients in KB/s (default 16)
  --soak                      Enable strict post-drain zero-leak assertions & 5s soak telemetry
  --hot-commenters <n>        WGM surge: concurrent commenters on single hot Task (default 36)
  --agenda-poll-writers <n>   WGM surge: concurrent My Agenda + Poll votes burst (default 100)
  --surge-rooms <n>           WGM surge: rapid /ws/doc/* room opens per wave (default 20/40)
  --scale <s|m|l>             Corpus size: small | medium | large (default medium)
  --json <path>               Write JSON report to file ("-" for stdout JSON)`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!warmupExplicit && cfg.durationSec <= 10) cfg.warmupSec = 2;
  if (
    !(cfg.durationSec > 0) ||
    !(cfg.concurrency >= 1) ||
    !(cfg.sseClients >= 0) ||
    !(cfg.wsClients >= 0) ||
    !(cfg.slowSseClients >= 0) ||
    !(cfg.slowPdfClients >= 0) ||
    !(cfg.slowRateKbps > 0)
  ) {
    throw new Error("Invalid numeric benchmark configuration");
  }
  return cfg;
}

// ---------------------------------------------------------------------------
// Latency & Metric Helpers
// ---------------------------------------------------------------------------
interface OpMetrics {
  latencies: number[];
  errors: number;
  errorSamples: string[];
  statuses: Record<string, number>;
}

class MetricRegistry {
  private ops = new Map<string, OpMetrics>();
  measuring = false;

  ensure(name: string): OpMetrics {
    let m = this.ops.get(name);
    if (!m) {
      m = { latencies: [], errors: 0, errorSamples: [], statuses: {} };
      this.ops.set(name, m);
    }
    return m;
  }

  record(name: string, ms: number, ok: boolean, status?: number | string, errDetail?: string) {
    if (!this.measuring) return;
    const m = this.ensure(name);
    m.latencies.push(ms);
    if (status !== undefined) {
      const k = String(status);
      m.statuses[k] = (m.statuses[k] ?? 0) + 1;
    }
    if (!ok) {
      m.errors++;
      if (errDetail && m.errorSamples.length < 5) m.errorSamples.push(errDetail);
    }
  }

  summarize(durationSec: number) {
    const out: Record<
      string,
      {
        count: number;
        rps: number;
        errors: number;
        errorRatePct: number;
        p50: number;
        p95: number;
        p99: number;
        max: number;
        statuses: Record<string, number>;
        errorSamples: string[];
      }
    > = {};
    for (const [name, m] of [...this.ops.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const s = pctStats(m.latencies);
      out[name] = {
        count: m.latencies.length,
        rps: +(m.latencies.length / Math.max(0.001, durationSec)).toFixed(2),
        errors: m.errors,
        errorRatePct: m.latencies.length ? +((m.errors / m.latencies.length) * 100).toFixed(3) : 0,
        ...s,
        statuses: m.statuses,
        errorSamples: m.errorSamples,
      };
    }
    return out;
  }
}

function pctStats(values: number[]): { p50: number; p95: number; p99: number; max: number } {
  if (!values.length) return { p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = values.slice().sort((a, b) => a - b);
  const q = (p: number) => +sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))].toFixed(2);
  return { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) };
}

function findFreePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
  const port = s.port!;
  s.stop(true);
  return port;
}

// ---------------------------------------------------------------------------
// Disposable PG16 1280m Container Lifecycle & Docker RSS Sampler
// ---------------------------------------------------------------------------
interface PgContainer {
  name: string;
  dsn: string;
  stop: () => void;
}

async function startDisposablePg16(port: number): Promise<PgContainer> {
  const name = `stoke-mixed-bench-${randomBytes(4).toString("hex")}`;
  const password = randomBytes(16).toString("hex");
  execFileSync(
    "docker",
    [
      "run",
      "-d",
      "--name",
      name,
      "--memory=1280m",
      "--memory-swap=1280m",
      "-p",
      `127.0.0.1:${port}:5432`,
      "-e",
      `POSTGRES_PASSWORD=${password}`,
      "-e",
      "POSTGRES_USER=postgres",
      "-e",
      "POSTGRES_DB=stoke_bench",
      "postgres:16-alpine",
      "postgres",
      "-c",
      "shared_buffers=256MB",
      "-c",
      "effective_cache_size=900MB",
      "-c",
      "work_mem=8MB",
      "-c",
      "maintenance_work_mem=64MB",
      "-c",
      "max_connections=100",
      "-c",
      "random_page_cost=1.1",
      "-c",
      "jit=off",
      "-c",
      "log_line_prefix=%m [%p] %e ",
      "-c",
      "log_lock_waits=on",
      "-c",
      "deadlock_timeout=50ms",
    ],
    { stdio: "pipe" },
  );

  const stop = () => {
    try {
      execFileSync("docker", ["rm", "-fv", name], { stdio: "pipe" });
    } catch {
      // already removed
    }
  };

  for (let i = 0; i < 80; i++) {
    try {
      execFileSync("docker", ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", "stoke_bench"], {
        stdio: "pipe",
      });
      break;
    } catch {
      if (i === 79) {
        stop();
        throw new Error(`Disposable PG16 container ${name} did not become ready`);
      }
      await Bun.sleep(250);
    }
  }

  execFileSync("docker", ["exec", name, "psql", "-U", "postgres", "-d", "stoke_bench", "-c", "create role engine_reader nologin;"], {
    stdio: "pipe",
  });

  return {
    name,
    dsn: `postgres://postgres:${password}@127.0.0.1:${port}/stoke_bench`,
    stop,
  };
}

async function sampleContainerRssMB(containerName: string): Promise<number | undefined> {
  try {
    const proc = Bun.spawn(["docker", "stats", "--no-stream", "--format", "{{.MemUsage}}", containerName], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const out = (await new Response(proc.stdout).text()).trim();
    await proc.exited;
    const first = out.split("/")[0]?.trim() ?? "";
    const m = /^([\d.]+)\s*(KiB|MiB|GiB|kB|MB|GB|B)$/i.exec(first);
    if (!m) return undefined;
    const val = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === "gib" || unit === "gb") return +(val * 1024).toFixed(2);
    if (unit === "mib" || unit === "mb") return +val.toFixed(2);
    if (unit === "kib" || unit === "kb") return +(val / 1024).toFixed(2);
    return +(val / 2 ** 20).toFixed(2);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Realistic Multi-Domain Gen-20 Seeder (and Snapshot Discovery)
// ---------------------------------------------------------------------------
interface BenchTargets {
  actors: string[];
  burstActors: string[];
  taskIds: string[];
  hotTaskId?: string;
  restrictedTaskId?: string;
  meetingIds: string[];
  sessionIdsByMeeting: Record<string, string[]>;
  outlineSpaceIds: string[];
  wikiReadIds: string[];
  wikiRestEditIds: string[];
  wikiWsDocIds: string[];
  binaryIds: string[];
  pdfBinaryIds: { id: string; contentType: string; approxBytes: number }[];
  calendarCallIds: string[];
  calendarFromIso: string;
  calendarToIso: string;
  spaceUpdateIds: string[];
  profileIds: string[];
  collectionId: string;
  livePollCanonical?: string;
  livePollLinkId?: string;
  seededCounts: Record<string, number>;
}

// Valid 1x1 PNG bytes for authentic Binary image sniffing & streaming
const VALID_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeSyntheticPdfB64(approxBytes: number, label: string): { b64: string; byteLength: number } {
  const header = `%PDF-1.4\n% Stoke WGM Benchmark PDF (${label})\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`;
  const footer = `\n%%EOF\n`;
  const padLen = Math.max(1024, approxBytes - header.length - footer.length);
  const buf = Buffer.alloc(header.length + padLen + footer.length);
  buf.write(header, 0, "ascii");
  // Fill with repeatable non-trivial PDF comment stream bytes so gzip doesn't collapse to 0
  const chunk = randomBytes(Math.min(16_384, padLen));
  for (let off = 0; off < padLen; off += chunk.length) {
    chunk.copy(buf, header.length + off, 0, Math.min(chunk.length, padLen - off));
  }
  buf.write(footer, header.length + padLen, "ascii");
  return { b64: buf.toString("base64"), byteLength: buf.length };
}

async function seedCorpus(db: SQL, scale: Scale): Promise<BenchTargets> {
  const mult = scale === "small" ? 0.35 : scale === "large" ? 2.5 : 1;
  const nTasks = Math.round(2200 * mult);
  const nRestrictedTasks = Math.round(250 * mult);
  const nComments = Math.round(400 * mult);
  const nWikiPages = Math.max(40, Math.round(90 * mult));
  const nCollections = Math.round(24 * mult);
  const nMeetings = Math.max(4, Math.round(8 * mult));
  const nSessionsPerMeeting = Math.max(20, Math.round(40 * mult));
  const nPollsPerMeeting = Math.max(10, Math.round(20 * mult));
  const nAffilsPerMeeting = Math.max(6, Math.round(12 * mult));
  const nCalendarCalls = Math.round(480 * mult);
  const nPeople = Math.max(80, Math.round(260 * mult));
  const nBinaries = Math.max(12, Math.round(24 * mult));
  const nLargePdfs = 4;
  const pdfTargetBytes = scale === "small" ? 384 * 1024 : 1536 * 1024;

  const t0 = performance.now();
  await initialize(db);

  const fixture = await decisionFixtures();
  const baseRecords: { scope: string; resource: any }[] = [];
  const counts: Record<string, number> = {};
  const add = (scope: string, resource: any) => {
    baseRecords.push({ scope, resource });
    counts[resource.resourceType] = (counts[resource.resourceType] ?? 0) + 1;
  };

  // Core decision fixtures (FHIR tracker, workflow, fieldSet, forms, community space, drew & sam)
  const fhirTrackerBasic = fixture.seed.find((r) => r.resourceType === "Basic" && r.id === "tracker-fhir")!;
  const fhirTracker = basicToTracker(fhirTrackerBasic);
  const counterExt = fhirTrackerBasic.extension.find((e: any) => e.url === EXT.trackerCounter);
  counterExt.valueInteger = nTasks + 5;

  const cdaTrackerId = "tracker-cda";
  const cdaTracker = { ...fhirTracker, id: cdaTrackerId, key: "CDA", name: "CDA", counter: nRestrictedTasks + 5 };
  const joinedFhir = joinTracker(fhirTracker, FHIR_FEEDBACK.workflow, FHIR_FEEDBACK.fieldSet);
  const joinedCda = joinTracker(cdaTracker, FHIR_FEEDBACK.workflow, FHIR_FEEDBACK.fieldSet);

  for (const r of fixture.seed) {
    if (r.resourceType === "Practitioner" && r.active === undefined) r.active = true;
    add("public", r);
  }
  for (const r of wikiSeed()) add("public", r);

  // Additional Practitioners (bench actors + directory crowd + profile redirects + identity-directory)
  const benchActors = ["drew", "sam", "bench-a", "bench-b", "bench-c", "bench-d", "bench-e", "bench-f"];
  add("public", { resourceType: "Practitioner", id: "steward", active: true, name: [{ text: "Policy Steward", family: "Steward" }] });
  add("public", { resourceType: "Practitioner", id: "guest", active: true, name: [{ text: "Agenda Guest", family: "Guest" }] });
  add("public", previewAdmin);
  add(authorityScope, operatorRoster(true));

  for (const id of benchActors.slice(2)) {
    add("public", {
      resourceType: "Practitioner",
      id,
      active: true,
      name: [{ text: `Bench Editor ${id.toUpperCase()}`, family: `Bench${id.slice(-1).toUpperCase()}`, given: ["Editor"] }],
    });
  }

  const profileIds: string[] = [];
  for (let i = 1; i <= nPeople; i++) {
    const id = `u-bench-${String(i).padStart(4, "0")}`;
    const isRedirect = i % 40 === 0;
    const person: any = {
      resourceType: "Practitioner",
      id,
      active: true,
      name: [{ text: `Participant ${i}`, family: `Family${i % 50}`, given: [`Given${i}`] }],
      telecom: [{ system: "url", value: `https://example.org/people/${id}` }],
      ...(isRedirect
        ? { extension: [{ url: profileDestination, valueReference: { reference: "Practitioner/drew" } }] }
        : {}),
    };
    add("public", person);

    // Populate identity-directory scope (PractitionerRole + List referencing public Practitioner)
    // so native $community and $profile are enabled and realistic!
    if (i <= Math.min(80, nPeople) && !isRedirect) {
      profileIds.push(id);
      add(directoryScope, {
        resourceType: "PractitionerRole",
        id: `role-${id}`,
        active: true,
        practitioner: { reference: `Practitioner/${id}` },
        telecom: [{ system: "email", value: `${id}@example.org` }],
        code: [{ text: i % 5 === 0 ? "Co-chair" : "Contributor" }],
      });
      if (i % 4 === 0) {
        add(directoryScope, {
          resourceType: "List",
          id: `dir-list-${id}`,
          status: "current",
          mode: "working",
          entry: [{ item: { reference: `Practitioner/${id}` } }],
        });
      }
    }
  }
  // Ensure drew & sam also have identity-directory roles
  for (const id of ["drew", "sam"]) {
    profileIds.push(id);
    add(directoryScope, {
      resourceType: "PractitionerRole",
      id: `role-${id}`,
      active: true,
      practitioner: { reference: `Practitioner/${id}` },
      telecom: [{ system: "email", value: `${id}@example.org` }],
      code: [{ text: "Co-chair" }],
    });
  }

  // Restricted tracker + committee policy + intake policy so all benchActors can file issues via Task/$create
  add("restricted", trackerToBasic(cdaTracker));
  add(authorityScope, {
    resourceType: "Group",
    id: "committee",
    type: "practitioner",
    actual: true,
    active: true,
    member: benchActors.map((a) => ({ entity: { reference: `Practitioner/${a}` } })),
  });
  add(
    authorityScope,
    policyResource({
      scope: "restricted",
      id: "restricted-policy",
      root: `Basic/${cdaTrackerId}`,
      readers: [{ kind: "group", reference: "Group/committee" }],
      managers: ["Practitioner/steward"],
    }),
  );
  add(
    authorityScope,
    intakePolicy(
      "Basic/tracker-fhir",
      benchActors.map((a) => `Practitioner/${a}`),
    ),
  );

  // Additional Spaces (including dedicated writable spaces for Group PUTs)
  const spaceUpdateIds: string[] = [];
  for (let i = 0; i < 6; i++) {
    const id = `bench-space-${i}`;
    spaceUpdateIds.push(id);
    add(
      "public",
      spaceToGroup({
        id,
        key: `BSP${i}`,
        name: `Benchmark Space ${i}`,
        members: ["drew", "sam"],
        trackers: [],
        description: `Mixed-load benchmark working space ${i}`,
        color: "#225588",
      }),
    );
  }

  // Public + Restricted Tasks
  const workgroups = [
    "FHIR Infrastructure",
    "Patient Administration",
    "Clinical Decision Support",
    "Structured Documents",
    "Vocabulary",
    "Security",
  ];
  const specs = ["FHIR-core", "US-Core", "SDC", "SMART-App-Launch", "Subscriptions-Backport"];
  const states = ["submitted", "triaged", "waiting-for-input", "resolved-change-required", "applied"];
  const taskIds: string[] = ["feedback"];
  const baseEpoch = Date.UTC(2026, 0, 1);

  for (let i = 1; i <= nTasks; i++) {
    const id = `bench-task-${i}`;
    if (i <= 200) taskIds.push(id);
    const st = states[i % states.length];
    const done = st === "applied";
    const owner = benchActors[i % benchActors.length];
    const authored = new Date(baseEpoch + i * 3600_000).toISOString();
    const issue = issueToTask(
      {
        id,
        key: `FHIR-${i + 1}`,
        tracker: fhirTracker.id,
        space: "community",
        summary: `Benchmark issue #${i}: ${workgroups[i % workgroups.length]} ${specs[i % specs.length]} clarification`,
        description: `Detailed specification feedback for FHIR-${i + 1} regarding search parameters, subscriptions, and ${workgroups[i % workgroups.length]} conformance.`,
        type: i % 3 === 0 ? "technical-correction" : "change-request",
        status: st,
        done,
        priority: i % 5 === 0 ? "urgent" : "routine",
        assignee: owner,
        labels: i % 4 === 0 ? ["ballot", "r5"] : ["r4"],
        links: [],
        created: authored,
        updated: authored,
        fields: {
          workgroup: [workgroups[i % workgroups.length]],
          specification: [specs[i % specs.length]],
        },
      },
      joinedFhir,
    );
    add("public", issue);
  }

  let restrictedTaskId: string | undefined;
  for (let i = 1; i <= nRestrictedTasks; i++) {
    const id = `bench-cda-${i}`;
    if (i === 1) restrictedTaskId = id;
    const authored = new Date(baseEpoch + i * 7200_000).toISOString();
    const issue = issueToTask(
      {
        id,
        key: `CDA-${i}`,
        tracker: cdaTracker.id,
        space: "community",
        summary: `Restricted CDA issue #${i}`,
        description: `Committee-restricted review item CDA-${i}.`,
        type: "change-request",
        status: i % 2 === 0 ? "triaged" : "submitted",
        done: false,
        priority: "routine",
        assignee: benchActors[i % benchActors.length],
        labels: ["cda"],
        links: [],
        created: authored,
        updated: authored,
        fields: { workgroup: ["Structured Documents"], specification: ["CDA-R2"] },
      },
      joinedCda,
    );
    add("restricted", issue);
  }

  // Comments referencing Tasks (populates current_reference + resource_owner_task!)
  for (let i = 1; i <= nComments; i++) {
    const isRestricted = i <= Math.min(40, nRestrictedTasks);
    const targetTask = isRestricted ? `Task/bench-cda-${i}` : `Task/bench-task-${((i - 1) % nTasks) + 1}`;
    add(isRestricted ? "restricted" : "public", {
      resourceType: "Communication",
      id: `bench-comm-${i}`,
      status: "completed",
      partOf: [{ reference: targetTask }],
      sent: new Date(baseEpoch + i * 1800_000).toISOString(),
      sender: { reference: `Practitioner/${benchActors[i % benchActors.length]}` },
      payload: [{ contentString: `Benchmark discussion note #${i} referencing ${targetTask}.` }],
    });
  }

  // Wiki Compositions (read pages, REST edit pages, and WebSocket Yjs co-edit pages)
  const wikiReadIds: string[] = ["meeting-notes", "wgm-week"];
  const wikiRestEditIds: string[] = [];
  const wikiWsDocIds: string[] = [];
  for (let i = 1; i <= nWikiPages; i++) {
    const id = `bench-page-${i}`;
    const space = i <= 60 ? "community" : spaceUpdateIds[i % spaceUpdateIds.length];
    const md = [
      `## Overview ${i}`,
      `Collaborative working group documentation page #${i} covering FHIR R4 search, subscriptions, and live co-editing.`,
      `- [ ] Review item FHIR-${(i % nTasks) + 1}`,
      `| Metric | Target | Status |\n| --- | --- | --- |\n| p95 | < 50ms | Active |`,
    ].join("\n\n");
    add(
      "public",
      pageComposition({
        id,
        space,
        parent: space === "community" ? "meeting-notes" : undefined,
        home: space !== "community" && i % 10 === 0,
        author: benchActors[i % benchActors.length],
        title: `Benchmark Wiki Page ${i}`,
        date: new Date(baseEpoch + i * 3600_000).toISOString(),
        sections: markdownToSections(md),
      }),
    );
    if (i <= 4) wikiRestEditIds.push(id);
    else if (i <= Math.min(nWikiPages - 6, 36)) wikiWsDocIds.push(id);
    else wikiReadIds.push(id);
  }

  // Structured Forms + Private Collections (Basic/fc-*) + answer-* QuestionnaireResponses
  const formQ = {
    resourceType: "Questionnaire",
    id: "bench-survey-q",
    status: "active",
    title: "Benchmark Private Survey",
    url: `${NS}/Questionnaire/bench-survey`,
    version: "1",
    item: [{ linkId: "feedback", type: "string", required: true, text: "Feedback" }],
  };
  add("public", formQ);
  // Active live meeting poll Questionnaire (non-workflow, non-wgm- prefix) for WGM surge poll voting
  const livePollQ = {
    resourceType: "Questionnaire",
    id: "bench-live-poll-1",
    status: "active",
    title: "Live WGM Session Poll",
    url: `${NS}/Questionnaire/bench-live-poll-1`,
    version: "1",
    item: [{ linkId: "vote", type: "string", required: true, text: "Which FHIR release do you target?" }],
  };
  add("public", livePollQ);
  const livePollCanonical = `${livePollQ.url}|${livePollQ.version}`;
  const collectionId = "fc-bench-1";
  for (let i = 1; i <= nCollections; i++) {
    const cid = `fc-bench-${i}`;
    const homePage = `bench-page-${Math.min(nWikiPages, 10 + i)}`;
    add("public", {
      ...collectionResource({
        id: cid,
        home: homePage,
        title: `Private Collection ${i}`,
        questionnaire: `${formQ.url}|1`,
        status: "open",
        amend: "author",
        submit: "signed-in-readers",
        visibility: "private",
      }),
      author: { reference: "Practitioner/drew" },
    });
    // Add 3 private author answers per collection in answer-* scopes (populates answer_term!)
    for (let j = 0; j < 3; j++) {
      const responder = `Practitioner/${benchActors[(i + j) % benchActors.length]}`;
      const aScope = answerScope(cid, responder);
      add(aScope, {
        resourceType: "QuestionnaireResponse",
        id: `bench-ans-${i}-${j}`,
        status: "completed",
        questionnaire: `${formQ.url}|1`,
        author: { reference: responder },
        authored: new Date(baseEpoch + (i * 10 + j) * 60_000).toISOString(),
        extension: [collectionExtension(cid)],
        item: [{ linkId: "feedback", answer: [{ valueString: `Private response ${i}-${j}` }] }],
      });
    }
  }

  // Meetings + Venues + Rooms + Sessions + Polls + OrganizationAffiliations + Binary Blobs
  const meetingIds: string[] = [];
  const sessionIdsByMeeting: Record<string, string[]> = {};
  const binaryIds: string[] = [];

  for (let m = 1; m <= nMeetings; m++) {
    const evId = `bench2026m${m}`;
    const mId = buildMeetingId(evId);
    meetingIds.push(mId);
    sessionIdsByMeeting[mId] = [];

    const venueId = venueLocationId(evId);
    const trackList = [
      { id: "fhir-core", name: "FHIR Core", kind: "track" as const },
      { id: "clinical", name: "Clinical", kind: "track" as const },
      { id: "terminology", name: "Terminology", kind: "track" as const },
      { id: "security", name: "Security", kind: "track" as const },
    ];
    add(
      "public",
      toVenueLocation({
        id: venueId,
        eventId: evId,
        name: `HL7 Conference Center ${m}`,
        mode: "hybrid",
        city: "Boston",
        addressText: "Boston, MA, USA",
      }),
    );
    add(
      "public",
      toMeetingBasic({
        id: mId,
        eventId: evId,
        title: `HL7 Working Group Meeting & Connectathon #${m}`,
        kind: m % 2 === 0 ? "connectathon" : "wgm",
        mode: "hybrid",
        startDate: `2026-0${Math.min(9, m)}-10`,
        endDate: `2026-0${Math.min(9, m)}-15`,
        timezone: "America/New_York",
        venueLocationId: venueId,
        aboutMarkdown: `Full benchmark meeting #${m} with sessions, polls, sponsors, and slides.`,
        tracks: trackList,
        sessionCount: nSessionsPerMeeting,
        slideCount: 4,
        videoCount: 2,
      }),
    );

    const rooms: string[] = [];
    for (let r = 1; r <= 6; r++) {
      const rId = roomLocationId(evId, String(r));
      rooms.push(rId);
      add(
        "public",
        toRoomLocation({
          id: rId,
          eventId: evId,
          name: `Ballroom ${String.fromCharCode(64 + r)}`,
          venueLocationId: venueId,
        }),
      );
    }

    for (let s = 1; s <= nSessionsPerMeeting; s++) {
      const sId = sessionId(evId, String(s));
      sessionIdsByMeeting[mId].push(sId);
      const startMs = Date.UTC(2026, m - 1, 10 + (s % 5), 9 + (s % 8), 0);
      add(
        "public",
        toSessionAppointment({
          id: sId,
          eventId: evId,
          sessionId: String(s),
          meetingId: mId,
          title: `Session ${m}.${s}: FHIR Interoperability Track`,
          status: "booked",
          kind: m % 2 === 0 ? "connectathon" : "wgm",
          descriptionMarkdown: `Deep dive session #${s} at meeting #${m}.`,
          start: new Date(startMs).toISOString(),
          end: new Date(startMs + 90 * 60_000).toISOString(),
          tracks: [trackList[s % trackList.length]],
          roomLocationId: rooms[s % rooms.length],
          speakers: [{ name: "Drew Vale", practitionerId: "drew" }],
        }),
      );
    }

    for (let p = 1; p <= nPollsPerMeeting; p++) {
      const pId = pollId(evId, "session", String(p));
      const targetSession = sessionIdsByMeeting[mId][p % sessionIdsByMeeting[mId].length];
      add(
        "public",
        toPollQuestionnaire({
          id: pId,
          eventId: evId,
          meetingId: mId,
          scope: "session",
          pollId: String(p),
          subjectRef: `Appointment/${targetSession}`,
          title: `Poll ${m}.${p}: Which FHIR release do you target?`,
          created: new Date(baseEpoch + (m * 100 + p) * 60_000).toISOString(),
          options: [
            { id: "r4", text: "FHIR R4", votes: 42 + p },
            { id: "r5", text: "FHIR R5", votes: 19 + (p % 7) },
          ],
        }),
      );
    }

    for (let a = 1; a <= nAffilsPerMeeting; a++) {
      const orgName = `HealthTech Partner ${m}-${a}`;
      const oId = organizationId(orgName);
      const kind = a % 2 === 0 ? "sponsor" : "exhibitor";
      const aId = affiliationId(evId, kind, String(a));
      add("public", toMeetingOrganization({ id: oId, name: orgName, kind }));
      add(
        "public",
        toMeetingAffiliation({
          id: aId,
          eventId: evId,
          meetingId: mId,
          kind,
          organizationId: oId,
          organizationName: orgName,
          tier: a <= 2 ? "Gold" : "Silver",
          booth: `B-${100 + a}`,
          slogan: `Advancing FHIR interoperability #${a}`,
        }),
      );
    }
  }

  // Binary blobs (valid PNGs with securityContext)
  for (let b = 1; b <= nBinaries; b++) {
    const id = `bench-bin-${b}`;
    binaryIds.push(id);
    add("public", {
      resourceType: "Binary",
      id,
      contentType: "image/png",
      securityContext: { reference: `Basic/${meetingIds[b % meetingIds.length]}` },
      data: VALID_PNG_B64,
    });
  }

  // Large PDF Binary blobs for --slow-pdf backpressure stress
  const pdfBinaryIds: { id: string; contentType: string; approxBytes: number }[] = [];
  for (let p = 1; p <= nLargePdfs; p++) {
    const id = `bench-pdf-${p}`;
    const pdf = makeSyntheticPdfB64(pdfTargetBytes, id);
    pdfBinaryIds.push({ id, contentType: "application/pdf", approxBytes: pdf.byteLength });
    add("public", {
      resourceType: "Binary",
      id,
      contentType: "application/pdf",
      securityContext: { reference: `Basic/${meetingIds[p % meetingIds.length]}` },
      data: pdf.b64,
    });
  }

  // Conference Calls (Appointment with calendar-owner extension -> populates appointment_listing!)
  const nowMs = Date.now();
  const calWindowStart = nowMs - 7 * 86400_000;
  const calWindowEnd = nowMs + 28 * 86400_000;
  const calendarCallIds: string[] = [];
  for (let c = 1; c <= nCalendarCalls; c++) {
    const id = `bench-call-${c}`;
    const isChairs = c % 10 === 0;
    const callStart = new Date(calWindowStart + ((c * 14_400_000) % (120 * 86400_000))).toISOString();
    const call = toAppointment({
      id,
      title: `WG Conference Call #${c}`,
      owner: "community",
      ownerName: "FHIR Infrastructure",
      minutes: 60,
      cancelled: false,
      version: "1",
      start: callStart,
      audience: isChairs ? "chairs" : "public",
    });
    if (!isChairs && calendarCallIds.length < 40) calendarCallIds.push(id);
    add(isChairs ? "calendar:chairs:community" : "public", call);
  }

  // Seed in chunks & run ANALYZE for accurate planner statistics
  await seed(db, baseRecords, 500);
  await db.unsafe("analyze").simple();

  const seedMs = Math.round(performance.now() - t0);
  console.error(
    `[seed] Seeded ${baseRecords.length} gen-20 resources in ${seedMs}ms (${Object.entries(counts)
      .map(([k, v]) => `${k}=${v}`)
      .join(", ")})`,
  );

  const burstActors = [
    ...benchActors,
    ...profileIds.filter((id) => !benchActors.includes(id)).slice(0, 52),
  ];

  return {
    actors: benchActors,
    burstActors,
    taskIds,
    hotTaskId: taskIds[1] ?? taskIds[0],
    restrictedTaskId,
    meetingIds,
    sessionIdsByMeeting,
    outlineSpaceIds: ["community", ...spaceUpdateIds],
    wikiReadIds,
    wikiRestEditIds,
    wikiWsDocIds,
    binaryIds,
    pdfBinaryIds,
    calendarCallIds,
    calendarFromIso: new Date(calWindowStart).toISOString(),
    calendarToIso: new Date(calWindowEnd).toISOString(),
    spaceUpdateIds,
    profileIds,
    collectionId,
    livePollCanonical,
    livePollLinkId: "vote",
    seededCounts: counts,
  };
}

async function discoverCorpus(db: SQL): Promise<BenchTargets> {
  const t0 = performance.now();

  // 1. Practitioners (actors + burstActors, filtering out profile redirects)
  const personRows = await db<{ key: string; body: string }[]>`
    with sample as (
      select key, current_version from resource
      where kind='Practitioner' and scope='public' and not deleted
      order by key limit 96
    )
    select s.key, v.body from sample s
    join revision v on v.key=s.key and v.version=s.current_version
  `;
  const cleanPeople = personRows
    .filter((r) => r.body && !r.body.includes("profile-destination"))
    .map((r) => r.key.split("/")[1])
    .filter(Boolean);
  const actors = cleanPeople.length ? cleanPeople.slice(0, 8) : ["drew", "sam"];
  const burstActors = cleanPeople.length ? cleanPeople.slice(0, 60) : actors;

  // 2. Tasks (for searches, comments, and single hotTaskId for WGM comment storm)
  const taskRows = await db<{ key: string }[]>`
    select key from resource
    where kind='Task' and scope='public' and not deleted
    order by key limit 100
  `;
  const taskIds = taskRows.map((r) => r.key.split("/")[1]);
  const hotTaskId = taskIds[0];

  // 3. Meetings: prefer real Whova meetings (Basic/whova-ev-*) via PK range scan, fallback to term lookup
  let meetingRows = await db<{ key: string }[]>`
    select key from resource
    where key >= 'Basic/whova-ev-' and key < 'Basic/whova-ev.' and scope='public' and not deleted
    order by key desc limit 20
  `;
  if (!meetingRows.length) {
    meetingRows = await db<{ key: string }[]>`
      with sample as (
        select key, current_version from resource
        where kind='Basic' and scope='public' and not deleted
        order by key limit 200
      )
      select s.key from sample s
      join revision v on v.key=s.key and v.version=s.current_version
      where v.body like '%"code":"meeting"%' limit 12
    `;
  }
  const meetingIds = meetingRows.map((r) => r.key.split("/")[1]);
  const sessionIdsByMeeting: Record<string, string[]> = {};
  for (const mId of meetingIds.slice(0, 12)) {
    const sRows = await db<{ key: string }[]>`
      select distinct t.key from term t
      where t.code='supporting-info' and t.folded_digest=md5(lower(${"Basic/" + mId}))::uuid
        and t.value=${"Basic/" + mId} and t.key>='Appointment/' and t.key<'Appointment0' limit 40
    `;
    sessionIdsByMeeting[mId] = sRows.map((r) => r.key.split("/")[1]);
  }

  // 4. Spaces (Group/cf-* first via PK range scan, plus other public space Groups with space-key)
  const cfSpaceRows = await db<{ key: string; body: string }[]>`
    with sample as (
      select key, current_version from resource
      where key >= 'Group/cf-' and key < 'Group/cf.' and scope='public' and not deleted
      order by key limit 24
    )
    select s.key, v.body from sample s
    join revision v on v.key=s.key and v.version=s.current_version
  `;
  const otherSpaceRows = await db<{ key: string; body: string }[]>`
    with sample as (
      select key, current_version from resource
      where kind='Group' and scope='public' and not deleted
      order by key limit 40
    )
    select s.key, v.body from sample s
    join revision v on v.key=s.key and v.version=s.current_version
  `;
  const validSpaces: string[] = [];
  const seenSpaces = new Set<string>();
  for (const r of [...cfSpaceRows, ...otherSpaceRows]) {
    const id = r.key.split("/")[1];
    if (!id || seenSpaces.has(id) || id === "issue-administrators" || id.startsWith("roster-")) continue;
    if (r.body?.includes(SYS_SPACE_KEY) || r.body?.includes("space-key")) {
      seenSpaces.add(id);
      validSpaces.push(id);
    }
  }
  const outlineSpaceIds = validSpaces.length ? validSpaces.slice(0, 16) : ["community"];
  const spaceUpdateIds = validSpaces.slice(0, 4);

  // 5. Wiki Compositions (exclude -draft and structured QuestionnaireResponse pages so REST & /ws/doc/* edits succeed)
  const compRows = await db<{ key: string; body: string }[]>`
    with sample as (
      select key, current_version from resource
      where kind='Composition' and scope='public' and not deleted and key not like '%-draft'
      order by key limit 400
    )
    select s.key, v.body from sample s
    join revision v on v.key=s.key and v.version=s.current_version
    where v.body like '%"wiki-page"%'
      and v.body not like '%"QuestionnaireResponse"%'
    limit 120
  `;
  const wikiIds = compRows.map((r) => r.key.split("/")[1]);

  // 6. Binaries: small/general binaries + real multi-MB PDFs (bounded scan ordered by size desc)
  const binRows = await db<{ key: string }[]>`
    select key from resource
    where kind='Binary' and scope='public' and not deleted
    order by key limit 24
  `;
  const binaryIds = binRows.map((r) => r.key.split("/")[1]);

  const pdfRows = await db<{ key: string; body_bytes: number; head: string }[]>`
    with sample as (
      select key, current_version from resource
      where kind='Binary' and scope='public' and not deleted
      limit 4000
    )
    select s.key, octet_length(v.body)::int as body_bytes, left(v.body, 512) as head
    from sample s
    join revision v on v.key=s.key and v.version=s.current_version
    where v.body like '%"application/pdf"%' or octet_length(v.body) > 131072
    order by octet_length(v.body) desc
    limit 64
  `;
  const objectsDir = process.env.STOKE_ENGINE_OBJECTS;
  const pdfBinaryIds = pdfRows
    .map((r) => {
      const ctMatch = /"contentType"\s*:\s*"([^"]+)"/.exec(r.head ?? "");
      const sizeMatch = /"valueInteger"\s*:\s*(\d+)/.exec(r.head ?? "");
      const shaMatch = /"engine-binary-sha256"[^}]*"valueString"\s*:\s*"([0-9a-f]{64})"/.exec(r.head ?? "");
      let approxBytes = sizeMatch ? Number(sizeMatch[1]) : Math.round((Number(r.body_bytes) * 3) / 4);
      if (shaMatch && objectsDir) {
        const sha = shaMatch[1];
        for (const p of [`${objectsDir}/${sha.slice(0, 2)}/${sha}`, `${objectsDir}/${sha}`]) {
          try {
            approxBytes = statSync(p).size;
            break;
          } catch {
            // try next layout
          }
        }
      }
      return {
        id: r.key.split("/")[1],
        contentType: ctMatch?.[1] ?? "application/pdf",
        approxBytes,
      };
    })
    .sort((a, b) => b.approxBytes - a.approxBytes)
    .slice(0, 16);

  // 7. Identity-directory profiles (check both Practitioner and PractitionerRole in directoryScope)
  const dirPersonRows = await db<{ key: string }[]>`
    select key from resource
    where kind='Practitioner' and scope=${directoryScope} and not deleted
    limit 30
  `;
  const profileSet = new Set<string>(dirPersonRows.map((r) => r.key.split("/")[1]).filter(Boolean));
  if (profileSet.size < 20) {
    const roleRows = await db<{ body: string }[]>`
      with sample as (
        select key, current_version from resource
        where kind='PractitionerRole' and scope=${directoryScope} and not deleted
        limit 40
      )
      select v.body from sample s
      join revision v on v.key=s.key and v.version=s.current_version
    `;
    for (const r of roleRows) {
      const m = /"reference"\s*:\s*"Practitioner\/([A-Za-z0-9.-]+)"/.exec(r.body ?? "");
      if (m?.[1]) profileSet.add(m[1]);
    }
  }
  const profileIds = [...profileSet];

  // 8. Calendar appointments & time window centered around latest discovered stamp
  const calRows = await db<{ key: string; stamp: string }[]>`
    select key, stamp::text as stamp from public.appointment_listing
    where scope='public' and stamp is not null
    order by stamp desc limit 20
  `;
  const anchorMs = calRows[0]?.stamp && Number.isFinite(Date.parse(calRows[0].stamp))
    ? Date.parse(calRows[0].stamp)
    : Date.now();
  const calendarFromIso = new Date(anchorMs - 21 * 86400_000).toISOString();
  const calendarToIso = new Date(anchorMs + 14 * 86400_000).toISOString();

  // 9. Private collection (for EXPLAIN answerScopes audit) + active live poll Questionnaire
  const colRows = await db<{ key: string }[]>`
    select key from resource
    where key >= 'Basic/fc-' and key < 'Basic/fc.' and scope='public' and not deleted
    limit 1
  `;
  const collectionId = colRows[0]?.key.split("/")[1] ?? "fc-bench-1";

  let livePollCanonical: string | undefined;
  let livePollLinkId: string | undefined;
  const qRows = await db<{ key: string; body: string }[]>`
    with sample as (
      select key, current_version from resource
      where kind='Questionnaire' and scope='public' and not deleted
        and key not like 'Questionnaire/wgm-%'
        and key not like 'Questionnaire/whova-poll-%'
        and key not like 'Questionnaire/ballot-%'
        and key not like 'Questionnaire/wf-%'
        and key not like 'Questionnaire/stoke-attendance-%'
        and key not like '%-participation'
      limit 60
    )
    select s.key, v.body from sample s
    join revision v on v.key=s.key and v.version=s.current_version
    where v.body like '%"status":"active"%'
    limit 20
  `;
  for (const row of qRows) {
    try {
      const q = JSON.parse(row.body);
      const exts: any[] = q.extension ?? [];
      if (exts.some((e) => String(e?.url ?? "").includes("workflow") || String(e?.url ?? "").includes("form-role"))) {
        continue;
      }
      const strItem = (q.item ?? []).find((it: any) => it?.type === "string" && typeof it.linkId === "string");
      if (q.url && strItem) {
        livePollCanonical = q.version ? `${q.url}|${q.version}` : q.url;
        livePollLinkId = strItem.linkId;
        break;
      }
    } catch {
      // ignore malformed JSON
    }
  }

  const discoverMs = Math.round(performance.now() - t0);
  console.error(
    `[discover] Auto-discovered corpus in ${discoverMs}ms: meetings=${meetingIds.length}, spaces=${outlineSpaceIds.length}, tasks=${taskIds.length}, wikiPages=${wikiIds.length}, actors=${burstActors.length}, profiles=${profileIds.length}, binaries=${binaryIds.length}, pdfs=${pdfBinaryIds.length} (max=${Math.round((pdfBinaryIds[0]?.approxBytes ?? 0) / 1024)}KB), livePoll=${livePollCanonical ? "yes" : "none"}`,
  );

  return {
    actors,
    burstActors,
    taskIds,
    hotTaskId,
    meetingIds,
    sessionIdsByMeeting,
    outlineSpaceIds,
    wikiReadIds: wikiIds.slice(Math.min(4, wikiIds.length)),
    wikiRestEditIds: wikiIds.slice(0, 2),
    wikiWsDocIds: wikiIds.slice(2),
    binaryIds,
    pdfBinaryIds,
    calendarCallIds: calRows.map((r) => r.key.split("/")[1]),
    calendarFromIso,
    calendarToIso,
    spaceUpdateIds,
    profileIds,
    collectionId,
    livePollCanonical,
    livePollLinkId,
    seededCounts: {},
  };
}

// ---------------------------------------------------------------------------
// 8 Critical Hot Queries: EXPLAIN (ANALYZE, BUFFERS) Audit
// ---------------------------------------------------------------------------
interface ExplainAuditRow {
  name: string;
  execMs: number;
  planningMs: number;
  sharedHit: number;
  sharedRead: number;
  hasSeqScan: boolean;
  seqScanTables: string[];
  topNodes: string[];
  planText: string;
}

function parseExplain(name: string, lines: string[]): ExplainAuditRow {
  const text = lines.join("\n");
  const execM = /Execution Time:\s*([\d.]+)\s*ms/.exec(text);
  const planM = /Planning Time:\s*([\d.]+)\s*ms/.exec(text);
  let sharedHit = 0;
  let sharedRead = 0;
  const bufM = /Buffers:\s*shared([^\n]+)/.exec(text);
  if (bufM) {
    const h = /hit=(\d+)/.exec(bufM[1]);
    const r = /read=(\d+)/.exec(bufM[1]);
    if (h) sharedHit = Number(h[1]);
    if (r) sharedRead = Number(r[1]);
  }
  const seqScanTables: string[] = [];
  for (const line of lines) {
    const sm = /Seq Scan on ([a-zA-Z0-9_."]+)/.exec(line);
    if (sm) {
      const tbl = sm[1].replace(/^public\./, "");
      // index_state is a 1-row singleton generation pointer; scanning it is always O(1).
      if (tbl !== "index_state") seqScanTables.push(tbl);
    }
  }
  const topNodes = lines
    .filter((l) => /Scan|Join|Aggregate|Sort|Limit|Bitmap|CTE/.test(l))
    .slice(0, 4)
    .map((l) => l.trim().replace(/\s+/g, " "));
  return {
    name,
    execMs: execM ? +Number(execM[1]).toFixed(3) : 0,
    planningMs: planM ? +Number(planM[1]).toFixed(3) : 0,
    sharedHit,
    sharedRead,
    hasSeqScan: seqScanTables.length > 0,
    seqScanTables,
    topNodes,
    planText: text,
  };
}

async function runExplainAudit(db: SQL, targets: BenchTargets): Promise<ExplainAuditRow[]> {
  const results: ExplainAuditRow[] = [];
  const sampleMeeting = targets.meetingIds[0] ? `Basic/${targets.meetingIds[0]}` : "Basic/whova-ev-bench2026m1";
  const sampleTask = targets.restrictedTaskId
    ? `Task/${targets.restrictedTaskId}`
    : targets.taskIds[0]
      ? `Task/${targets.taskIds[0]}`
      : "Task/bench-task-1";
  const sampleProfile = targets.profileIds[0] ?? "drew";
  const sampleCollection = `Basic/${targets.collectionId}`;
  const sampleDigest = createHash("md5").update(sampleCollection.toLowerCase()).digest("hex");

  const runAsOwner = async (name: string, sql: string, params: any[]) => {
    const rows = await db.begin("isolation level repeatable read read only", async (tx) => {
      await tx`set local jit = off`;
      return tx.unsafe(`explain (analyze, buffers) ${sql}`, params);
    });
    results.push(parseExplain(name, rows.map((r: any) => r["QUERY PLAN"])));
  };

  const runAsReader = async (name: string, access: Record<string, any>, sql: string, params: any[]) => {
    const rows = await db.begin("isolation level repeatable read read only", async (tx) => {
      await tx`set local role engine_reader`;
      await tx`set local jit = off`;
      await tx`select set_config('engine.access', ${JSON.stringify(access)}, true)`;
      return tx.unsafe(`explain (analyze, buffers) ${sql}`, params);
    });
    results.push(parseExplain(name, rows.map((r: any) => r["QUERY PLAN"])));
  };

  const publicAccess = { actor: "Practitioner/drew", epoch: "1", scopes: ["public", "restricted", "user:drew"] };

  // 1. answerScopes with folded_digest (src/engine/access/collections.ts:47-49)
  await runAsOwner(
    "1. answerScopes (folded_digest)",
    `select distinct t.scope from term t where t.code='collection'
       and t.folded_digest=any($1::uuid[])
       and t.value=any($2::text[]) and t.scope like 'answer-%' order by t.scope`,
    [[sampleDigest], [sampleCollection]],
  );

  // 2. issue_owned_visible (RLS with ownerTask / issuesOnly -> resource_owner_task)
  await runAsReader(
    "2. issue_owned_visible (ownerTask RLS)",
    { actor: "Basic/tok", epoch: "1:issue", scopes: ["public", "restricted"], ownerTask: sampleTask },
    `select r.key, r.current_version from resource r where r.kind='Communication' and not r.deleted order by r.key limit 50`,
    [],
  );

  // 3. current_reference (src/engine/commit.ts:353-358 delete integrity B-tree probe)
  await runAsOwner(
    "3. current_reference (incoming probe)",
    `select 1 from public.current_reference cr
     where cr.target = any($1::text[])
       and cr.source_scope = $2
       and not (cr.source_scope like 'user:%' and $2 <> cr.source_scope)
     limit 1`,
    [[sampleTask], targets.restrictedTaskId ? "restricted" : "public"],
  );

  // 4. Questionnaire?meeting=... (real engine search planner!)
  const qPoll = plan("Questionnaire", new URLSearchParams({ meeting: sampleMeeting, _count: "200" }));
  await runAsReader("4. Questionnaire?meeting=...", publicAccess, `${qPoll.sql} limit 201`, qPoll.values);

  // 5. OrganizationAffiliation?meeting=... (real engine search planner!)
  const qAffil = plan("OrganizationAffiliation", new URLSearchParams({ meeting: sampleMeeting, active: "true", _count: "200" }));
  await runAsReader("5. OrganizationAffiliation?meeting=...", publicAccess, `${qAffil.sql} limit 201`, qAffil.values);

  // 6. Practitioner/$profile (exact CTE from src/engine/service/directory.ts:38-55)
  const pKey = `Practitioner/${sampleProfile}`;
  await runAsOwner(
    "6. Practitioner/$profile",
    `with matched as (
       select $1::text collate "C" as key
       union
       select t.key from term t
       where t.scope=$2
         and t.code in ('practitioner','item')
         and t.folded_digest=md5(lower($1))::uuid
         and t.value=$1
         and ((t.code='practitioner' and t.key>='PractitionerRole/' and t.key<'PractitionerRole0')
           or (t.code='item' and t.key>='List/' and t.key<'List0'))
     )
     select v.body from matched m
     join resource r on r.key=m.key
     join revision v on v.key=r.key and v.version=r.current_version
     where r.scope=$2 and not r.deleted
       and (r.key=$1 or r.kind='PractitionerRole'
         or (r.kind='List' and v.body::jsonb#>>'{entry,0,item,reference}'=$1))
     order by r.key`,
    [pKey, directoryScope],
  );

  // 7. appointment_listing (exact windowed query from src/engine/current.ts:98-105)
  await runAsReader(
    "7. appointment_listing (windowed)",
    { actor: "anonymous", epoch: "public", scopes: ["public"] },
    `select body from public.appointment_listing
     where (stamp >= $1::timestamptz and stamp < $2::timestamptz) and scope='public'`,
    [targets.calendarFromIso, targets.calendarToIso],
  );

  // 8. task_counts (grouped view on task_count_delta_slot_scope)
  await runAsReader(
    "8. task_counts (grouped counts)",
    publicAccess,
    `select sum(weight)::bigint as total from public.task_counts where statuses && array['requested']::text[]`,
    [],
  );

  return results;
}

// ---------------------------------------------------------------------------
// PG16 Health Telemetry
// ---------------------------------------------------------------------------
interface PgStatSnapshot {
  blksHit: number;
  blksRead: number;
  xactCommit: number;
  xactRollback: number;
  deadlocks: number;
  conflicts: number;
  tempFiles: number;
  tempBytes: number;
}

async function readPgStats(db: SQL): Promise<PgStatSnapshot> {
  const [row] = await db<any[]>`
    select
      coalesce(blks_hit, 0)::bigint as blks_hit,
      coalesce(blks_read, 0)::bigint as blks_read,
      coalesce(xact_commit, 0)::bigint as xact_commit,
      coalesce(xact_rollback, 0)::bigint as xact_rollback,
      coalesce(deadlocks, 0)::bigint as deadlocks,
      coalesce(conflicts, 0)::bigint as conflicts,
      coalesce(temp_files, 0)::bigint as temp_files,
      coalesce(temp_bytes, 0)::bigint as temp_bytes
    from pg_stat_database
    where datname = current_database()
  `;
  return {
    blksHit: Number(row.blks_hit),
    blksRead: Number(row.blks_read),
    xactCommit: Number(row.xact_commit),
    xactRollback: Number(row.xact_rollback),
    deadlocks: Number(row.deadlocks),
    conflicts: Number(row.conflicts),
    tempFiles: Number(row.temp_files),
    tempBytes: Number(row.temp_bytes),
  };
}

// ---------------------------------------------------------------------------
// Server Child Process Management
// ---------------------------------------------------------------------------
interface ServerProcess {
  port: number;
  baseUrl: string;
  resetTelemetry: () => Promise<void>;
  probeTelemetry: () => Promise<ServerMemSample | undefined>;
  snapshotTelemetry: () => Promise<{
    lagSamples: number[];
    memSamples: ServerMemSample[];
  }>;
  gcSnapshot: () => Promise<ServerMemSample | undefined>;
  stop: () => Promise<void>;
  stderrLines: string[];
}

async function startServerChild(dsn: string): Promise<ServerProcess> {
  const port = findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const secret = randomBytes(32).toString("hex");
  const stderrLines: string[] = [];

  let readyResolve!: () => void;
  const readyPromise = new Promise<void>((r) => {
    readyResolve = r;
  });
  let resetResolve: (() => void) | undefined;
  let probeResolve: ((v: any) => void) | undefined;
  let snapResolve: ((v: any) => void) | undefined;
  let gcSnapResolve: ((v: any) => void) | undefined;
  let stopResolve: (() => void) | undefined;

  const proc = Bun.spawn([process.execPath, "--no-env-file", import.meta.filename, "--internal-serve"], {
    cwd: process.cwd(),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_URL: baseUrl,
      SESSION_SECRET: secret,
      STOKE_ENGINE_DSN: dsn,
      STOKE_ENGINE_MIXED: "1",
      STOKE_ENGINE_TRACKER_INTAKE: "1",
      STOKE_DEMO: "1",
      STOKE_DEMO_BIND: "127.0.0.1",
      NODE_ENV: "production",
      ANON_SUBSCRIPTIONS_PER_ADDRESS: "200",
      // Disable GitHub OAuth so X-Stoke-Acting-As works cleanly in local benchmark mode
      GITHUB_CLIENT_ID: "",
      GITHUB_CLIENT_SECRET: "",
    },
    ipc(msg: any) {
      if (msg?.type === "ready") readyResolve();
      else if (msg?.type === "reset-ack") resetResolve?.();
      else if (msg?.type === "probe") probeResolve?.(msg.sample);
      else if (msg?.type === "snapshot") snapResolve?.(msg);
      else if (msg?.type === "gc-snapshot") gcSnapResolve?.(msg.sample);
      else if (msg?.type === "stopped") stopResolve?.();
    },
  });

  // Drain stdout/stderr asynchronously so pipes never block
  const drain = async (stream: ReadableStream<Uint8Array> | null, capture: boolean) => {
    if (!stream) return;
    const reader = stream.getReader();
    const dec = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (capture) {
          const text = dec.decode(value, { stream: true });
          for (const line of text.split("\n")) {
            if (line.trim() && stderrLines.length < 200) stderrLines.push(line.trim());
          }
        }
      }
    } catch {
      // closed
    }
  };
  void drain(proc.stdout as ReadableStream<Uint8Array>, false);
  void drain(proc.stderr as ReadableStream<Uint8Array>, true);

  await Promise.race([
    readyPromise,
    proc.exited.then((code) => {
      throw new Error(`Server child exited prematurely (code ${code}):\n${stderrLines.join("\n")}`);
    }),
    Bun.sleep(30_000).then(() => {
      throw new Error(`Timed out waiting for server child startup:\n${stderrLines.join("\n")}`);
    }),
  ]);

  // Confirm HTTP /ops/stats is responding 200
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/ops/stats`);
      if (r.ok) break;
    } catch {
      // retry
    }
    if (i === 39) throw new Error("Server /ops/stats never returned 200");
    await Bun.sleep(100);
  }

  return {
    port,
    baseUrl,
    stderrLines,
    async resetTelemetry() {
      const p = new Promise<void>((r) => {
        resetResolve = r;
      });
      proc.send({ type: "reset-samples" });
      await Promise.race([p, Bun.sleep(5_000)]);
    },
    async probeTelemetry() {
      const p = new Promise<ServerMemSample | undefined>((r) => {
        probeResolve = r;
      });
      proc.send({ type: "probe" });
      return Promise.race([p, Bun.sleep(2_000).then(() => undefined)]);
    },
    async snapshotTelemetry() {
      const p = new Promise<any>((r) => {
        snapResolve = r;
      });
      proc.send({ type: "snapshot" });
      return Promise.race([p, Bun.sleep(5_000).then(() => ({ lagSamples: [], memSamples: [] }))]);
    },
    async gcSnapshot() {
      const p = new Promise<ServerMemSample | undefined>((r) => {
        gcSnapResolve = r;
      });
      proc.send({ type: "gc-and-snapshot" });
      return Promise.race([p, Bun.sleep(5_000).then(() => undefined)]);
    },
    async stop() {
      const p = new Promise<void>((r) => {
        stopResolve = r;
      });
      try {
        proc.send({ type: "stop" });
      } catch {
        // already exited
      }
      await Promise.race([p, proc.exited, Bun.sleep(5_000)]);
      try {
        proc.kill();
      } catch {
        // ignore
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Live SSE Fanout Harness (50+ concurrent /fhir/$stream connections)
// ---------------------------------------------------------------------------
interface SseFanoutHandle {
  activeCount: () => number;
  resetCounters: () => void;
  stats: () => {
    configured: number;
    connected: number;
    eventsReceived: number;
    fhirNotifications: number;
    presenceEvents: number;
    heartbeats: number;
    errors: number;
    deliveryLagMs: { p50: number; p95: number; p99: number; max: number };
  };
  closeAll: () => Promise<void>;
}

async function startSseFanout(baseUrl: string, count: number, actors: string[]): Promise<SseFanoutHandle> {
  const controllers: AbortController[] = [];
  const subCleanup: { id: string; actor?: string }[] = [];
  let connected = 0;
  let eventsReceived = 0;
  let fhirNotifications = 0;
  let presenceEvents = 0;
  let heartbeats = 0;
  let errors = 0;
  const deliveryLags: number[] = [];
  let counting = false;

  const topicSpecs = [
    { topic: "site-activity", filter: "" },
    { topic: "issue-changed", filter: "space=FHIRI" },
    { topic: "comment-posted", filter: "space=FHIRI" },
    { topic: "space-activity", filter: "space=FHIRI" },
    { topic: "presence", filter: "space=FHIRI" },
  ];

  // Create Subscriptions in small batches (spread across actors so we stay well below MAX_PER_OWNER=40)
  const created: { id: string; actor?: string }[] = [];
  for (let i = 0; i < count; i += 10) {
    const batch = Array.from({ length: Math.min(10, count - i) }, (_, k) => i + k);
    await Promise.all(
      batch.map(async (idx) => {
        // Use actors for first half and anonymous for second half (also tests anon SSE path!)
        const actor = idx % 2 === 0 ? actors[idx % actors.length] : undefined;
        const spec = topicSpecs[idx % topicSpecs.length];
        const subBody: any = {
          resourceType: "Subscription",
          status: "requested",
          reason: `Mixed bench SSE fanout #${idx}`,
          end: new Date(Date.now() + 900_000).toISOString(),
          criteria: topicUrl(spec.topic),
          ...(spec.filter ? { _criteria: { extension: [{ url: BP.filterCriteria, valueString: spec.filter }] } } : {}),
          channel: {
            extension: [{ url: BP.heartbeatPeriod, valueUnsignedInt: 30 }],
            type: "rest-hook",
            _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
            payload: "application/fhir+json",
            _payload: { extension: [{ url: BP.payloadContent, valueCode: "id-only" }] },
          },
        };
        const headers: Record<string, string> = {
          accept: "application/fhir+json",
          "content-type": "application/fhir+json",
          ...(actor ? { "x-stoke-acting-as": actor } : {}),
        };
        const res = await fetch(`${baseUrl}/fhir/Subscription`, {
          method: "POST",
          headers,
          body: JSON.stringify(subBody),
        });
        if (!res.ok) {
          throw new Error(`Failed to create SSE Subscription #${idx}: HTTP ${res.status} ${await res.text()}`);
        }
        const sub: any = await res.json();
        created.push({ id: sub.id, actor });
        subCleanup.push({ id: sub.id, actor });
      }),
    );
  }

  // Open SSE streams concurrently and wait for handshake on each
  const handshakePromises = created.map(({ id, actor }) => {
    const ac = new AbortController();
    controllers.push(ac);
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      const headers: Record<string, string> = {
        accept: "text/event-stream",
        ...(actor ? { "x-stoke-acting-as": actor } : {}),
      };
      fetch(`${baseUrl}/fhir/$stream?subscription=${encodeURIComponent(id)}`, {
        headers,
        signal: ac.signal,
      })
        .then(async (res) => {
          if (!res.ok || !res.body) {
            done(new Error(`SSE stream ${id} failed: HTTP ${res.status}`));
            return;
          }
          connected++;
          done();
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          let curEvent = "";
          try {
            while (true) {
              const { done: eof, value } = await reader.read();
              if (eof) break;
              buf += dec.decode(value, { stream: true });
              let nl: number;
              while ((nl = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, nl).replace(/\r$/, "");
                buf = buf.slice(nl + 1);
                if (line.startsWith("event:")) {
                  curEvent = line.slice(6).trim();
                } else if (line.startsWith("data:")) {
                  const rawData = line.slice(5).trim();
                  if (counting) {
                    eventsReceived++;
                    if (curEvent === "fhir-notification") {
                      fhirNotifications++;
                      try {
                        const b = JSON.parse(rawData);
                        const ts = b?.timestamp ? Date.parse(b.timestamp) : NaN;
                        if (Number.isFinite(ts)) {
                          const lag = Math.max(0, Date.now() - ts);
                          if (deliveryLags.length < 50_000) deliveryLags.push(lag);
                        }
                      } catch {
                        // ignore
                      }
                    } else if (curEvent === "presence") {
                      presenceEvents++;
                    } else if (curEvent === "heartbeat") {
                      heartbeats++;
                    }
                  }
                } else if (line === "") {
                  curEvent = "";
                }
              }
            }
          } catch (e: any) {
            if (!ac.signal.aborted && counting) errors++;
          } finally {
            connected = Math.max(0, connected - 1);
          }
        })
        .catch((e: any) => {
          if (!ac.signal.aborted) {
            if (counting) errors++;
            done(e instanceof Error ? e : new Error(String(e)));
          } else {
            done();
          }
        });
    });
  });

  await Promise.all(handshakePromises);

  return {
    activeCount: () => connected,
    resetCounters() {
      counting = true;
      eventsReceived = 0;
      fhirNotifications = 0;
      presenceEvents = 0;
      heartbeats = 0;
      errors = 0;
      deliveryLags.length = 0;
    },
    stats() {
      return {
        configured: count,
        connected,
        eventsReceived,
        fhirNotifications,
        presenceEvents,
        heartbeats,
        errors,
        deliveryLagMs: pctStats(deliveryLags),
      };
    },
    async closeAll() {
      counting = false;
      for (const ac of controllers) ac.abort();
      await Bun.sleep(100);
      // Clean up bench subscriptions
      for (let i = 0; i < subCleanup.length; i += 10) {
        await Promise.allSettled(
          subCleanup.slice(i, i + 10).map(({ id, actor }) =>
            fetch(`${baseUrl}/fhir/Subscription/${id}`, {
              method: "DELETE",
              headers: actor ? { "x-stoke-acting-as": actor } : {},
            }),
          ),
        );
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Live Bun WebSocket /ws/doc/* Yjs Co-Editing Pool
// ---------------------------------------------------------------------------
interface WsPoolHandle {
  activeCount: () => number;
  resetCounters: () => void;
  stats: () => {
    configured: number;
    connected: number;
    updatesSent: number;
    awarenessSent: number;
    peerFramesReceived: number;
    checkpointsReceived: number;
    errors: number;
  };
  closeAll: () => Promise<void>;
}

function makeAwarenessBytes(clientId: number, clock: number, name: string, who: string, offset: number): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, 1);
  encoding.writeVarUint(enc, clientId);
  encoding.writeVarUint(enc, clock);
  encoding.writeVarString(
    enc,
    JSON.stringify({
      cursor: { anchor: offset, head: offset },
      user: { name, who, color: "#2b6cb0", colorLight: "#2b6cb033" },
    }),
  );
  return encoding.toUint8Array(enc);
}

async function startWsCoeditPool(
  baseUrl: string,
  count: number,
  wikiDocIds: string[],
  actors: string[],
  metrics: MetricRegistry,
): Promise<WsPoolHandle> {
  const wsBase = baseUrl.replace(/^http/, "ws");
  const clients: {
    ws: WebSocket;
    ydoc: Y.Doc;
    actor: string;
    docId: string;
    clientId: number;
    clock: number;
    timer?: ReturnType<typeof setInterval>;
    closed: boolean;
  }[] = [];

  const openSockets = new Set<WebSocket>();
  let updatesSent = 0;
  let awarenessSent = 0;
  let peerFramesReceived = 0;
  let checkpointsReceived = 0;
  let errors = 0;
  let counting = false;

  const docs = wikiDocIds.length ? wikiDocIds : ["bench-page-5", "bench-page-6", "bench-page-7"];

  const openPromises = Array.from({ length: count }, (_, idx) => {
    const pageId = docs[idx % Math.min(3, docs.length)];
    const docId = `Composition/${pageId}-draft`;
    const actor = actors[idx % actors.length];
    const session = `wsbench-${idx}-${randomBytes(4).toString("hex")}`;
    const url = `${wsBase}/ws/doc/${encodeURIComponent(docId)}?session=${encodeURIComponent(session)}`;

    return new Promise<void>((resolve, reject) => {
      const ydoc = new Y.Doc();
      // Bun's WebSocket supports custom headers in the 2nd options arg
      const ws = new WebSocket(url, {
        headers: {
          "x-stoke-acting-as": actor,
          origin: baseUrl,
        },
      } as any);
      ws.binaryType = "arraybuffer";

      const entry = {
        ws,
        ydoc,
        actor,
        docId,
        clientId: 10_000 + idx,
        clock: 1,
        closed: false,
      };
      clients.push(entry);

      let synced = false;
      const timeout = setTimeout(() => {
        if (!synced) reject(new Error(`WS ${docId} (#${idx}) timed out waiting for welcome+sync`));
      }, 10_000);

      ws.onopen = () => {
        openSockets.add(ws);
      };

      ws.onmessage = (ev) => {
        const raw = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(ev.data as any);
        const frame = decodeWsFrame(raw);
        if (!frame) return;
        if (frame.kind === "sync" && (frame.subtag === WS_SYNC_STEP2 || frame.subtag === WS_SYNC_UPDATE)) {
          try {
            Y.applyUpdate(ydoc, frame.payload, "remote");
          } catch {
            if (counting) errors++;
          }
          if (!synced && frame.subtag === WS_SYNC_STEP2) {
            synced = true;
            clearTimeout(timeout);
            resolve();
          } else if (counting) {
            peerFramesReceived++;
          }
        } else if (frame.kind === "awareness") {
          if (counting) peerFramesReceived++;
        } else if (frame.kind === "meta") {
          if (frame.meta.type === "checkpoint" && counting) checkpointsReceived++;
          else if (frame.meta.type === "error" && counting) {
            errors++;
            metrics.record("write.ws_yjs_coedit", 0, false, frame.meta.status ?? "ws-err", frame.meta.message);
          }
        }
      };

      ws.onerror = () => {
        if (counting) errors++;
        if (!synced) {
          clearTimeout(timeout);
          reject(new Error(`WS error opening ${docId}`));
        }
      };

      ws.onclose = () => {
        entry.closed = true;
        openSockets.delete(ws);
      };
    });
  });

  await Promise.all(openPromises);

  // Start periodic real Yjs edits + awareness frames (respects DOC_BURST=200 / DOC_REFILL_MS=40ms!)
  for (let idx = 0; idx < clients.length; idx++) {
    const c = clients[idx];
    let step = 0;
    const timer = setInterval(() => {
      if (c.closed || c.ws.readyState !== WebSocket.OPEN) return;
      step++;
      const t0 = performance.now();
      try {
        const text = c.ydoc.getText("markdown");
        let update: Uint8Array | undefined;
        const onUp = (u: Uint8Array, origin: any) => {
          if (origin !== "remote") update = u;
        };
        c.ydoc.once("update", onUp);
        c.ydoc.transact(() => {
          // Keep document compact (~2-4 KB) while performing genuine CRDT edits
          const len = text.length;
          const marker = `\n- Edit ${idx}.${step} (${c.actor})`;
          if (len > 3500) text.delete(Math.max(0, len - 400), 300);
          text.insert(text.length, marker);
        }, "local");
        if (update) {
          c.ws.send(encodeWsSync(WS_SYNC_UPDATE, update));
          const ms = performance.now() - t0;
          if (counting) {
            updatesSent++;
            metrics.record("write.ws_yjs_coedit", ms, true, "ws-update");
          }
        }
        if (step % 3 === 0) {
          const aw = makeAwarenessBytes(c.clientId, ++c.clock, `Editor ${c.actor}`, c.actor, text.length);
          c.ws.send(encodeWsAwareness(aw));
          if (counting) awarenessSent++;
        }
      } catch (e: any) {
        if (counting) {
          errors++;
          metrics.record("write.ws_yjs_coedit", performance.now() - t0, false, "ws-exc", String(e?.message ?? e));
        }
      }
    }, 350 + (idx % 3) * 50);
    (c as any).timer = timer;
  }

  return {
    activeCount: () => openSockets.size,
    resetCounters() {
      counting = true;
      updatesSent = 0;
      awarenessSent = 0;
      peerFramesReceived = 0;
      checkpointsReceived = 0;
      errors = 0;
    },
    stats() {
      return {
        configured: count,
        connected: openSockets.size,
        updatesSent,
        awarenessSent,
        peerFramesReceived,
        checkpointsReceived,
        errors,
      };
    },
    async closeAll() {
      counting = false;
      for (const c of clients) {
        if (c.timer) clearInterval(c.timer);
        c.closed = true;
        try {
          c.ws.close();
        } catch {
          // ignore
        }
        c.ydoc.destroy();
      }
      // Wait up to 1s for WebSocket close handshakes to complete cleanly
      const deadline = Date.now() + 1_000;
      while (openSockets.size > 0 && Date.now() < deadline) {
        await Bun.sleep(50);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Mixed Workload Driver (All Readers + All Writers Simultaneously)
// ---------------------------------------------------------------------------
async function timedFetch(
  metrics: MetricRegistry,
  op: string,
  url: string,
  init: RequestInit = {},
  expectedStatuses: number[] = [200],
): Promise<Response | undefined> {
  const t0 = performance.now();
  try {
    const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
    // Fully consume body so latency includes streaming & gzip decompression
    const buf = await res.arrayBuffer();
    const ms = performance.now() - t0;
    const ok = expectedStatuses.includes(res.status);
    let errDetail: string | undefined;
    if (!ok) {
      const snippet = new TextDecoder().decode(buf).replace(/\s+/g, " ").slice(0, 180);
      errDetail = `HTTP ${res.status} on ${url}: ${snippet}`;
    }
    metrics.record(op, ms, ok, res.status, errDetail);
    return res;
  } catch (e: any) {
    const ms = performance.now() - t0;
    metrics.record(op, ms, false, "ERR", String(e?.message ?? e));
    return undefined;
  }
}

async function runMixedWorkload(
  cfg: Config,
  baseUrl: string,
  targets: BenchTargets,
  db: SQL,
  server: ServerProcess,
  containerName?: string,
) {
  const host = new URL(baseUrl).host;
  const metrics = new MetricRegistry();
  const actors = targets.actors;

  // 1. Pre-flight setup: mint agent tokens (all-issues & account), fetch Task/$populate form, create personal ICS feed URL
  const mintToken = async (actor: string, scope: string, label: string): Promise<{ id: string; token: string }> => {
    const r = await fetch(`${baseUrl}/auth/agent-tokens`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-stoke-acting-as": actor,
        origin: baseUrl,
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({ label, scope, expiresInDays: 1 }),
    });
    if (!r.ok) throw new Error(`Failed to mint ${scope} agent token: HTTP ${r.status} ${await r.text()}`);
    const j: any = await r.json();
    return { id: j.id, token: j.token };
  };

  const allIssuesToken = await mintToken(actors[0], "all-issues", "Bench All-Issues Agent");
  const accountToken = await mintToken(actors[1 % actors.length], "account", "Bench Account Agent");

  // Fetch Task/$populate form for valid Task/$create payloads
  let createFormQ: any;
  {
    const r = await fetch(`${baseUrl}/fhir/Task/$populate?tracker=FHIR`, {
      headers: { accept: "application/fhir+json", "x-stoke-acting-as": actors[0] },
    });
    if (r.ok) {
      const p: any = await r.json();
      createFormQ = p.parameter?.find((x: any) => x.name === "questionnaire")?.resource;
    } else {
      console.error(`[setup] Task/$populate returned HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    }
  }

  // Ensure a live poll Questionnaire exists on disposable clones for wgm-surge poll_vote_burst
  if (cfg.scenario === "wgm-surge" && !targets.livePollCanonical) {
    const pollId = "bench-live-poll-1";
    const pollUrl = `${NS}/Questionnaire/${pollId}`;
    const r = await fetch(`${baseUrl}/fhir/Questionnaire/${pollId}`, {
      method: "PUT",
      headers: {
        "content-type": "application/fhir+json",
        "x-stoke-acting-as": actors[0],
        origin: baseUrl,
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({
        resourceType: "Questionnaire",
        id: pollId,
        status: "active",
        title: "Live WGM Session Poll",
        url: pollUrl,
        version: "1",
        item: [{ linkId: "vote", type: "string", required: true, text: "Which FHIR release do you target?" }],
      }),
    });
    if (r.ok) {
      targets.livePollCanonical = `${pollUrl}|1`;
      targets.livePollLinkId = "vote";
    } else {
      console.error(`[setup] Live poll Questionnaire create returned HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    }
  }

  // Create one personal ICS calendar feed URL via POST /api/calendar/preferences (version "" for first create)
  let icsFeedUrl: string | undefined;
  const calPrefVersions = new Map<string, string>();
  {
    const r = await fetch(`${baseUrl}/api/calendar/preferences`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-stoke-acting-as": actors[0],
        origin: baseUrl,
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({
        version: "",
        action: "save",
        name: "Bench ICS Feed",
        filter: {},
        issue: true,
      }),
    });
    if (r.ok) {
      const j: any = await r.json();
      icsFeedUrl = j.url;
      if (j.personal?.version) calPrefVersions.set(actors[0], j.personal.version);
    } else {
      console.error(`[setup] Calendar ICS feed create returned HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    }
  }

  // Track My Agenda ETags per actor to avoid self-conflict while exercising real user:<id> RLS writes
  const agendaVersions = new Map<string, string>();
  const agendaToggle = new Map<string, boolean>();

  // If wgm-surge is running on a discovered snapshot without an active non-workflow poll Questionnaire,
  // create one disposable active poll Questionnaire so the live Meeting Poll voting burst executes cleanly.
  if (cfg.scenario === "wgm-surge" && !targets.livePollCanonical) {
    const pollUrl = `${NS}/Questionnaire/bench-live-poll-${randomBytes(4).toString("hex")}`;
    const qRes = await fetch(`${baseUrl}/fhir/Questionnaire`, {
      method: "POST",
      headers: {
        accept: "application/fhir+json",
        "content-type": "application/fhir+json",
        "x-stoke-acting-as": actors[0],
        origin: baseUrl,
        "sec-fetch-site": "same-origin",
      },
      body: JSON.stringify({
        resourceType: "Questionnaire",
        status: "active",
        title: "Disposable WGM Surge Live Poll",
        url: pollUrl,
        version: "1",
        item: [{ linkId: "vote", type: "string", required: true, text: "Vote" }],
      }),
    });
    if (qRes.ok) {
      targets.livePollCanonical = `${pollUrl}|1`;
      targets.livePollLinkId = "vote";
    } else {
      console.error(`[setup] Could not create disposable live poll Questionnaire: HTTP ${qRes.status}`);
    }
  }

  // 2. Open 50+ live SSE fanout streams, live WebSocket Yjs co-editing sessions, and optional slow-LTE clients
  const ssePool = await startSseFanout(baseUrl, cfg.sseClients, actors);
  const wsPool = await startWsCoeditPool(baseUrl, cfg.wsClients, targets.wikiWsDocIds, actors, metrics);
  const slowPool: SlowClientHandle | undefined =
    cfg.slowSseClients > 0 || cfg.slowPdfClients > 0
      ? await startSlowClients(
          baseUrl,
          cfg.slowSseClients,
          cfg.slowPdfClients,
          targets.burstActors.length ? targets.burstActors : actors,
          targets.pdfBinaryIds,
          targets.binaryIds,
          cfg.slowRateKbps,
        )
      : undefined;
  const surgeOverlay: WgmSurgeHandle | undefined =
    cfg.scenario === "wgm-surge"
      ? createWgmSurgeOverlay(baseUrl, targets, metrics, {
          hotCommenters: cfg.hotCommenters,
          agendaPollWriters: cfg.agendaPollWriters,
          surgeRooms: cfg.surgeRooms ?? (cfg.scale === "small" ? 20 : 40),
          concurrency: cfg.concurrency,
        })
      : undefined;

  // 3. Worker loop helper
  let running = true;
  const workerPromises: Promise<void>[] = [];
  const spawn = (count: number, fn: (workerIdx: number, iter: number) => Promise<void>, paceMs = 0) => {
    for (let w = 0; w < count; w++) {
      workerPromises.push(
        (async () => {
          let iter = 0;
          while (running) {
            await fn(w, iter++);
            if (paceMs > 0 && running) await Bun.sleep(paceMs);
          }
        })(),
      );
    }
  };

  const C = cfg.concurrency;

  // --- READERS ---

  // R1. Task search, sort, _include, chained owner
  spawn(2 * C, async (w, i) => {
    const actor = actors[(w + i) % actors.length];
    const queries = [
      "Task?status=requested&_sort=-authored-on&_count=50",
      "Task?_sort=-authored-on&_include=Task:owner&_count=25",
      "Task?owner:Practitioner.family=Vale&_count=25",
      `Task?status=in-progress,requested&_sort=-authored-on&_count=25`,
    ];
    await timedFetch(metrics, "read.task_search_sort", `${baseUrl}/fhir/${queries[i % queries.length]}`, {
      headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor },
    });
  });

  // R2. Task counts (hits task_counts grouped view!)
  spawn(2 * C, async (w, i) => {
    const actor = actors[(w + i) % actors.length];
    const queries = [
      "Task?_summary=count",
      "Task?status=requested&_summary=count",
      "Task?status=completed&_summary=count",
    ];
    await timedFetch(metrics, "read.task_counts", `${baseUrl}/fhir/${queries[i % queries.length]}`, {
      headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor },
    });
  });

  // R3. Workbench / analytics queries ($or, _filter, _search POST, _text & _content full-text)
  spawn(1 * C, async (w, i) => {
    const actor = actors[(w + i) % actors.length];
    const mod = i % 4;
    if (mod === 0) {
      const qs = new URLSearchParams([
        ["branch", "Task?status=requested"],
        ["branch", "Task?identifier=FHIR-2"],
        ["_sort", "_id"],
        ["_count", "20"],
      ]);
      await timedFetch(metrics, "read.workbench_queries", `${baseUrl}/fhir/Task/$or?${qs}`, {
        headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor },
      });
    } else if (mod === 1) {
      await timedFetch(metrics, "read.workbench_queries", `${baseUrl}/fhir/Task/_search`, {
        method: "POST",
        headers: {
          accept: "application/fhir+json",
          "content-type": "application/x-www-form-urlencoded",
          "x-stoke-acting-as": actor,
        },
        body: "status=requested&_sort=-authored-on&_count=20",
      });
    } else if (mod === 2) {
      await timedFetch(
        metrics,
        "read.workbench_queries",
        `${baseUrl}/fhir/Task?_text=subscriptions&_count=20`,
        { headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor } },
      );
    } else {
      await timedFetch(
        metrics,
        "read.workbench_queries",
        `${baseUrl}/fhir/Communication?_content=Benchmark&_count=20`,
        { headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor } },
      );
    }
  });

  // R4. Meetings shell + list + detail + server-filtered Polls & OrganizationAffiliation
  spawn(2 * C, async (w, i) => {
    const mId = targets.meetingIds[(w + i) % targets.meetingIds.length];
    const sessions = targets.sessionIdsByMeeting[mId] ?? [];
    const sId = sessions.length ? sessions[i % sessions.length] : undefined;
    const mod = i % 6;
    if (mod === 0) {
      await timedFetch(metrics, "read.meetings_shell", `${baseUrl}/meetings`, { headers: { accept: "text/html" } });
    } else if (mod === 1) {
      await timedFetch(metrics, "read.meetings_shell", `${baseUrl}/meetings/${mId}`, { headers: { accept: "text/html" } });
    } else if (mod === 2) {
      const code = encodeURIComponent(`${NS}/CodeSystem/kind|meeting`);
      await timedFetch(
        metrics,
        "read.meetings_list",
        `${baseUrl}/fhir/Basic?code=${code}&_sort=-meeting-date&_include=Basic:subject&_count=100`,
        { headers: { accept: "application/fhir+json" } },
      );
    } else if (mod === 3) {
      await timedFetch(
        metrics,
        "read.meeting_sessions",
        `${baseUrl}/fhir/Appointment?supporting-info=${encodeURIComponent(`Basic/${mId}`)}&_sort=date&_include=Appointment:location&_count=200`,
        { headers: { accept: "application/fhir+json" } },
      );
    } else if (mod === 4) {
      const path =
        sId && i % 2 === 0
          ? `Questionnaire?poll-subject=${encodeURIComponent(`Appointment/${sId}`)}&_count=100`
          : `Questionnaire?meeting=${encodeURIComponent(`Basic/${mId}`)}&_count=200`;
      await timedFetch(metrics, "read.meeting_polls", `${baseUrl}/fhir/${path}`, {
        headers: { accept: "application/fhir+json" },
      });
    } else {
      await timedFetch(
        metrics,
        "read.meeting_affiliations",
        `${baseUrl}/fhir/OrganizationAffiliation?meeting=${encodeURIComponent(`Basic/${mId}`)}&active=true&_count=200`,
        { headers: { accept: "application/fhir+json" } },
      );
    }
  });

  // R5. Calendar shell, /api/calendar (anon + auth), /calendar/feed/*.ics
  spawn(2 * C, async (w, i) => {
    const mod = i % 4;
    if (mod === 0) {
      await timedFetch(metrics, "read.calendar_api", `${baseUrl}/calendar`, { headers: { accept: "text/html" } });
    } else if (mod === 1 || mod === 2) {
      const qs = new URLSearchParams({ from: targets.calendarFromIso, to: targets.calendarToIso });
      const headers: Record<string, string> =
        mod === 2 ? { "x-stoke-acting-as": actors[(w + i) % actors.length] } : {};
      await timedFetch(metrics, "read.calendar_api", `${baseUrl}/api/calendar?${qs}`, { headers });
    } else if (icsFeedUrl) {
      await timedFetch(metrics, "read.calendar_ics", icsFeedUrl);
    }
  });

  // R6. People shell, $directory, $community, $profile
  spawn(2 * C, async (w, i) => {
    const actor = actors[(w + i) % actors.length];
    const mod = i % 4;
    if (mod === 0) {
      await timedFetch(metrics, "read.people_directory", `${baseUrl}/people`, { headers: { accept: "text/html" } });
    } else if (mod === 1) {
      await timedFetch(metrics, "read.people_directory", `${baseUrl}/fhir/Practitioner/$directory`, {
        headers: { accept: "application/json" },
      });
    } else if (mod === 2 && targets.profileIds.length) {
      await timedFetch(metrics, "read.people_community", `${baseUrl}/fhir/Practitioner/$community`, {
        headers: {
          accept: "application/fhir+json",
          host,
          "sec-fetch-site": "same-origin",
          "x-stoke-acting-as": actor,
        },
      });
    } else if (targets.profileIds.length) {
      const pid = targets.profileIds[(w + i) % targets.profileIds.length];
      await timedFetch(
        metrics,
        "read.people_profile",
        `${baseUrl}/fhir/Practitioner/$profile?id=${encodeURIComponent(pid)}`,
        {
          headers: {
            accept: "application/fhir+json",
            host,
            "sec-fetch-site": "same-origin",
            "x-stoke-acting-as": actor,
          },
        },
      );
    }
  });

  // R7. Spaces shell, Group list, $outline, Wiki page read + $render
  spawn(2 * C, async (w, i) => {
    const mod = i % 5;
    if (mod === 0) {
      await timedFetch(metrics, "read.spaces_wiki", `${baseUrl}/spaces`, { headers: { accept: "text/html" } });
    } else if (mod === 1) {
      await timedFetch(metrics, "read.spaces_wiki", `${baseUrl}/fhir/Group?_count=50`, {
        headers: { accept: "application/fhir+json" },
      });
    } else if (mod === 2) {
      const spId = targets.outlineSpaceIds.length
        ? targets.outlineSpaceIds[(w + i) % targets.outlineSpaceIds.length]
        : "community";
      await timedFetch(metrics, "read.spaces_wiki", `${baseUrl}/fhir/Group/${encodeURIComponent(spId)}/$outline`, {
        headers: { accept: "application/json" },
      });
    } else if (mod === 3 && targets.wikiReadIds.length) {
      const pid = targets.wikiReadIds[(w + i) % targets.wikiReadIds.length];
      await timedFetch(metrics, "read.spaces_wiki", `${baseUrl}/fhir/Composition/${pid}/$render`, {
        headers: { accept: "application/fhir+json" },
      });
    } else if (targets.wikiReadIds.length) {
      const pid = targets.wikiReadIds[(w + i) % targets.wikiReadIds.length];
      await timedFetch(metrics, "read.spaces_wiki", `${baseUrl}/fhir/Composition/${pid}`, {
        headers: { accept: "application/fhir+json" },
      });
    }
  });

  // R8. Binary raw streaming + If-None-Match 304
  const binaryEtags = new Map<string, string>();
  spawn(1 * C, async (w, i) => {
    if (!targets.binaryIds.length) return;
    const bid = targets.binaryIds[(w + i) % targets.binaryIds.length];
    const cached = binaryEtags.get(bid);
    if (cached && i % 2 === 1) {
      await timedFetch(
        metrics,
        "read.binary_304",
        `${baseUrl}/fhir/Binary/${bid}`,
        { headers: { accept: "image/png", "if-none-match": cached } },
        [304],
      );
    } else {
      const res = await timedFetch(
        metrics,
        "read.binary_stream",
        `${baseUrl}/fhir/Binary/${bid}`,
        { headers: { accept: "image/png" } },
        [200],
      );
      const etag = res?.headers.get("etag");
      if (etag) binaryEtags.set(bid, etag);
    }
  });

  // R9. Forms (/forms SSR + $structured-pages + $form-collections), Meetings $meeting-counts,
  //     Ballots ($cycles), Analytics (Library), and signed-in Inbox reads
  spawn(1 * C, async (w, i) => {
    const actor = actors[(w + i) % actors.length];
    const mod = i % 7;
    if (mod === 0) {
      await timedFetch(metrics, "read.forms_shell", `${baseUrl}/forms`, { headers: { accept: "text/html" } });
    } else if (mod === 1) {
      await timedFetch(metrics, "read.forms_structured_pages", `${baseUrl}/fhir/Composition/$structured-pages`, {
        headers: { accept: "application/fhir+json" },
      });
    } else if (mod === 2) {
      await timedFetch(
        metrics,
        "read.forms_collections",
        `${baseUrl}/fhir/Basic/$form-collections?templates=collections`,
        { headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor } },
      );
    } else if (mod === 3) {
      await timedFetch(metrics, "read.meetings_counts", `${baseUrl}/fhir/Basic/$meeting-counts`, {
        headers: { accept: "application/fhir+json" },
      });
    } else if (mod === 4) {
      await timedFetch(metrics, "read.ballots", `${baseUrl}/fhir/Basic/$cycles`, {
        headers: { accept: "application/fhir+json" },
      });
    } else if (mod === 5) {
      await timedFetch(
        metrics,
        "read.analytics",
        `${baseUrl}/fhir/Library?_profile=${encodeURIComponent("http://hl7.org/fhir/uv/sql-on-fhir/StructureDefinition/SQLQuery")}&_count=100`,
        { headers: { accept: "application/fhir+json" } },
      );
    } else {
      await timedFetch(
        metrics,
        "read.inbox",
        `${baseUrl}/fhir/Task?owner=${encodeURIComponent(`Practitioner/${actor}`)}&status:not=completed,cancelled&_sort=-modified,_id&_count=20`,
        { headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor } },
      );
    }
  });

  // --- WRITERS ---

  // W1. Concurrent Task $create
  if (createFormQ) {
    spawn(
      1 * C,
      async (w, i) => {
        const actor = actors[(w + i) % actors.length];
        const qr = responseFrom(createFormQ, {
          summary: `Mixed-load bench issue w${w}-${i}`,
          description: `Created during sustained mixed-load benchmark iteration ${i}.`,
          type: "change-request",
          specification: ["FHIR-core"],
        });
        qr.authored = new Date().toISOString();
        await timedFetch(
          metrics,
          "write.task_create",
          `${baseUrl}/fhir/Task/$create`,
          {
            method: "POST",
            headers: {
              accept: "application/fhir+json",
              "content-type": "application/fhir+json",
              "x-stoke-acting-as": actor,
              "idempotency-key": `bench-create-${w}-${i}-${randomBytes(4).toString("hex")}`,
              origin: baseUrl,
              "sec-fetch-site": "same-origin",
            },
            body: JSON.stringify({
              resourceType: "Parameters",
              parameter: [
                { name: "tracker", valueString: "FHIR" },
                { name: "transition", valueCode: "create" },
                { name: "questionnaireResponse", resource: qr },
              ],
            }),
          },
          [200, 201],
        );
      },
      120,
    );
  }

  // W2. Concurrent Task comments (POST /fhir/Communication)
  spawn(
    2 * C,
    async (w, i) => {
      if (!targets.taskIds.length) return;
      const actor = actors[(w + i) % actors.length];
      // Partition target tasks across workers to test both spread and mild contention
      const taskId = targets.taskIds[(w * 17 + i) % targets.taskIds.length];
      await timedFetch(
        metrics,
        "write.task_comment",
        `${baseUrl}/fhir/Communication`,
        {
          method: "POST",
          headers: {
            accept: "application/fhir+json",
            "content-type": "application/fhir+json",
            "x-stoke-acting-as": actor,
            "idempotency-key": `bench-comm-${w}-${i}-${randomBytes(4).toString("hex")}`,
            origin: baseUrl,
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify({
            resourceType: "Communication",
            status: "completed",
            partOf: [{ reference: `Task/${taskId}` }],
            payload: [{ contentString: `Benchmark comment w${w} iter ${i}` }],
          }),
        },
        [200, 201],
      );
    },
    60,
  );

  // W3. Wiki REST draft-edit + $publish workflow (distinct page per worker)
  if (targets.wikiRestEditIds.length) {
    spawn(
      Math.min(targets.wikiRestEditIds.length, 2 * C),
      async (w, i) => {
        const pageId = targets.wikiRestEditIds[w % targets.wikiRestEditIds.length];
        const draftId = draftIdOf(pageId);
        const actor = actors[w % actors.length];
        const t0 = performance.now();
        try {
          const getRes = await fetch(`${baseUrl}/fhir/Composition/${pageId}`, {
            headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor },
          });
          if (!getRes.ok) {
            metrics.record("write.wiki_rest_edit", performance.now() - t0, false, getRes.status, `GET ${pageId}`);
            return;
          }
          const page: any = await getRes.json();
          const curDraftRes = await fetch(`${baseUrl}/fhir/Composition/${draftId}`, {
            headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor },
          });
          const curDraft = curDraftRes.ok ? await curDraftRes.json() : undefined;
          const curDraftEtag = curDraftRes.ok ? curDraftRes.headers.get("etag") : null;
          const draftDoc = draftComposition(
            page,
            {
              title: page.title,
              sections: markdownToSections(
                `## Benchmark Wiki Page ${pageId}\n\nUpdated by REST writer ${w} iteration ${i} at ${new Date().toISOString()}.`,
              ),
            },
            curDraft,
          );
          const putRes = await fetch(`${baseUrl}/fhir/Composition/${draftId}`, {
            method: "PUT",
            headers: {
              accept: "application/fhir+json",
              "content-type": "application/fhir+json",
              "x-stoke-acting-as": actor,
              ...(curDraftEtag ? { "if-match": curDraftEtag } : {}),
              origin: baseUrl,
              "sec-fetch-site": "same-origin",
            },
            body: JSON.stringify(draftDoc),
          });
          const putBody = await putRes.text();
          if (putRes.status !== 200 && putRes.status !== 201) {
            metrics.record(
              "write.wiki_rest_edit",
              performance.now() - t0,
              false,
              putRes.status,
              `PUT ${draftId} HTTP ${putRes.status}: ${putBody.slice(0, 140)}`,
            );
            return;
          }
          const newDraftEtag = putRes.headers.get("etag");
          const pubRes = await fetch(`${baseUrl}/fhir/Composition/${pageId}/$publish`, {
            method: "POST",
            headers: {
              accept: "application/fhir+json",
              "content-type": "application/fhir+json",
              "x-stoke-acting-as": actor,
              ...(newDraftEtag ? { "if-match": newDraftEtag } : {}),
              origin: baseUrl,
              "sec-fetch-site": "same-origin",
            },
            body: "{}",
          });
          const pubBody = await pubRes.text();
          const ok = pubRes.status === 200 || pubRes.status === 201;
          metrics.record(
            "write.wiki_rest_edit",
            performance.now() - t0,
            ok,
            pubRes.status,
            ok ? undefined : `POST $publish ${pageId} HTTP ${pubRes.status}: ${pubBody.slice(0, 140)}`,
          );
        } catch (e: any) {
          metrics.record("write.wiki_rest_edit", performance.now() - t0, false, "ERR", String(e?.message ?? e));
        }
      },
      200,
    );
  }

  // W4. Presence heartbeats (POST /fhir/$process-message)
  // Note: presenceService token bucket is BURST=30, REFILL_MS=2000ms per actor; pace across 8 actors comfortably!
  spawn(
    1 * C,
    async (w, i) => {
      const actor = actors[(w + i) % actors.length];
      const taskId = targets.taskIds[i % Math.max(1, targets.taskIds.length)] ?? "feedback";
      const bundle = presenceBundle({
        subject: `Task/${taskId}`,
        session: `pres-${w}-${actor}`,
        state: i % 2 === 0 ? "viewing" : "editing",
        ttl: 60,
        source: "Bench client",
      });
      await timedFetch(
        metrics,
        "write.presence_heartbeat",
        `${baseUrl}/fhir/$process-message`,
        {
          method: "POST",
          headers: {
            accept: "application/fhir+json",
            "content-type": "application/fhir+json",
            "x-stoke-acting-as": actor,
            origin: baseUrl,
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify(bundle),
        },
        [200],
      );
    },
    350,
  );

  // W5. My Agenda (user:<id> RLS scope) toggles — each worker owns its own actor so ETags stay serial per user
  if (targets.meetingIds.length) {
    spawn(
      Math.min(actors.length, 2 * C),
      async (w, i) => {
        const actor = actors[(w + 2) % actors.length];
        const mId = targets.meetingIds[0];
        const sessions = targets.sessionIdsByMeeting[mId] ?? [];
        if (!sessions.length) return;
        const listId = myAgendaListId(actor, mId);
        const key = `${actor}:${mId}`;
        const prev = agendaVersions.get(key);
        const on = !agendaToggle.get(key);
        agendaToggle.set(key, on);
        const listBody = toMyAgendaList({
          who: actor,
          meetingId: mId,
          sessionIds: on ? [sessions[0], sessions[i % sessions.length]] : [sessions[0]],
        });
        const t0 = performance.now();
        try {
          const res = await fetch(`${baseUrl}/fhir/List/${listId}`, {
            method: "PUT",
            headers: {
              accept: "application/fhir+json",
              "content-type": "application/fhir+json",
              "x-stoke-acting-as": actor,
              ...(prev ? { "if-match": prev } : { "if-none-match": "*" }),
              origin: baseUrl,
              "sec-fetch-site": "same-origin",
            },
            body: JSON.stringify(listBody),
          });
          await res.arrayBuffer();
          const etag = res.headers.get("etag");
          if (etag) agendaVersions.set(key, etag);
          const ok = res.status === 200 || res.status === 201;
          metrics.record(
            "write.my_agenda_toggle",
            performance.now() - t0,
            ok,
            res.status,
            ok ? undefined : `PUT List/${listId} HTTP ${res.status}`,
          );
        } catch (e: any) {
          metrics.record("write.my_agenda_toggle", performance.now() - t0, false, "ERR", String(e?.message ?? e));
        }
      },
      120,
    );
  }

  // W6. Calendar preference saves (user:<id> RLS scope) — one actor per worker, tracking optimistic version
  if (targets.calendarCallIds.length) {
    spawn(
      Math.min(actors.length - 1, 2 * C),
      async (w, i) => {
        const actor = actors[((w + 4) % (actors.length - 1)) + 1];
        const callId = targets.calendarCallIds[w % targets.calendarCallIds.length];
        const action = i % 2 === 0 ? "add" : "remove";
        const version = calPrefVersions.get(actor) ?? "";
        const t0 = performance.now();
        try {
          const res = await fetch(`${baseUrl}/api/calendar/preferences`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-stoke-acting-as": actor,
              origin: baseUrl,
              "sec-fetch-site": "same-origin",
            },
            body: JSON.stringify({ version, action, kind: "date", id: callId }),
          });
          const text = await res.text();
          const ms = performance.now() - t0;
          if (res.ok) {
            try {
              const j = JSON.parse(text);
              if (typeof j?.personal?.version === "string") calPrefVersions.set(actor, j.personal.version);
            } catch {
              // ignore
            }
            metrics.record("write.calendar_prefs", ms, true, res.status);
          } else {
            metrics.record(
              "write.calendar_prefs",
              ms,
              false,
              res.status,
              `HTTP ${res.status}: ${text.slice(0, 140)}`,
            );
          }
        } catch (e: any) {
          metrics.record("write.calendar_prefs", performance.now() - t0, false, "ERR", String(e?.message ?? e));
        }
      },
      140,
    );
  }

  // W7. Space / Group member updates (each worker owns a distinct bench space)
  if (targets.spaceUpdateIds.length) {
    spawn(
      Math.min(targets.spaceUpdateIds.length, 1 * C),
      async (w, i) => {
        const spaceId = targets.spaceUpdateIds[w % targets.spaceUpdateIds.length];
        const actor = actors[0];
        const t0 = performance.now();
        try {
          const getRes = await fetch(`${baseUrl}/fhir/Group/${spaceId}`, {
            headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor },
          });
          if (!getRes.ok) {
            metrics.record("write.space_group_update", performance.now() - t0, false, getRes.status, `GET Group/${spaceId}`);
            return;
          }
          const etag = getRes.headers.get("etag");
          const g: any = await getRes.json();
          const extraMember = actors[(i % Math.max(1, actors.length - 2)) + Math.min(2, actors.length - 1)];
          const baseMembers = [actors[0], actors[1 % actors.length]].filter(Boolean);
          const memberRefs = Array.from(new Set([...baseMembers, ...(i % 2 === 0 && extraMember ? [extraMember] : [])]));
          g.member = memberRefs.map((m) => ({ entity: { reference: `Practitioner/${m}` } }));
          const putRes = await fetch(`${baseUrl}/fhir/Group/${spaceId}`, {
            method: "PUT",
            headers: {
              accept: "application/fhir+json",
              "content-type": "application/fhir+json",
              "x-stoke-acting-as": actor,
              ...(etag ? { "if-match": etag } : {}),
              origin: baseUrl,
              "sec-fetch-site": "same-origin",
            },
            body: JSON.stringify(g),
          });
          await putRes.arrayBuffer();
          const ok = putRes.status === 200 || putRes.status === 201;
          metrics.record(
            "write.space_group_update",
            performance.now() - t0,
            ok,
            putRes.status,
            ok ? undefined : `PUT Group/${spaceId} HTTP ${putRes.status}`,
          );
        } catch (e: any) {
          metrics.record("write.space_group_update", performance.now() - t0, false, "ERR", String(e?.message ?? e));
        }
      },
      220,
    );
  }

  // W8. Agent-token authenticated writes (all-issues & account scopes via Bearer token ONLY!)
  spawn(
    1 * C,
    async (w, i) => {
      if (!targets.taskIds.length) return;
      const isAccount = i % 2 === 1;
      const tok = isAccount ? accountToken.token : allIssuesToken.token;
      const op = isAccount ? "write.agent_account" : "write.agent_all_issues";
      const taskId = targets.taskIds[(w * 13 + i + 3) % targets.taskIds.length];
      await timedFetch(
        metrics,
        op,
        `${baseUrl}/fhir/Communication`,
        {
          method: "POST",
          headers: {
            accept: "application/fhir+json",
            "content-type": "application/fhir+json",
            authorization: `Bearer ${tok}`,
            "idempotency-key": `bench-agent-${w}-${i}-${randomBytes(4).toString("hex")}`,
          },
          body: JSON.stringify({
            resourceType: "Communication",
            status: "completed",
            partOf: [{ reference: `Task/${taskId}` }],
            payload: [{ contentString: `Agent-authenticated (${isAccount ? "account" : "all-issues"}) note ${i}` }],
          }),
        },
        [200, 201],
      );
    },
    100,
  );

  // W9. Subscription registration / $status / delete lifecycle
  spawn(
    1 * C,
    async (w, i) => {
      const actor = actors[(w + i) % actors.length];
      const t0 = performance.now();
      try {
        const subBody = {
          resourceType: "Subscription",
          status: "requested",
          reason: `Lifecycle bench #${w}-${i}`,
          end: new Date(Date.now() + 300_000).toISOString(),
          criteria: topicUrl("issue-changed"),
          _criteria: { extension: [{ url: BP.filterCriteria, valueString: "space=FHIRI" }] },
          channel: {
            extension: [{ url: BP.heartbeatPeriod, valueUnsignedInt: 30 }],
            type: "rest-hook",
            _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
            payload: "application/fhir+json",
            _payload: { extension: [{ url: BP.payloadContent, valueCode: "id-only" }] },
          },
        };
        const createRes = await fetch(`${baseUrl}/fhir/Subscription`, {
          method: "POST",
          headers: {
            accept: "application/fhir+json",
            "content-type": "application/fhir+json",
            "x-stoke-acting-as": actor,
            origin: baseUrl,
            "sec-fetch-site": "same-origin",
          },
          body: JSON.stringify(subBody),
        });
        if (!createRes.ok) {
          metrics.record(
            "write.subscription_lifecycle",
            performance.now() - t0,
            false,
            createRes.status,
            `POST Subscription HTTP ${createRes.status}`,
          );
          return;
        }
        const created: any = await createRes.json();
        const stRes = await fetch(`${baseUrl}/fhir/Subscription/${created.id}/$status`, {
          headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor },
        });
        await stRes.arrayBuffer();
        const delRes = await fetch(`${baseUrl}/fhir/Subscription/${created.id}`, {
          method: "DELETE",
          headers: {
            "x-stoke-acting-as": actor,
            origin: baseUrl,
            "sec-fetch-site": "same-origin",
          },
        });
        await delRes.arrayBuffer();
        const ok = stRes.ok && (delRes.status === 200 || delRes.status === 204);
        metrics.record(
          "write.subscription_lifecycle",
          performance.now() - t0,
          ok,
          ok ? 200 : `${stRes.status}/${delRes.status}`,
          ok ? undefined : `status=${stRes.status} del=${delRes.status}`,
        );
      } catch (e: any) {
        metrics.record("write.subscription_lifecycle", performance.now() - t0, false, "ERR", String(e?.message ?? e));
      }
    },
    300,
  );

  // 4. Warmup phase
  console.error(
    `[run] Warmup for ${cfg.warmupSec}s (scenario=${cfg.scenario}, ${cfg.sseClients} SSE, ${cfg.wsClients} WS, ${cfg.slowSseClients} slow-SSE, ${cfg.slowPdfClients} slow-PDF, concurrency=${C}x)...`,
  );
  await Bun.sleep(cfg.warmupSec * 1000);

  // 5. Reset counters & start steady-state telemetry sampling
  const pgBefore = await readPgStats(db);
  await server.resetTelemetry();
  ssePool.resetCounters();
  wsPool.resetCounters();
  slowPool?.resetCounters();
  metrics.measuring = true;
  const steadyStartIso = new Date().toISOString();
  const steadyStart = performance.now();
  const contentionSampler = startPgContentionSampler(db);
  surgeOverlay?.beginMeasurement();

  interface SoakSample {
    elapsedSec: number;
    bunRssMB: number;
    bunHeapUsedMB: number;
    bunOpenFds: number;
    bunActiveTimers: number;
    sseStreams: number;
    wsSockets: number;
    pgRssMB: number | null;
    pgActiveConns: number;
    pgIdleInTxConns: number;
    pgTotalConns: number;
    pgDeadlocks: number;
    pgWaitingLocks: number;
  }

  let lockWaitSamples = 0;
  let maxWaitingLocks = 0;
  let peakPgRssMB = 0;
  let peakPgActiveConns = 0;
  let peakPgIdleInTxConns = 0;
  const opsMidSnapshots: any[] = [];
  const soakTimeline: SoakSample[] = [];

  const captureSoakSample = async () => {
    try {
      const [[locks], [connRow], [dlRow], probe, opsRes, pgRss] = await Promise.all([
        db<{ waiting: number }[]>`select count(*)::int as waiting from pg_locks where not granted`,
        db<{ active: number; idle_in_tx: number; total: number }[]>`
          select
            count(*) filter (where state = 'active' and pid <> pg_backend_pid())::int as active,
            count(*) filter (where state in ('idle in transaction', 'idle in transaction (aborted)'))::int as idle_in_tx,
            count(*) filter (where pid <> pg_backend_pid())::int as total
          from pg_stat_activity
          where datname = current_database()
        `,
        db<{ deadlocks: number }[]>`
          select coalesce(deadlocks, 0)::bigint as deadlocks from pg_stat_database where datname = current_database()
        `,
        server.probeTelemetry(),
        fetch(`${baseUrl}/ops/stats`).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined),
        containerName ? sampleContainerRssMB(containerName) : Promise.resolve(undefined),
      ]);
      const w = Number(locks?.waiting ?? 0);
      if (w > 0) lockWaitSamples++;
      if (w > maxWaitingLocks) maxWaitingLocks = w;
      const activeConns = Number(connRow?.active ?? 0);
      const idleInTxConns = Number(connRow?.idle_in_tx ?? 0);
      const totalConns = Number(connRow?.total ?? 0);
      if (activeConns > peakPgActiveConns) peakPgActiveConns = activeConns;
      if (idleInTxConns > peakPgIdleInTxConns) peakPgIdleInTxConns = idleInTxConns;
      if (pgRss && pgRss > peakPgRssMB) peakPgRssMB = pgRss;
      if (opsRes) opsMidSnapshots.push(opsRes);

      soakTimeline.push({
        elapsedSec: +((performance.now() - steadyStart) / 1000).toFixed(1),
        bunRssMB: probe?.rssMB ?? opsRes?.memoryMB?.rss ?? 0,
        bunHeapUsedMB: probe?.heapUsedMB ?? opsRes?.memoryMB?.heapUsed ?? 0,
        bunOpenFds: probe?.openFds ?? 0,
        bunActiveTimers: probe?.activeTimers ?? 0,
        sseStreams: Number(opsRes?.live?.streams ?? ssePool.activeCount() + (slowPool?.activeSseCount() ?? 0)),
        wsSockets: wsPool.activeCount() + (surgeOverlay?.activeWsCount() ?? 0),
        pgRssMB: pgRss ?? null,
        pgActiveConns: activeConns,
        pgIdleInTxConns: idleInTxConns,
        pgTotalConns: totalConns,
        pgDeadlocks: Math.max(0, Number(dlRow?.deadlocks ?? 0) - pgBefore.deadlocks),
        pgWaitingLocks: w,
      });
    } catch {
      // ignore transient monitor errors
    }
  };

  void captureSoakSample();
  const monitorTimer = setInterval(() => {
    void captureSoakSample();
  }, 5_000);

  console.error(`[run] Steady-state measurement for ${cfg.durationSec}s (sampling every 5s)...`);
  await Bun.sleep(cfg.durationSec * 1000);

  // 6. End steady-state measurement
  surgeOverlay?.endMeasurement();
  await captureSoakSample();
  const actualDurationSec = (performance.now() - steadyStart) / 1000;
  metrics.measuring = false;
  clearInterval(monitorTimer);
  const pgAfter = await readPgStats(db);
  const serverTelemetry = await server.snapshotTelemetry();
  const opsEnd: any = await (await fetch(`${baseUrl}/ops/stats?routes`)).json();
  const sseStats = ssePool.stats();
  const wsStats = wsPool.stats();
  const slowStats: SlowClientStats | undefined = slowPool?.stats(actualDurationSec);

  if (containerName) {
    const rss = await sampleContainerRssMB(containerName);
    if (rss && rss > peakPgRssMB) peakPgRssMB = rss;
  }

  // Stop surge overlay, workers, live pools & slow-LTE clients cleanly
  running = false;
  const surgeStats: WgmSurgeStats | undefined = surgeOverlay ? await surgeOverlay.stopAndDrain() : undefined;
  await Promise.allSettled(workerPromises);
  await Promise.allSettled([
    wsPool.closeAll(),
    ssePool.closeAll(),
    slowPool ? slowPool.closeAll() : Promise.resolve(),
  ]);
  const contention: PgContentionSummary = await contentionSampler.stop(steadyStartIso, containerName);

  // Revoke minted tokens
  await Promise.allSettled(
    [
      { id: allIssuesToken.id, actor: actors[0] },
      { id: accountToken.id, actor: actors[1 % actors.length] },
    ].map(({ id, actor }) =>
      fetch(`${baseUrl}/auth/agent-tokens/${id}/revoke`, {
        method: "POST",
        headers: {
          "x-stoke-acting-as": actor,
          origin: baseUrl,
          "sec-fetch-site": "same-origin",
        },
      }),
    ),
  );

  // Post-drain zero-leak verification (wait briefly for sockets, streams & PG txs to settle)
  await Bun.sleep(1_500);
  const [postDrainOps, postDrainGc, [postDrainPg]] = await Promise.all([
    fetch(`${baseUrl}/ops/stats`).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined),
    server.gcSnapshot(),
    db<{ active: number; idle_in_tx: number; total: number }[]>`
      select
        count(*) filter (where state = 'active' and pid <> pg_backend_pid())::int as active,
        count(*) filter (where state in ('idle in transaction', 'idle in transaction (aborted)'))::int as idle_in_tx,
        count(*) filter (where pid <> pg_backend_pid())::int as total
      from pg_stat_activity
      where datname = current_database()
    `.catch(() => [{ active: 0, idle_in_tx: 0, total: 0 }]),
  ]);

  const sseStreamsAfterDrain = Number(postDrainOps?.live?.streams ?? 0);
  const wsSocketsAfterDrain = wsPool.activeCount() + (surgeOverlay?.activeWsCount() ?? 0);
  const pgActiveAfterDrain = Number(postDrainPg?.active ?? 0);
  const pgIdleInTxAfterDrain = Number(postDrainPg?.idle_in_tx ?? 0);
  const drainFailures: string[] = [];
  if (sseStreamsAfterDrain > 0) drainFailures.push(`leaked SSE streams after drain: ${sseStreamsAfterDrain}`);
  if (wsSocketsAfterDrain > 0) drainFailures.push(`leaked WS sockets after drain: ${wsSocketsAfterDrain}`);
  if (pgIdleInTxAfterDrain > 0) drainFailures.push(`leaked PG idle-in-transaction conns after drain: ${pgIdleInTxAfterDrain}`);
  if (pgActiveAfterDrain > 0) drainFailures.push(`stuck PG active queries after drain: ${pgActiveAfterDrain}`);
  const drainCheck = {
    passed: drainFailures.length === 0,
    failures: drainFailures,
    sseStreamsAfterDrain,
    wsSocketsAfterDrain,
    pgActiveAfterDrain,
    pgIdleInTxAfterDrain,
    pgTotalAfterDrain: Number(postDrainPg?.total ?? 0),
    bunRssAfterDrainMB: postDrainGc?.rssMB ?? null,
    bunHeapAfterDrainMB: postDrainGc?.heapUsedMB ?? null,
    bunOpenFdsAfterDrain: postDrainGc?.openFds ?? null,
    bunActiveTimersAfterDrain: postDrainGc?.activeTimers ?? null,
  };

  // Compute PG deltas & cache hit ratio
  const blksHit = Math.max(0, pgAfter.blksHit - pgBefore.blksHit);
  const blksRead = Math.max(0, pgAfter.blksRead - pgBefore.blksRead);
  const cacheHitRatioPct = blksHit + blksRead > 0 ? +((blksHit / (blksHit + blksRead)) * 100).toFixed(3) : 100;

  // Count 40001 serialization errors in server stderr (plus authoritative PG log count when available)
  const serialization40001ServerLogs = server.stderrLines.filter((l) => l.includes("40001")).length;
  const serialization40001Total = contention.pgLog40001Retries ?? serialization40001ServerLogs;

  // Bun memory trajectory & OLS growth slope (MB/min)
  const mems = serverTelemetry.memSamples;
  const peakBunRssMB = mems.length ? Math.max(...mems.map((m) => m.rssMB)) : opsEnd?.memoryMB?.rss ?? 0;
  const peakBunHeapUsedMB = mems.length ? Math.max(...mems.map((m) => m.heapUsedMB)) : opsEnd?.memoryMB?.heapUsed ?? 0;
  const startHeapMB = mems[0]?.heapUsedMB ?? 0;
  const endHeapMB = mems[mems.length - 1]?.heapUsedMB ?? 0;
  const startRssMB = mems[0]?.rssMB ?? 0;
  const endRssMB = mems[mems.length - 1]?.rssMB ?? 0;
  const heapGrowthSlopeMBPerMin = linearSlopeMBPerMin(mems.map((m) => ({ t: m.t, valueMB: m.heapUsedMB })));
  const rssGrowthSlopeMBPerMin = linearSlopeMBPerMin(mems.map((m) => ({ t: m.t, valueMB: m.rssMB })));
  const peakOpenFds = mems.length ? Math.max(...mems.map((m) => m.openFds)) : 0;
  const peakActiveTimers = mems.length ? Math.max(...mems.map((m) => m.activeTimers)) : 0;

  const opsSummary = metrics.summarize(actualDurationSec);
  const totalOps = Object.values(opsSummary).reduce((a, b) => a + b.count, 0);
  const totalErrors =
    Object.values(opsSummary).reduce((a, b) => a + b.errors, 0) +
    sseStats.errors +
    wsStats.errors +
    (slowStats ? slowStats.sse.clientErrors + slowStats.pdf.errors : 0);

  return {
    scenario: cfg.scenario,
    durationSec: +actualDurationSec.toFixed(2),
    totalOps,
    totalRps: +(totalOps / actualDurationSec).toFixed(2),
    totalErrors,
    errorRatePct: totalOps ? +((totalErrors / totalOps) * 100).toFixed(4) : 0,
    operations: opsSummary,
    sseFanout: {
      ...sseStats,
      eventsPerSec: +(sseStats.eventsReceived / actualDurationSec).toFixed(2),
    },
    wsCoedit: wsStats,
    ...(surgeStats ? { wgmSurge: surgeStats } : {}),
    ...(slowStats ? { slowClients: slowStats } : {}),
    postgres: {
      container: containerName ?? null,
      peakRssMB: peakPgRssMB || null,
      blksHit,
      blksRead,
      cacheHitRatioPct,
      xactCommit: Math.max(0, pgAfter.xactCommit - pgBefore.xactCommit),
      xactRollback: Math.max(0, pgAfter.xactRollback - pgBefore.xactRollback),
      deadlocks: Math.max(0, pgAfter.deadlocks - pgBefore.deadlocks),
      conflicts: Math.max(0, pgAfter.conflicts - pgBefore.conflicts),
      tempFiles: Math.max(0, pgAfter.tempFiles - pgBefore.tempFiles),
      tempBytes: Math.max(0, pgAfter.tempBytes - pgBefore.tempBytes),
      peakActiveConns: peakPgActiveConns,
      peakIdleInTxConns: peakPgIdleInTxConns,
      lockWaitSamples,
      maxWaitingLocks: Math.max(maxWaitingLocks, contention.maxConcurrentLockWaiters),
      serialization40001Logs: serialization40001ServerLogs,
      serialization40001Retries: serialization40001Total,
      contention,
    },
    bunServer: {
      peakRssMB: +peakBunRssMB.toFixed(2),
      startRssMB: +startRssMB.toFixed(2),
      endRssMB: +endRssMB.toFixed(2),
      rssDeltaMB: +(endRssMB - startRssMB).toFixed(2),
      rssGrowthSlopeMBPerMin,
      peakHeapUsedMB: +peakBunHeapUsedMB.toFixed(2),
      startHeapUsedMB: +startHeapMB.toFixed(2),
      endHeapUsedMB: +endHeapMB.toFixed(2),
      heapDeltaMB: +(endHeapMB - startHeapMB).toFixed(2),
      heapGrowthSlopeMBPerMin,
      peakOpenFds,
      peakActiveTimers,
      eventLoopLagMs: pctStats(serverTelemetry.lagSamples),
      readCache: opsEnd?.readCache,
      livePeakStreams: Math.max(sseStats.connected, ...opsMidSnapshots.map((s) => s?.live?.streams ?? 0)),
      liveEnd: opsEnd?.live,
      ssePushesTotal: opsEnd?.ssePushes,
    },
    soak: {
      intervalSec: 5,
      sampleCount: soakTimeline.length,
      heapGrowthSlopeMBPerMin,
      rssGrowthSlopeMBPerMin,
      timeline: soakTimeline,
      drainCheck,
    },
  };
}

// ---------------------------------------------------------------------------
// Console Table Formatter
// ---------------------------------------------------------------------------
function printReport(report: any) {
  const modeLabel = report.config?.scenario === "wgm-surge" ? "WGM-SURGE + MIXED-LOAD" : "MIXED-LOAD";
  console.log("\n===============================================================================");
  console.log(`  STOKE ${modeLabel} BENCHMARK REPORT (Zero-Loopback Native PG16 1280m)`);
  console.log("===============================================================================");
  console.log(
    `Scenario: ${report.config?.scenario ?? "mixed"} | Duration: ${report.workload.durationSec}s | Total Ops: ${report.workload.totalOps} (${report.workload.totalRps} req/s) | Errors: ${report.workload.totalErrors} (${report.workload.errorRatePct}%)`,
  );

  console.log("\n--- Per-Operation Latency & Throughput ---");
  const header = `${"Operation".padEnd(28)} ${"Count".padStart(7)} ${"Req/s".padStart(7)} ${"Err".padStart(5)} ${"p50".padStart(7)} ${"p95".padStart(7)} ${"p99".padStart(7)} ${"Max".padStart(8)}`;
  console.log(header);
  console.log("-".repeat(header.length));
  for (const [op, s] of Object.entries<any>(report.workload.operations)) {
    console.log(
      `${op.padEnd(28)} ${String(s.count).padStart(7)} ${s.rps.toFixed(1).padStart(7)} ${String(s.errors).padStart(5)} ${(s.p50 + "ms").padStart(7)} ${(s.p95 + "ms").padStart(7)} ${(s.p99 + "ms").padStart(7)} ${(s.max + "ms").padStart(8)}`,
    );
    if (s.errors > 0 && s.errorSamples?.length) {
      console.log(`    errors: ${s.errorSamples.join(" | ")}`);
    }
  }

  const sse = report.workload.sseFanout;
  console.log(
    `\n--- Live SSE Fanout (/fhir/$stream) ---\n  Streams: ${sse.connected}/${sse.configured} active | Events delivered: ${sse.eventsReceived} (${sse.eventsPerSec} ev/s; fhir=${sse.fhirNotifications}, presence=${sse.presenceEvents}, hb=${sse.heartbeats}) | Errors: ${sse.errors} | Delivery lag p50=${sse.deliveryLagMs.p50}ms p95=${sse.deliveryLagMs.p95}ms p99=${sse.deliveryLagMs.p99}ms`,
  );

  const ws = report.workload.wsCoedit;
  console.log(
    `\n--- Live Bun WebSocket Yjs Co-Editing (/ws/doc/*) ---\n  Sockets: ${ws.connected}/${ws.configured} active | Yjs updates sent: ${ws.updatesSent} | Awareness sent: ${ws.awarenessSent} | Peer frames rx: ${ws.peerFramesReceived} | Checkpoints rx: ${ws.checkpointsReceived} | Errors: ${ws.errors}`,
  );

  if (report.workload.wgmSurge) {
    const sg = report.workload.wgmSurge;
    const rb = sg.wsRoomBurst;
    const hc = sg.hotCommentStorm;
    const ap = sg.agendaPollBurst;
    console.log("\n--- WGM Surge Stress (Changeover Herd, Room Ramp, Hot-Task Storm, Agenda/Polls) ---");
    console.log(`  Changeover herd waves: ${sg.changeoverWaves}`);
    console.log(
      `  WS Room Burst (/ws/doc/*): waves=${rb.waves} opened=${rb.opened}/${rb.attempted} (distinct=${rb.distinctDocsOpened}) 503(MAX_DOCS)=${rb.rejected503} 429=${rb.rateLimited429} err=${rb.otherErrors} | open p50=${rb.openLatencyMs.p50}ms p95=${rb.openLatencyMs.p95}ms p99=${rb.openLatencyMs.p99}ms`,
    );
    console.log(
      `  Hot-Task Comment Storm (Task/${hc.targetTaskId ?? "none"}): ${hc.commenters} commenters x ${hc.waves} waves | ok=${hc.succeeded}/${hc.attempted} err=${hc.errors} (409/412=${hc.conflict409Or412}, 429=${hc.rateLimited429}) | p50=${hc.latencyMs.p50}ms p95=${hc.latencyMs.p95}ms p99=${hc.latencyMs.p99}ms max=${hc.latencyMs.max}ms`,
    );
    console.log(
      `  My Agenda Burst (user:<id>): ok=${ap.agendaSucceeded}/${ap.agendaAttempted} err=${ap.agendaErrors} | p50=${ap.agendaLatencyMs.p50}ms p95=${ap.agendaLatencyMs.p95}ms p99=${ap.agendaLatencyMs.p99}ms`,
    );
    console.log(
      `  Live Poll Voting (QuestionnaireResponse): ok=${ap.pollSucceeded}/${ap.pollAttempted} err=${ap.pollErrors} | p50=${ap.pollLatencyMs.p50}ms p95=${ap.pollLatencyMs.p95}ms p99=${ap.pollLatencyMs.p99}ms`,
    );
  }

  if (report.workload.slowClients) {
    const sc = report.workload.slowClients;
    console.log("\n--- Slow-LTE Client Backpressure Stress ---");
    console.log(
      `  Slow SSE: connected=${sc.sse.connected}/${sc.sse.configured} (paused=${sc.sse.pausedClients}, throttled@${sc.sse.targetRateKbps}KB/s=${sc.sse.throttledClients}) | rx=${(sc.sse.bytesReceived / 1024).toFixed(1)}KB | shedByServer=${sc.sse.shedByServer} | activeAtEnd=${sc.sse.activeAtEnd} | clientErr=${sc.sse.clientErrors}`,
    );
    console.log(
      `  Slow PDF: clients=${sc.pdf.configured} (targets=${sc.pdf.targetPdfCount}, max~${Math.round(sc.pdf.targetApproxBytes / 1024)}KB) | started=${sc.pdf.requestsStarted} completed=${sc.pdf.completed} | rx=${(sc.pdf.bytesReceived / 1024).toFixed(1)}KB (${sc.pdf.effectiveRateKbps} KB/s agg) | shed/reset=${sc.pdf.shedOrResetByServer} | err=${sc.pdf.errors}`,
    );
  }

  const pg = report.workload.postgres;
  const ct = pg.contention;
  const evSummary = ct?.waitEventCounts && Object.keys(ct.waitEventCounts).length
    ? Object.entries(ct.waitEventCounts)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")
    : "none";
  console.log(
    `\n--- PG16 1280m Health & Contention ---\n  Peak RSS: ${pg.peakRssMB ?? "n/a"} MiB | Cache hit ratio: ${pg.cacheHitRatioPct}% (hit=${pg.blksHit}, read=${pg.blksRead}) | Peak conns: active=${pg.peakActiveConns} idle_in_tx=${pg.peakIdleInTxConns}\n  Commits: ${pg.xactCommit} | Rollbacks: ${pg.xactRollback} | Deadlocks: ${pg.deadlocks} | Conflicts: ${pg.conflicts} | 40001 retries: ${pg.serialization40001Retries} (pgLog=${ct?.pgLog40001Retries ?? "n/a"}, srvLog=${pg.serialization40001Logs}) | Temp files: ${pg.tempFiles}\n  Lock Waits: observed=${ct?.lockWaitObservations ?? 0} (max=${pg.maxWaitingLocks}, events=[${evSummary}]) | observedWait p50=${ct?.observedLockWaitMs?.p50 ?? 0}ms p95=${ct?.observedLockWaitMs?.p95 ?? 0}ms p99=${ct?.observedLockWaitMs?.p99 ?? 0}ms${ct?.pgLogLockWaitCount != null ? ` | pgLogLockWaits=${ct.pgLogLockWaitCount} (p95=${ct.pgLogLockWaitMs?.p95 ?? 0}ms p99=${ct.pgLogLockWaitMs?.p99 ?? 0}ms max=${ct.pgLogLockWaitMs?.max ?? 0}ms)` : ""}`,
  );

  const bun = report.workload.bunServer;
  const soak = report.workload.soak;
  const dc = soak?.drainCheck;
  console.log(
    `\n--- Bun Server Health & Soak/Leak Telemetry ---\n  RSS: start=${bun.startRssMB}MB end=${bun.endRssMB}MB peak=${bun.peakRssMB}MB (Δ=${bun.rssDeltaMB >= 0 ? "+" : ""}${bun.rssDeltaMB}MB, slope=${bun.rssGrowthSlopeMBPerMin >= 0 ? "+" : ""}${bun.rssGrowthSlopeMBPerMin} MB/min)\n  HeapUsed: start=${bun.startHeapUsedMB}MB end=${bun.endHeapUsedMB}MB peak=${bun.peakHeapUsedMB}MB (Δ=${bun.heapDeltaMB >= 0 ? "+" : ""}${bun.heapDeltaMB}MB, slope=${bun.heapGrowthSlopeMBPerMin >= 0 ? "+" : ""}${bun.heapGrowthSlopeMBPerMin} MB/min)\n  Peak Handles: openFds=${bun.peakOpenFds} activeTimers=${bun.peakActiveTimers} | Event-Loop Lag: p50=${bun.eventLoopLagMs.p50}ms p95=${bun.eventLoopLagMs.p95}ms p99=${bun.eventLoopLagMs.p99}ms max=${bun.eventLoopLagMs.max}ms | Peak SSE: ${bun.livePeakStreams}\n  Post-Drain Check: ${dc?.passed ? "✓ PASS (0 leaked streams/sockets/idle-in-tx)" : `✗ FAIL (${dc?.failures?.join("; ")})`} | post-GC RSS=${dc?.bunRssAfterDrainMB ?? "n/a"}MB Heap=${dc?.bunHeapAfterDrainMB ?? "n/a"}MB FDs=${dc?.bunOpenFdsAfterDrain ?? "n/a"} Timers=${dc?.bunActiveTimersAfterDrain ?? "n/a"}`,
  );

  console.log("\n--- 8 Critical Hot Queries: EXPLAIN (ANALYZE, BUFFERS) ---");
  for (const q of report.explainAudit as ExplainAuditRow[]) {
    const scanFlag = q.hasSeqScan ? `⚠ SEQ SCAN [${q.seqScanTables.join(",")}]` : "✓ INDEX";
    console.log(
      `  ${q.name.padEnd(42)} exec=${(q.execMs + "ms").padStart(9)} plan=${(q.planningMs + "ms").padStart(7)} buf(hit=${q.sharedHit},read=${q.sharedRead})  ${scanFlag}`,
    );
    if (q.topNodes[0]) console.log(`    ↳ ${q.topNodes[0]}`);
  }
  console.log("===============================================================================\n");
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------
async function main() {
  const cfg = parseArgs(process.argv.slice(2));
  let pgContainer: PgContainer | undefined;
  let server: ServerProcess | undefined;
  let db: SQL | undefined;

  const cleanup = async () => {
    if (server) {
      await server.stop().catch(() => {});
      server = undefined;
    }
    if (db) {
      await db.close().catch(() => {});
      db = undefined;
    }
    if (pgContainer) {
      pgContainer.stop();
      pgContainer = undefined;
    }
  };

  process.on("SIGINT", async () => {
    await cleanup();
    process.exit(130);
  });
  process.on("SIGTERM", async () => {
    await cleanup();
    process.exit(143);
  });

  try {
    let dsn = cfg.dsn;
    let containerName = cfg.container;
    if (!dsn) {
      console.error(`[pg] Starting disposable PG16 1280m / shared_buffers=256MB container on 127.0.0.1:${cfg.pgPort}...`);
      pgContainer = await startDisposablePg16(cfg.pgPort);
      dsn = pgContainer.dsn;
      containerName = pgContainer.name;
    }

    db = new SQL(dsn, { max: 4 });
    const targets = cfg.noSeed ? await discoverCorpus(db) : await seedCorpus(db, cfg.scale);

    console.error(`[server] Booting zero-loopback native-PG server.ts...`);
    server = await startServerChild(dsn);

    const workload = await runMixedWorkload(cfg, server.baseUrl, targets, db, server, containerName);

    // Run ANALYZE before EXPLAIN audit so stats reflect post-load DB state
    await db.unsafe("analyze").simple();
    console.error(`[explain] Running EXPLAIN (ANALYZE, BUFFERS) on all 8 critical hot queries...`);
    const explainAudit = await runExplainAudit(db, targets);

    const report = {
      timestamp: new Date().toISOString(),
      config: {
        scenario: cfg.scenario,
        durationSec: cfg.durationSec,
        warmupSec: cfg.warmupSec,
        concurrency: cfg.concurrency,
        sseClients: cfg.sseClients,
        wsClients: cfg.wsClients,
        slowSseClients: cfg.slowSseClients,
        slowPdfClients: cfg.slowPdfClients,
        slowRateKbps: cfg.slowRateKbps,
        soak: cfg.soak,
        hotCommenters: cfg.hotCommenters,
        agendaPollWriters: cfg.agendaPollWriters,
        surgeRooms: cfg.surgeRooms ?? (cfg.scale === "small" ? 20 : 40),
        scale: cfg.scale,
        seeded: !cfg.noSeed,
      },
      seededCounts: targets.seededCounts,
      workload,
      explainAudit,
    };

    if (cfg.jsonOut === "-") {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReport(report);
      if (cfg.jsonOut) {
        await Bun.write(cfg.jsonOut, JSON.stringify(report, null, 2));
        console.error(`[report] Wrote JSON report to ${cfg.jsonOut}`);
      }
    }

    if (workload.totalErrors > 0 || ((cfg.soak || cfg.scenario === "wgm-surge") && !workload.soak.drainCheck.passed)) {
      process.exitCode = 1;
    }
  } finally {
    await cleanup();
  }
}

await main();
