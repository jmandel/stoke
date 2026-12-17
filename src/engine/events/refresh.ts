// Coarse invalidation for a connected interactive reader. Durable agent
// deliveries use the outbox. Never put private keys or grant lists on SSE.
import type { SQL } from "bun";
import { createHash, createHmac } from "node:crypto";
import type { Access } from "../store";
export const refreshChannel = "stoke_refresh";
export function scopeTag(scope: string) {
  return createHash("sha256").update(scope).digest("hex");
}

type Send = (event: "access" | "gap", data: object) => void;
type Check = () => Promise<Access>;

// One listener per database, one check per active person even with many tabs.
// Merge bursts, but re-read membership if a change arrives during a check.
export async function refreshHub(db: SQL, secret: string) {
  const people = new Map<
    string,
    { listeners: Set<Send>; check: Check; last?: string }
  >();
  let pending = new Set<string>(),
    busy = false;
  async function flush() {
    if (busy) return;
    busy = true;
    try {
      while (pending.size) {
        const batch = pending;
        pending = new Set();
        const entries = Array.from(people).filter(
          ([_, group]) =>
            batch.size !== 1 || !batch.has("attach") || !group.last
        );
        for (let i = 0; i < entries.length; i += 8)
          await Promise.all(
            entries.slice(i, i + 8).map(async ([person, group]) => {
              let scopes: string[];
              let membership = "unavailable";
              try {
                const access = await group.check();
                if (access.only || access.actor !== person)
                  throw Error("Expected a browser principal");
                scopes = access.scopes.filter((s) => s !== "public").sort();
                // A new private answer can add a delivery scope for its author
                // and managers while they are typing. Refresh data for those
                // events. Only a change in the underlying authority should
                // replace the session, including loss of management rights.
                const responses = new Set(access.responseScopes);
                membership = JSON.stringify([
                  scopes.filter(scope => !responses.has(scope)),
                  [...(access.managed??[])].sort(),
                  !!access.workspaceAdmin,
                ]);
              } catch {
                // Drop stale access on failure. Never guess which change is visible.
                scopes = [];
              }
              if (people.get(person) !== group) return;
              const stamp = createHmac("sha256", secret)
                .update(JSON.stringify([person, membership]))
                .digest("hex");
              const changed = group.last !== stamp;
              group.last = stamp;
              const dirty =
                scopes.some((scope) => batch.has(scopeTag(scope))) ||
                (batch.has("reconnect") && scopes.length > 0);
              for (const send of group.listeners) {
                if (changed) send("access", { stamp });
                if (dirty) send("gap", {});
              }
            })
          );
      }
    } finally {
      busy = false;
    }
  }
  function schedule(tag: string) {
    pending.add(tag);
    void flush();
  }
  await db.listen(refreshChannel, schedule, () => schedule("reconnect"));
  // Membership periods can expire without a write.
  setInterval(() => {
    if (people.size) schedule("clock");
  }, 30000).unref();
  return (person: string, check: Check, send: Send) => {
    let group = people.get(person);
    if (!group) {
      group = { listeners: new Set(), check };
      people.set(person, group);
    }
    group.listeners.add(send);
    if (group.last) send("access", { stamp: group.last });
    else schedule("attach");
    return () => {
      group.listeners.delete(send);
      if (!group.listeners.size) people.delete(person);
    };
  };
}
