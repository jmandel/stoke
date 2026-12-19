import type { SQL, TransactionSQL } from "bun";
import { AsyncLocalStorage } from "node:async_hooks";
import { SearchError } from "./query";

// Coordinate the read -> derive -> conditional commit interval across proxy
// processes. This transaction contains ONLY scheduling locks. The actual
// FHIR command still runs at serializable isolation with all preconditions.
// The caller uses a separate pool so queued requests cannot occupy the
// connections needed by the writer they are waiting for.
export async function admitWrite<T>(locks: SQL, keys: Set<string>, job: () => Promise<T>): Promise<T> {
  if (!keys.size) return job();
  return scheduled(locks, keys, () => job());
}

async function scheduled<T>(locks: SQL, keys: Set<string>, job: (tx: TransactionSQL) => Promise<T>) {
  let running: Promise<T> | undefined;
  try {
    return await locks.begin(async (tx) => {
      // Order by lock ID itself, since different keys can hash to the same ID.
      // A collision merely serializes unrelated writers. There is no retained
      // state here, and disconnect releases every lock in the transaction.
      await tx`select pg_advisory_xact_lock(188492, k) from (
        select distinct hashtext(key) as k
        from jsonb_array_elements_text(${JSON.stringify([...keys])}::text::jsonb) as item(key)
        order by k
      ) ordered`;
      running = job(tx);
      return await running;
    });
  } catch (error) {
    // Loss of the scheduling connection after dispatch must neither retry
    // the command nor turn a confirmed write into an ambiguous failure.
    if (running) return running;
    throw error;
  }
}

// A ballot can create a new registration with no existing head to lock.
// The scheduling transaction and the FHIR commit use different connections.
// Pass the scheduler's full transaction ID only on the trusted loopback hop.
const ballotOwner = new AsyncLocalStorage<string>();
export function ballotHeaders() {
  const owner = ballotOwner.getStore();
  if (!owner) throw new Error("Ballot admission required");
  return { "x-stoke-ballot-owner": owner };
}

export const BALLOT_GLOBAL_SCOPE = "ballot-commands";

export function ballotLockScope(ballotId?: string, action?: string): string {
  // Org voting-seat designations, cycle operations, enrollment (register/leave), and close
  // check cross-ballot / org-seat invariants and MUST hold the global org/cycle lock.
  if (!ballotId || !action || action === "register" || action === "leave" || action === "close") {
    return BALLOT_GLOBAL_SCOPE;
  }
  return `ballot:${ballotId}`;
}

export function admitBallot<T>(locks: SQL, db: SQL, job: () => Promise<T>, scope = BALLOT_GLOBAL_SCOPE) {
  const lockScope = scope || BALLOT_GLOBAL_SCOPE;
  return scheduled(locks, new Set([lockScope]), async tx => {
    // Wait out any commit already past the owner check when its scheduler
    // disconnected. This autocommit statement releases the lock before reads.
    if (lockScope === BALLOT_GLOBAL_SCOPE) {
      await db`select pg_advisory_xact_lock(188493, 1)`;
    } else {
      await db`select pg_advisory_xact_lock(188493, hashtext(${lockScope}))`;
    }
    const [row] = await tx`select pg_current_xact_id()::text as owner`;
    const token = lockScope === BALLOT_GLOBAL_SCOPE ? row.owner : `${row.owner}|${lockScope}`;
    return ballotOwner.run(token, job);
  });
}

export async function guardBallotCommit(tx: TransactionSQL, owner: string) {
  // Hold through commit. If a scheduler vanished before this check, its
  // obsolete roster must never authorize another write, even on a retry.
  const sep = owner.indexOf("|");
  const xid = sep < 0 ? owner : owner.slice(0, sep);
  const lockScope = sep < 0 ? BALLOT_GLOBAL_SCOPE : owner.slice(sep + 1);
  if (lockScope === BALLOT_GLOBAL_SCOPE) {
    await tx`select pg_advisory_xact_lock(188493, 1)`;
  } else {
    await tx`select pg_advisory_xact_lock(188493, hashtext(${lockScope}))`;
  }
  const [row] = await tx`select pg_xact_status(${xid}::xid8) = 'in progress' as live`;
  if (!row.live) throw new SearchError("Ballot changed. Reload the current position.", 409);
}
