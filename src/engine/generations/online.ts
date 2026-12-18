import type { ReservedSQL, SQL, TransactionSQL } from "bun";

export const DEFAULT_LOCK_TIMEOUT_MS = 2_000;
export const DEFAULT_MAX_ATTEMPTS = 12;
export const DEFAULT_BASE_DELAY_MS = 50;
export const DEFAULT_MAX_DELAY_MS = 2_000;
export const DEFAULT_BATCH_SIZE = 5_000;
export const DEFAULT_YIELD_MS = 10;

const IDENT_RE = /^[a-z_][a-z0-9_]*$/;

function assertIdent(name: string, label: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`Invalid SQL identifier for ${label}: ${name}`);
  return name;
}

export interface LockRetryTelemetry {
  lockRetries: number;
  lockTimeouts: number;
  deadlocks: number;
  invalidIndexesCleaned: number;
}

export interface LockRetryOptions {
  /** PostgreSQL `lock_timeout` in milliseconds (default: 2000). */
  lockTimeoutMs?: number;
  /** Maximum attempts before giving up (default: 12). */
  maxAttempts?: number;
  /** Initial retry backoff in ms (default: 50). */
  baseDelayMs?: number;
  /** Maximum retry backoff in ms (default: 2000). */
  maxDelayMs?: number;
  /** Optional shared mutable telemetry counters updated across calls. */
  telemetry?: LockRetryTelemetry;
  /** Optional callback invoked before sleeping for a retry. */
  onRetry?: (info: { attempt: number; delayMs: number; reason: "lock_timeout" | "deadlock" | "serialization"; error: unknown }) => void;
}

export function createTelemetry(): LockRetryTelemetry {
  return { lockRetries: 0, lockTimeouts: 0, deadlocks: 0, invalidIndexesCleaned: 0 };
}

function errorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const e = err as Record<string, any>;
  return (
    (typeof e.errno === "string" ? e.errno : undefined) ??
    (typeof e.code === "string" ? e.code : undefined) ??
    (typeof e.cause?.errno === "string" ? e.cause.errno : undefined) ??
    (typeof e.cause?.code === "string" ? e.cause.code : undefined)
  );
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err ?? "");
}

export function classifyRetryableLockError(err: unknown): "lock_timeout" | "deadlock" | "serialization" | null {
  const code = errorCode(err);
  if (code === "55P03") return "lock_timeout";
  if (code === "40P01") return "deadlock";
  if (code === "40001") return "serialization";
  const msg = errorMessage(err).toLowerCase();
  if (msg.includes("lock timeout") || msg.includes("could not obtain lock")) return "lock_timeout";
  if (msg.includes("deadlock detected")) return "deadlock";
  if (msg.includes("could not serialize access")) return "serialization";
  return null;
}

export function isRetryableLockError(err: unknown): boolean {
  return classifyRetryableLockError(err) !== null;
}

function normalizeRetryOpts(opts: LockRetryOptions = {}) {
  const lockTimeoutMs = Math.max(10, Math.floor(opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS));
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
  const baseDelayMs = Math.max(1, Math.floor(opts.baseDelayMs ?? DEFAULT_BASE_DELAY_MS));
  const maxDelayMs = Math.max(baseDelayMs, Math.floor(opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS));
  return { lockTimeoutMs, maxAttempts, baseDelayMs, maxDelayMs, telemetry: opts.telemetry, onRetry: opts.onRetry };
}

function computeBackoffMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  // Full-range bounded jitter (75%..125% capped at maxDelayMs) avoids lockstep retries.
  return Math.min(maxDelayMs, Math.max(1, Math.round(exp * (0.75 + Math.random() * 0.5))));
}

/**
 * Execute a short transaction with an explicit PostgreSQL `SET LOCAL lock_timeout`
 * and bounded exponential retry on lock timeouts (`55P03`), deadlocks (`40P01`),
 * and serialization failures (`40001`). Prevents online DDL from queuing an
 * `ACCESS EXCLUSIVE` lock behind long-running queries and stalling live traffic.
 */
