// Analyze load output separately so reporting never competes with scheduled work.
import assert from "node:assert/strict";
import type { CommentMetrics } from "./engine-capacity-comments";

type Sample = {
  phase?: string;
  kind: string;
  ms: number;
  lag: number;
  scheduled?: number;
  readerSlot?: number;
  j: number;
  error?: string;
  comment?: CommentMetrics;
  decodedBytes?: number;
  encodedBytes?: number;
  compressed?: number;
  requests?: number;
  preview?: { first?: number; stable?: number; changes: number; complete?: number };
  expansion?: Awaited<ReturnType<typeof import("./engine-capacity-expand").expandSearch>>;
};
export function summarize(rows: Sample[], expected: number, rate?: number) {
  assert(Number.isSafeInteger(expected) && expected > 0);
  assert.equal(rows.length, expected, "Incomplete run");
  assert.equal(new Set(rows.map((r) => r.j)).size, expected, "Duplicate action");
  for (const r of rows) {
    assert(Number.isSafeInteger(r.j) && r.j >= 0 && r.j < expected);
    assert(typeof r.kind === "string" && Number.isFinite(r.ms) && Number.isFinite(r.lag));
  }
  function stats(label: string, items: Sample[]) {
    const ms = items.map((r) => r.ms).sort((a, b) => a - b);
    const pct = (q: number) => Math.round(ms[Math.floor((ms.length - 1) * q)]);
    const ok = items.filter((r) => !r.error);
    return {
      label,
      n: items.length,
      failed: items.length - ok.length,
      // Include early failures in the denominator. Shedding a slow query
      // must never count as completing that interaction within the budget.
      ok500ms: ok.filter(r => r.ms <= 500).length,
      ok2s: ok.filter(r => r.ms <= 2000).length,
      p50: pct(0.5),
      p95: pct(0.95),
      p99: pct(0.99),
      max: pct(1),
      maxLag: Math.ceil(items.reduce((acc, r) => Math.max(acc, r.lag), 0)),
      completedRequests: ok.reduce((n, r) => n + (r.requests ?? 0), 0),
      // Old traces only measured decoded size. Don't report a partial sum.
      ...(ok.length && ok.every(r => r.encodedBytes !== undefined && r.compressed !== undefined) ? {
        compressed: ok.reduce((n, r) => n + r.compressed!, 0),
        encodedBytes: ok.reduce((n, r) => n + r.encodedBytes!, 0),
      } : {}),
      decodedBytes: ok.reduce((n, r) => n + (r.decodedBytes ?? 0), 0),
    };
  }
  const phases = [];
  if (rate !== undefined) {
    // Split on scheduled time, including late completions. Older uniform
    // traces encoded the arrival interval as an ordinal only.
    const boundary = rate * 5;
    assert(Number.isSafeInteger(boundary) && boundary > 0 && boundary < expected,
      "Phase split needs an integer number of actions in 5 s and a longer run");
    const early = (r: Sample) => r.scheduled === undefined ? r.j < boundary : r.scheduled < 5000;
    const first = rows.filter(early);
    const later = rows.filter(r => !early(r));
    assert(first.length && later.length, "Both phase windows must have scheduled actions");
    phases.push(stats("first 5 s", first));
    phases.push(stats("after 5 s", later));
    // Report interference on other actions as well as the new searches.
    // Include failures and assign slow requests by their original arrival.
    if (rows.some(r => r.kind === "thread")) {
      const cuts = [
        ["thread", later.filter(r => r.kind === "thread")],
        ["discovery", later.filter(r => r.kind === "discovery")],
        ["other actions", later.filter(r => r.kind !== "thread")],
      ] as const;
      for (const [name, samples] of cuts)
        if (samples.length) phases.push(stats(name + " after 5 s", samples));
    }
  }
  return [
    stats("all", rows),
    ...phases,
    ...Array.from(new Set(rows.map((r) => r.kind)))
      .sort()
      .map((k) =>
        stats(
          k,
          rows.filter((r) => r.kind === k)
        )
      ),
  ];
}

