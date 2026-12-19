import { describe, expect, test } from "bun:test";
import { BALLOT_GLOBAL_SCOPE, ballotLockScope } from "./writeAdmission";
import { serialize } from "../ballot/operation";

describe("per-ballot advisory lock partitioning", () => {
  test("partitions per-ballot actions by ballot:<id> while keeping global lock for org seats, register, leave, and close", () => {
    expect(ballotLockScope("ballot-1", "vote")).toBe("ballot:ballot-1");
    expect(ballotLockScope("ballot-2", "open")).toBe("ballot:ballot-2");
    expect(ballotLockScope("ballot-2", "final")).toBe("ballot:ballot-2");
    expect(ballotLockScope("ballot-1", "withdraw")).toBe("ballot:ballot-1");

    // Org/cycle-scoped & cross-ballot invariants strictly hold the global lock.
    expect(ballotLockScope(undefined, undefined)).toBe(BALLOT_GLOBAL_SCOPE);
    expect(ballotLockScope("ballot-1", "register")).toBe(BALLOT_GLOBAL_SCOPE);
    expect(ballotLockScope("ballot-1", "leave")).toBe(BALLOT_GLOBAL_SCOPE);
    expect(ballotLockScope("ballot-1", "close")).toBe(BALLOT_GLOBAL_SCOPE);
  });

  test("serialize() runs independent ballot scopes concurrently while serializing same-scope commands", async () => {
    const seenScopes: string[] = [];
    let overlap = false;
    let active = 0;

    const run = (scope: string) =>
      serialize(
        async () => {
          active++;
          if (active > 1) overlap = true;
          await Bun.sleep(25);
          active--;
        },
        async (job, s) => {
          seenScopes.push(s ?? "none");
          return job();
        },
        scope,
      );

    // Different ballot scopes execute concurrently.
    await Promise.all([run("ballot:b1"), run("ballot:b2")]);
    expect(overlap).toBe(true);
    expect(seenScopes.sort()).toEqual(["ballot:b1", "ballot:b2"]);

    // Same scope (e.g., global ballot-commands) strictly serializes.
    overlap = false;
    await Promise.all([run(BALLOT_GLOBAL_SCOPE), run(BALLOT_GLOBAL_SCOPE)]);
    expect(overlap).toBe(false);
  });
});
