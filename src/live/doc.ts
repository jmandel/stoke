// Co-editing messages (docs/realtime-design.md, section 5): the motion of a shared text between
// saves. Shared by the proxy (src/live/server/docs.ts), the browser (src/wiki/coedit.ts),
// scripts/test-proxy.ts, scripts/conformance.ts (the CodeSystem) and the agent guide.
//
// A doc is one long text of one resource. Wiki pages: the page's shared draft, doc id
// `Composition/<page id>-draft`, holding the whole page as one Markdown text (Y.Text "markdown")
// and its title (Y.Map "meta", key "title"). The CRDT is Yjs; its state is never stored.
//
// A doc message is a FHIR message Bundle (type message) sent to POST /fhir/$process-message:
//   entry[0] MessageHeader: eventCoding = CS_DOC|join|update|awareness|checkpoint, source (the tab
//            or agent instance), sender (stamped by the proxy), focus -> entry[1]
//   entry[1] Parameters (fullUrl urn:uuid:…):
//     doc       valueString         the doc id, e.g. Composition/<page id>-draft (required)
//     session   valueString         a random id per tab or agent instance (required)
//     lineage   valueString         which CRDT history the sender's copy belongs to (required): a
//                                   random id made when a copy is seeded from saved text
//     base      valueString         the saved version the session's text last matched, as a
//                                   versioned reference: Composition/<id>-draft/_history/<n>, or
//                                   Composition/<page id>/_history/<n> when there is no draft
//     update    valueBase64Binary   update: a Yjs update; join: the sender's whole Yjs state;
//                                   awareness: a y-protocols awareness update (one client)
//     state     valueBase64Binary   join: the sender's Yjs state vector
//     hash      valueString         checkpoint: hashText() of the saved title and text
//     who, via  valueReference      stamped by the proxy (anything sent is replaced)
//
// join        Answered with the session: lineage, base, update (what the sender lacks), state
//             (the session's state vector), awareness (one per other editor) and fresh = true when
//             the sender's copy started the session. A join with another lineage than the
//             session's gets the session's state to start over from (merging its own unsent
//             typing as text).
// update      Fanned out to everyone on the doc; merged into the session's state.
// awareness   Cursor, selection and name (the proxy stamps user.name); fanned out; the latest per
//             editor is kept for joiners. A null state means the editor left.
// checkpoint  The session's text was saved as `base` (or an outside change was merged and `base`
//             adopted). Fanned out; joiners get the latest base.
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import { NS } from "../model";

/** Native WebSocket binary frame tags for /ws/doc/<docId>. */
export const WS_MSG_SYNC = 0;
export const WS_MSG_AWARENESS = 1;
export const WS_MSG_META = 2;
/** Sync subtags: 0 = state vector, 1 = full/diff state update, 2 = incremental update. */
export const WS_SYNC_STEP1 = 0;
export const WS_SYNC_STEP2 = 1;
export const WS_SYNC_UPDATE = 2;

export type DocWsMeta =
  | { type: "welcome"; lineage: string; base?: string; hash?: string; editors: number }
  | { type: "checkpoint"; base: string; hash?: string }
  | { type: "editors"; editors: number }
  | { type: "error"; status?: number; message: string };

export function encodeWsSync(subtag: 0 | 1 | 2, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, WS_MSG_SYNC);
  encoding.writeVarUint(enc, subtag);
  encoding.writeVarUint8Array(enc, payload);
  return encoding.toUint8Array(enc) as Uint8Array<ArrayBuffer>;
}

export function encodeWsAwareness(payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, WS_MSG_AWARENESS);
  encoding.writeVarUint8Array(enc, payload);
  return encoding.toUint8Array(enc) as Uint8Array<ArrayBuffer>;
}

export function encodeWsMeta(meta: DocWsMeta): Uint8Array<ArrayBuffer> {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, WS_MSG_META);
  encoding.writeVarString(enc, JSON.stringify(meta));
  return encoding.toUint8Array(enc) as Uint8Array<ArrayBuffer>;
}

export type DecodedWsFrame =
  | { kind: "sync"; subtag: number; payload: Uint8Array }
  | { kind: "awareness"; payload: Uint8Array }
  | { kind: "meta"; meta: DocWsMeta };

export function decodeWsFrame(raw: Uint8Array | ArrayBuffer): DecodedWsFrame | undefined {
  try {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    const dec = decoding.createDecoder(bytes);
    const tag = decoding.readVarUint(dec);
    if (tag === WS_MSG_SYNC) {
      return { kind: "sync", subtag: decoding.readVarUint(dec), payload: decoding.readVarUint8Array(dec) };
    }
    if (tag === WS_MSG_AWARENESS) {
      return { kind: "awareness", payload: decoding.readVarUint8Array(dec) };
    }
    if (tag === WS_MSG_META) {
      return { kind: "meta", meta: JSON.parse(decoding.readVarString(dec)) as DocWsMeta };
    }
  } catch {
    return undefined;
  }
}

