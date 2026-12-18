// Shared site policy, fail-closed audience assertions, and redaction helpers.
// Used directly by build-host SQLite loaders (ConfiForms, Directory, Whova).
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import config from "../../deploy/ingestion.json";

export type SiteName = keyof typeof config.sites;
export type Audience = "public" | "tailnet";
export type ContactMode = "redact" | "include";
export type DirectoryContacts = { email: ContactMode; phone: ContactMode };
export type FormsPolicy = { answers: "displayed" | "readable"; redact: "public-archive" | "none" };
export type WhovaIncludeMode = "include" | "exclude";
export type WhovaStripMode = "include" | "strip";
export type WhovaPolicy = {
  slides: WhovaIncludeMode;
  slideBlobsMaxMeetings: number | null;
  videos: WhovaIncludeMode;
  floormaps: WhovaIncludeMode;
  exhibitors: WhovaIncludeMode;
  virtualMeetingLinks: WhovaStripMode;
  descriptionSecrets: WhovaStripMode;
  attendeeRosters: WhovaIncludeMode;
  communications: WhovaIncludeMode;
  photos: WhovaIncludeMode;
  polls: WhovaIncludeMode;
};

export const REDACTED = "REDACTED";

// Note: HL7's "requestoutofballotcycle" ConfiForm literally spells the field
// "addionalvoterecipients"; match both that spelling and the corrected form.
export const CONTACT_FIELD_RE =
  /email|phone|contactnumber|username|add(?:it)?ionalvoterecipients|password|passcode|accesscode|apikey|clientsecret|fax/i;

export const CONTACT_LABEL_RE =
  /\b(?:e[- ]?mail|phone|telephone|mobile|fax|user ?name|password|passcode|access code|dial[- ]?in|meeting id)\b/i;

const VIRTUAL_MEETING_HOST_SRC =
  "(?:zoom\\.us|zoomgov\\.com|webex\\.[a-z]+|teams\\.microsoft\\.[a-z]+|teams\\.live\\.com|meet\\.google\\.com|goto(?:meeting|webinar)\\.com|chime\\.aws|bluejeans\\.com)\\/";

export const VIRTUAL_MEETING_LINK_RE = new RegExp(VIRTUAL_MEETING_HOST_SRC, "i");

const BARE_VIRTUAL_MEETING_LINK_RE = new RegExp(
  `(?<![a-z0-9./@-])(?:[a-z0-9-]+\\.)*${VIRTUAL_MEETING_HOST_SRC}[^\\s<>"'\\]),;]*`,
  "gi",
);

export const PRIVATE_LINK_RE = new RegExp(
  `^(?:tel|mailto):|${VIRTUAL_MEETING_HOST_SRC}|(?:[?&]|&amp;|%3f|%26)(?:pwd|pass(?:word|code)?|client[_-]?secret|api[_-]?key|access[_-]?token|token|signature|sig|key)(?:=|%3d)|\\/display\\/~|\\/secure\\/ViewProfile\\.jspa\\?|@|%40`,
  "i",
);

// Shared fail-closed public leak detectors (reused by assertNoPublicLeak and Whova import gate).
export const PUBLIC_EMAIL_OR_JID_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|@[A-Za-z0-9_-]{12,}/;
export const PUBLIC_URL_SECRET_RE =
  /(?:[?&]|&amp;|%3f|%26)(?:pwd|password|passcode|client[_-]?secret|api[_-]?key|access[_-]?token)(?:=|%3d)(?!REDACTED\b)/i;
