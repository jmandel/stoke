import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { SearchError } from "../query";

export const cursorBudget = 500000;
export const cursorSlots = 2048;
// What one client may hold. A client over its share loses its own oldest result
// sets, so it cannot use up the pool. One larger result set is allowed by itself.
export const ownerSlots = 256;
export const ownerBudget = 125000;

/** Who holds a result set. `public` marks a visitor known only by network address. */
export type CursorOwner = { id: string; public: boolean };
type Entry<S> = { snapshot: S; expires: number; cost: number; owner?: CursorOwner };

export type Position = {
  offset: number;
  lastKey?: string;
  after?: { at: string; key: string; version: number };
};
type Ticket = Position & { id: string; expires: number };
const expired = () =>
  new SearchError("Search expired. Repeat your search.", 410);

// One allocation per result set. Carry the position in each link so a long
// scan or a retry does not consume more slots. History positions contain
// resource IDs, so keep them opaque even in access logs.
export class Cursors<S extends { kind: string; auth: string }> {
  private key = randomBytes(32);
  private ids = new WeakMap<S, string>();
  // Least recently used first. Issuing or following a link moves its entry to the end.
  private live = new Map<string, Entry<S>>();
  constructor(
    private cost: (snapshot: S) => number,
    private now = () => Date.now()
  ) {}
  private touch(id: string, entry: Entry<S>) {
    this.live.delete(id);
    this.live.set(id, entry);
  }
  // Make room for `cost`, or explain why there is none. Nothing is evicted on failure.
  private reserve(cost: number, owner: CursorOwner | undefined) {
    const now = this.now();
    const held = new Map<string, { slots: number; cost: number }>();
    let total = 0;
    for (const [id, entry] of this.live) {
      if (entry.expires <= now) {
        this.live.delete(id);
        continue;
      }
      total += entry.cost;
      if (!entry.owner) continue;
      const share = held.get(entry.owner.id) ?? { slots: 0, cost: 0 };
      share.slots++;
      share.cost += entry.cost;
      held.set(entry.owner.id, share);
    }
    const evicted = new Set<string>();
    const evict = (id: string, entry: Entry<S>) => {
      evicted.add(id);
      total -= entry.cost;
      const share = held.get(entry.owner!.id)!;
      share.slots--;
      share.cost -= entry.cost;
    };
    if (owner) {
      const own = held.get(owner.id);
      if (own)
        for (const [id, entry] of this.live) {
          if (own.slots < ownerSlots && own.cost + cost <= ownerBudget) break;
          if (entry.owner?.id === owner.id) evict(id, entry);
        }
    }
    const full = () => total + cost > cursorBudget || this.live.size - evicted.size >= cursorSlots;
    // When the pool is full, take the least recently used result set of whichever client
    // holds the most: visitors first, then signed-in people and agent tokens. No group of
    // clients can then lock everyone else out, and a light reader is the last to lose a page.
    const weight = (share: { slots: number; cost: number }) =>
      Math.max(share.slots / cursorSlots, share.cost / cursorBudget);
    while (full()) {
      let victim: { id: string; entry: Entry<S>; visitor: boolean; weight: number } | undefined;
      const seen = new Set<string>();
      for (const [id, entry] of this.live) {
        if (!entry.owner || evicted.has(id) || seen.has(entry.owner.id)) continue;
        seen.add(entry.owner.id);
        const candidate = { id, entry, visitor: entry.owner.public, weight: weight(held.get(entry.owner.id)!) };
        if (!victim || (candidate.visitor === victim.visitor ? candidate.weight > victim.weight : candidate.visitor)) victim = candidate;
      }
      if (!victim) break;
      evict(victim.id, victim.entry);
    }
    if (full()) throw new SearchError("Cursor capacity reached", 503);
    for (const id of evicted) this.live.delete(id);
  }
  /** Without an owner, as for the server's own reads, a result set is never evicted. */
  issue(snapshot: S, position: Position, owner?: CursorOwner) {
    const now = this.now(),
      expires = now + 120000;
    let id = this.ids.get(snapshot);
    if (id) {
      const entry = this.live.get(id);
      if (!entry || entry.expires <= now) throw expired();
      entry.expires = expires;
      this.touch(id, entry);
    } else {
      const cost = this.cost(snapshot);
      this.reserve(cost, owner);
      id = randomUUID();
      this.ids.set(snapshot, id);
      this.live.set(id, { snapshot, expires, cost, owner });
    }
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    const body = cipher.update(JSON.stringify({ id, expires, ...position }));
    return Buffer.concat([
      nonce,
      body,
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString("base64url");
  }
  resume(params: URLSearchParams, kind: string, auth: string) {
    const token = params.get("_cursor");
    if (token === null) return;
    if (params.size !== 1 || token.length > 1024) throw expired();
    let ticket: Ticket;
    try {
      const raw = Buffer.from(token, "base64url");
      if (raw.toString("base64url") !== token) throw expired();
      const cipher = createDecipheriv(
        "aes-256-gcm",
        this.key,
        raw.subarray(0, 12)
      );
      cipher.setAuthTag(raw.subarray(-16));
      ticket = JSON.parse(
        Buffer.concat([
          cipher.update(raw.subarray(12, -16)),
          cipher.final(),
        ]).toString()
      );
    } catch {
      throw expired();
    }
    const { id, expires, ...position } = ticket;
    const entry = this.live.get(id);
    const snapshot = entry?.snapshot;
    if (
      !snapshot ||
      expires <= this.now() ||
      snapshot.kind !== kind ||
      snapshot.auth !== auth
    )
      throw expired();
    this.touch(id, entry!);
    return { snapshot, ...position };
  }
}
