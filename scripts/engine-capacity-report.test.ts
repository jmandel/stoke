import { addInvolved } from "../src/model";
import { arrivalMs, arrivalPlan, commentBaseline, commentTarget, commentTrace } from "./engine-capacity-arrivals";
import { expect, test } from "bun:test";
import { previewTrace } from "./engine-capacity-preview";
import { databaseTimings, intervals, occupancy, previewStats, searchQueues, searchTimings, summarize, windows } from "./engine-capacity-report";

test("comment diagnostics use the actual sample, including converged writes, without arbitrary references", () => {
  const tasks = Array.from({ length: 2000 }, (_, i) => "Task/jira-fhir-" + (i + 1));
  expect(commentTrace(tasks, 27443971)).toEqual({ index: 1971, sampleSize: 2000, issue: "FHIR-1972" });
  expect(commentTarget(tasks, 27)).toEqual({ index: 0, ref: tasks[0]! });
  expect(commentTrace(tasks, 27).issue).toBe("FHIR-1");
  expect(commentTrace(["Task/private"], 1)).toEqual({ index: 0, sampleSize: 1 });
});

test("a matched comment replay exposes changed samples and existing participants before timing", () => {
  const tasks = Array.from({ length: 2000 }, (_, i) => "Task/jira-fhir-" + (i + 1));
  tasks[1971] = "Task/jira-fhir-28018";
  tasks[440] = "Task/jira-fhir-28028";
  const rows = tasks.map((key, i) => {
    const task = { meta: { versionId: "2" } };
    if (i === 1971) addInvolved(task, ["load-reader-233", "unrelated"]);
    return { key, version: 2, body: JSON.stringify(task) };
  });
  const check = commentBaseline(tasks, rows.toReversed());
  const trace = check.trace(27443971, "load-reader-233");
  expect(trace).toEqual({ index: 1971, sampleSize: 2000, issue: "FHIR-28018", preflightVersion: 2, involvedAtPreflight: true });
  expect(check.trace(27443971, "load-reader-324").involvedAtPreflight).toBe(false);
  expect(check.trace(56958440, "load-reader-324")).toMatchObject({ index: 440, issue: "FHIR-28028", involvedAtPreflight: false });
  expect(commentBaseline(tasks, rows).sampleHash).toEqual(check.sampleHash);
  expect(commentBaseline(tasks.toReversed(), rows).sampleHash).not.toEqual(check.sampleHash);
  expect(() => commentBaseline(tasks, rows.slice(1))).toThrow();
});

const batch = [
  { kind: "task", j: 1, ms: 2001, lag: 1, error: "timeout" },
  { kind: "page", j: 0, ms: 100, lag: 2, requests: 2, decodedBytes: 1500 },
];
test("keeps slow failures and accepts out-of-order completions", () => {
  expect(summarize(batch, 2)[0]).toMatchObject({
    failed: 1,
    n: 2,
    max: 2001,
    completedRequests: 2,
    decodedBytes: 1500,
  });
});
test("rejects missing, duplicate or malformed samples", () => {
  expect(() => summarize(batch, 3)).toThrow();
  expect(() => summarize([batch[0], batch[0]], 2)).toThrow();
  expect(() => summarize([{ ...batch[1], ms: NaN }], 1)).toThrow();
});
test("startup is measured by scheduled arrival and never dropped from the total", () => {
  const rows = Array.from({length: 6}, (_, j) => ({...batch[1], j}));
  rows[0].ms = 8000;
  const [all, start, later] = summarize(rows.reverse(), 6, 1);
  expect(all).toMatchObject({n:6, max:8000});
  expect(start).toMatchObject({n:5, max:8000});
  expect(later).toMatchObject({n:1, max:100});
  for (const rate of [0, -1, NaN, 0.3, 2]) expect(() => summarize(rows, 6, rate)).toThrow();
});

