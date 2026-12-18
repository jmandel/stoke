/**
 * Modular HL7 WGM Stress, Slow-LTE Backpressure & Contention Telemetry helpers
 * for scripts/bench-mixed-load.ts.
 *
 * Components:
 *  1. WGM Surge Overlay (--scenario wgm-surge):
 *     - Session-changeover thundering herd (/meetings, /meetings/:id, /calendar,
 *       /api/calendar, /people, $directory, $community, $profile, Group/:id/$outline)
 *     - Rapid /ws/doc/* room opens (tests MAX_DOCS / LRU eviction & room ramp-up)
 *     - Hot-issue comment storm (30-50 concurrent commenters on the SAME Task)
 *     - Concurrent My Agenda (user:<id>) + live Meeting Poll voting (QuestionnaireResponse)
 *  2. Slow-LTE Client Backpressure (--slow-sse <n> & --slow-pdf <n>):
 *     - Raw TCP/HTTP sockets exerting genuine OS TCP window backpressure
 *       (paused stalled clients + 16 KB/s throttled readers)
 *  3. PG Contention & Lock-Wait / 40001 Telemetry:
 *     - 200ms pg_stat_activity Lock wait_event sampler + PG container log parser
 *       for exact SQLSTATE 40001 / 40P01 / 23505 counts and log_lock_waits durations
 *  4. Soak / Memory Leak Math:
 *     - OLS linear regression for heap & RSS growth slope (MB/min)
 */

import type { SQL } from "bun";
import { randomBytes } from "node:crypto";
import * as net from "node:net";
import * as Y from "yjs";
import * as encoding from "lib0/encoding";
import { toMyAgendaList, myAgendaListId } from "../src/meetings/agendaList";
import {
  WS_SYNC_STEP2,
  WS_SYNC_UPDATE,
  decodeWsFrame,
  encodeWsAwareness,
  encodeWsSync,
} from "../src/live/doc";
import { BP, CS_CHANNEL_TYPE, topicUrl } from "../src/live/topics";

export interface PctStats {
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export function pctStats(values: number[]): PctStats {
  if (!values.length) return { p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = values.slice().sort((a, b) => a - b);
  const q = (p: number) => +sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))].toFixed(2);
  return { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) };
}

/**
 * Ordinary least squares linear regression slope in MB/min over {t: ms, valueMB} samples.
 * Returns 0 when fewer than 2 samples or zero elapsed time.
 */
export function linearSlopeMBPerMin(samples: { t: number; valueMB: number }[]): number {
  if (samples.length < 2) return 0;
  const t0 = samples[0].t;
  const n = samples.length;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (const s of samples) {
    const x = (s.t - t0) / 60_000; // minutes
    const y = s.valueMB;
    sumX += x;
    sumY += y;
    sumXY += x * y;
    sumXX += x * x;
  }
  const denom = n * sumXX - sumX * sumX;
  if (Math.abs(denom) < 1e-9) return 0;
  return +((n * sumXY - sumX * sumY) / denom).toFixed(3);
}

export interface MetricRecorder {
  record(name: string, ms: number, ok: boolean, status?: number | string, errDetail?: string): void;
}

export interface WgmSurgeTargets {
  actors: string[];
  burstActors: string[];
  hotTaskId?: string;
  meetingIds: string[];
  sessionIdsByMeeting: Record<string, string[]>;
  outlineSpaceIds: string[];
  wikiWsDocIds: string[];
  profileIds: string[];
  calendarFromIso: string;
  calendarToIso: string;
  livePollCanonical?: string;
  livePollLinkId?: string;
  pdfBinaryIds: { id: string; contentType: string; approxBytes: number }[];
  binaryIds: string[];
}

export interface WgmSurgeOptions {
  hotCommenters: number;
  agendaPollWriters: number;
  surgeRooms: number;
  concurrency: number;
}

export interface WgmSurgeStats {
  changeoverWaves: number;
  wsRoomBurst: {
    waves: number;
    attempted: number;
    opened: number;
    rejected503: number;
    rateLimited429: number;
    otherErrors: number;
    distinctDocsOpened: number;
    openLatencyMs: PctStats;
  };
  hotCommentStorm: {
    targetTaskId: string | null;
    commenters: number;
    waves: number;
    attempted: number;
    succeeded: number;
    errors: number;
    conflict409Or412: number;
    rateLimited429: number;
    latencyMs: PctStats;
  };
  agendaPollBurst: {
    waves: number;
    configuredWriters: number;
    agendaAttempted: number;
    agendaSucceeded: number;
    agendaErrors: number;
    agendaLatencyMs: PctStats;
    pollCanonical: string | null;
    pollAttempted: number;
    pollSucceeded: number;
    pollErrors: number;
    pollLatencyMs: PctStats;
  };
}