export async function withLockTimeoutRetry<T>(
  db: SQL,
  fn: (tx: TransactionSQL) => Promise<T>,
  opts: LockRetryOptions = {},
): Promise<T> {
  const cfg = normalizeRetryOpts(opts);
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.begin(async (tx) => {
        await tx.unsafe(`set local lock_timeout = '${cfg.lockTimeoutMs}ms'`);
        return fn(tx);
      });
    } catch (err) {
      const reason = classifyRetryableLockError(err);
      if (!reason || attempt >= cfg.maxAttempts) throw err;
      if (cfg.telemetry) {
        cfg.telemetry.lockRetries++;
        if (reason === "lock_timeout") cfg.telemetry.lockTimeouts++;
        else if (reason === "deadlock") cfg.telemetry.deadlocks++;
      }
      const delayMs = computeBackoffMs(attempt, cfg.baseDelayMs, cfg.maxDelayMs);
      cfg.onRetry?.({ attempt, delayMs, reason, error: err });
      await Bun.sleep(delayMs);
    }
  }
}

/**
 * Execute non-transactional SQL (such as `CREATE INDEX CONCURRENTLY` or
 * `DROP INDEX CONCURRENTLY`) on a dedicated reserved session with an explicit
 * `SET lock_timeout`, guaranteed `RESET lock_timeout` on release, and bounded retries.
 */
export async function withSessionLockTimeoutRetry<T>(
  db: SQL,
  fn: (conn: ReservedSQL) => Promise<T>,
  opts: LockRetryOptions = {},
): Promise<T> {
  const cfg = normalizeRetryOpts(opts);
  for (let attempt = 1; ; attempt++) {
    const conn = await db.reserve();
    try {
      await conn.unsafe(`set lock_timeout = '${cfg.lockTimeoutMs}ms'`);
      return await fn(conn);
    } catch (err) {
      const reason = classifyRetryableLockError(err);
      if (!reason || attempt >= cfg.maxAttempts) throw err;
      if (cfg.telemetry) {
        cfg.telemetry.lockRetries++;
        if (reason === "lock_timeout") cfg.telemetry.lockTimeouts++;
        else if (reason === "deadlock") cfg.telemetry.deadlocks++;
      }
      const delayMs = computeBackoffMs(attempt, cfg.baseDelayMs, cfg.maxDelayMs);
      cfg.onRetry?.({ attempt, delayMs, reason, error: err });
      await Bun.sleep(delayMs);
    } finally {
      await conn.unsafe("reset lock_timeout").catch(() => {});
      await conn.release().catch(() => {});
    }
  }
}

export interface IndexStatus {
  exists: boolean;
  valid: boolean;
  ready: boolean;
  live: boolean;
  definition: string | null;
}

export async function inspectIndex(db: SQL | TransactionSQL, indexName: string): Promise<IndexStatus> {
  const name = assertIdent(indexName, "index");
  const [row] = await db`
    select
      i.indisvalid as valid,
      i.indisready as ready,
      i.indislive as live,
      pg_get_indexdef(c.oid) as definition
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    join pg_catalog.pg_index i on i.indexrelid = c.oid
    where n.nspname = 'public' and c.relkind = 'i' and c.relname = ${name}
  `;
  if (!row) return { exists: false, valid: false, ready: false, live: false, definition: null };
  return {
    exists: true,
    valid: Boolean(row.valid),
    ready: Boolean(row.ready),
    live: Boolean(row.live),
    definition: row.definition ? String(row.definition) : null,
  };
}

/**
 * Drop an index outside any transaction block using `DROP INDEX CONCURRENTLY IF EXISTS`,
 * protected by `lock_timeout` + bounded retries.
 */
export async function dropIndexConcurrently(
  db: SQL,
  indexName: string,
  opts: LockRetryOptions = {},
): Promise<boolean> {
  const name = assertIdent(indexName, "index");
  const status = await inspectIndex(db, name);
  if (!status.exists) return false;
  await withSessionLockTimeoutRetry(
    db,
    async (conn) => {
      await conn.unsafe(`drop index concurrently if exists public.${name}`);
    },
    opts,
  );
  return true;
}

export interface ConcurrentIndexSpec {
  /** Unqualified index name in `public` schema. */
  name: string;
  /** Full DDL statement starting with `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS <name> ON ...`. */
  createSql: string;
  /**
   * Optional predicate verifying an existing valid index has the desired definition.
   * When false, performs a zero-downtime build-swap-drop replacement so queries never
   * lose index coverage even momentarily.
   */
  matches?: (definition: string) => boolean;
}

