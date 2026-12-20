// Real-time co-editing of a wiki page over native Bun WebSockets (`/ws/doc/<docId>`):
//  - Binary Yjs sync + awareness frames directly over WebSocket (zero base64 $process-message,
//    zero SSE doc-update subscriptions, zero browser tab leader election, zero 64 KB keepalive PUTs).
//  - Structured pages live natively in `ydoc.getMap("fields")` with nested `Y.Text` per prose field.
//  - Server-side debounced persistence pushes `{ type: "checkpoint", base, hash }` messages to all
//    connected peers; explicit `checkpoint()` (for Publish / Review) remains available on demand.
import * as Y from "yjs";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { FhirError, fhirRequest } from "../fhir";
import {
  WS_SYNC_STEP1, WS_SYNC_STEP2, WS_SYNC_UPDATE,
  decodeWsFrame, encodeWsAwareness, encodeWsMeta, encodeWsSync, hashText,
} from "../live/doc";
import { answerText, canonicalOf, type Questionnaire } from "../forms/model";
import { answersFit } from "../forms/validateResponse";
import { onNotice, watchObject } from "../live/client";
import { presenceSession } from "../live/presenceClient";
import { getPage } from "./api";
import { discardDraft, fromText, getDraft, publishDraft, saveDraft } from "./draft";
import { EXT_PAGE, compositionToPage, draftIdOf, markdownToSections, type Page } from "./model";
import { applyEdits, mergeAnswers, threeWay, type Edit } from "./merge";
import { activeSlots, holdSlot, recoveryCopies, validField, type SavedCopy, type SerializedFields } from "./recovery";
import {
  dataOn, docHash, editorMarkdown as toText, readingMarkdown, richFieldUrl, structuredSurrounding, type StructuredData,
} from "./structured";
import {
  answersOf, applyToText, fieldRepeats, mergeIntoStructuredDoc, readStructuredDoc, readableStructuredDoc, seedStructuredDoc, setAnswers, structuredDocToContent,
} from "./structuredDoc";

const BATCH_MS = 50;
const AWARENESS_MS = 200;
const TICK_MS = 500;
const JOIN_WAIT_MS = 3_000;
const RENEW_MS = 5_000;
const ALIVE_MS = 12_000;

/** Cursor colours: muted, and always shown with the person's name. */
const COLORS = ["#2f6fb3", "#2e8a5b", "#8a5cc4", "#b85c2e", "#9a7a1c", "#2b8a96", "#b04a7a"];

