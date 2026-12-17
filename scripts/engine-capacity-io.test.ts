import { test, expect } from "bun:test";
import { ioDifference } from "./engine-capacity-io";

const base = {
  key: "a",
  family: "revisionRead",
  calls: 4,
  elapsed: 32.4,
  hits: 30,
  reads: 3,
  readMs: 1.2,
  spills: 0,
};
const before = { reset: "stamp", evictions: 0, vacuums: 1, counters: [base] };

test("statement counters subtract existing work and count new statements once", () => {
  const after = {
    ...before,
    vacuums: 0,
    counters: [
      { ...base, calls: 5, elapsed: 42.7, hits: 35, reads: 6, readMs: 2.9, spills: 4 },
      { ...base, key: "b" },
    ],
  };
  expect(ioDifference(before, after)).toMatchObject({
    vacuums: [1, 0],
    calls: 5,
    executionMs: 43,
    sharedHits: 35,
    sharedReads: 6,
    readMs: 3,
    tempBlocksWritten: 4,
  });
});

test("a reset, eviction or missing statement makes a comparison inconclusive", () => {
  for (const change of [
    { reset: "other" },
    { evictions: 1 },
    { counters: [] },
    { counters: [{ ...base, reads: 0 }] },
  ])
    expect(ioDifference(before, { ...before, ...change }).invalid).toBeTruthy();
});

test("family labels combine unrounded deltas and omit inactive statements and IDs", () => {
  const start = { ...before, counters: [base, { ...base, key: "inactive" }] };
  const after = {
    ...before,
    counters: [
      { ...base, calls: 5, readMs: 1.6 },
      { ...base, key: "inactive" },
      { ...base, key: "new", readMs: 0.4 },
      { ...base, key: "batch", family: "pageBatch" },
    ],
  };
  const result = ioDifference(start, after);
  if ("invalid" in result) throw Error(result.invalid);
  expect(result.families).toEqual({
    revisionRead: { calls: 5, executionMs: 32, sharedHits: 30, sharedReads: 3, readMs: 1, tempBlocksWritten: 0 },
    pageBatch: { calls: 4, executionMs: 32, sharedHits: 30, sharedReads: 3, readMs: 1, tempBlocksWritten: 0 },
  });
});