export interface ConcurrentIndexResult {
  created: boolean;
  replaced: boolean;
  droppedInvalid: boolean;
}

function rewriteCreateIndexName(createSql: string, oldName: string, newName: string): string {
  const re = new RegExp(`(create\\s+(?:unique\\s+)?index\\s+concurrently\\s+(?:if\\s+not\\s+exists\\s+)?)(?:public\\.)?${oldName}\\b`, "i");
  if (!re.test(createSql)) {
    throw new Error(`Expected CREATE [UNIQUE] INDEX CONCURRENTLY ... ${oldName} in DDL: ${createSql}`);
  }
  return createSql.replace(re, `$1${newName}`);
}

/**
 * Build (or zero-downtime replace) a PostgreSQL index using `CREATE INDEX CONCURRENTLY IF NOT EXISTS`
 * outside any transaction block. Automatically cleans up INVALID indexes left behind by interrupted
 * or failed concurrent builds before retrying.
 */
export async function createIndexConcurrently(
  db: SQL,
  spec: ConcurrentIndexSpec,
  opts: LockRetryOptions = {},
): Promise<ConcurrentIndexResult> {
  const name = assertIdent(spec.name, "index");
  if (!/create\s+(?:unique\s+)?index\s+concurrently\b/i.test(spec.createSql)) {
    throw new Error(`createIndexConcurrently requires CONCURRENTLY in DDL for ${name}`);
  }

  let droppedInvalid = false;
  const current = await inspectIndex(db, name);

  // Clean up any INVALID/not-ready index from an earlier failed CONCURRENTLY attempt.
  if (current.exists && (!current.valid || !current.ready)) {
    await dropIndexConcurrently(db, name, opts);
    droppedInvalid = true;
    if (opts.telemetry) opts.telemetry.invalidIndexesCleaned++;
  } else if (current.exists && current.valid && current.ready) {
    if (!spec.matches || (current.definition && spec.matches(current.definition))) {
      return { created: false, replaced: false, droppedInvalid: false };
    }
    // Zero-downtime replacement: build `<name>_new` concurrently -> atomic rename swap under lock_timeout -> drop `<name>_old` concurrently.
    const newName = assertIdent(`${name}_new`, "replacement index");
    const oldName = assertIdent(`${name}_old`, "replaced index");

    // Recover cleanly if a previous swap was interrupted.
    const staleOld = await inspectIndex(db, oldName);
    if (staleOld.exists) await dropIndexConcurrently(db, oldName, opts);
    const staleNew = await inspectIndex(db, newName);
    if (staleNew.exists && (!staleNew.valid || !staleNew.ready || (spec.matches && staleNew.definition && !spec.matches(staleNew.definition)))) {
      await dropIndexConcurrently(db, newName, opts);
      if (!staleNew.valid || !staleNew.ready) {
        droppedInvalid = true;
        if (opts.telemetry) opts.telemetry.invalidIndexesCleaned++;
      }
    }

    const newCreateSql = rewriteCreateIndexName(spec.createSql, name, newName);
    const built = await createIndexConcurrently(
      db,
      { name: newName, createSql: newCreateSql, matches: spec.matches },
      opts,
    );
    droppedInvalid = droppedInvalid || built.droppedInvalid;

    await withLockTimeoutRetry(
      db,
      async (tx) => {
        await tx.unsafe(`alter index public.${name} rename to ${oldName}`);
        await tx.unsafe(`alter index public.${newName} rename to ${name}`);
      },
      opts,
    );

    await dropIndexConcurrently(db, oldName, opts);
    return { created: true, replaced: true, droppedInvalid };
  }

  const cfg = normalizeRetryOpts(opts);
  for (let attempt = 1; ; attempt++) {
    // Check before every attempt for an invalid leftover index.
    const pre = await inspectIndex(db, name);
    if (pre.exists && (!pre.valid || !pre.ready)) {
      await dropIndexConcurrently(db, name, opts);
      droppedInvalid = true;
      if (cfg.telemetry) cfg.telemetry.invalidIndexesCleaned++;
    } else if (pre.exists && pre.valid && pre.ready) {
      return { created: false, replaced: false, droppedInvalid };
    }

    const conn = await db.reserve();
    let failed = false;
    try {
      await conn.unsafe(`set lock_timeout = '${cfg.lockTimeoutMs}ms'`);
      await conn.unsafe(spec.createSql);
    } catch (err) {
      failed = true;
      const reason = classifyRetryableLockError(err);
      // Release connection first, then clean up any INVALID index created before retrying or throwing.
      await conn.unsafe("reset lock_timeout").catch(() => {});
      await conn.release().catch(() => {});
      const afterErr = await inspectIndex(db, name);
      if (afterErr.exists && (!afterErr.valid || !afterErr.ready)) {
        await dropIndexConcurrently(db, name, opts).catch(() => {});
        droppedInvalid = true;
        if (cfg.telemetry) cfg.telemetry.invalidIndexesCleaned++;
      }
      if (!reason || attempt >= cfg.maxAttempts) throw err;
      if (cfg.telemetry) {
        cfg.telemetry.lockRetries++;
        if (reason === "lock_timeout") cfg.telemetry.lockTimeouts++;
        else if (reason === "deadlock") cfg.telemetry.deadlocks++;
      }
      const delayMs = computeBackoffMs(attempt, cfg.baseDelayMs, cfg.maxDelayMs);
      cfg.onRetry?.({ attempt, delayMs, reason, error: err });
      await Bun.sleep(delayMs);
      continue;
    } finally {
      if (!failed) {
        await conn.unsafe("reset lock_timeout").catch(() => {});
        await conn.release().catch(() => {});
      }
    }

    const verified = await inspectIndex(db, name);
    if (verified.exists && verified.valid && verified.ready) {
      return { created: true, replaced: false, droppedInvalid };
    }
    if (verified.exists) {
      await dropIndexConcurrently(db, name, opts);
      droppedInvalid = true;
      if (cfg.telemetry) cfg.telemetry.invalidIndexesCleaned++;
    }
    if (attempt >= cfg.maxAttempts) {
      throw new Error(`Index public.${name} remained invalid after ${attempt} concurrent build attempts`);
    }
    const delayMs = computeBackoffMs(attempt, cfg.baseDelayMs, cfg.maxDelayMs);
    await Bun.sleep(delayMs);
  }
}