export const CS_DOC = `${NS}/CodeSystem/doc`;
export const DOC_CODES = ["join", "update", "awareness", "checkpoint"] as const;
export type DocCode = (typeof DOC_CODES)[number];
export const DOC_DISPLAY: Record<DocCode, string> = { join: "Join", update: "Update", awareness: "Awareness", checkpoint: "Checkpoint" };
export const DOC_DEFINITION: Record<DocCode, string> = {
  join: "The sender opens the doc: it sends its state and state vector, and is answered with the session's state, base and the other editors' awareness.",
  update: "A Yjs update to the doc's text, fanned out to everyone editing it.",
  awareness: "The sender's cursor, selection and name (y-protocols awareness); a null state means it left.",
  checkpoint: "The doc's text was saved (or an outside change merged); base names that version.",
};
export const DOC_PARAMS = ["doc", "session", "lineage", "base", "update", "state", "hash", "who", "via", "structuredPages"];
/** Doc ids this server co-edits: a wiki page's draft. */
export const DOC_RE = /^Composition\/[A-Za-z0-9.-]{1,58}-draft$/;
export const BASE_RE = /^Composition\/[A-Za-z0-9.-]{1,64}\/_history\/[0-9]{1,9}$/;
export const LINEAGE_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** Typing allowance per account or token: a burst, then one message per DOC_REFILL_MS (separate from presence's). */
export const DOC_BURST = 200, DOC_REFILL_MS = 40;
/** Bytes per message (a join carries the whole state, so a long page fits). */
export const DOC_MAX_BYTES = 512_000;

export interface DocInput {
  code: DocCode; doc: string; session: string; lineage: string;
  structuredPages?: boolean;
  base?: string; update?: Uint8Array; state?: Uint8Array; hash?: string;
  /** The tab or agent instance, for MessageHeader.source.name. */
  source?: string;
}
export interface DocMessage extends Omit<DocInput, "update" | "state"> {
  update?: Uint8Array; state?: Uint8Array;
  who?: string; whoName?: string; via?: { device: string; label: string };
}

export function toBase64(u: Uint8Array): string {
  let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromBase64(s: string): Uint8Array {
  const b = atob(s);
  const u = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  return u;
}

const uuid = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`);

/** The message Bundle a client sends to POST /fhir/$process-message. */
export function docBundle(m: DocInput): any {
  const h = uuid(), p = uuid();
  return {
    resourceType: "Bundle", type: "message", timestamp: new Date().toISOString(),
    entry: [
      { fullUrl: `urn:uuid:${h}`, resource: {
        resourceType: "MessageHeader",
        eventCoding: { system: CS_DOC, code: m.code },
        source: { name: m.source ?? "Stoke client", endpoint: `urn:stoke:session:${m.session}` },
        focus: [{ reference: `urn:uuid:${p}` }],
      } },
      { fullUrl: `urn:uuid:${p}`, resource: {
        resourceType: "Parameters",
        parameter: [
          { name: "doc", valueString: m.doc },
          { name: "session", valueString: m.session },
          { name: "lineage", valueString: m.lineage },
          ...(m.structuredPages ? [{ name: "structuredPages", valueBoolean: true }] : []),
          ...(m.base ? [{ name: "base", valueString: m.base }] : []),
          ...(m.update ? [{ name: "update", valueBase64Binary: toBase64(m.update) }] : []),
          ...(m.state ? [{ name: "state", valueBase64Binary: toBase64(m.state) }] : []),
          ...(m.hash ? [{ name: "hash", valueString: m.hash }] : []),
        ],
      } },
    ],
  };
}

/** The Parameters of a message (or response) Bundle, by name (`all` for repeated ones). */
export function docParams(b: any) {
  const h = b?.entry?.[0]?.resource;
  const focus = h?.focus?.[0]?.reference;
  const params = (b?.entry?.find((e: any) => e.fullUrl === focus)?.resource ?? b?.entry?.[1]?.resource)?.parameter || [];
  const get = (n: string) => params.find((x: any) => x.name === n);
  const all = (n: string) => params.filter((x: any) => x.name === n);
  return { header: h, get, all };
}

/** Read a doc message Bundle (as fanned out by the proxy); undefined if it is not one. */
export function readDoc(b: any): DocMessage | undefined {
  if (b?.resourceType !== "Bundle" || b.type !== "message") return;
  const { header: h, get } = docParams(b);
  if (h?.resourceType !== "MessageHeader" || h.eventCoding?.system !== CS_DOC || !DOC_CODES.includes(h.eventCoding.code)) return;
  const b64 = (n: string) => { const v = get(n)?.valueBase64Binary; return typeof v === "string" ? fromBase64(v) : undefined; };
  const who = get("who")?.valueReference, via = get("via")?.valueReference;
  return {
    code: h.eventCoding.code, doc: get("doc")?.valueString, session: get("session")?.valueString, lineage: get("lineage")?.valueString,
    base: get("base")?.valueString, update: b64("update"), state: b64("state"), hash: get("hash")?.valueString,
    who: who?.reference?.replace(/^Practitioner\//, ""), whoName: who?.display,
    via: via?.reference ? { device: via.reference.replace(/^Device\//, ""), label: via.display ?? "agent" } : undefined,
    source: h.source?.name,
  };
}

/** A short hash of a saved title and text (FNV-1a), so editors can tell whether what they see is saved. */
export function hashText(title: string, text: string): string {
  let h = 0x811c9dc5;
  const s = `${title}\u0000${text}`;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return `${s.length.toString(36)}-${h.toString(36)}`;
}

/** The CodeSystem scripts/conformance.ts publishes. */
export const DOC_CONCEPTS = DOC_CODES.map((code) => ({ code, display: DOC_DISPLAY[code], definition: DOC_DEFINITION[code] }));
