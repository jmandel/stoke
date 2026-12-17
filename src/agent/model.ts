// Agent pivots (docs/agent-pivots.md): the shared vocabulary of agent tokens, their scopes and
// the "via agent" attribution. Pure: used by the proxy, the browser and the tests.
//
//   Token        -> Basic (code kind|agent-token): author = the owner (Practitioner), subject = its
//                   Device, complex extension agent-token (label, scope, created, expires, lastUsed,
//                   revoked, secretHash). The secret itself is never stored.
//   Bearer       -> "jft_<Basic id>.<secret>" in Authorization: Bearer …
//   The agent    -> Device (type device-type|agent, deviceName = the label, note.authorReference =
//                   the owner, identifier agent-token = the Basic id). One per token.
//   Attribution  -> every write made with a token gets a Provenance with agents
//                     author = the owner, performer = the Device (onBehalfOf the owner);
//                   Tasks, Communications and QuestionnaireResponses written with a token also
//                   carry the agent-via extension (Reference(Device) with the label as display),
//                   so lists can say "via agent" without a Provenance lookup per row.
import { CS_KIND, NS } from "../model";

export const EXT_AGENT = {
  /** On Basic (agent-token): the token's record. Complex: label, scope, created, expires, lastUsed, revoked, secretHash. */
  token: `${NS}/StructureDefinition/agent-token`,
  /** On Task, Communication, QuestionnaireResponse: the agent (Device) that wrote this version. Stamped by the proxy only. */
  via: `${NS}/StructureDefinition/agent-via`,
};
/** Provenance.agent: how the proxy established who the agent is (auth-method code). */
export const EXT_AUTH_METHOD = `${NS}/StructureDefinition/auth-method`;
export const CS_AUTH_METHOD = `${NS}/CodeSystem/auth-method`;
export type AuthMethod = "picked" | "github" | "token" | "anonymous" | "import";
export const AUTH_METHODS: { code: AuthMethod; display: string; definition: string }[] = [
  { code: "picked", display: "Picked account (unverified)", definition: "The request named an account with X-Stoke-Acting-As. Anyone may act as any account, so this is a claim, not a verified identity." },
  { code: "github", display: "GitHub sign-in", definition: "A GitHub sign-in session established the account." },
  { code: "token", display: "Agent token", definition: "An agent token (Authorization: Bearer jft_…) acting for its owner, within its scope." },
  { code: "anonymous", display: "Anonymous", definition: "No account: a submitted response to a public form." },
  { code: "import", display: "Importer", definition: "The server-side import credential (STOKE_IMPORT_SECRET), replaying another system's history (HL7 Jira) as the person who made each change, at the time they made it. Refused for everyone else." },
];
export const authMethodExtension = (m: AuthMethod) => {
  const x = AUTH_METHODS.find((a) => a.code === m)!;
  return { url: EXT_AUTH_METHOD, valueCoding: { system: CS_AUTH_METHOD, code: x.code, display: x.display } };
};
/** Device.type for an agent acting with a token. */
export const CS_DEVICE_TYPE = `${NS}/CodeSystem/device-type`;
/** Device.identifier system: the agent-token Basic id the Device belongs to. */
export const SYS_AGENT_TOKEN = `${NS}/sid/agent-token`;
export const AGENT_TOKEN_KIND = "agent-token";
export const AGENT_TOKEN_CODE = { system: CS_KIND, code: AGENT_TOKEN_KIND, display: "Agent token" };
export const TOKEN_PREFIX = "jft_";
export const DEFAULT_LIFETIME_DAYS = 365;
export const MAX_LIFETIME_DAYS = 365;
export const DEFAULT_LABEL = "Claude";
/** Stands in for the bearer token in prompt text until a token is created; replaced on copy. */
export const TOKEN_PLACEHOLDER = "<YOUR_TOKEN>";

export type Scope =
  | { kind: "form"; url: string }
  | { kind: "draft"; id: string }
  | { kind: "issue"; id: string }
  | { kind: "issues"; ids: string[] }
  | { kind: "space"; id: string }
  | { kind: "all-issues" }
  | { kind: "account" };

export function parseScope(s: string): Scope | undefined {
  if (s === "all-issues") return { kind: "all-issues" };
  if (s === "account") return { kind: "account" };
  if (s?.startsWith("issues:")) {
    const ids = s.slice(7).split(",");
    if (ids.length < 2 || ids.length > 50 || new Set(ids).size !== ids.length || ids.some(id => !/^[A-Za-z0-9.-]{1,64}$/.test(id))) return;
    return {kind:"issues",ids};
  }
  const m = /^(form|issue|draft|space):(.+)$/.exec(s ?? "");
  if (!m) return;
  if (m[1] === "form") return /^https?:\/\/\S+$/.test(m[2]) && !m[2].includes("|") ? { kind: "form", url: m[2] } : undefined;
  return /^[A-Za-z0-9.-]{1,64}$/.test(m[2]) ? { kind: m[1] as "issue" | "space" | "draft", id: m[2] } : undefined;
}
export const formatScope = (s: Scope) => (s.kind === "account" || s.kind === "all-issues" ? s.kind : s.kind === "issues" ? "issues:"+s.ids.join(",") : s.kind === "form" ? `form:${s.url}` : `${s.kind}:${s.id}`);