test("splits queue and execution and excludes absent phases from percentiles", () => {
  const rows = [
    {searchTiming:"Task",mode:"ordered",queue:1,prefixHit:0,match:0},
    {searchTiming:"Task",mode:"ordered",queue:2,prefixMiss:9,match:23},
    {searchTiming:"Task",mode:"facet",queue:4,match:5},
    {distinctDiscoveryQueries:3},
  ];
  const report = searchTimings("other diagnostics\n" + rows.map(r=>JSON.stringify(r)).join("\n"));
  expect(report).toHaveLength(2);
  expect(report[0]).toMatchObject({n:2,hits:1,misses:1,prefixHit:0,prefixMiss:9});
  expect(report[1]).toMatchObject({n:1,queue:4,service:5,match:5});
});

test("service time combines phases per search before taking the percentile", () => {
  const rows = Array.from({length: 30}, (_, i) => ({
    searchTiming:"Task", mode:"ordered", queue:300,
    match:i%2 ? 1 : 18, hydrate:i%2 ? 19 : 2,
  }));
  expect(searchTimings(rows.map(r=>JSON.stringify(r)).join("\n"))[0])
    .toMatchObject({queue:300,match:18,hydrate:19,service:20});
});

test("counts transmitted bodies separately and leaves old or incomplete byte totals unknown", () => {
  const compressed = { ...batch[1], encodedBytes: 400, compressed: 1 };
  const plain = { ...compressed, j: 1, compressed: 0, encodedBytes: 1500 };
  expect(summarize([plain, compressed], 2)[0]).toMatchObject({
    compressed: 1, encodedBytes: 1900, decodedBytes: 3000, completedRequests: 4,
  });
  expect(summarize([plain, batch[1]], 2)[0]).not.toHaveProperty("encodedBytes");
});

test("preview counts only primary links and distinguishes the first from the settled lead", () => {
  let clock = 112;
  const trace = previewTrace(100, () => clock);
  const group = (kind: "pages" | "spaces" | "issues") => ({
    kind, label: kind, hits: [{title: kind, context: "", to: "/" + kind}],
  });
  const pages = group("pages"), issues = group("issues"), spaces = group("spaces");
  trace.observe({groups:[spaces], failed:[]});
  clock = 124;
  trace.observe({groups:[spaces, issues], failed:[]});
  clock = 140;
  trace.observe({groups:[pages, issues], failed:[]});
  clock = 188;
  const preview = trace.finish({groups:[spaces, pages, issues], failed:[]});
  expect(preview).toEqual({first:24, stable:40, changes:1});
  const item = {kind:"discovery", j:0, lag:2, ms:88};
  expect(previewStats([
    {...item, preview}, {...item, j:1, preview:{changes:0}}, {...item, j:2, error:"timeout"}, {...item, j:3},
  ])).toEqual({searches:4, failed:1, tracked:2, matched:1, changed:1, firstP95:24, stableP95:40, completeP95:88});
});


test("restart trials require all three complete windows in either comparison order", () => {
  expect(windows(batch, 2)[0].report).toEqual(summarize(batch, 2));
  for (const order of [["initial","warm","restart"], ["initial","restart","warm"]]) {
    const rows = order.flatMap(phase => batch.map(row => ({...row, phase})));
    expect(windows(rows, 2).map(w => w.phase)).toEqual(order);
    expect(() => windows(rows.slice(2), 2)).toThrow();
    expect(() => windows(rows.slice(1), 2)).toThrow();
    expect(() => windows([...rows, ...batch], 2)).toThrow();
  }
});

test("thread workload separates later searches from their impact on other actions", () => {
  const rows = Array.from({length: 8}, (_, j) => ({
    j, kind: j === 0 || j === 5 ? "thread" : j === 6 ? "discovery" : "page",
    ms: j === 0 ? 9000 : j, lag: 0, error: j === 5 ? "timeout" : undefined,
  }));
  const report = summarize(rows.reverse(), rows.length, 1);
  expect(report.find(r => r.label === "thread after 5 s")).toMatchObject({n: 1, failed: 1, max: 5});
  expect(report.find(r => r.label === "discovery after 5 s")).toMatchObject({n: 1, max: 6});
  expect(report.find(r => r.label === "other actions after 5 s")).toMatchObject({n: 2, failed: 0, max: 7});
});