// Fixed windows follow the offered load, including late arrivals and work
// that completed after the end of a window. A short stall is easy to miss
// in one percentile computed across a multi-minute trial.
export function intervals(rows: Sample[], offeredMs: number, spanMs = 5000) {
  if (rows.every(r => r.scheduled === undefined)) return [];
  assert(Number.isFinite(offeredMs) && offeredMs > 0 && Number.isFinite(spanMs) && spanMs > 0);
  const buckets = new Map<number, Sample[]>();
  for (const r of rows) {
    assert(r.scheduled !== undefined && r.scheduled >= 0 && r.scheduled < offeredMs);
    const start = Math.floor(r.scheduled / spanMs) * spanMs;
    const bucket = buckets.get(start) ?? [];
    bucket.push(r);
    buckets.set(start, bucket);
  }
  return [...buckets].sort(([a], [b]) => a - b).map(([fromMs, items]) => {
    const untilMs = Math.min(fromMs + spanMs, offeredMs);
    const ms = items.map(r => r.ms).sort((a,b) => a-b);
    const ok = items.filter(r => !r.error && r.ms <= 500);
    return {
      fromMs, untilMs, n: items.length, failed: items.filter(r => r.error).length,
      p95: Math.round(ms[Math.floor((items.length - 1) * 0.95)]),
      ok500ms: ok.length,
      ok500PerSec: +(ok.length * 1000 / (untilMs - fromMs)).toFixed(2),
      stillPending: rows.filter(r => r.scheduled! < untilMs && r.scheduled! + r.ms > untilMs).length,
    };
  });
}
// Restart runs emit explicit start/end markers. Exclude warm-up requests
// outside those markers. An unmarked run includes any bootstrap searches.
export function searchQueues(stderr: string) {
  const groups = new Map<string, number[]>();
  let phase: string | undefined = "run";
  let marked = false;
  for (const line of stderr.split("\n")) {
    if (!line.startsWith('{"searchTiming":') && !line.startsWith('{"phase":')) continue;
    const row = JSON.parse(line);
    if (row.phase && row.startedAt !== undefined) {
      if (!marked) groups.clear();
      marked = true;
      phase = row.phase;
    } else if (marked && row.wallSeconds !== undefined) {
      phase = undefined;
    } else if (phase && row.searchTiming && Number.isFinite(row.queue)) {
      const samples = groups.get(phase) ?? [];
      samples.push(row.queue);
      groups.set(phase, samples);
    }
  }
  return [...groups].map(([phase, samples]) => {
    samples.sort((a,b) => a-b);
    const pct = (q: number) => samples[Math.floor((samples.length - 1) * q)];
    return { phase, searches: samples.length, queueP50: pct(.5), queueP95: pct(.95), queueP99: pct(.99) };
  });
}

// Phase samples cover successful HTTP searches, including multi-request
// actions. They cannot substitute for the complete action/error report.
export function searchTimings(stderr: string) {
  const groups = new Map<string, Record<string, number>[]>();
  for (const line of stderr.split("\n")) {
    if (!line.startsWith('{"searchTiming":')) continue;
    const {searchTiming, mode, ...phases} = JSON.parse(line);
    // Sum within a single request first. Phase percentiles are independent.
    const active = Object.entries(phases).filter(([k]) => k !== "queue")
      .reduce((ms, [,value]) => ms + Number(value), 0);
    phases.service = Math.round(active * 100) / 100;
    const label = searchTiming + " " + mode;
    const rows = groups.get(label) ?? [];
    rows.push(phases);
    groups.set(label, rows);
  }
  return [...groups].map(([label, rows]) => {
    const p95 = (name: string) => {
      const samples = rows.map(r => r[name]).filter(Number.isFinite).sort((a,b) => a-b);
      return samples[Math.floor((samples.length - 1)*0.95)];
    };
    return {
      label, n:rows.length, queue:p95("queue"), service:p95("service"),
      begin:p95("begin"), grant:p95("grant"), plan:p95("plan"),
      hits:rows.filter(r => r.prefixHit !== undefined).length,
      misses:rows.filter(r => r.prefixMiss !== undefined).length,
      prefixHit:p95("prefixHit"), prefixMiss:p95("prefixMiss"),
      match:p95("match"), hydrate:p95("hydrate"), serialize:p95("serialize"),
    };
  }).sort((a,b) => b.n-a.n);
}
// Keep each phase distinct. Read time is summed over statements and
// workers, and can exceed wall time. Older logs have only totals.
export function databaseTimings(stderr: string) {
  type Timing = { calls: number; executionMs: number; readMs: number; sharedHits: number;
    sharedReads: number; tempBlocksWritten: number };
  const rows: ({phase:string; family:string} & Timing)[] = [];
  for (const line of stderr.split("\n")) {
    if (!line.startsWith("{") || !line.includes('"databaseIO":')) continue;
    const {phase, databaseIO} = JSON.parse(line);
    const {invalid, families, vacuums, ...total} = databaseIO;
    assert(!invalid, (phase ?? "run") + " database IO: " + invalid);
    const name = phase ?? "run";
    rows.push({ phase:name, family:"total", ...total });
    const groups = Object.entries<Timing>(families ?? {});
    for (const [family, metrics] of groups.sort((a,b) => b[1].readMs - a[1].readMs))
      rows.push({ phase:name, family, ...metrics });
  }
  return rows;
}

