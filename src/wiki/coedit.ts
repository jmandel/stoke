import {editorMarkdown as toText} from "./structured";
// Real-time co-editing of a wiki page (docs/realtime-design.md, section 5): everyone with the
// editor open edits one Yjs document holding the page's Markdown (Y.Text "markdown") and title
// (Y.Map "meta"). The CRDT is never stored; the draft Composition is the record.
//
//  - Seed: a copy starts from the saved draft (or the published page when there is none), with a
//    new random lineage. Joining (src/live/doc.ts, `join`) either starts the server's session with
//    that copy, or answers with the session's state; a copy of another lineage starts over from it
//    and merges its own unsent typing as text (3-way, src/wiki/merge.ts). After a server restart
//    the first editor back re-seeds the session with its whole copy, so no typing is lost.
//  - Transport: local Yjs updates are batched (BATCH_MS, 100 ms) and sent as `update` messages; cursors
//    and names as `awareness` (AWARENESS_MS after a cursor move); everything comes back on the tab's stream (doc-update topic).
//  - Saves (checkpoints): only the leader saves (the editor with the lowest session id;
//    leaderOf), on a pause (IDLE_MS) and at least every MAX_MS while typing goes on (never within
//    MIN_GAP_MS of the last save), and when it
//    leaves. The PUT carries If-Match on the base and the session's lineage; success is announced
//    with a `checkpoint` message (base + hash), so every editor knows what is saved.
//  - Publish is a snapshot: save, then $publish copies the saved draft into the page. The draft
//    stays the session's document, so nothing changes for anyone editing; each editor only
//    follows the published page's text to say "Published" and whether there is anything new.
//  - Outside changes to the draft (an agent's PATCH or PUT, a discard by someone else) arrive as
//    change events. The leader reads the draft: a version saved by this lineage is adopted as the
//    base; anything else is merged 3-way (base -> theirs) into the live doc as one transaction,
//    and its version becomes the base. A 409 on save does the same, then saves again.
//  - Crash safety: unsaved text is kept in localStorage per editor and draft. A later peer save
//    does not establish that this editor’s changes reached the server.
import { activeSlots, holdSlot, recoveryCopies, type SavedCopy } from "./recovery";
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { FHIR_BASE, FhirError, actingAsId, fhirRequest } from "../fhir";
import { docBundle, docParams, fromBase64, hashText, readDoc, type DocCode, type DocMessage } from "../live/doc";
import { docLive, onDocFrame, onDocReady, onNotice, watchDoc, watchObject } from "../live/client";
import { presenceSession } from "../live/presenceClient";
import { getPage } from "./api";
import { discardDraft, fromText, getDraft, publishDraft, saveDraft } from "./draft";
import { EXT_PAGE, compositionToPage, draftComposition, draftIdOf, markdownToSections, type Page } from "./model";
import { applyEdits, checkpointDue, leaderOf, threeWay, type Edit } from "./merge";

/** Typing goes out at most every BATCH_MS per editor (one POST per batch), cursor moves at most every AWARENESS_MS: each POST is a request to the server. */
const BATCH_MS = 100;
const AWARENESS_MS = 250;
const TICK_MS = 250;
const JOIN_WAIT_MS = 4_000;
/** Each editor re-sends its awareness this often; one not heard from for ALIVE_MS is gone. */
const RENEW_MS = 5_000;
const ALIVE_MS = 12_000;

/** Cursor colours: muted, and always shown with the person's name. */
const COLORS = ["#2f6fb3", "#2e8a5b", "#8a5cc4", "#b85c2e", "#9a7a1c", "#2b8a96", "#b04a7a"];

// ---------- pure helpers (tested in merge.test.ts) ----------
const seedClient = (lineage: string) => { let h = 7; for (const c of lineage) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0; return (h % 0x3fffffff) + 1; };
/** The Yjs state of a copy seeded from saved text (the same bytes for the same lineage and text). */
export function seedDoc(title: string, text: string, lineage: string): Uint8Array {
  const d = new Y.Doc();
  d.clientID = seedClient(lineage);
  d.getMap("meta").set("title", title);
  d.getText("markdown").insert(0, text);
  return Y.encodeStateAsUpdate(d);
}
/** Apply threeWay's edits to a Y.Text (call inside a transaction). */
export function applyToText(t: Y.Text, edits: Edit[]) {
  for (const e of edits) {
    if (e.to > e.from) t.delete(e.from, e.to - e.from);
    if (e.insert) t.insert(e.from, e.insert);
  }
}
const randomId = () => { const a = new Uint8Array(12); crypto.getRandomValues(a); return "l" + [...a].map((b) => b.toString(16).padStart(2, "0")).join(""); };
export const colorOf = (who: string) => COLORS[[...who].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];