// ---------- pure helpers (tested in merge.test.ts) ----------
const seedClient = (lineage: string) => {
  let h = 7;
  for (const c of lineage) h = (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0;
  return (h % 0x3fffffff) + 1;
};

/** The Yjs state of a copy seeded from saved text (plus optional native Y.Map("fields") data). */
export function seedDoc(
  title: string,
  text: string,
  lineage: string,
  structured?: StructuredData | null,
  surrounding?: { before?: string; after?: string },
): Uint8Array {
  const d = new Y.Doc();
  d.clientID = seedClient(lineage);
  d.getMap("meta").set("title", title);
  d.getText("markdown").insert(0, text);
  if (structured) seedStructuredDoc(d, structured, surrounding);
  return Y.encodeStateAsUpdate(d);
}

export { applyToText };

export type FieldSnapshot = Map<string, { prose: boolean; value: string | any[] }>;

/** Snapshot a structured Y.Doc's fields for 3-way merge across server lineage resets. */
export function snapshotStructuredFields(ydoc?: Y.Doc): FieldSnapshot | undefined {
  if (!ydoc) return undefined;
  const meta = ydoc.getMap("structured");
  const fieldSpecs = meta.get("fieldSpecs");
  if (typeof meta.get("form") !== "string" || !Array.isArray(fieldSpecs)) return undefined;
  const fieldsMap = ydoc.getMap("fields");
  const snap: FieldSnapshot = new Map();
  for (const f of fieldSpecs as { linkId: string; prose?: boolean; repeats?: boolean }[]) {
    const raw = fieldsMap.get(f.linkId);
    if (f.prose) {
      const str = raw instanceof Y.Text ? raw.toString() : typeof raw === "string" ? raw : "";
      snap.set(f.linkId, { prose: true, value: str });
    } else {
      snap.set(f.linkId, { prose: false, value: answersOf(raw) });
    }
  }
  return snap;
}

export function structuredFieldsDiffer(a?: FieldSnapshot, b?: FieldSnapshot): boolean {
  if (!a && !b) return false;
  if (!a || !b || a.size !== b.size) return true;
  for (const [k, va] of a) {
    const vb = b.get(k);
    if (!vb || va.prose !== vb.prose) return true;
    if (va.prose) {
      if (va.value !== vb.value) return true;
    } else if (JSON.stringify(va.value) !== JSON.stringify(vb.value)) {
      return true;
    }
  }
  return false;
}

export function fieldsToRecord(snap?: FieldSnapshot): SerializedFields | undefined {
  if (!snap) return undefined;
  const out: SerializedFields = {};
  for (const [k, v] of snap) {
    out[k] = { prose: v.prose, value: v.prose ? v.value : structuredClone(v.value) };
  }
  return out;
}

export function recordToFields(rec?: SerializedFields): FieldSnapshot | undefined {
  if (!rec) return undefined;
  const snap: FieldSnapshot = new Map();
  for (const [k, v] of Object.entries(rec)) {
    if (validField(v)) snap.set(k, { prose: v.prose, value: structuredClone(v.value) });
  }
  return snap;
}

/** 3-way merge unsaved local structured-field edits onto a freshly seeded server Y.Doc. */
export function mergeStructuredFields(
  ydoc: Y.Doc,
  base: FieldSnapshot | undefined,
  server: FieldSnapshot,
  local: FieldSnapshot,
): boolean {
  const fieldsMap = ydoc.getMap("fields");
  const repeats = fieldRepeats(ydoc);
  let changed = false;
  for (const [linkId, localEntry] of local) {
    const baseEntry = base?.get(linkId);
    const serverEntry = server.get(linkId);
    if (localEntry.prose) {
      const bStr = typeof baseEntry?.value === "string" ? baseEntry.value : "";
      const sStr = typeof serverEntry?.value === "string" ? serverEntry.value : "";
      const lStr = typeof localEntry.value === "string" ? localEntry.value : "";
      const edits = threeWay(bStr, sStr, lStr);
      if (!edits.length) continue;
      const existing = fieldsMap.get(linkId);
      if (existing instanceof Y.Text) {
        applyToText(existing, edits);
      } else {
        const yt = new Y.Text();
        const merged = applyEdits(sStr, edits);
        if (merged) yt.insert(0, merged);
        fieldsMap.set(linkId, yt);
      }
      changed = true;
    } else {
      const baseArr = Array.isArray(baseEntry?.value) ? baseEntry.value : [];
      const serverArr = Array.isArray(serverEntry?.value) ? serverEntry.value : [];
      const localArr = Array.isArray(localEntry.value) ? localEntry.value : [];
      const merged = mergeAnswers(baseArr, serverArr, localArr, repeats.get(linkId));
      if (JSON.stringify(merged) !== JSON.stringify(serverArr)) {
        setAnswers(ydoc, linkId, merged);
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * The answers a structured draft takes from an earlier version of its page, by linkId. A field the
 * earlier version didn't have yet is left out (the draft keeps its answer). Throws when restoring
 * would lose an answer: another form, or a field that was since removed or no longer takes it.
 * `form` is the definition the draft uses, where it could be read. Without it, the draft's own
 * answer is the only evidence of what the field takes, so an empty field accepts nothing.
 */
export function restorableAnswers(
  current: StructuredData, prior: Page, form?: Questionnaire, repeats?: Map<string, boolean | undefined>,
): Map<string, any[]> {
  const old = dataOn(prior.raw);
  if (!old) throw new Error("The selected version is not a structured page.");
  const url = (d: StructuredData) => String(d.qr.questionnaire ?? "").split("|")[0];
  if (old.form !== current.form || url(old) !== url(current)) {
    throw new Error("This version can only be restored to a draft using the same form.");
  }
  // One form version has one set of fields, whatever kinds of answer an open choice happens to hold.
  if (old.qr.questionnaire === current.qr.questionnaire) {
    return new Map((old.qr.item ?? []).map((i: any) => [i.linkId, i.answer ?? []]));
  }
  const definition: Questionnaire | undefined = current.schema ?? (form && canonicalOf(form) === current.qr.questionnaire ? form : undefined);
  const prose = (i: any) => Boolean(i.extension?.some((e: any) => e.url === richFieldUrl));
  const types = (i: any) => new Set<string>((i.answer ?? []).flatMap((a: any) => Object.keys(a)));
  const now = new Map<string, any>((current.qr.item ?? []).map((i: any) => [i.linkId, i]));
  const fits = (item: any, field: any) => {
    if (prose(field) !== prose(item)) return false;
    const asked = definition?.item?.find((d) => d.linkId === item.linkId);
    if (definition) return Boolean(asked && answersFit(asked, item.answer));
    if (prose(field)) return true;
    const is = types(field);
    const many = repeats?.get(item.linkId) ?? (field.answer?.length ?? 0) > 1;
    return is.size > 0 && [...types(item)].every((t) => is.has(t)) && (many || item.answer.length === 1);
  };
  const out = new Map<string, any[]>();
  for (const item of old.qr.item ?? []) {
    const field = now.get(item.linkId);
    if (!item.answer?.length) {
      if (field && prose(field) === prose(item)) out.set(item.linkId, []);
    } else if (field && fits(item, field)) out.set(item.linkId, item.answer);
    else {
      const name = item.text ?? item.linkId;
      throw new Error(field && !definition && !field.answer?.length && prose(field) === prose(item)
        ? `The form has changed since this version, and whether “${name}” still takes its old answer could not be checked. Copy it by hand instead.`
        : `The form has changed since this version: its answer to “${name}” no longer fits. Copy it by hand instead.`);
    }
  }
  return out;
}

const randomId = () => {
  const a = new Uint8Array(12);
  crypto.getRandomValues(a);
  return "l" + [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
};
export const colorOf = (who: string) => COLORS[[...who].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];

interface RecentSnap { title: string; text: string; fields?: FieldSnapshot }
interface Base { ref: string; draft?: Page; page?: Page; title?: string; text?: string }
const refOf = (p: Page) => `Composition/${p.id}/_history/${p.versionId}`;
/** Whether `ref` names a later version of the same saved draft. */
const newerThan = (ref: string, p: Page) => {
  const prefix = `Composition/${p.id}/_history/`;
  return ref.startsWith(prefix) && Number(ref.slice(prefix.length)) > Number(p.versionId);
};
const lineageOf = (p?: Page) => p?.raw?.extension?.find((e: any) => e.url === EXT_PAGE.lineage)?.valueString as string | undefined;

export class ReviewChanged extends Error {}
export interface Publication { page: Page; draft: Page; markdown: string; title: string }
export interface CoState {
  pageVersion?: string;
  ready: boolean; online: boolean; saving: boolean; dirty: boolean; editors: number; leader: boolean;
  /** The Y.Doc was replaced (a different lineage): editors bind again. */
  generation: number;
  error?: string; saveError?: string;
  storageFailed?: boolean;
  restore?: { key: string; at: number }[];
  changed: boolean;
  published: boolean;
}

export class CoSession {
  readonly doc: string;
  readonly session = presenceSession();
  ydoc!: Y.Doc;
  text!: Y.Text;
  meta!: Y.Map<any>;
  fields!: Y.Map<any>;
  awareness!: Awareness;
  lineage = randomId();
  page!: Page;
  base!: Base;
  baseHash = "";
  state: CoState = { ready: false, online: false, saving: false, dirty: false, editors: 1, leader: false, generation: 0, changed: false, published: false };
  readonly counts = { updates: 0, checkpoints: 0, merges: 0 };

  private listeners = new Set<() => void>();
  private offs: (() => void)[] = [];
  private ws?: WebSocket;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private reconnectAttempts = 0;
  private pending: Uint8Array[] = [];
  private flushTimer?: ReturnType<typeof setTimeout>;
  private resyncTimer?: ReturnType<typeof setTimeout>;
  private resyncAttempts = 0;
  private sendAwarenessTimer?: ReturnType<typeof setTimeout>;
  private joined = false;
  private serverLineage?: string;
  private saveToReport?: { ref: string; lineage: string };
  private expectFreshState = false;
  /** A welcome whose document (STEP2) hasn't arrived: our copy and baselines are still the old ones. */
  private welcomed?: { lineage: string; base?: string; hash?: string };
  private welcomeEditors = 1;
  private synced = { title: "", text: "" };
  private lastChange = 0;
  private snappedAt = 0;
  private savingP?: Promise<void>;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private tickTimer?: ReturnType<typeof setInterval>;
  private localAt = 0;
  private saved!: { title: string; text: string };
  private savedFields?: FieldSnapshot;
  private recentSnaps = new Map<string, RecentSnap>();
  private closed = false;
  private publishedHash = "";
  private normMemo = { key: "", hash: "" };
  private readonly copyPrefix: string;
  private readonly copyKey: string;
  private copies: SavedCopy[] = [];
  private heard = new Map<number, number>();
  private renewedAt = 0;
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
    if (this.closed || !page) return;
    this.page = page;
    const from = draft ?? page;
    const structured = dataOn(from.raw);
    const surrounding = structured ? structuredSurrounding(from) : undefined;
    const initialText = structured ? "" : toText(from);
    this.base = { ref: refOf(from), draft, page, title: from.title, text: initialText };
    this.setPage(page);
    this.baseHash = docHash(
      from.title,
      initialText,
      structured ? { data: structured, before: surrounding?.before ?? "", after: surrounding?.after ?? "" } : null,
    );
    this.makeDoc(seedDoc(from.title, initialText, this.lineage, structured, surrounding));
    this.saved = this.synced = { title: from.title, text: initialText };
    this.savedFields = snapshotStructuredFields(this.ydoc);
    this.recordSnap(this.baseHash, from.title, initialText, this.savedFields);

    this.offs.push(watchObject(`Composition/${this.pageId}`));
    this.offs.push(onNotice((n) => {
      const pageHit = n.refs.some((r) => r === `Composition/${this.pageId}` || r.startsWith(`Composition/${this.pageId}/`));
      if (n.slot === "gap" || (!n.own && pageHit)) this.refreshSoon();
    }));

    const persistLocal = () => {
      if (!this.discarded && this.isDirty()) {
        this.localAt = 0;
        this.writeCopy(true, Date.now());
      }
    };
    const onBeforeUnload = () => {
      // Flush pending Yjs updates over the live WS BEFORE page teardown begins (beats BATCH_MS debounce).
      if (!this.closed && !this.discarded) this.flush();
      persistLocal();
    };
    const visibility = () => { if (document.hidden) persistLocal(); };
    const onHide = (event: PageTransitionEvent) => {
      if (!event.persisted) return void this.leave(true);
      if (!this.closed && !this.discarded) this.flush();
      this.joined = false;
      this.closeSocket();
      persistLocal();
    };
    document.addEventListener("visibilitychange", visibility);
    this.offs.push(() => document.removeEventListener("visibilitychange", visibility));
    window.addEventListener("beforeunload", onBeforeUnload);
    this.offs.push(() => window.removeEventListener("beforeunload", onBeforeUnload));
    window.addEventListener("pagehide", onHide);
    this.offs.push(() => window.removeEventListener("pagehide", onHide));

    this.tickTimer = setInterval(() => this.tick(), TICK_MS);
    this.offs.push(holdSlot(this.copyKey));
    this.connectSocket();
    await Promise.race([this.whenJoined, new Promise((r) => setTimeout(r, JOIN_WAIT_MS))]);
    void this.readCopies();
    this.set({ ready: true });
  }

  private recordSnap(hash: string, title: string, text: string, fields?: FieldSnapshot) {
    if (!hash) return;
    this.recentSnaps.delete(hash);
    this.recentSnaps.set(hash, { title, text, fields });
    if (this.recentSnaps.size > 40) {
      const oldest = this.recentSnaps.keys().next().value;
      if (oldest !== undefined) this.recentSnaps.delete(oldest);
    }
  }

  private recordCurrentSnap() {
    if (!this.ydoc) return;
    const fields = snapshotStructuredFields(this.ydoc);
    const title = this.title;
    const text = fields ? "" : this.text.toString();
    this.recordSnap(this.currentHash(), title, text, fields);
  }

  private wsUrl(): string | undefined {
    if (typeof location === "undefined" || typeof WebSocket === "undefined") return undefined;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams({ session: this.session });
    if (this.serverLineage) params.set("lineage", this.serverLineage);
    try {
      const picked = typeof localStorage !== "undefined" ? localStorage.getItem("stoke.person") : null;
      if (picked) params.set("actingAs", picked);
    } catch {}
    return `${proto}//${location.host}/ws/doc/${encodeURIComponent(this.doc)}?${params}`;
  }

  /** Our copy now holds the welcomed document: its lineage and saved version become ours. */
  private adoptWelcome() {
    const w = this.welcomed;
    this.welcomed = undefined;
    if (!w) return;
    this.lineage = this.serverLineage = w.lineage;
    if (w.base && w.base !== this.base.ref) this.base = { ref: w.base };
    if (w.hash) this.baseHash = w.hash;
  }

  private closeSocket() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    clearTimeout(this.resyncTimer);
    this.resyncTimer = undefined;
    this.resyncAttempts = 0;
    if (this.ws) {
      const sock = this.ws;
      this.ws = undefined;
      try { sock.close(); } catch {}
    }
  }

  private connectSocket() {
    if (this.closed) return;
    const url = this.wsUrl();
    if (!url) return;
    this.closeSocket();
    const sock = new WebSocket(url);
    sock.binaryType = "arraybuffer";
    this.ws = sock;

    sock.addEventListener("open", () => {
      if (this.ws !== sock || this.closed) { sock.close(); return; }
      this.reconnectAttempts = 0;
    });

    sock.addEventListener("message", (ev) => {
      if (this.ws !== sock || this.closed) return;
      const data = ev.data;
      if (!(data instanceof ArrayBuffer) && !(data instanceof Uint8Array)) return;
      const frame = decodeWsFrame(data);
      if (!frame) return;
      if (frame.kind === "meta") {
        const m = frame.meta;
        if (m.type === "welcome") {
          const sameLineage = this.serverLineage === m.lineage;
          this.welcomed = { lineage: m.lineage, base: m.base, hash: m.hash };
          this.expectFreshState = !sameLineage;
          this.welcomeEditors = Math.max(1, m.editors);
          clearTimeout(this.resyncTimer);
          this.resyncTimer = undefined;
          this.resyncAttempts = 0;
          if (sameLineage) {
            this.adoptWelcome();
            this.joined = true;
            this.set({ online: true, editors: this.welcomeEditors, error: undefined });
            sock.send(encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(this.ydoc)));
            this.sendAwareness(true);
            this.joinedOnce();
          }
        } else if (m.type === "checkpoint") {
          if (this.expectFreshState) {
            // The server's document is still on its way; so is everything this save covers.
            if (this.welcomed) this.welcomed = { ...this.welcomed, base: m.base, hash: m.hash };
            return;
          }
          this.base = { ref: m.base };
          this.baseHash = m.hash ?? this.currentHash();
          this.counts.checkpoints++;
          const dirty = this.isDirty();
          // Only a save of exactly our text proves that a refused update arrived after all.
          if (m.hash && !dirty) {
            clearTimeout(this.resyncTimer);
            this.resyncTimer = undefined;
            this.resyncAttempts = 0;
          }
          if (!dirty) {
            this.saved = { title: this.title, text: this.text.toString() };
            this.savedFields = snapshotStructuredFields(this.ydoc);
            this.recordSnap(this.baseHash, this.saved.title, this.saved.text, this.savedFields);
            this.clearCopy();
          } else if (m.hash) {
            const matched = this.recentSnaps.get(m.hash);
            if (matched) {
              this.saved = { title: matched.title, text: matched.text };
              this.savedFields = matched.fields;
            }
          }
          this.set({ saveError: undefined, dirty });
        } else if (m.type === "editors") {
          this.set({ editors: Math.max(1, m.editors) });
        } else if (m.type === "error") {
          this.set({ saveError: m.message });
          if (m.status === 429 || m.status === 503 || m.status === 413) {
            this.scheduleResync();
          }
        }
        return;
      }
      if (frame.kind === "sync") {
        if (frame.subtag === WS_SYNC_STEP1) {
          if (this.expectFreshState || this.discarding) return;
          const diff = Y.encodeStateAsUpdate(this.ydoc, frame.payload);
          this.pending = [];
          if (diff.length > 2) sock.send(encodeWsSync(WS_SYNC_STEP2, diff));
          this.reportSave();
        } else if (frame.subtag === WS_SYNC_STEP2) {
          if (this.expectFreshState) {
            this.expectFreshState = false;
            // Capture any unsaved local edits (since last durable checkpoint) BEFORE replacing ydoc
            // on a new server lineage (e.g. after a server crash/restart) so zero keystrokes are lost.
            const hadDoc = Boolean(this.ydoc);
            const localTitle = hadDoc ? this.title : "";
            const localText = hadDoc ? this.text.toString() : "";
            const localFields = hadDoc ? snapshotStructuredFields(this.ydoc) : undefined;
            const snaps = new Map(this.recentSnaps);
            const unsent = this.pending.length > 0;
            this.pending = [];
            this.makeDoc(frame.payload);
            this.adoptWelcome();
            // The common ancestor: the server's own text if we held it once (it may be ahead of the
            // last save), else the last save.
            const matchedBase = snaps.get(this.currentHash()) ?? snaps.get(this.baseHash);
            const baseTitle = matchedBase?.title ?? this.saved?.title ?? "";
            const baseText = matchedBase?.text ?? this.saved?.text ?? "";
            const baseFields = matchedBase ? matchedBase.fields : this.savedFields;
            const hasLocalEdits =
              hadDoc &&
              (unsent ||
                localTitle !== baseTitle ||
                localText !== baseText ||
                structuredFieldsDiffer(baseFields, localFields));
            const serverTitle = this.title;
            const serverText = this.text.toString();
            const serverFields = snapshotStructuredFields(this.ydoc);
            // Text and form answers can't be merged, so offer unsaved work for recovery instead.
            if (hasLocalEdits && Boolean(serverFields) !== Boolean(localFields)) {
              this.keepAside({ title: localTitle, text: localText, fields: localFields }, { title: baseTitle, text: baseText, fields: baseFields });
            }
            this.saved = this.synced = { title: serverTitle, text: serverText };
            this.savedFields = serverFields;
            if (!this.baseHash) this.baseHash = this.currentHash();
            this.recordCurrentSnap();

            if (hasLocalEdits) {
              let merged = false;
              const retitle = localTitle !== baseTitle && serverTitle === baseTitle && localTitle !== serverTitle;
              const textEdits = !serverFields && !localFields ? threeWay(baseText, serverText, localText) : [];
              this.ydoc.transact(() => {
                if (retitle) {
                  this.meta.set("title", localTitle);
                  merged = true;
                }
                if (serverFields && localFields) {
                  if (mergeStructuredFields(this.ydoc, baseFields, serverFields, localFields)) merged = true;
                } else if (textEdits.length) {
                  applyToText(this.text, textEdits);
                  merged = true;
                }
              }, "reconnect-merge");
              if (merged) this.counts.merges++;
            }

            this.joined = true;
            this.flush();
            this.set({ online: true, editors: this.welcomeEditors, dirty: this.isDirty(), error: undefined });
            this.sendAwareness(true);
            this.joinedOnce();
          } else {
            if (frame.payload.length > 2) Y.applyUpdate(this.ydoc, frame.payload, "remote");
            if (!this.pending.length) this.synced = { title: this.title, text: this.text.toString() };
          }
        } else if (frame.subtag === WS_SYNC_UPDATE) {
          if (this.expectFreshState) return;
          if (frame.payload.length > 2) Y.applyUpdate(this.ydoc, frame.payload, "remote");
          if (!this.pending.length) this.synced = { title: this.title, text: this.text.toString() };
        }
        return;
      }
      if (frame.kind === "awareness") {
        if (!this.expectFreshState) applyAwarenessUpdate(this.awareness, frame.payload, "remote");
      }
    });

    sock.addEventListener("close", (ev) => {
      if (this.ws !== sock) return;
      this.ws = undefined;
      this.joined = false;
      clearTimeout(this.resyncTimer);
      this.resyncTimer = undefined;
      this.resyncAttempts = 0;
      if (ev.code === 4009) {
        // Shared draft was discarded: reset lineage and local baselines so reconnect cleanly
        // reseeds from the published page without merging back discarded edits.
        this.serverLineage = undefined;
        this.welcomed = undefined;
        this.pending = [];
        this.recentSnaps.clear();
        this.saved = { title: this.title, text: this.text.toString() };
        this.savedFields = snapshotStructuredFields(this.ydoc);
        this.clearCopy();
      }
      this.clearRemoteAwareness();
      this.set({ online: false, editors: 1 });
      if (!this.closed) {
        const delay = ev.code === 4009 ? 100 : Math.min(15_000, 500 * 2 ** this.reconnectAttempts++);
        this.reconnectTimer = setTimeout(() => this.connectSocket(), delay);
      }
    });

    sock.addEventListener("error", () => {
      // close event handles reconnect backoff cleanly.
    });
  }

  private makeDoc(state: Uint8Array) {
    const old = this.awareness?.getLocalState();
    this.awareness?.destroy();
    this.ydoc?.destroy();
    this.ydoc = new Y.Doc();
    Y.applyUpdate(this.ydoc, state, "remote");
    this.text = this.ydoc.getText("markdown");
    this.meta = this.ydoc.getMap("meta");
    this.fields = this.ydoc.getMap("fields");
    this.awareness = new Awareness(this.ydoc);
    this.awareness.setLocalState({
      ...(old ?? {}),
      cursor: null,
      titleHead: null,
      session: this.session,
      editor: true,
      user: { name: this.me.name, color: colorOf(this.me.id), colorLight: colorOf(this.me.id) + "33" },
    });
    this.ydoc.on("update", (u: Uint8Array, origin: any) => {
      this.lastChange = Date.now();
      if (origin !== "remote") {
        this.pending.push(u);
        this.counts.updates++;
        this.scheduleFlush();
      } else if (!this.pending.length) {
        this.synced = { title: this.title, text: this.text.toString() };
      }
    });
    this.heard.clear();
    this.awareness.on("update", ({ added, updated, removed }: any, origin: any) => {
      if (origin === "local" && [...added, ...updated, ...removed].includes(this.ydoc.clientID)) this.sendAwareness();
      if (origin === "remote") {
        for (const id of [...added, ...updated]) this.heard.set(id, Date.now());
        for (const id of removed) this.heard.delete(id);
      }
      this.updateEditorCount();
    });
    this.set({ generation: this.state.generation + 1 });
  }

  /** Leave the doc: flush pending WS updates and close; server persists automatically on close. */
  async leave(_hidden = false) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.flushTimer);
    clearTimeout(this.resyncTimer);
    clearTimeout(this.sendAwarenessTimer);
    clearInterval(this.tickTimer);
    clearTimeout(this.refreshTimer);
    if (this.ydoc && !this.discarded) {
      if (this.isDirty()) {
        this.localAt = 0;
        this.writeCopy(true, Date.now());
      }
      if (!this.discarding && this.joined && this.ws?.readyState === WebSocket.OPEN && this.pending.length) {
        try {
          this.ws.send(encodeWsSync(WS_SYNC_UPDATE, Y.mergeUpdates(this.pending)));
          this.pending = [];
        } catch {}
      }
    }
    if (this.ws?.readyState === WebSocket.OPEN && this.awareness && this.ydoc) {
      try {
        removeAwarenessStates(this.awareness, [this.ydoc.clientID], "leave");
        this.ws.send(encodeWsAwareness(encodeAwarenessUpdate(this.awareness, [this.ydoc.clientID])));
      } catch {}
    }
    this.closeSocket();
    this.offs.forEach((f) => f());
    this.awareness?.destroy();
    this.ydoc?.destroy();
  }

  private scheduleFlush() {
    if (this.closed || this.flushTimer) return;
    this.flushTimer = setTimeout(() => { this.flushTimer = undefined; this.flush(); }, BATCH_MS);
  }

  private scheduleResync() {
    if (this.closed || !this.joined || this.resyncTimer) return;
    const delay = Math.min(10_000, 500 * 2 ** Math.min(5, this.resyncAttempts++));
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = undefined;
      this.resync();
    }, delay);
  }

  /** Exchange state vectors: the server answers with its own, and we send what it lacks. */
  private resync() {
    if (this.closed || !this.joined || this.ws?.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(encodeWsSync(WS_SYNC_STEP1, Y.encodeStateVector(this.ydoc)));
    } catch {}
  }

  private flush() {
    if (this.closed || this.discarding || !this.joined || !this.pending.length) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const merged = Y.mergeUpdates(this.pending);
    this.pending = [];
    this.recordCurrentSnap();
    try {
      this.ws.send(encodeWsSync(WS_SYNC_UPDATE, merged));
      this.synced = { title: this.title, text: this.text.toString() };
    } catch {
      this.pending.unshift(merged);
    }
  }

  private sendAwareness(immediate = false) {
    if (this.closed || !this.awareness || !this.ydoc) return;
    const emit = () => {
      this.sendAwarenessTimer = undefined;
      if (this.closed || this.ws?.readyState !== WebSocket.OPEN || !this.awareness.getLocalState()) return;
      try {
        this.ws.send(encodeWsAwareness(encodeAwarenessUpdate(this.awareness, [this.ydoc.clientID])));
      } catch {}
    };
    if (immediate) { emit(); return; }
    if (this.sendAwarenessTimer) return;
    this.sendAwarenessTimer = setTimeout(emit, AWARENESS_MS);
  }

  private clearRemoteAwareness() {
    if (!this.awareness || !this.ydoc) return;
    const remote = [...this.awareness.getStates().keys()].filter((id) => id !== this.ydoc.clientID);
    this.heard.clear();
    if (remote.length) removeAwarenessStates(this.awareness, remote, "offline");
  }

  private updateEditorCount() {
    if (!this.awareness || !this.ydoc) return;
    if (!this.joined) {
      this.set({ editors: 1 });
      return;
    }
    const people = new Set([this.me.id]);
    for (const [id, s] of this.awareness.getStates()) {
      if (id === this.ydoc.clientID || !s?.editor) continue;
      people.add(s.user?.who ?? s.session ?? String(id));
    }
    this.set({ editors: people.size });
  }

  private currentHash() {
    const structured = readStructuredDoc(this.ydoc);
    return docHash(this.title, structured ? "" : this.text.toString(), structured);
  }

  private isDirty() {
    return this.currentHash() !== this.baseHash;
  }

  private reviewMarkdown() {
    return readableStructuredDoc(this.ydoc) ?? this.text.toString();
  }

  private tick() {
    if (this.closed || !this.ydoc) return;
    const now = Date.now();
    if (this.joined && now - this.renewedAt >= RENEW_MS) {
      this.renewedAt = now;
      this.awareness.setLocalState(this.awareness.getLocalState());
    }
    const gone = [...this.awareness.getStates().keys()].filter(
      (id) => id !== this.ydoc.clientID && now - (this.heard.get(id) ?? 0) > ALIVE_MS,
    );
    if (gone.length) removeAwarenessStates(this.awareness, gone, "gone");
    const dirty = this.isDirty();
    // Remember text that others typed, too: after a restart the server may come back with it.
    if (this.lastChange > this.snappedAt) { this.snappedAt = this.lastChange; this.recordCurrentSnap(); }
    this.updateEditorCount();
    const changed = this.normHash() !== this.publishedHash;
    this.set({
      dirty,
      changed,
      saveError: dirty ? this.state.saveError : undefined,
      published: this.page.status !== "preliminary" && !dirty && !changed,
      online: this.joined && this.ws?.readyState === WebSocket.OPEN,
    });
    if (!dirty) {
      this.saved = { title: this.title, text: this.text.toString() };
      this.savedFields = snapshotStructuredFields(this.ydoc);
    }
    this.writeCopy(dirty, now);
  }

  private async ensureBase() {
    if (this.base.text != null) return;
    const ref = this.base.ref;
    const r = await fhirRequest("GET", ref);
    if (!r.ok) throw new FhirError(r.status, r.json);
    const p = compositionToPage(r.json);
    if (this.base.ref !== ref) return;
    const txt = dataOn(p.raw) ? "" : toText(p);
    this.base = p.draftOf ? { ref, draft: p, title: p.title, text: txt } : { ref, page: p, title: p.title, text: txt };
  }

  /**
   * Send all typing to the live room before saving it ourselves, so that the room can tell that it has
   * everything in that save. Returns the connection it went over, if there is one.
   */
  private async sendToRoom(): Promise<WebSocket | undefined> {
    for (let waited = 0; this.serverLineage && !this.joined && !this.closed; waited += BATCH_MS) {
      if (waited >= JOIN_WAIT_MS) throw new Error("The connection to the shared draft was lost. Your edits are kept in this browser. Try again once it is back.");
      await new Promise((r) => setTimeout(r, BATCH_MS));
    }
    this.flush();
    return this.joined && !this.pending.length ? this.ws : undefined;
  }

  /**
   * Tell the room about a version we saved, after everything in it went over the same connection. Until
   * then the room can't tell typing that is still on its way from text that was removed since.
   */
  private reportSave() {
    const { saveToReport: save, ws } = this;
    if (!save || save.lineage !== this.serverLineage || !this.joined || ws?.readyState !== WebSocket.OPEN) return;
    try { ws.send(encodeWsMeta({ type: "checkpoint", base: save.ref })); } catch {}
  }

  /** Explicit checkpoint (used before Review/Publish); routine saves are handled server-side. */
  checkpoint(): Promise<void> {
    if (this.savingP) return this.savingP.then(() => (this.isDirty() ? this.checkpoint() : undefined));
    this.savingP = (async () => {
      this.set({ saving: true });
      try {
        for (let tries = 0; tries < 4; tries++) {
          await this.ensureBase();
          const sentTo = await this.sendToRoom();
          // Everything this save covers, taken before waiting: typing goes on meanwhile, and only
          // what was sent may become the baseline that recovery compares with.
          const title = this.title, text = this.text.toString(), hash = this.currentHash();
          const fields = snapshotStructuredFields(this.ydoc), lineage = this.lineage;
          if (hash === this.baseHash) return;
          try {
            const content = readStructuredDoc(this.ydoc)
              ? { ...fromText(this.page, title, text), ...structuredDocToContent(this.ydoc) }
              : fromText(this.page, title, text);
            const d = await saveDraft(this.page, content, this.base.draft, lineage);
            this.counts.checkpoints++;
            this.saveToReport = { ref: refOf(d), lineage };
            // On another connection, wait until it has synced (below, at WS_SYNC_STEP1).
            if (sentTo && sentTo === this.ws) this.reportSave();
            // The room started again, or already reported a later save: compare with that one.
            if (this.lineage !== lineage || newerThan(this.base.ref, d)) continue;
            this.base = { ref: refOf(d), draft: d, title, text };
            this.baseHash = hash;
            this.saved = { title, text };
            this.savedFields = fields;
            this.set({ saveError: undefined });
            if (!this.isDirty()) this.clearCopy();
            return;
          } catch (e) {
            if (e instanceof FhirError && (e.status === 409 || e.status === 412)) { await this.refresh(); continue; }
            throw e;
          }
        }
        throw new Error("The draft is changing too quickly to save. Stoke will retry.");
      } catch (e) {
        this.set({ saveError: (e as Error).message });
        throw e;
      } finally { this.savingP = undefined; this.set({ saving: false }); }
    })();
    return this.savingP;
  }

  private refreshSoon(ms = 300) {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => { this.readPage().catch(() => {}); }, ms);
  }

  private async readPage() { this.setPage(await getPage(this.pageId)); }
  private setPage(page: Page) {
    this.page = page;
    const sData = dataOn(page.raw);
    if (sData) {
      const sur = structuredSurrounding(page);
      this.publishedHash = docHash(page.title.trim(), "", { data: sData, before: sur.before, after: sur.after });
    } else {
      this.publishedHash = docHash(page.title.trim(), toText(page));
    }
    this.set({ pageVersion: page.versionId });
  }

  private normHash() {
    const structured = readStructuredDoc(this.ydoc);
    if (structured) {
      return docHash(this.title.trim() || this.page.title, "", structured);
    }
    const title = this.title, text = this.text.toString(), key = hashText(title, text);
    if (this.normMemo.key !== key) {
      this.normMemo = {
        key,
        hash: hashText(
          title.trim() || this.page.title,
          text.includes("<!-- stoke-document ") ? text : toText({ sections: markdownToSections(text) } as any),
        ),
      };
    }
    return this.normMemo.hash;
  }

  /** Read the saved draft (or page); adopt our own lineage's save, merge anyone else's. */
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
    const latestStructured = dataOn(latest.raw);
    if (latestStructured) {
      const sur = structuredSurrounding(latest);
      const ours = draft && lineageOf(draft) === this.lineage;
      if (!ours && readStructuredDoc(this.ydoc)) {
        await this.ensureBase();
        const was = this.base.draft ?? this.base.page;
        const data = was && dataOn(was.raw);
        if (data) {
          mergeIntoStructuredDoc(this.ydoc, { data, ...structuredSurrounding(was) }, { data: latestStructured, ...sur }, "merge");
          if (latest.title !== was.title && this.title === was.title) this.meta.set("title", latest.title);
          this.counts.merges++;
        }
      }
      this.base = draft ? { ref, draft, title: draft.title, text: "" } : { ref, page, title: page.title, text: "" };
      this.baseHash = docHash(latest.title, "", { data: latestStructured, before: sur.before, after: sur.after });
      return;
    }
    const latestText = toText(latest);
    if (draft && lineageOf(draft) === this.lineage) {
      this.base = { ref, draft, title: draft.title, text: latestText };
      this.baseHash = hashText(draft.title, latestText);
      return;
    }
    await this.ensureBase();
    const base = this.base;
    const edits = threeWay(base.text!, this.text.toString(), latestText);
    const retitle = latest.title !== base.title && this.title === base.title;
    if (edits.length || retitle) {
      this.ydoc.transact(() => {
        applyToText(this.text, edits);
        if (retitle) this.meta.set("title", latest.title);
      }, "merge");
      this.counts.merges++;
    }
    this.base = draft ? { ref, draft, title: draft.title, text: latestText } : { ref, page, title: page.title, text: latestText };
    this.baseHash = hashText(latest.title, latestText);
  }

  async review(): Promise<Publication> {
    await this.checkpoint();
    await this.ensureBase();
    const page = await getPage(this.pageId);
    this.setPage(page);
    const draft = this.base.draft;
    if (!draft || this.isDirty()) throw new Error("The draft is still changing. Review it again once it has saved.");
    return { page, draft, title: this.title, markdown: this.reviewMarkdown() };
  }

  async publish(review: Publication, summary?: string): Promise<Page> {
    if (review.markdown !== this.reviewMarkdown() || review.title !== this.title || review.page.id !== this.pageId) {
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

  /** What restoreVersion would leave in the draft, for review. Throws if it can't be restored. */
  previewRestore(prior: Page, form?: Questionnaire): { title: string; markdown: string } {
    const cur = readStructuredDoc(this.ydoc);
    if (!cur) return { title: prior.title, markdown: toText(prior) };
    const answers = restorableAnswers(cur.data, prior, form, fieldRepeats(this.ydoc));
    const item = cur.data.qr.item.map((i: any) => {
      const { answer: _a, ...rest } = i;
      const answer = answers.get(i.linkId) ?? i.answer ?? [];
      return answer.length ? { ...rest, answer } : rest;
    });
    return { title: prior.title, markdown: cur.before + readingMarkdown({ ...cur.data, qr: { ...cur.data.qr, item } }) + cur.after };
  }

  restoreVersion(prior: Page, expected: { title: string; markdown: string }, form?: Questionnaire) {
    if (prior.id !== this.pageId || expected.title !== this.title || expected.markdown !== this.reviewMarkdown()) {
      throw new Error("The shared draft changed. Reopen the version before restoring.");
    }
    const currentStructured = readStructuredDoc(this.ydoc);
    if (currentStructured) {
      const answers = restorableAnswers(currentStructured.data, prior, form, fieldRepeats(this.ydoc));
      this.ydoc.transact(() => {
        for (const [linkId, answer] of answers) {
          const raw = this.fields.get(linkId);
          if (raw instanceof Y.Text) {
            const cur = raw.toString();
            applyToText(raw, threeWay(cur, cur, answer[0]?.valueString ?? ""));
          } else {
            setAnswers(this.ydoc, linkId, answer);
          }
        }
        this.setTitle(prior.title);
      });
      return;
    }
    const edits = threeWay(expected.markdown, expected.markdown, toText(prior));
    this.ydoc.transact(() => {
      applyToText(this.text, edits);
      this.setTitle(prior.title);
    });
  }

  async discard() {
    if (this.closed || this.discarding) throw new Error("This editing session is already closing.");
    this.discarding = true;
    try {
      await this.savingP?.catch(() => {});
      // Nothing is sent meanwhile (flush), but unsent typing stays queued in case this fails.
      const d = await getDraft(this.pageId);
      if (d) await discardDraft(d);
      this.discarded = true;
      this.pending = [];
    } catch (e) {
      this.discarding = false;
      this.scheduleFlush();
      this.resync();
      throw e;
    }
    this.discarding = false;
    this.clearCopy();
    await this.leave();
  }
  fail(error: string) { this.set({ ready: true, error }); }

  // ---------- offline crash recovery on this device ----------
  private async readCopies() {
    const active = await activeSlots(this.copyKey);
    if (this.closed) return;
    try {
      const currentFields = fieldsToRecord(this.ydoc ? snapshotStructuredFields(this.ydoc) : this.savedFields);
      const current = this.ydoc
        ? { title: this.title, text: this.text.toString(), ...(currentFields ? { fields: currentFields } : {}) }
        : { ...this.saved, ...(currentFields ? { fields: currentFields } : {}) };
      this.copies = recoveryCopies(localStorage, this.copyPrefix, active, current);
      this.updateCopies();
    } catch {}
  }
  private updateCopies() {
    this.set({ restore: this.copies.length ? this.copies.map(({ key, at }) => ({ key, at })) : undefined });
  }
  private writeCopy(dirty: boolean, now: number) {
    if (!dirty) { if (this.localAt) this.clearCopy(); return; }
    if (this.state.storageFailed ? now - this.localAt < 2000 :
        now - this.localAt < 500 || this.lastChange < this.localAt) return;
    this.saveCopy(this.title, this.text.toString(), now, snapshotStructuredFields(this.ydoc));
  }
  private saveCopy(title: string, text: string, now: number, fields?: FieldSnapshot) {
    try {
      const serFields = fieldsToRecord(fields);
      const serBaseFields = fieldsToRecord(this.savedFields);
      localStorage.setItem(this.copyKey, JSON.stringify({
        text, title, baseText: this.base.text ?? this.saved.text,
        baseTitle: this.base.title ?? this.saved.title,
        ...(serFields ? { fields: serFields } : {}),
        ...(serBaseFields ? { baseFields: serBaseFields } : {}),
        at: now,
      }));
      this.localAt = now;
      if (this.state.storageFailed) this.set({ storageFailed: false });
      return true;
    } catch { this.localAt = now; this.set({ storageFailed: true }); return false; }
  }
  /** Keep unsaved work that no longer fits the draft as a copy of its own, which the editor offers to restore. */
  private keepAside(mine: RecentSnap, base: RecentSnap) {
    const fields = fieldsToRecord(mine.fields), baseFields = fieldsToRecord(base.fields);
    try {
      localStorage.setItem(`${this.copyPrefix}:${randomId()}`, JSON.stringify({
        title: mine.title, text: mine.text, baseTitle: base.title, baseText: base.text,
        ...(fields ? { fields } : {}), ...(baseFields ? { baseFields } : {}),
        at: Date.now(),
      }));
    } catch { this.set({ storageFailed: true }); }
    void this.readCopies();
  }
  private clearCopy() {
    if (this.state.storageFailed) this.set({ storageFailed: false });
    this.localAt = 0;
    try { localStorage.removeItem(this.copyKey); } catch {}
  }
  previewCopy(key = this.copies[0]?.key) {
    const c = this.copies.find((copy) => copy.key === key);
    if (!c) return;
    const title = this.title;
    const mergedTitle = c.title !== c.baseTitle ? c.title : title;
    const currentFields = snapshotStructuredFields(this.ydoc);
    if (c.fields && currentFields) {
      const text = this.reviewMarkdown();
      const clone = new Y.Doc();
      try {
        Y.applyUpdate(clone, Y.encodeStateAsUpdate(this.ydoc));
        mergeStructuredFields(clone, recordToFields(c.baseFields), currentFields, recordToFields(c.fields)!);
        const merged = readableStructuredDoc(clone) ?? text;
        return { copy: c, text, title, edits: [] as Edit[], merged, mergedTitle, structured: true as const };
      } finally {
        clone.destroy();
      }
    }
    const text = currentFields ? this.reviewMarkdown() : this.text.toString();
    if (c.fields || currentFields) {
      // The draft changed between form and free text since. Answers can still be added as text.
      const before = recordToFields(c.baseFields);
      const mine = [...recordToFields(c.fields) ?? []]
        .filter(([id, f]) => JSON.stringify(before?.get(id)?.value) !== JSON.stringify(f.value))
        .map(([, f]) => (typeof f.value === "string" ? f.value : f.value.map((a) => answerText(a)).join(", ")))
        .filter(Boolean);
      const insert = mine.length ? (text ? "\n\n" : "") + mine.join("\n\n") : "";
      const edits: Edit[] = insert ? [{ from: text.length, to: text.length, insert }] : [];
      return { copy: c, text, title, edits, merged: c.fields ? applyEdits(text, edits) : c.text, mergedTitle, structured: Boolean(currentFields) };
    }
    const edits = c.text === text ? [] : threeWay(c.baseText, text, c.text);
    return { copy: c, text, title, edits, merged: applyEdits(text, edits), mergedTitle, structured: false as const };
  }
  async resolveCopy(keep: boolean, preview: NonNullable<ReturnType<CoSession["previewCopy"]>>): Promise<"done" | "missing" | "changed" | "storage" | "active" | "format"> {
    return this.applyCopy(keep, preview);
  }
  private applyCopy(keep: boolean, preview: NonNullable<ReturnType<CoSession["previewCopy"]>>) {
    if (this.closed) return "missing";
    const { copy } = preview;
    if (keep && (preview.title !== this.title || preview.text !== this.reviewMarkdown())) return "changed";
    // A form has no place for free text.
    if (keep && !copy.fields && readStructuredDoc(this.ydoc)) return "format";
    try {
      const current = JSON.parse(localStorage.getItem(copy.key) ?? "null");
      if (!current || !this.copies.includes(copy) || current.at !== copy.at ||
          current.title !== copy.title || current.text !== copy.text ||
          JSON.stringify(current.fields ?? null) !== JSON.stringify(copy.fields ?? null)) {
        void this.readCopies();
        return "missing";
      }
      if (keep) {
        if (preview.structured && copy.fields) {
          const curFields = snapshotStructuredFields(this.ydoc);
          if (curFields) {
            this.ydoc.transact(() => {
              mergeStructuredFields(this.ydoc, recordToFields(copy.baseFields), curFields, recordToFields(copy.fields)!);
              if (preview.mergedTitle !== this.title) this.meta.set("title", preview.mergedTitle);
            }, "merge");
          }
          if (this.isDirty() && !this.saveCopy(this.title, this.text.toString(), Date.now(), snapshotStructuredFields(this.ydoc))) {
            return "storage";
          }
        } else {
          if (hashText(preview.mergedTitle, preview.merged) !== this.baseHash &&
              !this.saveCopy(preview.mergedTitle, preview.merged, Date.now())) return "storage";
          this.ydoc.transact(() => {
            applyToText(this.text, preview.edits);
            if (preview.mergedTitle !== this.title) this.meta.set("title", preview.mergedTitle);
          }, "merge");
        }
      }
      localStorage.removeItem(copy.key);
    } catch { return "storage"; }
    this.copies = this.copies.filter((c) => c !== copy);
    this.updateCopies();
    return "done";
  }
}
