import { expect, test } from "bun:test";
import { Cursors } from "./cursors";
const snapshot = { kind: "Task", auth: "alice" };
test("one snapshot serves long repeatable scans, binding and renewing each page independently", () => {
  let now = 0;
  const pool = new Cursors(
    () => 500000,
    () => now
  );
  const read = (token: string, kind = "Task", auth = "alice") =>
    pool.resume(new URLSearchParams({ _cursor: token }), kind, auth);
  const first = pool.issue(snapshot, { offset: 1 });
  for (let offset = 2; offset <= 3000; offset++) {
    now += 30;
    const after = { at: "2026-01-01", key: "Task/private", version: offset };
    const token = pool.issue(snapshot, { offset, after });
    expect(read(token)).toEqual({ snapshot, offset, after });
  }
  expect(read(first)?.offset).toBe(1);
  expect(() => read(first, "Group")).toThrow("expired");
  expect(() => read(first, "Task", "bob")).toThrow("expired");
  expect(() => read(first + "=")).toThrow("expired");
  expect(() => read((first[0] === "A" ? "B" : "A") + first.slice(1))).toThrow(
    "expired"
  );
  expect(() => pool.issue({ ...snapshot }, { offset: 1 })).toThrow("capacity");
  const last = pool.issue(snapshot, { offset: 3001 });
  now = 120000;
  expect(() => read(first)).toThrow("expired");
  expect(read(last)?.offset).toBe(3001);
  now += 120000;
  expect(() => read(last)).toThrow("expired");
  expect(() => pool.issue({ ...snapshot }, { offset: 1 })).not.toThrow();
});

test("a full snapshot pool rejects new searches without evicting live pages", () => {
  let now = 0;
  const pool = new Cursors<typeof snapshot>(() => 250000, () => now);
  const first = pool.issue(snapshot, { offset: 10 });
  const second = pool.issue({ ...snapshot }, { offset: 10 });
  const read = (token: string) =>
    pool.resume(new URLSearchParams({ _cursor: token }), "Task", "alice");
  const allocate = () => pool.issue({ ...snapshot }, { offset: 10 });
  expect(allocate).toThrow("capacity");
  now = 119999;
  expect(read(first)?.snapshot).toBe(snapshot);
  const renewed = pool.issue(snapshot, { offset: 20 });
  expect(allocate).toThrow("capacity");
  now++;
  expect(() => read(first)).toThrow("expired");
  expect(() => read(second)).toThrow("expired");
  expect(read(renewed)?.offset).toBe(20);
  expect(read(allocate())?.offset).toBe(10);
  expect(allocate).toThrow("capacity");
});

test("tiny searches still respect the live snapshot count limit", () => {
  let now = 0;
  const pool = new Cursors<typeof snapshot>(() => 1, () => now);
  const allocate = () => pool.issue({ ...snapshot }, { offset: 1 });
  for (let i = 0; i < 2048; i++) allocate();
  expect(allocate).toThrow("capacity");
  now = 120000;
  expect(allocate).not.toThrow();
});
