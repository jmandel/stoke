import { describe, expect, test } from "bun:test";
import { classifyRetryableLockError, createTelemetry, isRetryableLockError, withLockTimeoutRetry } from "./online";

describe("Online migration helpers (lock_timeout retry & error classification)", () => {
  test("classifies PostgreSQL lock_timeout (55P03), deadlock (40P01), and serialization (40001) errors", () => {
    expect(classifyRetryableLockError({ errno: "55P03", message: "canceling statement due to lock timeout" })).toBe(
      "lock_timeout",
    );
    expect(classifyRetryableLockError({ code: "40P01", message: "deadlock detected" })).toBe("deadlock");
    expect(classifyRetryableLockError({ cause: { code: "40001" }, message: "tx failed" })).toBe("serialization");
    expect(classifyRetryableLockError(new Error("ERROR: canceling statement due to lock timeout"))).toBe("lock_timeout");
    expect(classifyRetryableLockError(new Error("ERROR: deadlock detected while updating"))).toBe("deadlock");
    expect(classifyRetryableLockError(new Error("ERROR: could not serialize access due to concurrent update"))).toBe(
      "serialization",
    );

    expect(isRetryableLockError({ errno: "55P03" })).toBe(true);
    expect(isRetryableLockError({ errno: "23505", message: "duplicate key value violates unique constraint" })).toBe(
      false,
    );
    expect(isRetryableLockError(new Error("syntax error at or near"))).toBe(false);
    expect(classifyRetryableLockError(null)).toBeNull();
  });

  test("withLockTimeoutRetry retries lock_timeout errors with bounded backoff and records telemetry", async () => {
    let calls = 0;
    const setTimeouts: string[] = [];
    const fakeTx = {
      unsafe: async (sql: string) => {
        setTimeouts.push(sql);
        return [];
      },
    };
    const fakeDb = {
      begin: async (fn: (tx: any) => Promise<any>) => {
        calls++;
        const res = await fn(fakeTx);
        return res;
      },
    } as any;

    const telemetry = createTelemetry();
    const retries: number[] = [];

    const value = await withLockTimeoutRetry(
      fakeDb,
      async () => {
        if (calls < 3) {
          const err: any = new Error("canceling statement due to lock timeout");
          err.errno = "55P03";
          throw err;
        }
        return "acquired";
      },
      {
        lockTimeoutMs: 750,
        maxAttempts: 5,
        baseDelayMs: 5,
        maxDelayMs: 25,
        telemetry,
        onRetry: ({ attempt }) => retries.push(attempt),
      },
    );

    expect(value).toBe("acquired");
    expect(calls).toBe(3);
    expect(retries).toEqual([1, 2]);
    expect(telemetry.lockRetries).toBe(2);
    expect(telemetry.lockTimeouts).toBe(2);
    expect(telemetry.deadlocks).toBe(0);
    expect(setTimeouts).toEqual([
      "set local lock_timeout = '750ms'",
      "set local lock_timeout = '750ms'",
      "set local lock_timeout = '750ms'",
    ]);
  });

  test("withLockTimeoutRetry fails immediately on non-retryable errors and stops at maxAttempts", async () => {
    let calls = 0;
    const fakeDb = {
      begin: async (fn: (tx: any) => Promise<any>) => {
        calls++;
        return fn({ unsafe: async () => [] });
      },
    } as any;

    await expect(
      withLockTimeoutRetry(
        fakeDb,
        async () => {
          throw new Error("permission denied");
        },
        { maxAttempts: 4, baseDelayMs: 1, maxDelayMs: 5 },
      ),
    ).rejects.toThrow("permission denied");
    expect(calls).toBe(1);

    calls = 0;
    await expect(
      withLockTimeoutRetry(
        fakeDb,
        async () => {
          const err: any = new Error("canceling statement due to lock timeout");
          err.errno = "55P03";
          throw err;
        },
        { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },
      ),
    ).rejects.toThrow("lock timeout");
    expect(calls).toBe(3);
  });
});
