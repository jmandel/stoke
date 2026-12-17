import { requireGeneration } from "../generations";
import type { SQL, TransactionSQL } from "bun";
import { createHash, randomUUID } from "node:crypto";
import type { Access } from "../store";
import r4 from "../wire/r4.json";

export type Consumer = { id: string; actor: string; kinds: string[] };
export type Notice = { id: string; key: string; version: number; deleted: boolean };
export type Delivery = {
  // Trusted resolution of the current subscription, owner, token, roles and
  // delegation. Null means definitively inactive. Throw on temporary failure.
  resolveAccess: (tx: TransactionSQL, actor: string, key: string) => Promise<Access | null>;
  send: (notice: Notice) => Promise<void>;
};
export type Outcome = "idle" | "delivered" | "suppressed" | "lost";

export async function installEvents(db: SQL) {
  const migration = await Bun.file(import.meta.dir + "/install.sql").text();
  await db.begin(async (tx) => {
    await tx.unsafe(migration).simple();
  });
}

// A consumer ID identifies one immutable subscription revision. Restarting it
// cannot resurrect previously acknowledged or deliberately suppressed notices.
export async function registerConsumer(db: SQL, consumer: Consumer, replayRetained = false) {
  const { id, actor } = consumer;
  const kinds = JSON.stringify([...new Set(consumer.kinds)].sort());
  if (!id || !actor || !consumer.kinds.length || consumer.kinds.some((k) => !r4.resources.includes(k)))
    throw Error("Invalid event consumer");
  await db.begin(async (tx) => {
    await tx`lock table outbox in share row exclusive mode`;
    const created = await tx`insert into event_consumer(id,actor,kinds)
      values (${id},${actor},${kinds}::text::jsonb) on conflict do nothing returning id`;
    if (!created.length) {
      const existing = await tx`select 1 from event_consumer where id=${id} and actor=${actor}
        and kinds=${kinds}::text::jsonb`;
      if (!existing.length) throw Error("Consumer identity or filter changed");
      return;
    }
    if (replayRetained)
      await tx`insert into event_delivery(consumer,key,version)
      select ${id},key,version from outbox join resource using(key)
      where scope not in ('identity-contacts','identity-cases','identity-directory') and ${kinds}::text::jsonb ? split_part(key,'/',1)`;
  });
}
export async function unregisterConsumer(db: SQL, id: string) {
  await db`delete from event_consumer where id=${id}`;
}

type Claim = { consumer: string; actor: string; key: string; version: number; attempts: number; lease: string };
async function claim(db: SQL, id: string, leaseMs: number): Promise<Claim | undefined> {
  const [row] = await db`with candidate as (
      select d.consumer,d.key,d.version,c.actor from event_delivery d join event_consumer c on c.id=d.consumer
      where d.consumer=${id} and d.available_at<=statement_timestamp()
        and not exists (select from event_delivery older where older.consumer=d.consumer
          and older.key=d.key and older.version<d.version)
      order by d.available_at,d.key,d.version limit 1 for update of d skip locked
    )
    update event_delivery d set lease=${randomUUID()}::uuid,
      available_at=clock_timestamp()+${leaseMs}::int*interval '1 millisecond',attempts=d.attempts+1
    from candidate m where (d.consumer,d.key,d.version)=(m.consumer,m.key,m.version)
    returning d.consumer,d.key,d.version,d.attempts,d.lease,m.actor`;
  return row;
}

// Use a fresh transaction after the lease commits. The host resolves access
// in the same snapshot as the revision read. No content crosses this boundary.
async function authorize(db: SQL, c: Claim, delivery: Delivery): Promise<Notice | null> {
  return db.begin(async (tx) => {
    await tx`set transaction isolation level repeatable read read only`;
    await requireGeneration(tx);
    const access = await delivery.resolveAccess(tx, c.actor, c.key);
    if (!access || access.actor !== c.actor) return null;
    await tx`set local role engine_reader`;
    await tx`select set_config('engine.access',${JSON.stringify(access)},true)`;
    const [revision] =
      await tx`select body is null as deleted from revision where key=${c.key} and version=${c.version}`;
    if (!revision) return null;
    const id = createHash("sha256")
      .update(JSON.stringify([c.consumer, c.actor, c.key, c.version]))
      .digest("hex");
    return { id, key: c.key, version: c.version, deleted: revision.deleted };
  });
}

// Internal worker primitive. Do not return outcomes or queue statistics to a
// subscriber. Senders deduplicate by notice.id and bound their own timeout.
export async function deliverOne(db: SQL, id: string, delivery: Delivery, leaseMs = 30000): Promise<Outcome> {
  if (!Number.isInteger(leaseMs) || leaseMs < 1 || leaseMs > 3600000) throw Error("Invalid event lease");
  const c = await claim(db, id, leaseMs);
  if (!c) return "idle";
  try {
    const notice = await authorize(db, c, delivery);
    if (notice) {
      const active =
        await db`select 1 from event_delivery where consumer=${id} and key=${c.key} and version=${c.version}
        and lease=${c.lease}::uuid and available_at>clock_timestamp()`;
      if (!active.length) return "lost";
      await delivery.send(notice);
    }
    const ack = await db`delete from event_delivery where consumer=${id} and key=${c.key} and version=${c.version}
      and lease=${c.lease}::uuid and available_at>clock_timestamp() returning 1`;
    if (!ack.length) return "lost";
    return notice ? "delivered" : "suppressed";
  } catch (error) {
    const seconds = Math.min(300, 2 ** Math.min(c.attempts - 1, 9));
    await db`update event_delivery set lease=null,available_at=clock_timestamp()+${seconds}::int*interval '1 second'
       where consumer=${id} and key=${c.key} and version=${c.version} and lease=${c.lease}::uuid`;
    throw error;
  }
}