/** What a token with this scope may write, in one line (menus, the token list, prompts). */
export function scopeSummary(s: Scope | string): string {
  const x = typeof s === "string" ? parseScope(s) : s;
  if (!x) return "unknown scope";
  switch (x.kind) {
    case "form": return `create and amend your own responses to the form ${x.url}`;
    case "draft": return `edit only the shared draft of Composition/${x.id}, without publishing, deleting or voting`;
    case "issues": return `update only these ${x.ids.length} issues and add or edit your own comments on them (${x.ids.join(", ")})`;
    case "issue": return `act only on Task/${x.id} and its permitted related records, subject to your current access and the issue’s rules`;
    case "space": return `whatever your account may write, limited to resources in the space Group/${x.id}`;
    case "all-issues": return "work across all issues you can access, within your current tracker permissions";
    case "account": return "everything your account may write";
  }
}

/** Delegating workspace access does not turn an agent into an interactive login. */
export function nativeScopeSummary(scope: string): string {
  const issues = "read issues, file, comment and perform permitted workflow actions across all trackers";
  if (scope === "all-issues") return issues + " within your current access";
  if (scope === "account") return issues + ", read other workspace records you can access and edit public wiki drafts. Administration, voting and publishing stay with you";
  return scopeSummary(scope);
}

export interface TokenRecord {
  id: string; label: string; scope: string; owner: string; device: string;
  created: string; expires: string; lastUsed?: string; revoked?: string; secretHash?: string; versionId?: string;
}

const part = (e: any, name: string) => e?.extension?.find((x: any) => x.url === name);
export function isTokenBasic(b: any) { return b?.resourceType === "Basic" && (b.code?.coding || []).some((c: any) => c.system === CS_KIND && c.code === AGENT_TOKEN_KIND); }

export function basicToToken(b: any): TokenRecord {
  const e = (b.extension || []).find((x: any) => x.url === EXT_AGENT.token);
  const s = (n: string) => { const p = part(e, n); return p?.valueString ?? p?.valueDateTime; };
  return {
    id: b.id, label: s("label") ?? b.code?.text ?? "", scope: s("scope") ?? "", owner: b.author?.reference?.replace("Practitioner/", "") ?? "",
    device: b.subject?.reference?.replace("Device/", "") ?? "", created: s("created") ?? "", expires: s("expires") ?? "",
    lastUsed: s("lastUsed"), revoked: s("revoked"), secretHash: s("secretHash"), versionId: b.meta?.versionId,
  };
}

export function tokenToBasic(t: TokenRecord): any {
  const parts: any[] = [
    { url: "label", valueString: t.label }, { url: "scope", valueString: t.scope },
    { url: "created", valueDateTime: t.created }, { url: "expires", valueDateTime: t.expires },
    ...(t.lastUsed ? [{ url: "lastUsed", valueDateTime: t.lastUsed }] : []),
    ...(t.revoked ? [{ url: "revoked", valueDateTime: t.revoked }] : []),
    ...(t.secretHash ? [{ url: "secretHash", valueString: t.secretHash }] : []),
  ];
  return {
    resourceType: "Basic", id: t.id,
    code: { coding: [AGENT_TOKEN_CODE], text: t.label },
    subject: { reference: `Device/${t.device}`, display: t.label },
    author: { reference: `Practitioner/${t.owner}` },
    created: t.created.slice(0, 10),
    extension: [{ url: EXT_AGENT.token, extension: parts }],
  };
}

export function tokenDevice(t: TokenRecord, ownerName: string): any {
  return {
    resourceType: "Device", id: t.device, status: t.revoked ? "inactive" : "active",
    identifier: [{ system: SYS_AGENT_TOKEN, value: t.id }],
    type: { coding: [{ system: CS_DEVICE_TYPE, code: "agent", display: "Agent" }], text: "Agent" },
    deviceName: [{ name: t.label, type: "user-friendly-name" }],
    note: [{ authorReference: { reference: `Practitioner/${t.owner}`, display: ownerName }, time: t.created, text: `An agent acting for ${ownerName} with the token “${t.label}” (scope ${t.scope}).` }],
  };
}

export type TokenState = "active" | "expired" | "revoked";
export const tokenState = (t: Pick<TokenRecord, "expires" | "revoked">, now = Date.now()): TokenState =>
  t.revoked ? "revoked" : Date.parse(t.expires) <= now ? "expired" : "active";

/** The agent that wrote a resource version, from the proxy's agent-via stamp. */
export function viaOf(r: any): { device: string; label: string } | undefined {
  const e = (r?.extension || []).find((x: any) => x.url === EXT_AGENT.via);
  const ref = e?.valueReference;
  return ref?.reference ? { device: ref.reference.replace("Device/", ""), label: ref.display ?? ref.reference } : undefined;
}
/** Set (or with no agent, remove) the agent-via stamp on a resource, in place. */
export function setVia(r: any, agent?: { device: string; label: string }) {
  const rest = (r.extension || []).filter((x: any) => x.url !== EXT_AGENT.via);
  if (agent) rest.push({ url: EXT_AGENT.via, valueReference: { reference: `Device/${agent.device}`, display: agent.label } });
  if (rest.length) r.extension = rest; else delete r.extension;
  return r;
}
/** Resource types that carry the agent-via stamp. */
export const VIA_TYPES = new Set(["Task", "Communication", "QuestionnaireResponse"]);

/** The agent in a Provenance written for a token: the performer Device and its label. */
export function provenanceAgent(p: any): { device: string; label: string } | undefined {
  const a = (p?.agent || []).find((x: any) => x.who?.reference?.startsWith("Device/"));
  return a ? { device: a.who.reference.slice(7), label: a.who.display ?? a.who.reference } : undefined;
}