export interface BatchedBackfillOptions<TCursor> extends LockRetryOptions {
  /** Rows to process per short transaction (default: 5000). */
  batchSize?: number;
  /** Short pause in milliseconds between transactions to yield locks/IO (default: 10). */
  yieldMs?: number;
  /** Initial cursor value. */
  initialCursor: TCursor;
  /**
   * Execute one bounded backfill batch inside a short `withLockTimeoutRetry` transaction.
   * Return `{ updated, nextCursor, done }`.
   */
  runBatch: (
    tx: TransactionSQL,
    cursor: TCursor,
    batchSize: number,
  ) => Promise<{ updated: number; nextCursor: TCursor; done: boolean }>;
  onBatch?: (progress: { batch: number; batchUpdated: number; totalUpdated: number }) => void | Promise<void>;
}

export interface BatchedBackfillResult {
  totalUpdated: number;
  batches: number;
  elapsedMs: number;
}

/**
 * Run a large backfill across small bounded transactions with keyset pagination,
 * `lock_timeout` retry protection, and brief inter-batch yields so live reads
 * and writes remain unblocked throughout.
 */
export async function batchedBackfill<TCursor>(
  db: SQL,
  opts: BatchedBackfillOptions<TCursor>,
): Promise<BatchedBackfillResult> {
  const batchSize = Math.max(1, Math.floor(opts.batchSize ?? DEFAULT_BATCH_SIZE));
  const yieldMs = Math.max(0, Math.floor(opts.yieldMs ?? DEFAULT_YIELD_MS));
  const start = performance.now();

  let cursor = opts.initialCursor;
  let totalUpdated = 0;
  let batches = 0;

  for (;;) {
    const step = await withLockTimeoutRetry(
      db,
      async (tx) => {
        await tx`set local row_security=off`;
        return opts.runBatch(tx, cursor, batchSize);
      },
      opts,
    );
    batches++;
    totalUpdated += step.updated;
    cursor = step.nextCursor;
    await opts.onBatch?.({ batch: batches, batchUpdated: step.updated, totalUpdated });
    if (step.done) break;
    if (yieldMs > 0) await Bun.sleep(yieldMs);
  }

  return {
    totalUpdated,
    batches,
    elapsedMs: Math.round(performance.now() - start),
  };
}
