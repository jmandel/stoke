import { plainCsv } from "../csv";
import { createSearchRateLimiter } from "../server/rateLimit";

// Every query, including named reports, runs in a disposable Linux namespace.
// No shell, production credentials, network, source database or writable mounts.
export class AnalyticsError extends Error {
  constructor(message: string, readonly status = 400, readonly retryAfter?: number) {
    super(message);
  }
}

export interface QueryOptions {
  /** Whether the caller is an authenticated user (gets dedicated pool share, still rate- and concurrency-limited per principal). */
  authenticated?: boolean;
  /** Client IP for per-IP anonymous rate/concurrency limiting. */
  clientIp?: string;
  /** Optional authenticated principal identifier for per-user rate & concurrency fairness. */
  principal?: string;
}

export interface WorkerGuardOptions {
  maxTotal?: number;
  maxAnon?: number;
  maxPerPrincipal?: number;
  ratePerSec?: number;
  burst?: number;
  now?: () => number;
}

/**
 * Concurrency & rate guard for DuckDB analytics workers.
 * Caps anonymous concurrency (`maxAnon`, default 1) below `maxTotal` (default 3),
 * enforces a per-principal/per-IP concurrency cap (`maxPerPrincipal`, default 1),
 * and applies token-bucket rate limiting across all callers so no single anonymous IP
 * or signed-in account can monopolize the worker pool.
 */
export function createWorkerGuard(opts: WorkerGuardOptions = {}) {
  const maxTotal = opts.maxTotal ?? 3;
  const maxAnon = opts.maxAnon ?? 1;
  const maxPerPrincipal = opts.maxPerPrincipal ?? 1;
  const limiter = createSearchRateLimiter({
    ratePerSec: opts.ratePerSec ?? Number(process.env.STOKE_ANALYTICS_ANON_RATE_PER_SEC ?? 0.5),
    burst: opts.burst ?? Number(process.env.STOKE_ANALYTICS_ANON_BURST ?? 10),
    bypassLoopback: false,
    now: opts.now,
  });
  let active = 0;
  let activeAnon = 0;
  const activeByKey = new Map<string, number>();

  function acquire(qOpts: QueryOptions = {}): () => void {
    const isAnon = !qOpts.authenticated;
    const concurrencyKey = qOpts.principal
      ? `user:${qOpts.principal}`
      : isAnon && qOpts.clientIp !== undefined
        ? `ip:${qOpts.clientIp}`
        : undefined;
    const rateKey = qOpts.principal
      ? `user:${qOpts.principal}`
      : isAnon && qOpts.clientIp !== undefined
        ? qOpts.clientIp
        : undefined;
    if (isAnon && activeAnon >= maxAnon) {
      throw new AnalyticsError("Anonymous analytics worker is busy. Sign in or try again shortly.", 429, 2);
    }
    if (concurrencyKey !== undefined) {
      const current = activeByKey.get(concurrencyKey) ?? 0;
      if (current >= maxPerPrincipal) {
        throw new AnalyticsError("An analytics query is already running for your session. Try again shortly.", 429, 2);
      }
    }
    if (active >= maxTotal) {
      throw new AnalyticsError("The analytics workers are busy. Try again shortly.", 429, 2);
    }
    // Check rate limit AFTER busy/concurrency checks so retries while workers are busy don't burn tokens.
    if (rateKey !== undefined) {
      const verdict = limiter.check(rateKey);
      if (!verdict.allowed) {
        throw new AnalyticsError(
          isAnon
            ? "Analytics query rate limit exceeded. Sign in or try again shortly."
            : "Analytics query rate limit exceeded. Try again shortly.",
          429,
          verdict.retryAfterSec ?? 2,
        );
      }
    }
    active++;
    if (isAnon) activeAnon++;
    if (concurrencyKey !== undefined) activeByKey.set(concurrencyKey, (activeByKey.get(concurrencyKey) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      if (isAnon) activeAnon--;
      if (concurrencyKey !== undefined) {
        const next = (activeByKey.get(concurrencyKey) ?? 1) - 1;
        if (next <= 0) activeByKey.delete(concurrencyKey);
        else activeByKey.set(concurrencyKey, next);
      }
    };
  }

  return {
    acquire,
    stats: () => ({ active, activeAnon }),
    resetRateLimits: () => limiter.clear(),
  };
}

const defaultGuard = createWorkerGuard();
export function selectOnly(input: unknown, limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
    throw new AnalyticsError("Choose between 1 and 1,000 rows.");
  if (typeof input !== "string" || input.length > 12000)
    throw new AnalyticsError("Provide a SELECT query up to 12,000 characters.");
  const sql = input.trim().replace(/;$/, "");
  if (!/^(select|with)\b/i.test(sql) || /[;\0]/.test(sql))
    throw new AnalyticsError("Run one SELECT or WITH query at a time.");
  return "SELECT * FROM (\n" + sql + "\n) AS result LIMIT " + limit;
}
export async function query(
  file: string,
  input: unknown,
  limit = 100,
  format = "json",
  opts: QueryOptions = {},
) {
  const sql = selectOnly(input, limit);
  const binary = Bun.which("duckdb");
  if (!binary) throw new AnalyticsError("DuckDB is unavailable.", 503);
  const release = defaultGuard.acquire(opts);
  try {
    const p = Bun.spawn(
      [
        "prlimit",
        "--as=800000000",
        "--cpu=5",
        "--nofile=64",
        "--core=0",
        "--",
        "bwrap",
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--clearenv",
        "--ro-bind",
        "/usr/lib",
        "/usr/lib",
        "--ro-bind",
        "/usr/lib64",
        "/usr/lib64",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib64",
        "/lib64",
        "--ro-bind",
        binary,
        "/duckdb",
        "--ro-bind",
        file,
        "/tables.db",
        "--dev",
        "/dev",
        "--",
        "/duckdb",
        "-readonly",
        "-no-init",
        "-batch",
        "-bail",
        format === "csv" ? "-csv" : "-json",
        "/tables.db",
        "-cmd",
        "SET threads=1; SET memory_limit='96MB';",
        "-cmd",
        ".safe_mode",
        "-c",
        sql,
      ],
      { env: { PATH: "/usr/bin:/bin" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" }
    );
    const timer = setTimeout(() => p.kill(9), 6500);
    async function read(pipe: ReadableStream<Uint8Array>) {
      let size = 0;
      const chunks = [];
      for await (const c of pipe) {
        if ((size += c.length) > 4_000_000) {
          p.kill(9);
          throw new AnalyticsError("Result too large. Select fewer columns or rows.");
        }
        chunks.push(c);
      }
      return Buffer.concat(chunks).toString();
    }
    let exited = false;
    const exitPromise = p.exited.then((code) => {
      exited = true;
      return code;
    });
    try {
      const [out, err, code] = await Promise.all([read(p.stdout), read(p.stderr), exitPromise]);
      if (code !== 0 || err.trim()) {
        const message = /^(?:Parser|Binder|Catalog|Conversion|Invalid Input|Out of Memory|Permission) Error:/.test(err)
          ? err.split("\n")[0].slice(0, 400)
          : "Query failed or exceeded the worker limits.";
        throw new AnalyticsError(message);
      }
      if (format === "csv") return plainCsv(out);
      const rows = JSON.parse(out.trim() || "[]");
      return format === "ndjson" ? rows.map((r: any) => JSON.stringify(r) + "\n").join("") : JSON.stringify(rows);
    } finally {
      clearTimeout(timer);
      if (!exited) {
        try {
          p.kill(9);
        } catch {}
        await exitPromise.catch(() => {});
      }
    }
  } finally {
    release();
  }
}
