// The event bus inside the proxy (docs/realtime-design.md, "1. The event bus").
//
// One in-process publish/subscribe with a bounded replay buffer. Every event gets a number that
// only goes up, also across restarts: max(previous + 1, now in ms * 1000). The same number is the
// SSE `id:` (Last-Event-ID), the backport notification's event-number and the cursor of $events.
// Numbers are server-wide, so they are not contiguous per Subscription; a missed range is always
// signalled explicitly (`gap`) instead of being inferred from a hole in the numbering.
//
// The replay buffer keeps the last REPLAY_MS (10 min) of events, at most REPLAY_MAX of them and
// REPLAY_BYTES of their resources and payloads (a co-edited page saved every second would otherwise
// keep hundreds of full page versions). `since(n)` answers the events after n, or "gap" when n is
// older than what the buffer can vouch for.
//
// Seam for an external broker: `transport` is where published events go and where they come back
// from. The default delivers in-process; a Redis or Postgres NOTIFY transport would publish the
// JSON and call `deliver` for every event it receives (numbering would then move to the broker).
import type { Facts } from "../topics";

export type AuthMethod = "picked" | "github" | "token" | "anonymous" | "server";
export interface Actor { practitioner?: string; method: AuthMethod; via?: { device: string; label: string } }

/** A committed FHIR write (from the proxy's post-commit hook or the backstop reader). */
export interface ChangeEvent {
  kind: "change"; seq: number; at: string;
  facts: Facts;
  /** The resource as committed (absent for a delete). Used for full-resource content. */
  resource?: any;
  actor: Actor;
  source: "proxy" | "backstop";
}
/** A computed event (computed.ts): `attrs` are what its filters match. */
export interface ComputedEvent {
  kind: "computed"; seq: number; at: string;
  topic: string; focus: string; attrs: Record<string, string | string[] | undefined>; data?: any;
}
/**
 * A non-FHIR-change event for the stream (presence, doc-update): published with `publishMessage`
 * by streams E3/E4. It goes to SSE connections whose Subscriptions are on `topic` and whose filters
 * accept `attrs`, as an SSE event named `event`. `data` is sent as-is (JSON).
 */
export interface MessageEvent {
  kind: "message"; seq: number; at: string;
  topic: string; event: string; attrs: Record<string, string | string[] | undefined>; data: any; actor?: Actor;
  /** Kept for replay (Last-Event-ID) unless false; presence may prefer its own replay of latest state. */
  replay?: boolean;
}
export type BusEvent = ChangeEvent | ComputedEvent | MessageEvent;
type Draft<E> = E extends BusEvent ? Omit<E, "seq" | "at"> : never;

export interface Transport {
  publish(e: BusEvent): void;
  onEvent(fn: (e: BusEvent) => void): void;
}
function inProcess(): Transport {
  let sink: (e: BusEvent) => void = () => {};
  return { publish: (e) => queueMicrotask(() => sink(e)), onEvent: (fn) => { sink = fn; } };
}

export const REPLAY_MS = 10 * 60_000;
export const REPLAY_MAX = 5000;
export const REPLAY_BYTES = 32 * 2 ** 20;
/** Roughly what an event holds: its resource or payload as JSON. */
const sizeOf = (e: BusEvent) => { try { return 200 + JSON.stringify(e.kind === "change" ? e.resource ?? null : e.data ?? null).length; } catch { return 200; } };

export class Bus {
  private last = 0;
  private buffer: BusEvent[] = [];
  private sizes: number[] = [];
  private bytes = 0;
  private listeners = new Set<(e: BusEvent) => void>();
  /** Events after this number are all in the buffer (or were never published). */
  private completeFrom: number;
  readonly bootSeq: number;

  constructor(private transport: Transport = inProcess()) {
    this.bootSeq = this.next();
    this.completeFrom = this.bootSeq;
    transport.onEvent((e) => this.deliver(e));
  }

  private next(at = Date.now()) {
    this.last = Math.max(this.last + 1, at * 1000);
    return this.last;
  }

  /** Publish an event; it is numbered here and delivered to every listener. */
  publish<E extends BusEvent>(draft: Draft<E>, at = Date.now()): E {
    const e = { ...draft, seq: this.next(at), at: new Date(at).toISOString() } as unknown as E;
    this.transport.publish(e);
    return e;
  }

  private deliver(e: BusEvent) {
    if (!(e.kind === "message" && e.replay === false)) {
      const n = sizeOf(e);
      this.buffer.push(e);
      this.sizes.push(n);
      this.bytes += n;
      this.trim();
    }
    for (const fn of this.listeners) {
      try { fn(e); } catch (err) { console.error("live: listener failed:", (err as Error)?.message); }
    }
  }

  private trim() {
    const cutoff = (Date.now() - REPLAY_MS) * 1000;
    let drop = 0, freed = 0;
    while (drop < this.buffer.length && (this.buffer[drop].seq < cutoff || this.buffer.length - drop > REPLAY_MAX || this.bytes - freed > REPLAY_BYTES)) freed += this.sizes[drop++];
    if (drop) {
      this.completeFrom = this.buffer[drop - 1].seq;
      this.buffer.splice(0, drop);
      this.sizes.splice(0, drop);
      this.bytes -= freed;
    }
  }

  listen(fn: (e: BusEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Events after `n`, oldest first, or "gap" when events after n may have been lost: n is older
   * than the buffer, or from before this process started (anything published while the server was
   * down, or still in flight when it stopped, cannot be vouched for).
   */
  since(n: number): BusEvent[] | "gap" {
    this.trim();
    if (!(n >= this.completeFrom) || n > this.last) return "gap";
    return this.buffer.filter((e) => e.seq > n);
  }

  /** Events in [from, to] that are still buffered, and whether the buffer covers all of `from`. */
  range(from: number, to = Infinity): { events: BusEvent[]; complete: boolean } {
    this.trim();
    return { events: this.buffer.filter((e) => e.seq >= from && e.seq <= to), complete: from > this.completeFrom };
  }

  get latest() { return this.last; }
  /** The replay buffer: events and their approximate bytes. */
  get buffered() { return { events: this.buffer.length, bytes: this.bytes }; }
  get oldestComplete() { return this.completeFrom; }
}