export const PUBLIC_INLINE_SECRET_RE =
  /\b(?:password|passcode|client[_-]?secret|api[_-]?key|pwd)\b\s*[:=]\s*(?!REDACTED\b)[^\s<>"']+/i;

// Apply at the import boundary so the narrative, stored fields and version
// history agree. Applies only to new builds of the public demonstration.
export function publicText(text: string): string {
  if (/%40|@/.test(text))
    text = text.replace(
      /(\/display\/~|\/secure\/ViewProfile\.jspa\?name=)[^\s<>&"'()\[\]\\/]*(?:%40|@)[^\s<>&"'()\[\]\\/]+/gi,
      "$1REDACTED",
    );
  if (!/pwd|pass(?:word|code)|client[_-]?secret|api[_-]?key/i.test(text)) return text;
  return text
    .replace(
      /((?:[?&]|&amp;|%3[fF]|%26)(?:pwd|password|passcode|client[_-]?secret|api[_-]?key)(?:=|%3[dD]))[^\s<>&"'()\[\]\\]+/gi,
      "$1REDACTED",
    )
    .replace(
      /(\b(?:password|passcode|client[_-]?secret|api[_-]?key|pwd)\b(?:\s|[*_`]|&nbsp;|<\/?(?:strong|span|b|em)>)*[:=](?:\s|[*_`]|&nbsp;|<\/?(?:strong|span|b|em)>)*)(?!https?:\/\/)[^\s<>&"'()\[\]\\]+/gi,
      "$1REDACTED",
    );
}

// Temporary merge inputs: hide contact links while preserving Markdown mentions and block IDs.
export function publicContext(text: string): string {
  return publicText(text).replace(/(?:mailto:)?[\w.+-]+(?:@|%40)[\w.-]+\.[a-z]{2,}/gi, REDACTED);
}

export function scrubProse(text: string): string {
  return text
    .replace(BARE_VIRTUAL_MEETING_LINK_RE, REDACTED)
    .replace(/\btel:[^\s<>,"'();]+/gi, REDACTED)
    .replace(/(?:mailto:)?[^\s<>,"'();]*(?:@|%40|&#(?:64|x40);|\[at\]|\(at\))[^\s<>,"'();]*/gi, REDACTED)
    .replace(/\b[\w.+-]+[ \t]+at[ \t]+(?!www\.)[\w-]+\.(?:org|edu|gov|net|com)\b/gi, REDACTED)
    .replace(
      /(?:\b(?:meeting id|pin|access code|passcode|dial[- ]?in|conference id)\b\s*[:=#]?\s*)[\d -]{4,}\d/gi,
      REDACTED,
    )
    .replace(
      /(?<![\w/])(?:\+\d(?:[ .()-]*\d){7,14}|(?:1[ .-]?)?(?:\(\d{3}\)|\d{3})[ .-]?\d{3}[ .-]?\d{4})(?!\d)/g,
      REDACTED,
    );
}

export function scrub(text: string): string {
  // Serialized comments may include nested source account names; keep prose only.
  text = text
    .replace(/<user>[^<]*<\/user>/gi, "<user>REDACTED</user>")
    .replace(/(\buser\s*=\s*)(["'])[^"']*\2/gi, '$1"REDACTED"');
  // Page IDs, ISO dates and attachment timestamps can resemble phone numbers.
  // Never run the free-text telephone matcher across a URL.
  return publicText(text)
    .split(/((?:https?:\/\/|(?<![a-z0-9:])\/\/)[^\s<>"']+)/gi)
    .map((part, n) => (n % 2 ? (PRIVATE_LINK_RE.test(part) ? REDACTED : part) : scrubProse(part)))
    .join("");
}

export function stripVirtualMeetingLinks(text: string): string {
  return text
    .split(/((?:https?:\/\/|(?<![a-z0-9:])\/\/)[^\s<>"'\])]+)/gi)
    .map((part, n) =>
      n % 2
        ? VIRTUAL_MEETING_LINK_RE.test(part)
          ? REDACTED
          : part
        : part.replace(BARE_VIRTUAL_MEETING_LINK_RE, REDACTED),
    )
    .join("");
}

export function isSiteName(site: string): site is SiteName {
  return config.format === 1 && Object.hasOwn(config.sites, site);
}

export function assertSiteName(site: string): SiteName {
  assert(isSiteName(site), "Unknown site: " + site);
  return site;
}

export function contactPolicy(audience: Audience, fields: Record<string, string>): DirectoryContacts {
  assert(
    fields &&
      Object.keys(fields).sort().join() === "email,phone" &&
      Object.values(fields).every((v) => v === "redact" || v === "include"),
    "Set both directory contact fields explicitly",
  );
  assert(
    audience === "tailnet" || Object.values(fields).every((v) => v === "redact"),
    "The public identity picker cannot authenticate directory readers",
  );
  return fields as DirectoryContacts;
}

export function isValidSiteOrigin(audience: string, origin: string): boolean {
  if (audience === "tailnet") return /^https:\/\/[\w.-]+\.ts\.net:\d+$/.test(origin);
  if (audience !== "public") return false;
  try {
    const u = new URL(origin);
    if (u.protocol !== "https:" || u.origin !== origin || u.username || u.password) return false;
    const host = u.hostname.toLowerCase();
    if (!host.includes(".") || host.endsWith(".ts.net") || host.endsWith(".local") || host.endsWith(".internal")) {
      return false;
    }
    if (/^(?:\d+\.){3}\d+$/.test(host) || host.startsWith("[")) return false;
    return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host);
  } catch {
    return false;
  }
}

export function siteSettings(site: string) {
  const name = assertSiteName(site);
  const entry = config.sites[name];
  const { origin, audience, demoSuperAdmin, directoryContacts } = entry;
  assert(isValidSiteOrigin(audience, origin), "Invalid site audience");
  const contacts = contactPolicy(audience as Audience, directoryContacts);
  return {
    site: name,
    origin,
    audience: audience as Audience,
    demoSuperAdmin: Boolean(demoSuperAdmin),
    directoryContacts: contacts,
    forms: formsPolicy(name),
    whova: whovaPolicy(name),
  };
}

export function formsPolicy(site: string): FormsPolicy {
  assert(Object.hasOwn(config.sites, site), "Unknown form import site");
  const settings = config.sites[site as SiteName];
  const { forms } = settings;
  assert(
    ["displayed", "readable"].includes(forms.answers) && ["public-archive", "none"].includes(forms.redact),
    "Unknown forms policy",
  );
  if (settings.audience === "public")
    assert(forms.redact === "public-archive" && forms.answers === "displayed", "Unsafe public forms policy");
  return forms as FormsPolicy;
}

const WHOVA_INCLUDE_KEYS = [
  "slides",
  "videos",
  "floormaps",
  "exhibitors",
  "attendeeRosters",
  "communications",
  "photos",
  "polls",
] as const;
const WHOVA_STRIP_KEYS = ["virtualMeetingLinks", "descriptionSecrets"] as const;

export function whovaPolicy(site: string): WhovaPolicy {
  assert(Object.hasOwn(config.sites, site), "Unknown Whova import site");
  const settings = config.sites[site as SiteName];
  const { whova } = settings;
  assert(whova && typeof whova === "object", "Missing Whova site policy");
  for (const k of WHOVA_INCLUDE_KEYS)
    assert(["include", "exclude"].includes((whova as any)[k]), "Invalid Whova policy field: " + k);
  for (const k of WHOVA_STRIP_KEYS)
    assert(["include", "strip"].includes((whova as any)[k]), "Invalid Whova policy field: " + k);
  const cap = (whova as any).slideBlobsMaxMeetings;
  assert(
    cap === null || (Number.isSafeInteger(cap) && cap >= 0),
    "Invalid Whova policy field: slideBlobsMaxMeetings (expected null or non-negative integer)",
  );
  // Fail closed on public sites: never leak Zoom passwords, attendee rosters,
  // private discussions, photos, or poll results onto a public host.
  if (settings.audience === "public") {
    assert(
      whova.virtualMeetingLinks === "strip" &&
        whova.descriptionSecrets === "strip" &&
        whova.attendeeRosters === "exclude" &&
        whova.communications === "exclude" &&
        whova.photos === "exclude" &&
        whova.polls === "exclude",
      "Unsafe public Whova policy",
    );
  }
  return whova as WhovaPolicy;
}

export function assertNoPublicLeak(payload: unknown, label = "public payload") {
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload);
  assert(!/\u0000|\\u0000/i.test(serialized), "Unexpected NUL byte in " + label);
  assert(
    !/("email"|"phone"|"address"|"identifier"|"contact"|"sourceId"|mailto:|tel:|self-reported)/i.test(serialized),
    "Unexpected private field in " + label,
  );
  assert(!PUBLIC_EMAIL_OR_JID_RE.test(serialized), "Unexpected email/JID in " + label);
  assert(!VIRTUAL_MEETING_LINK_RE.test(serialized), "Unexpected virtual meeting link in " + label);
  assert(!PUBLIC_URL_SECRET_RE.test(serialized), "Unexpected URL secret in " + label);
  assert(!PUBLIC_INLINE_SECRET_RE.test(serialized), "Unexpected inline secret in " + label);
}

export function resolveIngestionPaths(repoRoot = resolve(import.meta.dir, "../..")) {
  const exportsRoot = resolve(process.env.STOKE_EXPORTS || resolve(repoRoot, config.exports.root));
  const overlaysRoot = resolve(repoRoot, config.overlays.root);
  const exportsMap = Object.fromEntries(
    Object.entries(config.exports)
      .filter(([k]) => k !== "root")
      .map(([k, v]) => [k, join(exportsRoot, v)]),
  ) as Record<Exclude<keyof typeof config.exports, "root">, string>;
  const overlaysMap = Object.fromEntries(
    Object.entries(config.overlays)
      .filter(([k]) => k !== "root")
      .map(([k, v]) => [k, join(overlaysRoot, v)]),
  ) as Record<Exclude<keyof typeof config.overlays, "root">, string>;
  return { repoRoot, exportsRoot, overlaysRoot, exports: exportsMap, overlays: overlaysMap };
}