export interface WgmSurgeHandle {
  beginMeasurement: () => void;
  endMeasurement: () => void;
  activeWsCount: () => number;
  stopAndDrain: () => Promise<WgmSurgeStats>;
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

// ---------------------------------------------------------------------------
// 1. WGM Surge Overlay (--scenario wgm-surge)
// ---------------------------------------------------------------------------
export function createWgmSurgeOverlay(
  baseUrl: string,
  targets: WgmSurgeTargets,
  metrics: MetricRecorder,
  opts: WgmSurgeOptions,
): WgmSurgeHandle {
  const host = new URL(baseUrl).host;
  const wsBase = baseUrl.replace(/^http/, "ws");
  const actors = targets.burstActors.length ? targets.burstActors : targets.actors;

  let active = false;
  let stopped = false;
  let activeBurstSockets = 0;
  const openBurstSockets = new Set<WebSocket>();
  const inflightWaves: Promise<void>[] = [];
  let waveTimer: ReturnType<typeof setInterval> | undefined;

  let changeoverWaves = 0;

  // WS room ramp-up stats
  let wsWaves = 0;
  let wsAttempted = 0;
  let wsOpened = 0;
  let wsRejected503 = 0;
  let wsRateLimited429 = 0;
  let wsOtherErrors = 0;
  const wsDistinctDocs = new Set<string>();
  const wsOpenLatencies: number[] = [];

  // Hot-issue comment storm stats
  const hotTaskId = targets.hotTaskId ?? null;
  let hotWaves = 0;
  let hotAttempted = 0;
  let hotSucceeded = 0;
  let hotErrors = 0;
  let hotConflict = 0;
  let hot429 = 0;
  const hotLatencies: number[] = [];

  // My Agenda + Live Poll burst stats
  let apWaves = 0;
  let agendaAttempted = 0;
  let agendaSucceeded = 0;
  let agendaErrors = 0;
  const agendaLatencies: number[] = [];
  const agendaEtags = new Map<string, string>();
  let pollAttempted = 0;
  let pollSucceeded = 0;
  let pollErrors = 0;
  const pollLatencies: number[] = [];

  const recFetch = async (
    op: string,
    url: string,
    init: RequestInit = {},
    expected: number[] = [200],
  ): Promise<{ ok: boolean; status: number | string; ms: number; res?: Response }> => {
    const t0 = performance.now();
    try {
      const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(20_000) });
      const buf = await res.arrayBuffer();
      const ms = performance.now() - t0;
      const ok = expected.includes(res.status);
      let detail: string | undefined;
      if (!ok) {
        const snippet = new TextDecoder().decode(buf).replace(/\s+/g, " ").slice(0, 160);
        detail = `HTTP ${res.status} on ${url}: ${snippet}`;
      }
      if (active) metrics.record(op, ms, ok, res.status, detail);
      return { ok, status: res.status, ms, res };
    } catch (e: any) {
      const ms = performance.now() - t0;
      if (active) metrics.record(op, ms, false, "ERR", String(e?.message ?? e));
      return { ok: false, status: "ERR", ms };
    }
  };

  // Wave A: Session-Changeover Thundering Herd
  const runChangeoverWave = async (waveIdx: number) => {
    if (stopped) return;
    changeoverWaves++;
    const tasks: Promise<unknown>[] = [];
    const burstFactor = Math.max(1, opts.concurrency);
    const mIds = targets.meetingIds;
    const spaces = targets.outlineSpaceIds.length ? targets.outlineSpaceIds : ["community"];
    const calQs = new URLSearchParams({ from: targets.calendarFromIso, to: targets.calendarToIso }).toString();

    // Concurrent changeover fanout across all core WGM session-switch endpoints
    const fanout = 6 * burstFactor;
    for (let i = 0; i < fanout; i++) {
      const actor = actors[(waveIdx * 13 + i) % actors.length];
      const mId = mIds.length ? mIds[i % mIds.length] : undefined;
      const spId = spaces[i % spaces.length];
      const pId = targets.profileIds.length ? targets.profileIds[(waveIdx * 7 + i) % targets.profileIds.length] : undefined;

      tasks.push(recFetch("surge.changeover_meetings", `${baseUrl}/meetings`, { headers: { accept: "text/html" } }));
      if (mId) {
        tasks.push(
          recFetch("surge.changeover_meetings", `${baseUrl}/meetings/${encodeURIComponent(mId)}`, {
            headers: { accept: "text/html" },
          }),
        );
      }
      tasks.push(recFetch("surge.changeover_calendar", `${baseUrl}/calendar`, { headers: { accept: "text/html" } }));
      tasks.push(
        recFetch("surge.changeover_calendar", `${baseUrl}/api/calendar?${calQs}`, {
          headers: i % 2 === 0 ? { "x-stoke-acting-as": actor } : {},
        }),
      );
      tasks.push(recFetch("surge.changeover_people", `${baseUrl}/people`, { headers: { accept: "text/html" } }));
      tasks.push(
        recFetch("surge.changeover_people", `${baseUrl}/fhir/Practitioner/$directory`, {
          headers: { accept: "application/json" },
        }),
      );
      if (targets.profileIds.length) {
        tasks.push(
          recFetch("surge.changeover_people", `${baseUrl}/fhir/Practitioner/$community`, {
            headers: {
              accept: "application/fhir+json",
              host,
              "sec-fetch-site": "same-origin",
              "x-stoke-acting-as": actor,
            },
          }),
        );
      }
      if (pId) {
        tasks.push(
          recFetch("surge.changeover_people", `${baseUrl}/fhir/Practitioner/$profile?id=${encodeURIComponent(pId)}`, {
            headers: {
              accept: "application/fhir+json",
              host,
              "sec-fetch-site": "same-origin",
              "x-stoke-acting-as": actor,
            },
          }),
        );
      }
      tasks.push(
        recFetch("surge.changeover_outline", `${baseUrl}/fhir/Group/${encodeURIComponent(spId)}/$outline`, {
          headers: { accept: "application/json" },
        }),
      );
    }
    await Promise.allSettled(tasks);
  };

  // Wave B: Rapid /ws/doc/* Room Ramp-Up (tests MAX_DOCS / LRU behavior)
  const runWsRoomRampWave = async (waveIdx: number) => {
    if (stopped || !targets.wikiWsDocIds.length || opts.surgeRooms <= 0) return;
    wsWaves++;
    const roomCount = Math.min(opts.surgeRooms, targets.wikiWsDocIds.length);
    const offset = (waveIdx * roomCount) % targets.wikiWsDocIds.length;
    const picked: string[] = [];
    for (let i = 0; i < roomCount; i++) {
      picked.push(targets.wikiWsDocIds[(offset + i) % targets.wikiWsDocIds.length]);
    }

    const openedClients: { ws: WebSocket; ydoc: Y.Doc }[] = [];
    await Promise.allSettled(
      picked.map(async (pageId, idx) => {
        if (stopped) return;
        const docId = `Composition/${pageId}-draft`;
        const actor = actors[(waveIdx * 19 + idx) % actors.length];
        const session = `wgmroom-${waveIdx}-${idx}-${randomBytes(3).toString("hex")}`;
        const url = `${wsBase}/ws/doc/${encodeURIComponent(docId)}?session=${encodeURIComponent(session)}`;

        wsAttempted++;
        const t0 = performance.now();
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          const ydoc = new Y.Doc();
          let ws: WebSocket;
          try {
            ws = new WebSocket(url, {
              headers: {
                "x-stoke-acting-as": actor,
                origin: baseUrl,
              },
            } as any);
          } catch (e: any) {
            const ms = performance.now() - t0;
            wsOtherErrors++;
            if (active) metrics.record("surge.ws_room_open", ms, false, "ws-ctor", String(e?.message ?? e));
            ydoc.destroy();
            finish();
            return;
          }
          ws.binaryType = "arraybuffer";
          let isOpen = false;
          let synced = false;
          const timer = setTimeout(() => {
            if (!synced) {
              const ms = performance.now() - t0;
              wsOtherErrors++;
              if (active) metrics.record("surge.ws_room_open", ms, false, "timeout", `WS ${docId} sync timeout`);
              try {
                ws.close();
              } catch {}
              ydoc.destroy();
              finish();
            }
          }, 8_000);

          ws.onopen = () => {
            isOpen = true;
            activeBurstSockets++;
            openBurstSockets.add(ws);
          };

          ws.onmessage = (ev) => {
            const raw = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(ev.data as any);
            const frame = decodeWsFrame(raw);
            if (!frame) return;
            if (frame.kind === "sync" && (frame.subtag === WS_SYNC_STEP2 || frame.subtag === WS_SYNC_UPDATE)) {
              try {
                Y.applyUpdate(ydoc, frame.payload, "remote");
              } catch {
                // ignore
              }
              if (!synced && frame.subtag === WS_SYNC_STEP2) {
                synced = true;
                clearTimeout(timer);
                const ms = performance.now() - t0;
                wsOpened++;
                wsDistinctDocs.add(docId);
                wsOpenLatencies.push(ms);
                if (active) metrics.record("surge.ws_room_open", ms, true, "ws-open");
                openedClients.push({ ws, ydoc });
                // Send one lightweight awareness + tiny CRDT edit to exercise real room state
                try {
                  let update: Uint8Array | undefined;
                  ydoc.once("update", (u: Uint8Array, origin: any) => {
                    if (origin !== "remote") update = u;
                  });
                  ydoc.transact(() => {
                    const txt = ydoc.getText("markdown");
                    if (txt.length > 3500) txt.delete(Math.max(0, txt.length - 300), 200);
                    txt.insert(txt.length, `\n- WGM room burst w${waveIdx}.${idx}`);
                  }, "local");
                  if (update) ws.send(encodeWsSync(WS_SYNC_UPDATE, update));
                  ws.send(encodeWsAwareness(makeAwarenessBytes(50_000 + waveIdx * 1000 + idx, 1, actor, actor, 0)));
                } catch {
                  // ignore
                }
                finish();
              }
            }
          };

          ws.onerror = (ev: any) => {
            if (!synced) {
              clearTimeout(timer);
              const ms = performance.now() - t0;
              const msg = String(ev?.message ?? ev?.error?.message ?? "ws-error");
              if (msg.includes("503")) {
                wsRejected503++;
                // MAX_DOCS 503 is tracked explicitly as capacity-shedding
                if (active) metrics.record("surge.ws_room_open", ms, true, 503);
              } else if (msg.includes("429")) {
                wsRateLimited429++;
                if (active) metrics.record("surge.ws_room_open", ms, false, 429, msg);
              } else {
                wsOtherErrors++;
                if (active) metrics.record("surge.ws_room_open", ms, false, "ws-err", `${docId}: ${msg}`);
              }
              ydoc.destroy();
              finish();
            }
          };

          ws.onclose = () => {
            if (isOpen) {
              isOpen = false;
              activeBurstSockets = Math.max(0, activeBurstSockets - 1);
              openBurstSockets.delete(ws);
            }
            if (!synced) {
              clearTimeout(timer);
              finish();
            }
          };
        });
      }),
    );

    // Hold burst rooms briefly so concurrent room state peaks, then disconnect cleanly
    if (!stopped && openedClients.length) {
      await Bun.sleep(1_200);
    }
    for (const c of openedClients) {
      try {
        c.ws.close();
      } catch {}
      c.ydoc.destroy();
    }
  };

  // Wave C: Hot-Issue Comment Storm (30-50 concurrent commenters hitting the SAME Task!)
  const runHotCommentStormWave = async (waveIdx: number) => {
    if (stopped || !hotTaskId || opts.hotCommenters <= 0) return;
    hotWaves++;
    const n = opts.hotCommenters;
    await Promise.allSettled(
      Array.from({ length: n }, async (_, idx) => {
        if (stopped) return;
        const actor = actors[(waveIdx * 7 + idx) % actors.length];
        hotAttempted++;
        const t0 = performance.now();
        try {
          const res = await fetch(`${baseUrl}/fhir/Communication`, {
            method: "POST",
            headers: {
              accept: "application/fhir+json",
              "content-type": "application/fhir+json",
              "x-stoke-acting-as": actor,
              "idempotency-key": `wgm-hot-${waveIdx}-${idx}-${randomBytes(4).toString("hex")}`,
              origin: baseUrl,
              "sec-fetch-site": "same-origin",
            },
            body: JSON.stringify({
              resourceType: "Communication",
              status: "completed",
              partOf: [{ reference: `Task/${hotTaskId}` }],
              payload: [{ contentString: `WGM hot-issue comment storm wave=${waveIdx} commenter=${idx} (${actor})` }],
            }),
            signal: AbortSignal.timeout(25_000),
          });
          const buf = await res.arrayBuffer();
          const ms = performance.now() - t0;
          hotLatencies.push(ms);
          const ok = res.status === 200 || res.status === 201;
          if (ok) {
            hotSucceeded++;
          } else {
            if (res.status === 409 || res.status === 412) hotConflict++;
            else if (res.status === 429) hot429++;
            hotErrors++;
          }
          const detail = ok
            ? undefined
            : `HTTP ${res.status}: ${new TextDecoder().decode(buf).replace(/\s+/g, " ").slice(0, 140)}`;
          if (active) metrics.record("surge.hot_task_comment", ms, ok, res.status, detail);
        } catch (e: any) {
          const ms = performance.now() - t0;
          hotLatencies.push(ms);
          hotErrors++;
          if (active) metrics.record("surge.hot_task_comment", ms, false, "ERR", String(e?.message ?? e));
        }
      }),
    );
  };

  // Wave D: Concurrent My Agenda (user:<id>) + Live Meeting Poll Voting (QuestionnaireResponse)
  const runAgendaAndPollWave = async (waveIdx: number) => {
    if (stopped || opts.agendaPollWriters <= 0) return;
    apWaves++;
    const total = opts.agendaPollWriters;
    const hasAgenda = Boolean(targets.meetingIds.length && (targets.sessionIdsByMeeting[targets.meetingIds[0]]?.length ?? 0) > 0);
    const hasPoll = Boolean(targets.livePollCanonical);
    const agendaCount = hasAgenda ? (hasPoll ? Math.ceil(total / 2) : total) : 0;
    const pollCount = hasPoll ? total - agendaCount : 0;

    // Distinct actors for My Agenda writes (disjoint from background W5 actors when available to avoid self-conflict)
    const mId = targets.meetingIds[waveIdx % Math.max(1, targets.meetingIds.length)];
    const sessions = mId ? targets.sessionIdsByMeeting[mId] ?? [] : [];
    const bgActors = new Set(targets.actors);
    const disjointActors = actors.filter((a) => !bgActors.has(a));
    const agendaActorPool = disjointActors.length >= Math.min(10, agendaCount) ? disjointActors : actors;
    const uniqueAgendaActors = Array.from(new Set(agendaActorPool)).slice(0, agendaCount);

    const tasks: Promise<void>[] = [];

    // 1. Concurrent My Agenda user:<id> writes
    for (let i = 0; i < uniqueAgendaActors.length; i++) {
      const actor = uniqueAgendaActors[i];
      tasks.push(
        (async () => {
          if (stopped || !mId || !sessions.length) return;
          const listId = myAgendaListId(actor, mId);
          const key = `${actor}:${mId}`;
          const picked =
            waveIdx % 2 === 0
              ? [sessions[0], sessions[(i + waveIdx + 1) % sessions.length]]
              : [sessions[(i + waveIdx) % sessions.length]];
          const body = toMyAgendaList({ who: actor, meetingId: mId, sessionIds: Array.from(new Set(picked)) });
          agendaAttempted++;
          const t0 = performance.now();
          try {
            let prev = agendaEtags.get(key);
            let res = await fetch(`${baseUrl}/fhir/List/${encodeURIComponent(listId)}`, {
              method: "PUT",
              headers: {
                accept: "application/fhir+json",
                "content-type": "application/fhir+json",
                "x-stoke-acting-as": actor,
                ...(prev ? { "if-match": prev } : { "if-none-match": "*" }),
                origin: baseUrl,
                "sec-fetch-site": "same-origin",
              },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(20_000),
            });
            // On cloned snapshots a user may already have a saved agenda list: fetch current ETag once and retry cleanly
            if (res.status === 412 && !prev) {
              await res.arrayBuffer();
              const g = await fetch(`${baseUrl}/fhir/List/${encodeURIComponent(listId)}`, {
                headers: { accept: "application/fhir+json", "x-stoke-acting-as": actor },
              });
              await g.arrayBuffer();
              const curEtag = g.headers.get("etag");
              if (curEtag) {
                agendaEtags.set(key, curEtag);
                prev = curEtag;
                res = await fetch(`${baseUrl}/fhir/List/${encodeURIComponent(listId)}`, {
                  method: "PUT",
                  headers: {
                    accept: "application/fhir+json",
                    "content-type": "application/fhir+json",
                    "x-stoke-acting-as": actor,
                    "if-match": prev,
                    origin: baseUrl,
                    "sec-fetch-site": "same-origin",
                  },
                  body: JSON.stringify(body),
                  signal: AbortSignal.timeout(20_000),
                });
              }
            }
            const buf = await res.arrayBuffer();
            const ms = performance.now() - t0;
            agendaLatencies.push(ms);
            const etag = res.headers.get("etag");
            if (etag) agendaEtags.set(key, etag);
            const ok = res.status === 200 || res.status === 201;
            if (ok) agendaSucceeded++;
            else agendaErrors++;
            const detail = ok
              ? undefined
              : `PUT List/${listId} HTTP ${res.status}: ${new TextDecoder().decode(buf).replace(/\s+/g, " ").slice(0, 140)}`;
            if (active) metrics.record("surge.my_agenda_burst", ms, ok, res.status, detail);
          } catch (e: any) {
            const ms = performance.now() - t0;
            agendaLatencies.push(ms);
            agendaErrors++;
            if (active) metrics.record("surge.my_agenda_burst", ms, false, "ERR", String(e?.message ?? e));
          }
        })(),
      );
    }

    // 2. Concurrent Live Meeting Poll Voting (POST /fhir/QuestionnaireResponse)
    const voteChoices = ["FHIR R4", "FHIR R5", "FHIR R6", "Hybrid R4/R5"];
    const linkId = targets.livePollLinkId ?? "vote";
    for (let i = 0; i < pollCount; i++) {
      const actor = actors[(waveIdx * 11 + i) % actors.length];
      tasks.push(
        (async () => {
          if (stopped || !targets.livePollCanonical) return;
          pollAttempted++;
          const t0 = performance.now();
          try {
            const res = await fetch(`${baseUrl}/fhir/QuestionnaireResponse`, {
              method: "POST",
              headers: {
                accept: "application/fhir+json",
                "content-type": "application/fhir+json",
                "x-stoke-acting-as": actor,
                "idempotency-key": `wgm-poll-${waveIdx}-${i}-${randomBytes(4).toString("hex")}`,
                origin: baseUrl,
                "sec-fetch-site": "same-origin",
              },
              body: JSON.stringify({
                resourceType: "QuestionnaireResponse",
                status: "completed",
                questionnaire: targets.livePollCanonical,
                authored: new Date().toISOString(),
                item: [{ linkId, answer: [{ valueString: voteChoices[(waveIdx + i) % voteChoices.length] }] }],
              }),
              signal: AbortSignal.timeout(20_000),
            });
            const buf = await res.arrayBuffer();
            const ms = performance.now() - t0;
            pollLatencies.push(ms);
            const ok = res.status === 200 || res.status === 201;
            if (ok) pollSucceeded++;
            else pollErrors++;
            const detail = ok
              ? undefined
              : `POST QuestionnaireResponse HTTP ${res.status}: ${new TextDecoder().decode(buf).replace(/\s+/g, " ").slice(0, 140)}`;
            if (active) metrics.record("surge.poll_vote_burst", ms, ok, res.status, detail);
          } catch (e: any) {
            const ms = performance.now() - t0;
            pollLatencies.push(ms);
            pollErrors++;
            if (active) metrics.record("surge.poll_vote_burst", ms, false, "ERR", String(e?.message ?? e));
          }
        })(),
      );
    }

    await Promise.allSettled(tasks);
  };

  let waveNum = 0;
  const triggerFullSurgeWave = () => {
    if (stopped || !active) return;
    const idx = waveNum++;
    const p = Promise.allSettled([
      runChangeoverWave(idx),
      runWsRoomRampWave(idx),
      runHotCommentStormWave(idx),
      runAgendaAndPollWave(idx),
    ]).then(() => {});
    inflightWaves.push(p);
  };

  return {
    beginMeasurement() {
      active = true;
      triggerFullSurgeWave();
      // Repeat quarter-changeover waves every 8 seconds during longer runs
      waveTimer = setInterval(() => {
        if (!stopped && active) triggerFullSurgeWave();
      }, 8_000);
    },
    endMeasurement() {
      active = false;
      if (waveTimer) {
        clearInterval(waveTimer);
        waveTimer = undefined;
      }
    },
    activeWsCount: () => activeBurstSockets,
    async stopAndDrain(): Promise<WgmSurgeStats> {
      active = false;
      stopped = true;
      if (waveTimer) clearInterval(waveTimer);
      for (const ws of openBurstSockets) {
        try {
          ws.close();
        } catch {}
      }
      await Promise.allSettled(inflightWaves);
      return {
        changeoverWaves,
        wsRoomBurst: {
          waves: wsWaves,
          attempted: wsAttempted,
          opened: wsOpened,
          rejected503: wsRejected503,
          rateLimited429: wsRateLimited429,
          otherErrors: wsOtherErrors,
          distinctDocsOpened: wsDistinctDocs.size,
          openLatencyMs: pctStats(wsOpenLatencies),
        },
        hotCommentStorm: {
          targetTaskId: hotTaskId,
          commenters: opts.hotCommenters,
          waves: hotWaves,
          attempted: hotAttempted,
          succeeded: hotSucceeded,
          errors: hotErrors,
          conflict409Or412: hotConflict,
          rateLimited429: hot429,
          latencyMs: pctStats(hotLatencies),
        },
        agendaPollBurst: {
          waves: apWaves,
          configuredWriters: opts.agendaPollWriters,
          agendaAttempted,
          agendaSucceeded,
          agendaErrors,
          agendaLatencyMs: pctStats(agendaLatencies),
          pollCanonical: targets.livePollCanonical ?? null,
          pollAttempted,
          pollSucceeded,
          pollErrors,
          pollLatencyMs: pctStats(pollLatencies),
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Slow-LTE Client Backpressure Harness (--slow-sse & --slow-pdf)
// Uses raw node:net TCP sockets to exert real OS TCP window backpressure!
// ---------------------------------------------------------------------------
export interface SlowClientStats {
  sse: {
    configured: number;
    connected: number;
    pausedClients: number;
    throttledClients: number;
    targetRateKbps: number;
    bytesReceived: number;
    shedByServer: number;
    clientErrors: number;
    activeAtEnd: number;
  };
  pdf: {
    configured: number;
    targetPdfCount: number;
    targetApproxBytes: number;
    requestsStarted: number;
    completed: number;
    shedOrResetByServer: number;
    bytesReceived: number;
    effectiveRateKbps: number;
    errors: number;
  };
}

export interface SlowClientHandle {
  resetCounters: () => void;
  activeSseCount: () => number;
  stats: (durationSec: number) => SlowClientStats;
  closeAll: () => Promise<void>;
}

export async function startSlowClients(
  baseUrl: string,
  slowSseCount: number,
  slowPdfCount: number,
  actors: string[],
  pdfBinaries: { id: string; contentType: string; approxBytes: number }[],
  fallbackBinaryIds: string[],
  rateKbps = 16,
): Promise<SlowClientHandle> {
  const urlObj = new URL(baseUrl);
  const host = urlObj.hostname;
  const port = Number(urlObj.port || 80);

  let closing = false;
  let counting = false;
  const sockets = new Set<net.Socket>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const subCleanup: { id: string; actor?: string }[] = [];

  // Slow SSE counters
  let sseConnected = 0;
  let sseActive = 0;
  let ssePausedCount = 0;
  let sseThrottledCount = 0;
  let sseBytesReceived = 0;
  let sseShedByServer = 0;
  let sseClientErrors = 0;

  // Slow PDF counters
  const pdfTargets = pdfBinaries.length
    ? pdfBinaries
    : fallbackBinaryIds.map((id) => ({ id, contentType: "application/octet-stream", approxBytes: 0 }));
  const targetApproxBytes = pdfTargets.length ? Math.max(...pdfTargets.map((p) => p.approxBytes)) : 0;
  let pdfStarted = 0;
  let pdfCompleted = 0;
  let pdfShedOrReset = 0;
  let pdfBytesReceived = 0;
  let pdfErrors = 0;
  const pdfLoops: Promise<void>[] = [];

  // 1. Spawn Slow-LTE SSE clients over raw TCP sockets
  if (slowSseCount > 0) {
    const topics = [
      { topic: "site-activity", payload: "full-resource" },
      { topic: "comment-posted", payload: "full-resource" },
      { topic: "issue-changed", payload: "id-only" },
      { topic: "presence", payload: "id-only" },
    ];
    const created: { id: string; actor: string; paused: boolean }[] = [];
    for (let i = 0; i < slowSseCount; i += 10) {
      const batch = Array.from({ length: Math.min(10, slowSseCount - i) }, (_, k) => i + k);
      await Promise.all(
        batch.map(async (idx) => {
          const actor = actors[idx % actors.length];
          const spec = topics[idx % topics.length];
          const subBody: any = {
            resourceType: "Subscription",
            status: "requested",
            reason: `Slow-LTE backpressure SSE #${idx}`,
            end: new Date(Date.now() + 900_000).toISOString(),
            criteria: topicUrl(spec.topic),
            channel: {
              extension: [{ url: BP.heartbeatPeriod, valueUnsignedInt: 15 }],
              type: "rest-hook",
              _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
              payload: "application/fhir+json",
              _payload: { extension: [{ url: BP.payloadContent, valueCode: spec.payload }] },
            },
          };
          const res = await fetch(`${baseUrl}/fhir/Subscription`, {
            method: "POST",
            headers: {
              accept: "application/fhir+json",
              "content-type": "application/fhir+json",
              "x-stoke-acting-as": actor,
            },
            body: JSON.stringify(subBody),
          });
          if (!res.ok) {
            sseClientErrors++;
            return;
          }
          const sub: any = await res.json();
          const paused = idx % 2 === 0;
          created.push({ id: sub.id, actor, paused });
          subCleanup.push({ id: sub.id, actor });
        }),
      );
    }

    await Promise.all(
      created.map(
        ({ id, actor, paused }) =>
          new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              resolve();
            };
            const sock = net.createConnection({ host, port });
            sockets.add(sock);
            let headerBuf = "";
            let headersParsed = false;
            let isUp = false;

            const connectTimer = setTimeout(() => done(), 5_000);
            timers.add(connectTimer);

            sock.on("connect", () => {
              const reqStr =
                `GET /fhir/$stream?subscription=${encodeURIComponent(id)} HTTP/1.1\r\n` +
                `Host: ${urlObj.host}\r\n` +
                `Accept: text/event-stream\r\n` +
                `X-Stoke-Acting-As: ${actor}\r\n` +
                `Connection: keep-alive\r\n\r\n`;
              sock.write(reqStr);
            });

            sock.on("data", (chunk: Buffer) => {
              if (!headersParsed) {
                headerBuf += chunk.toString("latin1");
                const sep = headerBuf.indexOf("\r\n\r\n");
                if (sep >= 0) {
                  headersParsed = true;
                  clearTimeout(connectTimer);
                  timers.delete(connectTimer);
                  const statusLine = headerBuf.slice(0, headerBuf.indexOf("\r\n"));
                  if (/HTTP\/1\.[01]\s+200/.test(statusLine)) {
                    isUp = true;
                    sseConnected++;
                    sseActive++;
                    if (paused) ssePausedCount++;
                    else sseThrottledCount++;
                    const bodyBytes = Buffer.byteLength(headerBuf.slice(sep + 4), "latin1");
                    if (counting) sseBytesReceived += bodyBytes;
                    if (paused) {
                      // Intentionally pause reads so TCP receive window fills to 0 -> real server backpressure
                      sock.pause();
                    }
                  } else {
                    sseClientErrors++;
                    sock.destroy();
                  }
                  done();
                }
                return;
              }
              if (counting) sseBytesReceived += chunk.length;
              if (!paused && !closing) {
                // Throttle read rate to ~rateKbps KB/s
                sock.pause();
                const delayMs = Math.max(25, Math.min(1500, Math.ceil((chunk.length / (rateKbps * 1024)) * 1000)));
                const t = setTimeout(() => {
                  timers.delete(t);
                  if (!closing && !sock.destroyed) sock.resume();
                }, delayMs);
                timers.add(t);
              }
            });

            sock.on("end", () => {
              if (!closing && isUp) sseShedByServer++;
            });

            sock.on("error", (err: any) => {
              if (!closing) {
                if (isUp && (err?.code === "ECONNRESET" || err?.code === "EPIPE")) {
                  sseShedByServer++;
                } else {
                  sseClientErrors++;
                }
              }
              clearTimeout(connectTimer);
              done();
            });

            sock.on("close", () => {
              sockets.delete(sock);
              if (isUp) {
                isUp = false;
                sseActive = Math.max(0, sseActive - 1);
              }
              clearTimeout(connectTimer);
              done();
            });
          }),
      ),
    );
  }

  // 2. Spawn Slow-LTE PDF download clients over raw TCP sockets
  if (slowPdfCount > 0 && pdfTargets.length > 0) {
    const downloadOneSlow = (binId: string, pauseMidStream: boolean): Promise<void> =>
      new Promise<void>((resolve) => {
        if (closing) return resolve();
        if (counting) pdfStarted++;
        const sock = net.createConnection({ host, port });
        sockets.add(sock);
        let headersParsed = false;
        let headerBuf = "";
        let okStatus = false;
        let finished = false;
        let chunksSeen = 0;

        const finish = () => {
          if (finished) return;
          finished = true;
          sockets.delete(sock);
          resolve();
        };

        sock.on("connect", () => {
          const reqStr =
            `GET /fhir/Binary/${encodeURIComponent(binId)} HTTP/1.1\r\n` +
            `Host: ${urlObj.host}\r\n` +
            `Accept: application/pdf, application/octet-stream, */*\r\n` +
            `Connection: close\r\n\r\n`;
          sock.write(reqStr);
        });

        sock.on("data", (chunk: Buffer) => {
          let payloadBytes = chunk.length;
          if (!headersParsed) {
            headerBuf += chunk.toString("latin1");
            const sep = headerBuf.indexOf("\r\n\r\n");
            if (sep < 0) return;
            headersParsed = true;
            const statusLine = headerBuf.slice(0, headerBuf.indexOf("\r\n"));
            okStatus = /HTTP\/1\.[01]\s+200/.test(statusLine);
            if (!okStatus) {
              if (counting) pdfErrors++;
              sock.destroy();
              return;
            }
            payloadBytes = Buffer.byteLength(headerBuf.slice(sep + 4), "latin1");
          }
          if (counting) pdfBytesReceived += payloadBytes;
          chunksSeen++;
          if (!closing) {
            sock.pause();
            // Simulate 16 KB/s slow LTE, plus occasional 1.5s tunnel stall on half the clients
            const baseDelay = Math.max(20, Math.min(10_000, Math.ceil((payloadBytes / (rateKbps * 1024)) * 1000)));
            const stallMs = pauseMidStream && chunksSeen === 2 ? 1_500 : 0;
            const t = setTimeout(() => {
              timers.delete(t);
              if (!closing && !sock.destroyed) sock.resume();
            }, baseDelay + stallMs);
            timers.add(t);
          }
        });

        sock.on("end", () => {
          if (counting && okStatus) pdfCompleted++;
          finish();
        });

        sock.on("error", (err: any) => {
          if (!closing && counting) {
            if (err?.code === "ECONNRESET" || err?.code === "EPIPE") pdfShedOrReset++;
            else pdfErrors++;
          }
          finish();
        });

        sock.on("close", () => finish());
      });

    for (let i = 0; i < slowPdfCount; i++) {
      pdfLoops.push(
        (async () => {
          let iter = 0;
          while (!closing) {
            const target = pdfTargets[(i + iter++) % pdfTargets.length];
            await downloadOneSlow(target.id, i % 2 === 0);
            if (!closing) await Bun.sleep(100);
          }
        })(),
      );
    }
  }

  return {
    resetCounters() {
      counting = true;
      sseBytesReceived = 0;
      sseShedByServer = 0;
      sseClientErrors = 0;
      pdfStarted = 0;
      pdfCompleted = 0;
      pdfShedOrReset = 0;
      pdfBytesReceived = 0;
      pdfErrors = 0;
    },
    activeSseCount: () => sseActive,
    stats(durationSec: number): SlowClientStats {
      return {
        sse: {
          configured: slowSseCount,
          connected: sseConnected,
          pausedClients: ssePausedCount,
          throttledClients: sseThrottledCount,
          targetRateKbps: rateKbps,
          bytesReceived: sseBytesReceived,
          shedByServer: sseShedByServer,
          clientErrors: sseClientErrors,
          activeAtEnd: sseActive,
        },
        pdf: {
          configured: slowPdfCount,
          targetPdfCount: pdfTargets.length,
          targetApproxBytes,
          requestsStarted: pdfStarted,
          completed: pdfCompleted,
          shedOrResetByServer: pdfShedOrReset,
          bytesReceived: pdfBytesReceived,
          effectiveRateKbps: durationSec > 0 ? +(pdfBytesReceived / 1024 / durationSec).toFixed(2) : 0,
          errors: pdfErrors,
        },
      };
    },
    async closeAll() {
      closing = true;
      counting = false;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {}
      }
      sockets.clear();
      await Promise.allSettled(pdfLoops);
      await Bun.sleep(100);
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
// 3. PG Contention Sampler & Docker Log 40001 / Lock-Wait Parser
// ---------------------------------------------------------------------------
export interface PgContentionSummary {
  lockWaitObservations: number;
  maxConcurrentLockWaiters: number;
  waitEventCounts: Record<string, number>;
  observedLockWaitMs: PctStats;
  pgLog40001Retries: number | null;
  pgLogDeadlocks40P01: number | null;
  pgLogUnique23505: number | null;
  pgLogLockWaitCount: number | null;
  pgLogLockWaitMs: PctStats | null;
}

export interface ContentionSampler {
  stop: (steadyStartIso: string, containerName?: string) => Promise<PgContentionSummary>;
}

export function startPgContentionSampler(db: SQL): ContentionSampler {
  let stopped = false;
  let lockWaitObservations = 0;
  let maxConcurrentLockWaiters = 0;
  const waitEventCounts: Record<string, number> = {};
  const observedLockWaitMs: number[] = [];

  const timer = setInterval(async () => {
    if (stopped) return;
    try {
      const rows = await db<{ wait_event: string; wait_ms: number }[]>`
        select
          coalesce(wait_event, 'Lock') as wait_event,
          greatest(0, extract(epoch from (clock_timestamp() - state_change)) * 1000)::float8 as wait_ms
        from pg_stat_activity
        where datname = current_database()
          and wait_event_type = 'Lock'
          and pid <> pg_backend_pid()
      `;
      if (rows.length > 0) {
        lockWaitObservations += rows.length;
        if (rows.length > maxConcurrentLockWaiters) maxConcurrentLockWaiters = rows.length;
        for (const r of rows) {
          const ev = r.wait_event || "Lock";
          waitEventCounts[ev] = (waitEventCounts[ev] ?? 0) + 1;
          if (observedLockWaitMs.length < 50_000 && Number.isFinite(Number(r.wait_ms))) {
            observedLockWaitMs.push(Number(r.wait_ms));
          }
        }
      }
    } catch {
      // ignore transient sampling errors
    }
  }, 200);

  return {
    async stop(steadyStartIso: string, containerName?: string): Promise<PgContentionSummary> {
      stopped = true;
      clearInterval(timer);
      let pgLog40001Retries: number | null = null;
      let pgLogDeadlocks40P01: number | null = null;
      let pgLogUnique23505: number | null = null;
      let pgLogLockWaitCount: number | null = null;
      let pgLogLockWaitMs: PctStats | null = null;

      if (containerName) {
        try {
          const proc = Bun.spawn(["docker", "logs", "--since", steadyStartIso, containerName], {
            stdout: "pipe",
            stderr: "pipe",
          });
          const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
          await proc.exited;
          const combined = `${out}\n${err}`;
          let c40001 = 0;
          let c40P01 = 0;
          let c23505 = 0;
          const lockMs: number[] = [];
          for (const line of combined.split("\n")) {
            if (line.includes("40001 ERROR:") || line.includes("could not serialize access")) c40001++;
            if (line.includes("40P01 ERROR:") || line.includes("deadlock detected")) c40P01++;
            if (line.includes("23505 ERROR:") || line.includes("duplicate key value violates")) c23505++;
            const lm = /acquired .+ after ([\d.]+) ms/.exec(line);
            if (lm) {
              const v = Number(lm[1]);
              if (Number.isFinite(v)) lockMs.push(v);
            }
          }
          pgLog40001Retries = c40001;
          pgLogDeadlocks40P01 = c40P01;
          pgLogUnique23505 = c23505;
          pgLogLockWaitCount = lockMs.length;
          pgLogLockWaitMs = pctStats(lockMs);
        } catch {
          // container logs unavailable
        }
      }

      return {
        lockWaitObservations,
        maxConcurrentLockWaiters,
        waitEventCounts,
        observedLockWaitMs: pctStats(observedLockWaitMs),
        pgLog40001Retries,
        pgLogDeadlocks40P01,
        pgLogUnique23505,
        pgLogLockWaitCount,
        pgLogLockWaitMs,
      };
    },
  };
}