/** A saved version the session's text last matched: the draft, or the published page (no draft). */
interface Base { ref: string; draft?: Page; page?: Page; title?: string; text?: string }
const refOf = (p: Page) => `Composition/${p.id}/_history/${p.versionId}`;
const lineageOf = (p?: Page) => p?.raw?.extension?.find((e: any) => e.url === EXT_PAGE.lineage)?.valueString as string | undefined;

/** A publication review pins both the published version and the shared draft. */
export class ReviewChanged extends Error {}
export interface Publication { page: Page; draft: Page; markdown: string; title: string }
export interface CoState {
  pageVersion?: string;
  ready: boolean; online: boolean; saving: boolean; dirty: boolean; editors: number; leader: boolean;
  /** The Y.Doc was replaced (a different lineage): editors bind again. */
  generation: number;
  error?: string; saveError?: string;
  storageFailed?: boolean;
  /** Unsaved text from this editor that differs from the saved draft. */
  restore?: { key:string; at:number }[];
  /** Whether there is anything to publish (the text differs from the published page). */
  changed: boolean;
  /** Saved, and the published page has exactly this text. */
  published: boolean;
}

export class CoSession {
  readonly doc: string;
  readonly session = presenceSession();
  ydoc!: Y.Doc; text!: Y.Text; meta!: Y.Map<any>; awareness!: Awareness;
  lineage = randomId();
  page!: Page;
  base!: Base;
  baseHash = "";
  state: CoState = { ready: false, online: false, saving: false, dirty: false, editors: 1, leader: true, generation: 0, changed: false, published: false };
  /** Request counters (tests and the status line read them). */
  readonly counts = { updates: 0, checkpoints: 0, merges: 0 };

  private listeners = new Set<() => void>();
  private offs: (() => void)[] = [];
  private pending: Uint8Array[] = [];
  private sending = false;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private joined = false;
  private joining?: Promise<void>;
  private synced = { title: "", text: "" };
  private stash: DocMessage[] = [];
  private lastChange = 0;
  /** When the page was last saved, by this editor or (heard as a checkpoint message) another. */
  private lastSave = 0;
  private dirtySince = 0;
  private savingP?: Promise<void>;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private tickTimer?: ReturnType<typeof setInterval>;
  private localAt = 0;
  private sendFailed = false;
  private transport = 0;
  private joinAttempts = 0;
  private retryJoinAt = 0;
  private retrySaveAt = 0;
  // Last known *durable* body. The Yjs session may already include changes
  // which a peer received but which have never reached a Composition.
  private saved!: {title: string; text: string};
  private closed = false;
  /** The published page's title and text (normalized hash), to tell whether there is anything to publish. */
  private publishedHash = "";
  private normMemo = { key: "", hash: "" };
  private readonly copyPrefix: string;
  private readonly copyKey: string;
  private copies: SavedCopy[] = [];
  /** When each other editor (awareness client id) was last heard from. */
  private heard = new Map<number, number>();
  private renewedAt = 0;
  private settling?: Promise<void>;
  private openingBase?: string;
  private discarding = false;
  private discarded = false;
  private joinedOnce!: () => void;
  private whenJoined = new Promise<void>((r) => { this.joinedOnce = r; });

  constructor(readonly pageId: string, readonly me: { id: string; name: string }) {
    this.doc = `Composition/${draftIdOf(pageId)}`;
    this.copyPrefix = `stoke.unsaved.${this.me.id}.${this.doc}`;
    this.copyKey = this.copyPrefix + ":" + randomId();
  }

  // ---------- state for React ----------
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  snapshot = () => this.state;
  private set(patch: Partial<CoState>) {
    const next = { ...this.state, ...patch };
    if (Object.keys(patch).every((k) => (next as any)[k] === (this.state as any)[k])) return;
    this.state = next;
    this.listeners.forEach((f) => f());
  }
  get title(): string { return (this.meta.get("title") as string) ?? ""; }
  setTitle(v: string) { this.meta.set("title", v); }

