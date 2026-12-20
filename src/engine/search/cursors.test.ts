import { expect, test } from "bun:test";
import { cursorSlots, Cursors, ownerBudget, ownerSlots, type CursorOwner } from "./cursors";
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

const visitor = (n: number): CursorOwner => ({ id: "address:" + n, public: true });
const person = (n: number): CursorOwner => ({ id: "person:" + n, public: false });
function shared(cost = 1) {
  let now = 0;
  const pool = new Cursors<typeof snapshot>(() => cost, () => now);
  return {
    issue: (owner?: CursorOwner) => pool.issue({ ...snapshot }, { offset: 1 }, owner),
    live: (token: string) => {
      try {
        return !!pool.resume(new URLSearchParams({ _cursor: token }), "Task", "alice");
      } catch {
        return false;
      }
    },
  };
}

test("one client's searches displace only its own oldest results", () => {
  const { issue, live } = shared();
  const others = [issue(), issue(person(1)), issue(visitor(1))];
  const mine = Array.from({ length: ownerSlots }, () => issue(visitor(2)));
  // Following a link keeps that result set. The least recently used goes first.
  expect(live(mine[0])).toBeTrue();
  const next = issue(visitor(2));
  expect(live(mine[0])).toBeTrue();
  expect(live(mine[1])).toBeFalse();
  expect(live(mine[2])).toBeTrue();
  for (let i = 0; i < 3 * cursorSlots; i++) issue(visitor(2));
  expect(live(next)).toBeFalse();
  expect(others.every(live)).toBeTrue();
});

test("a client's share also limits the size of its results, but allows one large result", () => {
  const half = shared(ownerBudget / 2);
  const [a, b, c] = [1, 2, 3].map(() => half.issue(person(1)));
  expect([a, b, c].map(half.live)).toEqual([false, true, true]);
  const large = shared(ownerBudget * 2);
  const first = large.issue(person(1));
  const second = large.issue(person(1));
  expect([first, second].map(large.live)).toEqual([false, true]);
  expect(large.live(large.issue(person(2)))).toBeTrue();
});

test("many visitors filling the pool yield to others and never displace signed-in readers", () => {
  const { issue, live } = shared();
  const internal = issue();
  const reader = issue(person(1));
  const small = issue(visitor(0));
  for (let v = 1; v <= 40; v++) for (let i = 0; i < ownerSlots; i++) issue(visitor(v));
  expect([internal, reader, small].map(live)).toEqual([true, true, true]);
  expect(live(issue(person(2)))).toBeTrue();
  expect(live(issue(visitor(99)))).toBeTrue();

});

test("signed-in readers filling the pool cannot lock anyone else out", () => {
  const { issue, live } = shared();
  const internal = issue();
  const light = issue(person(99));
  const kept: string[][] = [];
  for (let p = 0; p < cursorSlots / ownerSlots; p++) kept.push(Array.from({ length: ownerSlots }, () => issue(person(p))));
  // A visitor, another reader and the server itself each still get a result set.
  for (const owner of [visitor(1), person(50), undefined]) expect(live(issue(owner))).toBeTrue();
  // The heaviest holders gave up their oldest. Light readers and the server's own reads kept theirs.
  expect([internal, light].map(live)).toEqual([true, true]);
  expect(kept.every((own) => live(own.at(-1)!))).toBeTrue();
  // More visitors displace each other, not the readers.
  const before = kept.flat().filter(live).length;
  for (let v = 2; v < 300; v++) issue(visitor(v));
  expect(kept.flat().filter(live).length).toBeGreaterThanOrEqual(before - 1);
});