test("a wave concentrates the first 200 clicks and keeps the same number of readers per cycle", () => {
  for (const rate of [40,65,100]) {
    const duration = 400000 / rate;
    expect(arrivalMs(200,0,rate,true)).toBe(500);
    expect(arrivalMs(400,0,rate,true)).toBe(duration);
    expect(arrivalMs(400,0,rate,false)).toBe(duration);
    for (const wave of [false,true]) {
      const times = Array.from({length: 800}, (_,j) => arrivalMs(j,(j%3)/3,rate,wave));
      expect(times.every((ms,j) => (!j || ms > times[j-1]) && ms < 2*duration)).toBe(true);
      expect(times.filter(ms => ms < duration).length).toBe(400);
      const early = times.filter(ms => ms < 500).length;
      if (wave) expect(early).toBe(200);
      else expect(Math.abs(early - rate/2)).toBeLessThan(1);
    }
  }
});

test("action concurrency integrates dispatch intervals, including failures, idle time and drain", () => {
  const rows = [
    {kind:"task", j:1, scheduled:10, lag:10, ms:90},
    {kind:"task", j:0, scheduled:0, lag:0, ms:40, error:"timeout"},
    {kind:"page", j:2, scheduled:40, lag:0, ms:10},
  ];
  // Active 0–40, 20–100, 40–50. No phantom overlap for simultaneous start/end.
  expect(occupancy(rows,80)).toEqual({meanInFlight:1.3,p95InFlight:2,peakInFlight:2,drainMs:20});
  expect(occupancy(rows,1000)).toEqual({meanInFlight:.13,p95InFlight:1,peakInFlight:2,drainMs:0});
  expect(occupancy(batch,1000)).toBeUndefined();
  expect(() => occupancy([...rows,...batch],1000)).toThrow();
  expect(() => occupancy([{...rows[0],lag:91}],1000)).toThrow();
});

test("first five seconds follow the wave clock even when actions finish out of order", () => {
  const samples = Array.from({ length: 400 }, (_, j) => ({
    kind: "page", j, scheduled: arrivalMs(j, 0, 40, true), lag: 0, ms: j === 220 ? 6000 : 10,
  }));
  const [run] = windows(samples.reverse(), 400, 40);
  expect(run.report[1]).toMatchObject({label: "first 5 s", n: 295, max: 6000});
  expect(run.report[2]).toMatchObject({label: "after 5 s", n: 105, max: 10});
  expect(run.load?.peakInFlight).toBe(4);
});

test("short saturation probes preserve diagnostic modes and reject invalid arrival plans", () => {
  expect(arrivalPlan(["--varied", "--preview-check"])).toEqual({rate:5, seconds:4, wave:false});
  expect(arrivalPlan(["120","20","--wave"])).toEqual({rate:120, seconds:20, wave:true});
  expect(arrivalPlan(["100","300"]).seconds).toBe(300);
  for (const args of [["120","31"],["200","10"],["0","20"],["40","9","--wave"],["2.5","3"]])
    expect(() => arrivalPlan(args)).toThrow();
});

test("reader overlaps use actual dispatch, preserve long failures and exclude adjacent actions", () => {
  const rows = [0, 10, 20, 30, 40].map((scheduled, j) => ({
    kind: "page", j, readerSlot: j === 1 ? 1 : 0, scheduled,
    ms: j === 0 ? 45 : 7, lag: j === 4 ? 5 : 0, error: j === 0 ? "timeout" : undefined,
  }));
  expect(occupancy(rows.reverse(), 50)).toMatchObject({ distinctReaders: 2, overlappingActions: 2 });
  expect(() => occupancy([...rows, {...rows[0], readerSlot: undefined}], 50)).toThrow();
});

