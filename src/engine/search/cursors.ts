import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { SearchError } from "../query";

export const cursorBudget = 500000;
export const cursorSlots = 2048;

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
  private live = new Map<
    string,
    { snapshot: S; expires: number; cost: number }
  >();
  constructor(
    private cost: (snapshot: S) => number,
    private now = () => Date.now()
  ) {}
  issue(snapshot: S, position: Position) {
    const now = this.now(),
      expires = now + 120000;
    let id = this.ids.get(snapshot);
    if (id) {
      const entry = this.live.get(id);
      if (!entry || entry.expires <= now) throw expired();
      entry.expires = expires;
    } else {
      const cost = this.cost(snapshot);
      let total = cost;
      for (const [k, v] of this.live) {
        if (v.expires <= now) this.live.delete(k);
        else total += v.cost;
      }
      if (total > cursorBudget || this.live.size >= cursorSlots)
        throw new SearchError("Cursor capacity reached", 503);
      id = randomUUID();
      this.ids.set(snapshot, id);
      this.live.set(id, { snapshot, expires, cost });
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
    const snapshot = this.live.get(id)?.snapshot;
    if (
      !snapshot ||
      expires <= this.now() ||
      snapshot.kind !== kind ||
      snapshot.auth !== auth
    )
      throw expired();
    return { snapshot, ...position };
  }
}