  // ---------- start and stop ----------
  async start(open: () => Promise<Page | undefined> = () => getPage(this.pageId)) {
    const [page, draft] = await Promise.all([open(), getDraft(this.pageId)]);
    // A read-only route can decline the editor before it joins live channels.
    if (this.closed || !page) return;
    this.page = page;
    const from = draft ?? page;
    this.base = { ref: refOf(from), draft, page, title: from.title, text: toText(from) };
    this.setPage(page);
    this.baseHash = hashText(from.title, this.base.text!);
    this.makeDoc(seedDoc(from.title, this.base.text!, this.lineage));
    this.saved = this.synced = { title: from.title, text: this.base.text! };
    this.offs.push(watchDoc(this.doc), watchObject(`Composition/${this.pageId}`));
    this.offs.push(onDocFrame((f) => this.onFrame(f)));
    this.offs.push(onDocReady(() => {
      this.transport++;
      this.joined = false;
      this.retryJoinAt = 0;
      this.join();
    }));
    this.offs.push(onNotice((n) => {
      const page = n.refs.some((r) => r === `Composition/${this.pageId}` || r.startsWith(`Composition/${this.pageId}/`));
      const draft = n.refs.some((r) => r === this.doc || r.startsWith(`${this.doc}/`));
      if (n.slot === "gap" || (!n.own && (page || (draft && this.state.leader)))) this.refreshSoon();
    }));
    const persist = () => {
      if (!this.discarded && this.isDirty()) {
        this.localAt = 0;
        this.writeCopy(true, Date.now());
      }
    };
    const visibility = () => { if (document.hidden) persist(); };
    const onHide = (event: PageTransitionEvent) => {
      if (!event.persisted) return void this.leave(true);
      // Back-forward cache freezes the mounted editor. Keep its Y.Doc for
      // pageshow, when the live client resubscribes and triggers a rejoin.
      this.joined = false;
      this.transport++;
      persist();
    };
    document.addEventListener("visibilitychange", visibility);
    this.offs.push(() => document.removeEventListener("visibilitychange", visibility));
    window.addEventListener("pagehide", onHide);
    this.offs.push(() => window.removeEventListener("pagehide", onHide));
    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.offs.push(holdSlot(this.copyKey));
    void this.readCopies();
    if (docLive()) this.join();
    // Show the editor once joined, or after a while without a server (offline: typing is kept).
    await Promise.race([this.whenJoined, new Promise((r) => setTimeout(r, JOIN_WAIT_MS))]);
    this.set({ ready: true });
  }

  private makeDoc(state: Uint8Array) {
    const old = this.awareness?.getLocalState();
    this.awareness?.destroy();
    this.ydoc?.destroy();
    this.ydoc = new Y.Doc();
    Y.applyUpdate(this.ydoc, state, "remote");
    this.text = this.ydoc.getText("markdown");
    this.meta = this.ydoc.getMap("meta");
    this.awareness = new Awareness(this.ydoc);
    this.awareness.setLocalState({ ...(old ?? {}), cursor: null, titleHead: null, session: this.session, editor: true, user: { name: this.me.name, color: colorOf(this.me.id), colorLight: colorOf(this.me.id) + "33" } });
    this.ydoc.on("update", (u: Uint8Array, origin: any) => {
      this.lastChange = Date.now();
      if (origin !== "remote") { this.pending.push(u); this.counts.updates++; this.scheduleFlush(); }
      else if (!this.pending.length) this.synced = { title: this.title, text: this.text.toString() };
    });
    this.heard.clear();
    this.awareness.on("update", ({ added, updated, removed }: any, origin: any) => {
      if (origin === "local" && [...added, ...updated, ...removed].includes(this.ydoc.clientID)) this.sendAwareness();
      if (origin === "remote") { for (const id of [...added, ...updated]) this.heard.set(id, Date.now()); for (const id of removed) this.heard.delete(id); }
      this.leaderCheck();
    });
    this.set({ generation: this.state.generation + 1 });
  }

  /** Leave the doc: the leader saves what is unsaved (keepalive on pagehide), then says it left. */
  async leave(hidden = false) {
    if (this.closed) return;
    this.closed = true;
    this.transport++;
    clearTimeout(this.flushTimer);
    clearTimeout(this.sendAwarenessTimer);
    clearInterval(this.tickTimer);
    clearTimeout(this.refreshTimer);
    if (this.ydoc && this.isDirty() && !this.discarded) {
      // Keep a recoverable local copy even when the browser closes before the
      // first timer tick, the network fails, or a protected import cannot save.
      this.localAt = 0;
      this.writeCopy(true, Date.now());
      if (!this.discarding && this.joined && this.state.leader && (hidden ? this.state.online : docLive()) && !this.sendFailed) {
        if (hidden) {
          try { this.keepaliveSave(); } catch { /* the local copy survives */ }
        } else await this.checkpoint().catch(() => {});
      }
    }
    if (this.joined) {
      const bytes = (() => { removeAwarenessStates(this.awareness, [this.ydoc.clientID], "leave"); return encodeAwarenessUpdate(this.awareness, [this.ydoc.clientID]); })();
      this.post("awareness", { update: bytes }, hidden).catch(() => {});
    }
    this.offs.forEach((f) => f());
    this.awareness?.destroy();
    this.ydoc?.destroy();
  }