// Pair time-to-link with completion time on the same successful searches.
// Missing results and requests without instrumentation must stay visible.
export function previewStats(rows: Sample[]) {
  const searches = rows.filter(r => r.kind === "discovery");
  const tracked = searches.filter(r => !r.error && r.preview);
  const matched = tracked.filter(r => r.preview!.stable !== undefined);
  function p95(times: number[]) {
    return times.length ? Math.round(times.sort((a,b) => a-b)[Math.floor((times.length-1)*.95)]) : undefined;
  }
  return {
    searches: searches.length,
    failed: searches.filter(r => r.error).length,
    tracked: tracked.length,
    matched: matched.length,
    changed: matched.filter(r => r.preview!.changes > 0).length,
    firstP95: p95(matched.map(r => r.preview!.first!)),
    stableP95: p95(matched.map(r => r.preview!.stable!)),
    completeP95: p95(matched.map(r => r.preview!.complete ?? r.ms)),
  };
}
// Count client-only overflow separately. A single Show more can fetch two
// sources, and an overlapping result window can add zero new destinations.
export function expansionStats(rows: Sample[]) {
  const successful = rows.flatMap(r => !r.error && r.expansion ? [r.expansion] : []);
  return [...new Set(successful.map(x => x.kind))].sort().map(kind => {
    const actions = successful.filter(x => x.kind === kind);
    const rounds = actions.flatMap(a => a.rounds);
    const times = rounds.map(r => r.ms).sort((a,b) => a-b);
    return {
      kind, actions: actions.length, buffered: actions.reduce((n,a) => n + a.buffered, 0),
      rounds: rounds.length, sources: rounds.reduce((n,r) => n + r.sources, 0),
      empty: rounds.filter(r => !r.added).length,
      added: rounds.reduce((n,r) => n + r.added, 0),
      p95: times.length ? Math.round(times[Math.floor((times.length - 1)*.95)]) : undefined,
    };
  });
}
// Include slow failures and measure elapsed time with N actions in flight,
// from actual dispatch to completion. Driver delays stay in user latency,
// and the measurement includes any drain beyond the offered interval.
export function occupancy(rows: Sample[], offeredMs: number) {
  if (rows.every(r => r.scheduled === undefined)) return;
  assert(Number.isFinite(offeredMs) && offeredMs > 0);
  const events = new Map<number, number>();
  for (const r of rows) {
    assert(r.scheduled !== undefined && r.scheduled >= 0 && r.scheduled < offeredMs);
    assert(Number.isFinite(r.ms) && Number.isFinite(r.lag) && r.ms >= r.lag);
    const start = r.scheduled + r.lag, end = r.scheduled + r.ms;
    assert(start >= 0);
    events.set(start, (events.get(start) ?? 0) + 1);
    events.set(end, (events.get(end) ?? 0) - 1);
  }
  let previous = 0, active = 0, peak = 0, area = 0;
  const durations: number[] = [];
  for (const [time, delta] of [...events].sort(([a], [b]) => a - b)) {
    const span = time - previous;
    durations[active] = (durations[active] ?? 0) + span;
    area += span * active;
    active += delta;
    peak = Math.max(peak, active);
    previous = time;
  }
  assert.equal(active, 0);
  const elapsed = Math.max(previous, offeredMs);
  durations[0] += elapsed - previous;
  let cumulative = 0;
  const p95 = durations.findIndex(ms => (cumulative += ms ?? 0) >= elapsed * .95);
  // Open-loop arrivals may schedule another action for a reader before
  // that reader's previous action completes. Count each such dispatch once,
  // including after a faster, overlapping action has already completed.
  let readers;
  if (rows.some(r => r.readerSlot !== undefined)) {
    const lastEnd = new Map<number, number>();
    let overlappingActions = 0;
    const start = (r: Sample) => r.scheduled! + r.lag;
    for (const row of [...rows].sort((a, b) => start(a) - start(b) || a.j - b.j)) {
      const slot = row.readerSlot;
      assert(slot !== undefined && Number.isSafeInteger(slot) && slot >= 0, "Missing or invalid reader slot");
      const end = lastEnd.get(slot) ?? 0;
      if (start(row) < end) overlappingActions++;
      lastEnd.set(slot, Math.max(end, row.scheduled! + row.ms));
    }
    readers = { distinctReaders: lastEnd.size, overlappingActions };
  }
  return { ...readers, meanInFlight: +(area / elapsed).toFixed(2), p95InFlight: p95,
    peakInFlight: peak, drainMs: Math.round(elapsed - offeredMs) };
}

