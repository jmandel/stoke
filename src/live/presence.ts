// Presence messages (docs/realtime-design.md, "Presence"): who is viewing or editing what.
// Shared by the proxy (src/live/server/presence.ts), the browser (src/live/presenceClient.ts),
// scripts/conformance.ts (the CodeSystem) and the agent guide.
//
// A presence message is a FHIR message Bundle (type message), never stored:
//   entry[0] MessageHeader: eventCoding = CS_PRESENCE|viewing|editing|idle|left, source (the tab or
//            agent instance), sender (stamped by the proxy: the Practitioner), focus -> entry[1]
//   entry[1] Parameters (fullUrl urn:uuid:…), parameters:
//     who      valueReference Practitioner   stamped by the proxy (anything sent is replaced)
//     via      valueReference Device         stamped for agent tokens (display = the agent's label)
//     subject  valueReference               what is viewed or edited, e.g. Task/abc (required)
//     space    valueString                  the subject's space key (stamped by the proxy)
//     session  valueString                  a random id per tab or agent instance (required)
//     state    valueCode                    viewing | editing | idle | left (= the event code)
//     ttl      valueInteger                 seconds the message stays true (default 60, 5-300)
//     section  valueString                  optional: what part, e.g. "description" or a form linkId
// Bundle.timestamp is stamped by the proxy. A replayed message (late joiner) carries the ttl
// that remains, so a receiver always expires an entry `ttl` seconds after it arrives.
import { NS } from "../model";

export const CS_PRESENCE = `${NS}/CodeSystem/presence`;
export const PRESENCE_STATES = ["viewing", "editing", "idle", "left"] as const;
export type PresenceState = (typeof PRESENCE_STATES)[number];
export const PRESENCE_DISPLAY: Record<PresenceState, string> = { viewing: "Viewing", editing: "Editing", idle: "Idle", left: "Left" };
export const PRESENCE_DEFINITION: Record<PresenceState, string> = {
  viewing: "The sender has the subject open.",
  editing: "The sender has an editor open on the subject (the section parameter says which part). Advisory: saves are still guarded by versions.",
  idle: "The sender still has the subject open, but not in front of them (a hidden tab).",
  left: "The sender closed or navigated away from the subject.",
};
/** Seconds: what clients send by default, and the limits the proxy accepts. */
export const PRESENCE_TTL = 60, TTL_MIN = 5, TTL_MAX = 300;
/** How often a client re-sends its presence (well within the ttl). */
export const PRESENCE_HEARTBEAT_MS = 20_000;
/** Resource types presence may be about. */
export const PRESENCE_TYPES = ["Task", "Group", "Questionnaire", "QuestionnaireResponse", "Composition", "Basic"];
export const SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const SUBJECT_RE = new RegExp(`^(${PRESENCE_TYPES.join("|")})/[A-Za-z0-9.-]{1,64}$`);
/** Parameters a client may send (who, via and space are accepted but replaced by the proxy's stamp). */
export const PRESENCE_PARAMS = ["who", "via", "subject", "space", "session", "state", "ttl", "section"];

export interface PresenceInput {
  subject: string; session: string; state: PresenceState;
  ttl?: number; section?: string;
  /** The tab or agent instance, for MessageHeader.source.name. */
  source?: string;
}
/** A presence message as read back (from the stream). */
export interface PresenceInfo extends PresenceInput {
  who?: string; whoName?: string;
  via?: { device: string; label: string };
  space?: string; ttl: number; timestamp?: string;
}

const uuid = () => (globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`);

/** The message Bundle a client sends to POST /fhir/$process-message. */
export function presenceBundle(m: PresenceInput): any {
  const h = uuid(), p = uuid();
  return {
    resourceType: "Bundle", type: "message", timestamp: new Date().toISOString(),
    entry: [
      { fullUrl: `urn:uuid:${h}`, resource: {
        resourceType: "MessageHeader",
        eventCoding: { system: CS_PRESENCE, code: m.state },
        source: { name: m.source ?? "Stoke client", endpoint: `urn:stoke:session:${m.session}` },
        focus: [{ reference: `urn:uuid:${p}` }],
      } },
      { fullUrl: `urn:uuid:${p}`, resource: {
        resourceType: "Parameters",
        parameter: [
          { name: "subject", valueReference: { reference: m.subject } },
          { name: "session", valueString: m.session },
          { name: "state", valueCode: m.state },
          { name: "ttl", valueInteger: m.ttl ?? PRESENCE_TTL },
          ...(m.section ? [{ name: "section", valueString: m.section }] : []),
        ],
      } },
    ],
  };
}

/** Read a presence message Bundle (as sent by the proxy); undefined if it is not one. */
export function readPresence(b: any): PresenceInfo | undefined {
  if (b?.resourceType !== "Bundle" || b.type !== "message") return;
  const h = b.entry?.[0]?.resource;
  if (h?.resourceType !== "MessageHeader" || h.eventCoding?.system !== CS_PRESENCE) return;
  const focus = h.focus?.[0]?.reference;
  const params = b.entry.find((e: any) => e.fullUrl === focus)?.resource ?? b.entry[1]?.resource;
  if (params?.resourceType !== "Parameters") return;
  const get = (n: string) => (params.parameter || []).find((x: any) => x.name === n);
  const who = get("who")?.valueReference;
  const via = get("via")?.valueReference;
  const state = (get("state")?.valueCode ?? h.eventCoding.code) as PresenceState;
  if (!PRESENCE_STATES.includes(state)) return;
  return {
    subject: get("subject")?.valueReference?.reference, session: get("session")?.valueString, state,
    ttl: Number(get("ttl")?.valueInteger ?? PRESENCE_TTL),
    section: get("section")?.valueString,
    who: who?.reference?.replace(/^Practitioner\//, ""), whoName: who?.display,
    via: via?.reference ? { device: via.reference.replace(/^Device\//, ""), label: via.display ?? "agent" } : undefined,
    space: get("space")?.valueString, timestamp: b.timestamp, source: h.source?.name,
  };
}

/** The CodeSystem scripts/conformance.ts publishes. */
export const PRESENCE_CONCEPTS = PRESENCE_STATES.map((code) => ({ code, display: PRESENCE_DISPLAY[code], definition: PRESENCE_DEFINITION[code] }));