  // ---------- messages ----------
  private async post(code: DocCode, x: { update?: Uint8Array; state?: Uint8Array; base?: string; hash?: string }, keepalive = false) {
    const body = docBundle({ code, structuredPages:true, doc: this.doc, session: this.session, lineage: this.lineage, base: x.base ?? this.base.ref, update: x.update, state: x.state, hash: x.hash, source: "Stoke browser tab" });
    if (keepalive) {
      await fetch(`${FHIR_BASE}/$process-message`, { method: "POST", keepalive: true, body: JSON.stringify(body), headers: { accept: "application/fhir+json", "content-type": "application/fhir+json", "x-stoke-acting-as": actingAsId() } });
      return { ok: true, status: 200, json: undefined as any };
    }
    return fhirRequest("POST", "$process-message", body, {}, AbortSignal.timeout(12_000));
  }

  private join(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.joining) return this.joining;
    const sent = this.pending.length;
    const transport = ++this.transport;
    this.joined = false;
    this.joining = (async () => {
      try {
        const r = await this.post("join", { update: Y.encodeStateAsUpdate(this.ydoc), state: Y.encodeStateVector(this.ydoc) });
        if (this.closed || transport !== this.transport) return;
        if (!r.ok) { this.sendFailed = true; if (r.status !== 429) this.set({ error: r.json?.issue?.[0]?.diagnostics }); return; }
        const { get, all } = docParams(r.json);
        const lineage = get("lineage")?.valueString as string;
        const update = fromBase64(get("update")?.valueBase64Binary ?? "");
        const base = get("base")?.valueString as string | undefined, hash = get("hash")?.valueString as string | undefined;
        if (lineage === this.lineage) {
          Y.applyUpdate(this.ydoc, update, "remote");
          this.pending.splice(0, sent); // they were in the state just sent
        } else this.rebase(lineage, update);
        if (base && base !== this.base.ref) {
          // A retained room may still point to a discarded draft. Keep the
          // first mismatch across reconnects until the leader reconciles it.
          if (!this.state.ready) this.openingBase ??= base;
          this.base = { ref: base };
          this.baseHash = hash ?? "";
        }
        // Others' cursors, aged as the server last heard from them (so a closed tab soon drops out).
        for (const a of all("awareness")) {
          const part = (n: string) => (a.part || []).find((x: any) => x.name === n);
          const bytes = fromBase64(part("update")?.valueBase64Binary ?? "");
          const before = new Set(this.awareness.getStates().keys());
          applyAwarenessUpdate(this.awareness, bytes, "remote");
          for (const id of this.awareness.getStates().keys()) if (!before.has(id)) this.heard.set(id, Date.now() - (part("age")?.valueInteger ?? 0));
        }
        this.joined = true; this.sendFailed = false;
        this.joinAttempts = this.retryJoinAt = this.retrySaveAt = 0;
        this.set({ error: undefined });
        this.sendAwareness();
        for (const m of this.stash.splice(0)) if (m.lineage === this.lineage && m.code !== "checkpoint") this.apply(m); // the join answered the latest base
        if (!this.pending.length) this.synced = { title: this.title, text: this.text.toString() };
        this.scheduleFlush();
        // The saved draft may have changed while no one was editing: the leader looks before saving.
        this.leaderCheck();
        if (this.state.leader) this.settle();
        else this.readPage().catch(() => {});
        if (!this.openingBase) this.joinedOnce();
      } catch { if (transport === this.transport) this.sendFailed = true; }
      finally {
        this.joining = undefined;
        // A failed POST need not interrupt SSE, so a handshake alone cannot
        // be the retry mechanism. Back off independently of the stream.
        if (!this.joined && transport === this.transport)
          this.retryJoinAt = Date.now() + Math.min(15_000, 1000 * 2 ** this.joinAttempts++);
        this.tick();
      }
    })();
    return this.joining;
  }

  /** Start over from the session's state (another lineage), merging this copy's unsent typing. */
  private rebase(lineage: string, state: Uint8Array) {
    const mine = { title: this.title, text: this.text.toString() }, synced = this.synced;
    this.lineage = lineage;
    this.pending = [];
    this.makeDoc(state);
    const now = { title: this.title, text: this.text.toString() };
    this.synced = now;
    const edits = threeWay(synced.text, now.text, mine.text);
    if (edits.length || (mine.title !== synced.title && mine.title !== now.title)) {
      this.ydoc.transact(() => { applyToText(this.text, edits); if (mine.title !== synced.title) this.meta.set("title", mine.title); }, "merge");
      this.counts.merges++;
    }
  }

  private scheduleFlush() {
    if (this.closed || this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = undefined; this.flush(); }, BATCH_MS);
  }
  private async flush() {
    if (!this.joined || this.sending || !this.pending.length || this.closed) return;
    this.sending = true;
    const n = this.pending.length;
    const transport = this.transport;
    let retry = 0; // ms; 0: go on at once
    try {
      const r = await this.post("update", { update: Y.mergeUpdates(this.pending.slice(0, n)) });
      // A successful rejoin already acknowledged its own prefix. This old
      // request must not consume updates typed after the new join.
      if (transport !== this.transport) return;
      if (r.ok) {
        this.pending.splice(0, n); this.sendFailed = false;
        if (!this.pending.length) this.synced = { title: this.title, text: this.text.toString() };
      } else if (r.status === 409) { this.joined = false; this.join(); return; } // the join sends everything
      else { this.sendFailed = r.status !== 429; retry = r.status === 429 ? 300 : 1000; }
    } catch {
      if (transport !== this.transport) return;
      this.sendFailed = true; retry = 1500;
    } finally {
      this.sending = false;
      if (transport !== this.transport && this.pending.length) this.scheduleFlush();
    }
    if (retry) setTimeout(() => this.scheduleFlush(), retry);
    else if (this.pending.length) this.scheduleFlush();
  }
  private sendAwarenessTimer?: ReturnType<typeof setTimeout>;
  private sendAwareness() {
    if (!this.joined || this.sendAwarenessTimer) return;
    this.sendAwarenessTimer = setTimeout(() => {
      this.sendAwarenessTimer = undefined;
      if (this.closed || !this.awareness.getLocalState()) return;
      this.post("awareness", { update: encodeAwarenessUpdate(this.awareness, [this.ydoc.clientID]) }).then((r) => { if (r.status === 409) { this.joined = false; this.join(); } }, () => {});
    }, AWARENESS_MS);
  }

  private onFrame(f: any) {
    const m = readDoc(f?.data);
    if (!m || m.doc !== this.doc || m.session === this.session || this.closed) return;
    if (m.lineage !== this.lineage || this.joining) { this.stash.push(m); if (this.stash.length > 200) this.stash.shift(); return; }
    this.apply(m);
  }
  private apply(m: DocMessage) {
    if (m.code === "update" && m.update) Y.applyUpdate(this.ydoc, m.update, "remote");
    else if (m.code === "awareness" && m.update) applyAwarenessUpdate(this.awareness, m.update, "remote");
    else if (m.code === "checkpoint" && m.base && m.base !== this.base.ref) { this.base = { ref: m.base }; this.baseHash = m.hash ?? ""; this.lastSave = Date.now(); }
  }

  // ---------- leader, saves and outside changes ----------
  /** Who has the editor open: their sessions (for the leader) and how many people. */
  private editorsNow() {
    const sessions = new Set([this.session]), people = new Set([this.me.id]);
    for (const [id, s] of this.awareness.getStates()) {
      if (id === this.ydoc.clientID || !s?.editor || typeof s.session !== "string") continue;
      sessions.add(s.session); people.add(s.user?.who ?? s.session);
    }
    return { sessions, people };
  }
  private settle() {
    const run = this.refresh();
    this.settling = run;
    run.then(() => {
      if (this.settling === run && this.state.leader) {
        this.openingBase = undefined;
        this.joinedOnce();
      }
    }, () => {}).finally(() => { if (this.settling === run) this.settling = undefined; });
  }
  private leaderCheck() {
    const { sessions, people } = this.editorsNow();
    const wasLeader = this.state.leader;
    this.set({ leader: leaderOf(sessions) === this.session, editors: people.size });
    if (!wasLeader && this.state.leader && this.joined && !this.joining && this.openingBase && !this.settling) this.settle();
  }
  private isDirty() { return hashText(this.title, this.text.toString()) !== this.baseHash; }

  private tick() {
    if (this.closed || !this.ydoc) return;
    const now = Date.now();
    if (!this.joined && !this.joining && docLive() && now >= this.retryJoinAt) void this.join();
    // Renew this editor's awareness, and drop editors not heard from (a closed or crashed tab).
    if (this.joined && now - this.renewedAt >= RENEW_MS) { this.renewedAt = now; this.awareness.setLocalState(this.awareness.getLocalState()); }
    const gone = [...this.awareness.getStates().keys()].filter((id) => id !== this.ydoc.clientID && now - (this.heard.get(id) ?? 0) > ALIVE_MS);
    if (gone.length) removeAwarenessStates(this.awareness, gone, "gone");
    const dirty = this.isDirty();
    if (dirty && !this.dirtySince) this.dirtySince = now;
    if (!dirty) {
      this.dirtySince = 0;
      // A follower can get the checkpoint before the leader's Yjs update.
      // Wait for both, subject to the same offline timeout as the join.
      if (this.openingBase && this.base.ref !== this.openingBase) {
        this.openingBase = undefined;
        this.joinedOnce();
      }
      // A lost PUT response can be followed by a live read of the very
      // checkpoint we wrote. Once durable content matches, no retry is due.
      this.retrySaveAt = 0;
    }
    this.leaderCheck();
    const changed = this.normHash() !== this.publishedHash;
    this.set({ dirty, changed, saveError: dirty ? this.state.saveError : undefined, published: this.page.status !== "preliminary" && !dirty && !changed, online: this.joined && docLive() && !this.sendFailed });
    if (!dirty) this.saved = {title:this.title, text:this.text.toString()};
    if (this.state.leader && this.state.online && now >= this.retrySaveAt && !this.discarding && !this.discarded && !this.settling && checkpointDue({ dirty, saving: Boolean(this.savingP), lastChange: this.lastChange, dirtySince: this.dirtySince, lastSave: this.lastSave }, now)) this.checkpoint().catch(() => {});
    this.writeCopy(dirty, now);
  }

  /** The base's text and resource (fetched when only its reference is known). */
  private async ensureBase() {
    if (this.base.text != null) return;
    const ref = this.base.ref;
    const r = await fhirRequest("GET", ref);
    if (!r.ok) throw new FhirError(r.status, r.json);
    const p = compositionToPage(r.json);
    if (this.base.ref !== ref) return;
    this.base = p.draftOf ? { ref, draft: p, title: p.title, text: toText(p) } : { ref, page: p, title: p.title, text: toText(p) };
  }

  /** Save the doc as the draft (If-Match on the base); a conflict merges the newer draft first. */
  checkpoint(): Promise<void> {
    if (this.savingP) return this.savingP.then(() => (this.isDirty() ? this.checkpoint() : undefined));
    this.savingP = (async () => {
      this.set({ saving: true });
      try {
        for (let tries = 0; tries < 4; tries++) {
          await this.ensureBase();
          const title = this.title, text = this.text.toString(), hash = hashText(title, text);
          if (hash === this.baseHash) return;
          try {
            const d = await saveDraft(this.page, fromText(this.page, title, text), this.base.draft, this.lineage);
            this.counts.checkpoints++;
            this.lastSave = Date.now();
            this.base = { ref: refOf(d), draft: d, title, text };
            this.baseHash = hash;
            this.saved = {title, text};
            this.dirtySince = 0;
            this.set({ saveError: undefined });
            if (!this.isDirty()) this.clearCopy();
            this.post("checkpoint", { base: this.base.ref, hash }).catch(() => {});
            return;
          } catch (e) {
            if (e instanceof FhirError && (e.status === 409 || e.status === 412)) { await this.refresh(); continue; }
            throw e;
          }
        }
        throw new Error("The draft is changing too quickly to save. Stoke will retry.");
      } catch (e) {
        this.retrySaveAt = Date.now() + 5_000;
        this.set({saveError:(e as Error).message});
        throw e;
      } finally { this.savingP = undefined; this.set({ saving: false }); }
    })();
    return this.savingP;
  }

  /** On pagehide: one PUT that outlives the page (keepalive bodies are limited to 64 kB). */
  private keepaliveSave() {
    const title = this.title, text = this.text.toString();
    // Peers generally know only the checkpoint reference. A closing tab
    // must never submit an unguarded PUT over a newer checkpoint.
    if (!this.base.draft && this.base.ref.startsWith(this.doc+"/")) return;
    const body = draftComposition(this.page.raw, fromText(this.page, title, text), this.base.draft?.raw);
    fetch(`${FHIR_BASE}/Composition/${draftIdOf(this.pageId)}`, {
      method: "PUT", keepalive: true, body: JSON.stringify(body),
      headers: { accept: "application/fhir+json", "content-type": "application/fhir+json", "x-stoke-acting-as": actingAsId(), "x-stoke-doc-lineage": this.lineage, ...(this.base.draft?.versionId ? { "if-match": `W/"${this.base.draft.versionId}"` } : {}) },
    }).catch(() => {});
  }

  private refreshSoon(ms = 300) {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => { if (this.state.leader) this.refresh().catch(() => {}); else this.readPage().catch(() => {}); }, ms);
  }

  /** A non-leader only follows the published page (for "Published"); the leader merges outside changes. */
  private async readPage() { this.setPage(await getPage(this.pageId)); }
  private setPage(page: Page) {
    this.page = page;
    this.publishedHash = hashText(page.title.trim(), toText(page));
    this.set({pageVersion:page.versionId});
  }
  /** The doc's title and text as they would read back once saved (Markdown normalized by the section model). */
  private normHash() {
    const title = this.title, text = this.text.toString(), key = hashText(title, text);
    if (this.normMemo.key !== key) this.normMemo = { key, hash: hashText(title.trim() || this.page.title, text.includes("<!-- stoke-document ") ? text : toText({ sections: markdownToSections(text) } as any)) };
    return this.normMemo.hash;
  }

  /** Read the saved draft (or page); adopt our own lineage's save, merge anyone else's. One at a time. */
  refresh(): Promise<void> {
    const run = (this.refreshQueue ?? Promise.resolve()).catch(() => {}).then(() => this.readSaved());
    this.refreshQueue = run;
    return run;
  }
  private refreshQueue?: Promise<void>;
  private async readSaved() {
    if (this.closed) return;
    const [draft, page] = await Promise.all([getDraft(this.pageId), getPage(this.pageId)]);
    this.setPage(page);
    const latest = draft ?? page;
    const ref = refOf(latest);
    if (ref === this.base.ref) return;
    const latestText = toText(latest);
    if (draft && lineageOf(draft) === this.lineage) {
      this.base = { ref, draft, title: draft.title, text: latestText };
      this.baseHash = hashText(draft.title, latestText);
      return;
    }
    await this.ensureBase();
    const base = this.base;
    const edits = threeWay(base.text!, this.text.toString(), latestText);
    // An offline editor may already have typed a new title when a
    // deletion or replacement reaches it. Only replace the old title.
    const retitle = latest.title !== base.title && this.title === base.title;
    if (edits.length || retitle) {
      this.ydoc.transact(() => { applyToText(this.text, edits); if (retitle) this.meta.set("title", latest.title); }, "merge");
      this.counts.merges++;
    }
    this.base = draft ? { ref, draft, title: draft.title, text: latestText } : { ref, page, title: page.title, text: latestText };
    this.baseHash = hashText(latest.title, latestText);
    this.post("checkpoint", { base: ref, hash: this.baseHash }).catch(() => {});
  }

  async review(): Promise<Publication> {
    await this.checkpoint();
    await this.ensureBase();
    const page = await getPage(this.pageId);
    this.setPage(page);
    const draft = this.base.draft;
    if (!draft || this.isDirty()) throw new Error("The draft is still changing. Review it again once it has saved.");
    return { page, draft, title: this.title, markdown: this.text.toString() };
  }

  /** No automatic retry on a different revision. A changed draft or publication
   * needs a fresh review. New edits after the snapshot stay in the shared draft. */
  async publish(review: Publication, summary?: string): Promise<Page> {
    if (review.markdown !== this.text.toString() || review.title !== this.title || review.page.id !== this.pageId) {
      throw new ReviewChanged("The draft changed. Review the latest changes before publishing.");
    }
    try {
      const p = await publishDraft(review.page, review.draft, summary);
      this.setPage(p);
      this.tick();
      return p;
    } catch (e) {
      if (e instanceof FhirError && (e.status === 409 || e.status === 412)) {
        throw new ReviewChanged("The page or draft changed. Review the latest changes before publishing.");
      }
      throw e;
    }
  }

  /** Apply a historical title and document to this session only. Preserve the
   * current place in the tree and every intervening published version. */
  restoreVersion(prior: Page, expected: { title: string; markdown: string }) {
    if (prior.id !== this.pageId || expected.title !== this.title || expected.markdown !== this.text.toString()) {
      throw new Error("The shared draft changed. Reopen the version before restoring.");
    }
    const edits = threeWay(expected.markdown, expected.markdown, toText(prior));
    this.ydoc.transact(() => {
      applyToText(this.text, edits);
      this.setTitle(prior.title);
    });
  }

  /** Discard the draft (everyone's unpublished changes) and leave; the others' leader merges it. */
  async discard() {
    if (this.closed || this.discarding) throw new Error("This editing session is already closing.");
    // Pause server saves only. Keep presence, recovery and the timer alive
    // until the deletion is confirmed, even when the request fails.
    this.discarding = true;
    try {
      await this.savingP?.catch(() => {});
      const d = await getDraft(this.pageId);
      if (d) await discardDraft(d);
      this.discarded = true;
    } finally {
      this.discarding = false;
    }
    this.clearCopy();
    await this.leave();
  }
  fail(error: string) { this.set({ ready: true, error }); }

  // ---------- recovery on this device ----------
  private async readCopies() {
    const active = await activeSlots(this.copyKey);
    if (this.closed) return;
    try {
      this.copies = recoveryCopies(localStorage, this.copyPrefix, active, this.saved);
      this.updateCopies();
    } catch { /* Failure to write an edit is surfaced by saveCopy. */ }
  }
  private updateCopies() {
    this.set({ restore: this.copies.length ? this.copies.map(({key,at})=>({key,at})) : undefined });
  }
  private writeCopy(dirty: boolean, now: number) {
    if (!dirty) { if (this.localAt) this.clearCopy(); return; }
    if (this.state.storageFailed ? now - this.localAt < 2000 :
        now - this.localAt < 500 || this.lastChange < this.localAt) return;
    this.saveCopy(this.title, this.text.toString(), now);
  }
  private saveCopy(title: string, text: string, now: number) {
    try {
      localStorage.setItem(this.copyKey, JSON.stringify({
        text, title, baseText:this.base.text ?? this.saved.text,
        baseTitle:this.base.title ?? this.saved.title, at:now,
      }));
      this.localAt = now;
      if (this.state.storageFailed) this.set({storageFailed:false});
      return true;
    } catch { this.localAt=now; this.set({storageFailed:true}); return false; }
  }
  private clearCopy() {
    if (this.state.storageFailed) this.set({storageFailed:false});
    this.localAt = 0;
    try { localStorage.removeItem(this.copyKey); } catch {}
  }
  previewCopy(key = this.copies[0]?.key) {
    const c = this.copies.find(copy=>copy.key===key);
    if (!c) return;
    const text = this.text.toString(), title = this.title;
    const edits = c.text === text ? [] : threeWay(c.baseText, text, c.text);
    return { copy:c, text, title, edits, merged: applyEdits(text, edits), mergedTitle: c.title !== c.baseTitle ? c.title : title };
  }
  async resolveCopy(keep: boolean, preview: NonNullable<ReturnType<CoSession["previewCopy"]>>) {
    // Two windows can be reviewing the same abandoned copy. Serialize the
    // check and removal, and never wait for a copy with an active owner.
    if (typeof navigator==="undefined" || !navigator.locks) return this.applyCopy(keep,preview);
    try {
      return await navigator.locks.request(preview.copy.key,{ifAvailable:true},lock=>
        lock ? this.applyCopy(keep,preview) : "active");
    } catch { return "storage"; }
  }
  private applyCopy(keep: boolean, preview: NonNullable<ReturnType<CoSession["previewCopy"]>>) {
    if (this.closed) return "missing";
    const { copy } = preview;
    if (keep && (preview.title !== this.title || preview.text !== this.text.toString())) return "changed";
    try {
      // A second recovery window might have consumed this copy during review.
      const current = JSON.parse(localStorage.getItem(copy.key) ?? "null");
      if (!current || !this.copies.includes(copy) || current.at !== copy.at ||
          current.title !== copy.title || current.text !== copy.text) {
        void this.readCopies();
        return "missing";
      }
      if (keep) {
        // Save the combined work first. Quota failure must not consume the
        // selected source or silently drop any pending edits in this tab.
        if (hashText(preview.mergedTitle,preview.merged)!==this.baseHash &&
            !this.saveCopy(preview.mergedTitle,preview.merged,Date.now())) return "storage";
        this.ydoc.transact(() => {
          applyToText(this.text, preview.edits);
          if (preview.mergedTitle !== this.title) this.meta.set("title", preview.mergedTitle);
        }, "merge");
      }
      localStorage.removeItem(copy.key);
    } catch { return "storage"; }
    this.copies = this.copies.filter(c=>c!==copy);
    this.updateCopies();
    return "done";
  }
}