// Count each POST once and both readback failures if necessary. Older
// traces lack stage evidence, so never infer a cause from their error text.
export function commentStats(rows: Sample[]) {
  const comments = rows.filter(row => row.kind === "comment");
  if (!comments.some(row => row.comment)) return [];
  assert(comments.every(row => typeof row.comment?.overlap === "boolean"), "Incomplete comment diagnostics");
  return [false,true].flatMap(overlap => {
    const group = comments.filter(row => row.comment?.overlap === overlap);
    if (!group.length) return [];
    const times = group.map(row => row.comment!.postMs).sort((a,b) => a-b);
    assert(times.every(ms => Number.isFinite(ms) && ms >= 0), "Invalid comment timing");
    const reasons = new Map<string,number>();
    for (const {comment,error} of group) {
      assert(!!error === !!comment!.failures.length, "Inconsistent comment outcome");
      for (const {stage,status,reason} of comment!.failures) {
        assert(["post","readComment","readTask"].includes(stage) &&
          ["reference","http","timeout","transport","invalidResponse","mismatch"].includes(reason) &&
          (status === undefined || Number.isInteger(status) && status >= 100 && status < 600),
          "Invalid comment diagnostic");
        const key = [stage,status,reason].filter(Boolean).join(" ");
        reasons.set(key, (reasons.get(key) ?? 0) + 1);
      }
    }
    return [{overlap, posts:group.length, failedActions:group.filter(row=>row.error).length,
      postP95:times[Math.floor((times.length-1)*.95)],
      failures:[...reasons].sort().map(([key,count])=>key+" × "+count).join(", ")}];
  });
}

// Restart comparisons keep the same fixture and a continuous random stream.
// Validate each window separately so a truncated run cannot look successful.
export function windows(samples: Sample[], expected: number, rate?: number) {
  const phases = [...new Set(samples.map(row => row.phase))];
  if (phases.length !== 1 || phases[0] !== undefined)
    assert.deepEqual([...phases].sort(), ["initial", "restart", "warm"], "Incomplete restart comparison");
  return phases.map(phase => {
    const rows = samples.filter(row => row.phase === phase);
    return { phase, report: summarize(rows, expected, rate), previews: previewStats(rows), expansions: expansionStats(rows), comments: commentStats(rows),
      periods: rate === undefined ? [] : intervals(rows, expected * 1000 / rate),
      load: rate === undefined ? undefined : occupancy(rows, expected * 1000 / rate) };
  });
}
if (import.meta.main) {
  const [, , file, expected, rate, timingFile] = process.argv;
  assert(file && expected, "Pass actions.jsonl and expected number of actions");
  const rows = (await Bun.file(file).text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  for (const {phase, report, previews, expansions, comments, periods, load} of windows(rows, Number(expected), rate === undefined ? undefined : Number(rate))) {
    if (phase) console.log(phase);
    console.table(report);
    if (load) console.table([load]);
    if (periods.length) console.table(periods);
    if (previews.tracked) console.table([previews]);
    if (comments.length) console.table(comments);
    if (expansions.length) console.table(expansions);
    if (report[0].failed) process.exitCode = 1;
  }
  if (timingFile) {
    const log = await Bun.file(timingFile).text();
    const queues = searchQueues(log);
    if (queues.length) console.table(queues);
    const timings = searchTimings(log);
    if (timings.length) console.table(timings);
    const io = databaseTimings(log);
    if (io.length) console.table(io);
  }
}