test("timely completion excludes fast errors and includes dispatch lag and later drain", () => {
  const rows = [
    { ...batch[1], j: 0, scheduled: 0, ms: 10, error: "busy" },
    { ...batch[1], j: 1, scheduled: 300, ms: 501, lag: 490 },
    { ...batch[1], j: 2, scheduled: 4999, ms: 7000 },
    { ...batch[1], j: 3, scheduled: 5000, ms: 500 },
    { ...batch[1], j: 4, scheduled: 10000, ms: 2000 },
    { ...batch[1], j: 5, scheduled: 10100, ms: 400 },
  ].reverse();
  expect(summarize(rows, 6)[0]).toMatchObject({failed: 1, ok500ms: 2, ok2s: 4});
  expect(intervals(rows, 10500)).toMatchObject([
    { fromMs: 0, n: 3, failed: 1, ok500ms: 0, stillPending: 1 },
    { fromMs: 5000, n: 1, ok500PerSec: 0.2, stillPending: 1 },
    { fromMs: 10000, n: 2, ok500PerSec: 2, stillPending: 2 },
  ]);
  expect(intervals(batch, 5000)).toEqual([]);
  expect(() => intervals(rows, 10100)).toThrow();
});

test("IO reports preserve phase totals, order families by read time and reject invalid samples", () => {
  const t = {calls:2, executionMs:17, readMs:9, sharedHits:15, sharedReads:8, tempBlocksWritten:0};
  const first = {phase:"initial", databaseIO:{...t, vacuums:[0,1]}};
  const next = {phase:"warm", databaseIO:{...t, families:{
    other:{...t,calls:1,readMs:1}, pageBatch:{...t,calls:1,readMs:8},
  }}};
  const rows = databaseTimings(["stderr",JSON.stringify(first),JSON.stringify(next)].join("\n"));
  expect(rows[0]).toEqual({phase:"initial",family:"total",...t});
  expect(rows.slice(1).map(r=>r.family)).toEqual(["total","pageBatch","other"]);
  expect(() => databaseTimings('{"databaseIO":{"invalid":"reset"}}')).toThrow("reset");
});

test("search queue percentiles exclude setup before and between measured restart phases", () => {
  const log = (...rows: object[]) => rows.map(r => JSON.stringify(r)).join("\n");
  const sample = (queue: number) => ({searchTiming:"Task", queue});
  expect(searchQueues(log(sample(2)))).toEqual([
    {phase:"run", searches:1, queueP50:2, queueP95:2, queueP99:2},
  ]);
  expect(searchQueues(log(
    sample(99), {phase:"initial", startedAt:0}, sample(4), {phase:"initial", wallSeconds:1},
    sample(99), {phase:"restart", startedAt:5}, sample(0), {phase:"restart", wallSeconds:1},
  ))).toEqual([
    {phase:"initial", searches:1, queueP50:4, queueP95:4, queueP99:4},
    {phase:"restart", searches:1, queueP50:0, queueP95:0, queueP99:0},
  ]);
});

import { arrivalSchedule } from "./engine-capacity-arrivals";

test("the original comment streams keep their actors and issue ordinals across restarts", () => {
  const repeat = arrivalSchedule(274461, {
    rate: 20, seconds: 30, wave: false, contributions: true, threads: true, workspace: true,
  });
  const first = Array.from(repeat(true));
  expect(first).toEqual(Array.from(repeat(true)));
  expect(first[221]).toMatchObject({ user: 233, i: 27443971, kind: "comment" });
  expect(first.filter(row => row.kind === "comment")).toHaveLength(15);
  const varied = arrivalSchedule(923747, {
    rate: 40, seconds: 30, wave: false, contributions: true, threads: true, workspace: true,
  });
  Array.from(varied());
  Array.from(varied());
  const restart = Array.from(varied());
  expect(restart[788]).toMatchObject({ user: 324, i: 56958440, kind: "comment" });
  expect(new Set(restart.map(row => row.user)).size).toBe(400);
  expect(restart.filter(row => row.kind === "comment")).toHaveLength(30);
});
