// Pure-TypeScript in-memory FHIR R4 + Stoke Search Reference Oracle.
// Intentionally independent of src/engine/query.ts, src/engine/metadata,
// src/engine/search/* SQL compilers, and src/engine/store.ts.

export type OracleAccess = {
  actor: string;
  scopes: string[];
  epoch: string;
  only?: string[];
  ownerTask?: string;
  issuesOnly?: boolean;
};

export type OracleRecord = {
  scope: string;
  resource: any;
  version: number;
  deleted: boolean;
  /** Non-tombstone historical bodies for owner_task immutability & versioned includes. */
  history: Array<{ version: number; body: any | null }>;
};

export type DateInterval = {
  low: bigint; // UTC microseconds (NEG_INF if open start)
  high: bigint; // UTC microseconds (POS_INF if open end)
};

export const NEG_INF = -(10n ** 22n);
export const POS_INF = 10n ** 22n;

export type TokenValue = {
  system?: string;
  code?: string;
  texts?: string[];
  idType?: { system?: string; code?: string };
};

export type ReferenceValue = {
  reference?: string;
  identifier?: { system?: string; value?: string; texts?: string[] };
};

export type ExtractedField =
  | { type: "token"; values: TokenValue[]; present: boolean; disallowSystem?: boolean }
  | { type: "reference"; values: ReferenceValue[]; present: boolean; targets?: readonly string[]; canonical?: boolean }
  | { type: "string"; values: string[]; present: boolean }
  | { type: "date"; values: DateInterval[]; rawValues: string[]; present: boolean; isInterval: boolean }
  | { type: "uri"; values: string[]; present: boolean; canonical?: boolean; canonicalDef?: boolean }
  | { type: "number"; values: string[]; present: boolean };

const INTERNAL_SCOPES = new Set([
  "authority",
  "identity-contacts",
  "identity-cases",
  "identity-directory",
]);

const EXT_PREFIX = "https://stoke.exe.xyz/fhir/StructureDefinition/";

// C-collation (UTF-8 byte order) comparison matching PostgreSQL `collate "C"`.
export function compareC(a: string, b: string): number {
  if (a === b) return 0;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  const len = Math.min(ba.length, bb.length);
  for (let i = 0; i < len; i++) {
    if (ba[i] !== bb[i]) return ba[i] - bb[i];
  }
  return ba.length - bb.length;
}

const COMBINING_MARKS = /[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+/g;
const UNICODE_SPACES = /[\t\n\r\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g;
const APOSTROPHES = /['‘’ʼ＇]/g;

/** Independent FHIR R4 + Stoke string folder (accent, case, apostrophe, whitespace). */
export function foldString(v: string): string {
  const nfd = v.normalize("NFD").replace(COMBINING_MARKS, "").toLowerCase();
  const mapped = nfd.replace(UNICODE_SPACES, " ").replace(APOSTROPHES, "");
  const collapsed = mapped.replace(/ {2,}/g, " ").trim();
  return collapsed.length > 0 ? collapsed : v;
}

/** Parse comma-OR / pipe-separated FHIR search values honoring backslash escapes. */
export function parseAlternatives(raw: string, maxParts = 2): string[][] {
  const choices: string[][] = [];
  let parts: string[] = [];
  let cur = "";
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === ",") {
      parts.push(cur);
      choices.push(parts);
      parts = [];
      cur = "";
      continue;
    }
    if (ch === "|" && parts.length + 1 < maxParts) {
      parts.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (escaped) cur += "\\";
  parts.push(cur);
  choices.push(parts);
  return choices;
}

const DATE_RE =
  /^((?!0000)\d{4})(?:-(0[1-9]|1[0-2])(?:-(\d{2})(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?(Z|([+-])((?:0\d|1[0-3]):[0-5]\d|14:00))?)?)?)?$/;

/** Parse a FHIR date / dateTime / instant into half-open UTC microsecond interval [low, high). */
export function parseDateBounds(raw: string): DateInterval {
  const m = DATE_RE.exec(raw);
  if (!m) throw new Error("Oracle: invalid FHIR date " + raw);
  const year = Number(m[1]);
  const month = m[2] ? Number(m[2]) : undefined;
  const day = m[3] ? Number(m[3]) : undefined;
  const hour = m[4] ? Number(m[4]) : undefined;
  const minute = m[5] ? Number(m[5]) : undefined;
  const second = m[6] ? Number(m[6]) : undefined;
  const frac = m[7];
  const tz = m[8];
  const tzSign = m[9];
  const tzHm = m[10];

  const d = new Date(0);
  d.setUTCFullYear(year, (month ?? 1) - 1, day ?? 1);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== (month ?? 1) - 1 || d.getUTCDate() !== (day ?? 1)) {
    throw new Error("Oracle: invalid calendar date " + raw);
  }
  if (hour === undefined) {
    const low = BigInt(d.getTime()) * 1000n;
    if (month === undefined) d.setUTCFullYear(year + 1);
    else if (day === undefined) d.setUTCMonth(month);
    else d.setUTCDate(day + 1);
    return { low, high: BigInt(d.getTime()) * 1000n };
  }
  d.setUTCHours(hour, minute!, second ?? 0, 0);
  let utcSec = BigInt(d.getTime()) / 1000n;
  if (tz && tz !== "Z" && tzHm) {
    const [oh, om] = tzHm.split(":").map(Number);
    const offsetSec = BigInt(oh * 3600 + om * 60) * (tzSign === "+" ? 1n : -1n);
    utcSec -= offsetSec;
  }
  if (second === undefined) {
    const low = utcSec * 1_000_000n;
    return { low, high: low + 60_000_000n };
  }
  // Round fractional seconds to microseconds using half-to-even (matching PostgreSQL).
  let micro = 0n;
  if (frac) {
    if (frac.length <= 6) {
      micro = BigInt(frac.padEnd(6, "0"));
    } else {
      const head = BigInt(frac.slice(0, 6));
      const tail = frac.slice(6);
      const first = tail[0];
      const restNonZero = /[1-9]/.test(tail.slice(1));
      if (first > "5" || (first === "5" && (restNonZero || head % 2n === 1n))) {
        micro = head + 1n;
      } else {
        micro = head;
      }
    }
  }
  const low = utcSec * 1_000_000n + micro;
  const scale = Math.min(6, frac ? frac.length : 0);
  const step = 1_000_000n / 10n ** BigInt(scale);
  return { low, high: low + step };
}

function parsePeriod(p: any): DateInterval | undefined {
  if (!p || typeof p !== "object") return undefined;
  const hasStart = typeof p.start === "string" && p.start.length > 0;
  const hasEnd = typeof p.end === "string" && p.end.length > 0;
  if (!hasStart && !hasEnd) return undefined;
  return {
    low: hasStart ? parseDateBounds(p.start).low : NEG_INF,
    high: hasEnd ? parseDateBounds(p.end).high : POS_INF,
  };
}

function matchDateInterval(t: DateInterval, prefix: string, qRaw: string, now: Date): boolean {
  const q = parseDateBounds(qRaw);
  switch (prefix) {
    case "eq":
    case "":
      return t.low >= q.low && t.high <= q.high;
    case "ne":
      return !(t.low >= q.low && t.high <= q.high);
    case "gt":
      return t.high > q.high;
    case "lt":
      return t.low < q.low;
    case "ge":
      return t.high > q.low;
    case "le":
      return t.low < q.high;
    case "sa":
      return t.low >= q.high;
    case "eb":
      return t.high <= q.low;
    case "ap": {
      const qMid = (q.low + q.high) / 2n;
      const nowMicros = BigInt(now.getTime()) * 1000n;
      const gap = qMid >= nowMicros ? qMid - nowMicros : nowMicros - qMid;
      const delta = gap / 10n;
      return t.low < q.high + delta && t.high > q.low - delta;
    }
    default:
      throw new Error("Oracle: unsupported date prefix " + prefix);
  }
}

// Exact decimal parsing for FHIR number search (with implicit precision range).
type Decimal = { unscaled: bigint; scale: number };

function parseDecimal(raw: string): Decimal {
  const m = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw.trim());
  if (!m) throw new Error("Oracle: invalid number " + raw);
  const neg = m[1] === "-";
  const intPart = m[2];
  const fracPart = m[3] ?? "";
  const exp = m[4] ? Number(m[4]) : 0;
  let unscaled = BigInt(intPart + fracPart);
  if (neg) unscaled = -unscaled;
  let scale = fracPart.length - exp;
  if (scale < 0) {
    unscaled *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return { unscaled, scale };
}

function compareDecimal(a: Decimal, b: Decimal): number {
  const maxScale = Math.max(a.scale, b.scale);
  const av = a.unscaled * 10n ** BigInt(maxScale - a.scale);
  const bv = b.unscaled * 10n ** BigInt(maxScale - b.scale);
  return av < bv ? -1 : av > bv ? 1 : 0;
}

function matchNumber(storedRaw: string, queryRaw: string): boolean {
  const pm = /^(eq|ne|gt|lt|ge|le)?(.+)$/.exec(queryRaw);
  if (!pm) throw new Error("Oracle: invalid number query " + queryRaw);
  const prefix = pm[1] ?? "eq";
  const numStr = pm[2];
  const stored = parseDecimal(storedRaw);
  const target = parseDecimal(numStr);
  // Implicit precision half-unit: 0.5 * 10^(-scale) where scale is target's decimal precision.
  const halfScale = target.scale + 1;
  const targetScaled = target.unscaled * 10n;
  const low: Decimal = { unscaled: targetScaled - 5n, scale: halfScale };
  const high: Decimal = { unscaled: targetScaled + 5n, scale: halfScale };
  const inRange = compareDecimal(stored, low) >= 0 && compareDecimal(stored, high) < 0;
  switch (prefix) {
    case "eq":
      return inRange;
    case "ne":
      return !inRange;
    case "gt":
      return compareDecimal(stored, target) > 0;
    case "lt":
      return compareDecimal(stored, target) < 0;
    case "ge":
      return compareDecimal(stored, target) >= 0;
    case "le":
      return compareDecimal(stored, target) <= 0;
    default:
      throw new Error("Oracle: unsupported number prefix " + prefix);
  }
}

// Extract tokens from FHIR datatypes.
function tokensFromCodeableConcept(cc: any): { values: TokenValue[]; present: boolean } {
  if (!cc || typeof cc !== "object") return { values: [], present: false };
  const values: TokenValue[] = [];
  const ccTexts = typeof cc.text === "string" && cc.text ? [cc.text] : [];
  if (Array.isArray(cc.coding)) {
    for (const c of cc.coding) {
      if (!c || typeof c !== "object") continue;
      const texts = [...ccTexts];
      if (typeof c.display === "string" && c.display) texts.push(c.display);
      if (c.system !== undefined || c.code !== undefined || texts.length) {
        values.push({
          system: typeof c.system === "string" ? c.system : undefined,
          code: typeof c.code === "string" ? c.code : undefined,
          texts,
        });
      }
    }
  }
  if (!values.length && ccTexts.length) {
    values.push({ texts: ccTexts });
  }
  return { values, present: true };
}

function tokensFromCoding(c: any): { values: TokenValue[]; present: boolean } {
  if (!c || typeof c !== "object") return { values: [], present: false };
  const texts = typeof c.display === "string" && c.display ? [c.display] : [];
  const values: TokenValue[] = [];
  if (c.system !== undefined || c.code !== undefined || texts.length) {
    values.push({
      system: typeof c.system === "string" ? c.system : undefined,
      code: typeof c.code === "string" ? c.code : undefined,
      texts,
    });
  }
  return { values, present: true };
}

function tokensFromIdentifier(id: any): { values: TokenValue[]; present: boolean } {
  if (!id || typeof id !== "object") return { values: [], present: false };
  const texts: string[] = [];
  if (typeof id.type?.text === "string" && id.type.text) texts.push(id.type.text);
  const typeCodings: Array<{ system?: string; code?: string }> = [];
  if (Array.isArray(id.type?.coding)) {
    for (const c of id.type.coding) {
      if (typeof c?.display === "string" && c.display) texts.push(c.display);
      if (c?.system || c?.code) typeCodings.push({ system: c.system, code: c.code });
    }
  }
  const values: TokenValue[] = [];
  if (id.system !== undefined || id.value !== undefined || texts.length || typeCodings.length) {
    if (typeCodings.length) {
      for (const tc of typeCodings) {
        values.push({
          system: typeof id.system === "string" ? id.system : undefined,
          code: typeof id.value === "string" ? id.value : undefined,
          texts,
          idType: tc,
        });
      }
    } else {
      values.push({
        system: typeof id.system === "string" ? id.system : undefined,
        code: typeof id.value === "string" ? id.value : undefined,
        texts,
      });
    }
  }
  return { values, present: true };
}

function mergeTokenList(items: any[], fn: (x: any) => { values: TokenValue[]; present: boolean }): ExtractedField {
  const values: TokenValue[] = [];
  let present = false;
  for (const item of items) {
    if (item == null) continue;
    const r = fn(item);
    if (r.present) present = true;
    values.push(...r.values);
  }
  return { type: "token", values, present };
}

function primitiveToken(val: unknown, disallowSystem = false): ExtractedField {
  if (val === undefined || val === null) return { type: "token", values: [], present: false, disallowSystem };
  const arr = Array.isArray(val) ? val : [val];
  const values: TokenValue[] = [];
  for (const v of arr) {
    if (typeof v === "string" && v.length > 0) values.push({ code: v });
    else if (typeof v === "boolean") values.push({ code: String(v) });
  }
  return { type: "token", values, present: values.length > 0, disallowSystem };
}

function refsFrom(items: any[], targets?: readonly string[], canonical = false): ExtractedField {
  const values: ReferenceValue[] = [];
  let present = false;
  for (const item of items) {
    if (item == null) continue;
    if (typeof item === "string") {
      present = true;
      values.push({ reference: item });
      continue;
    }
    if (typeof item === "object") {
      present = true;
      const rv: ReferenceValue = {};
      if (typeof item.reference === "string" && item.reference.length > 0) rv.reference = item.reference;
      if (item.identifier && typeof item.identifier === "object") {
        const texts: string[] = [];
        if (typeof item.identifier.type?.text === "string") texts.push(item.identifier.type.text);
        rv.identifier = {
          system: typeof item.identifier.system === "string" ? item.identifier.system : undefined,
          value: typeof item.identifier.value === "string" ? item.identifier.value : undefined,
          texts,
        };
      }
      if (rv.reference !== undefined || rv.identifier !== undefined) values.push(rv);
    }
  }
  return { type: "reference", values, present, targets, canonical };
}

function stringsFrom(items: unknown[]): ExtractedField {
  const values: string[] = [];
  for (const s of items) {
    if (typeof s === "string" && s.length > 0) values.push(s);
  }
  return { type: "string", values, present: values.length > 0 };
}

function humanNameStrings(names: any[] | undefined): string[] {
  const out: string[] = [];
  for (const n of names ?? []) {
    if (!n || typeof n !== "object") continue;
    if (typeof n.text === "string") out.push(n.text);
    if (typeof n.family === "string") out.push(n.family);
    for (const g of n.given ?? []) if (typeof g === "string") out.push(g);
    for (const p of n.prefix ?? []) if (typeof p === "string") out.push(p);
    for (const s of n.suffix ?? []) if (typeof s === "string") out.push(s);
  }
  return out;
}

function datesFromPrimitive(items: unknown[]): ExtractedField {
  const values: DateInterval[] = [];
  const rawValues: string[] = [];
  for (const v of items) {
    if (typeof v === "string" && v.length > 0) {
      values.push(parseDateBounds(v));
      rawValues.push(v);
    }
  }
  return { type: "date", values, rawValues, present: values.length > 0, isInterval: false };
}

function datesFromPeriods(items: any[]): ExtractedField {
  const values: DateInterval[] = [];
  const rawValues: string[] = [];
  let present = false;
  for (const p of items) {
    if (p && typeof p === "object") {
      present = true;
      const iv = parsePeriod(p);
      if (iv) {
        values.push(iv);
        rawValues.push(`${p.start ?? ""}/${p.end ?? ""}`);
      }
    }
  }
  return { type: "date", values, rawValues, present, isInterval: true };
}

function urisFrom(items: unknown[], opts?: { canonical?: boolean; canonicalDef?: boolean }): ExtractedField {
  const values: string[] = [];
  for (const v of items) {
    if (typeof v === "string" && v.length > 0) values.push(v);
  }
  return {
    type: "uri",
    values,
    present: values.length > 0,
    canonical: opts?.canonical,
    canonicalDef: opts?.canonicalDef,
  };
}

function numbersFrom(items: unknown[]): ExtractedField {
  const values: string[] = [];
  for (const v of items) {
    if (typeof v === "number" && Number.isFinite(v)) values.push(String(v));
    else if (typeof v === "string" && v.length > 0) values.push(v);
  }
  return { type: "number", values, present: values.length > 0 };
}

function extensionsByUrl(r: any, url: string): any[] {
  return (r.extension ?? []).filter((e: any) => e?.url === url);
}

function stripNarrativeHtml(div: string): string {
  // Decode basic HTML entities and replace tags with spaces, matching htmlparser2 text extraction.
  const withoutTags = div.replace(/<[^>]*>/g, " ");
  return withoutTags
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, "\u00a0");
}

/**
 * Simple PG-compatible `to_tsvector('simple', ...)` word tokenizer.
 * Splits into lowercase Unicode alphanumeric tokens (matching PG `simple` for ordinary words & numbers).
 */
export function simpleTokens(text: string): string[] {
  const matches = text.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return matches ?? [];
}

function discoveryWords(text: string): string[] {
  return foldString(text)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

function matchesSimpleFts(fields: string[], needle: string, phrase: boolean): boolean {
  const qTokens = simpleTokens(needle);
  if (!qTokens.length) return false;
  if (phrase) {
    for (const field of fields) {
      const fTokens = simpleTokens(field);
      for (let i = 0; i <= fTokens.length - qTokens.length; i++) {
        let ok = true;
        for (let j = 0; j < qTokens.length; j++) {
          if (fTokens[i + j] !== qTokens[j]) {
            ok = false;
            break;
          }
        }
        if (ok) return true;
      }
    }
    return false;
  }
  const all = new Set<string>();
  for (const field of fields) {
    for (const tok of simpleTokens(field)) all.add(tok);
  }
  return qTokens.every((t) => all.has(t));
}

function collectWholePrimitives(node: any, out: Set<string>): void {
  if (node == null) return;
  if (Array.isArray(node)) {
    for (const item of node) collectWholePrimitives(item, out);
    return;
  }
  if (typeof node === "object") {
    if (node.url === EXT_PREFIX + "calendar-private") return;
    for (const [k, v] of Object.entries(node)) {
      if (k === "data" && node.contentType !== undefined) continue; // base64Binary Attachment.data
      if (k === "div" && typeof v === "string") {
        out.add(stripNarrativeHtml(v));
      } else {
        collectWholePrimitives(v, out);
      }
    }
    return;
  }
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    out.add(String(node));
  }
}

const PRIORITY_ORDER: Record<string, number> = {
  stat: 1,
  asap: 2,
  urgent: 3,
  routine: 4,
};

function statusOrderFor(status: unknown): number | undefined {
  if (typeof status !== "string") return undefined;
  if (status === "draft") return 1;
  if (status === "in-progress" || status === "on-hold") return 3;
  if (["completed", "cancelled", "failed", "rejected", "entered-in-error"].includes(status)) return 5;
  return 2;
}

const ALL_LOCAL_REF_TARGETS: Record<string, Record<string, readonly string[] | undefined>> = {
  Task: {
    owner: ["Practitioner", "PractitionerRole", "Organization", "CareTeam", "HealthcareService", "Patient", "Device", "RelatedPerson"],
    "part-of": ["Task"],
    requester: ["Practitioner", "Organization", "Device", "Patient", "PractitionerRole", "RelatedPerson"],
    tracker: ["Basic"],
    space: ["Group"],
    sprint: ["Basic"],
    involves: ["Practitioner"],
    "responsible-unit": ["Organization"],
    focus: undefined,
    "based-on": undefined,
    subject: undefined,
    "link-target": undefined,
  },
  Appointment: {
    actor: ["Patient", "Practitioner", "PractitionerRole", "RelatedPerson", "Device", "HealthcareService", "Location"],
    practitioner: ["Practitioner"],
    location: ["Location"],
    "supporting-info": undefined,
  },
  DocumentReference: {
    author: ["Practitioner", "Organization", "Device", "Patient", "PractitionerRole", "RelatedPerson"],
    subject: ["Practitioner", "Group", "Device", "Patient"],
    related: undefined,
    relatesto: ["DocumentReference"],
  },
  Questionnaire: {
    space: ["Group"],
    meeting: ["Basic"],
    "poll-subject": ["Appointment", "Basic"],
  },
  QuestionnaireResponse: {
    author: ["Practitioner", "Organization", "Device", "Patient", "PractitionerRole", "RelatedPerson"],
    source: ["Practitioner", "Patient", "PractitionerRole", "RelatedPerson"],
    subject: undefined,
    "item-subject": undefined,
    collection: ["Basic"],
    "based-on": ["CarePlan", "ServiceRequest"],
    "part-of": ["Observation", "Procedure"],
  },
  Group: {
    member: ["Patient", "Practitioner", "PractitionerRole", "Device", "Medication", "Substance", "Group"],
    tracker: ["Basic"],
    "home-unit": ["Organization"],
  },
  Organization: {
    partof: ["Organization"],
  },
  OrganizationAffiliation: {
    "primary-organization": ["Organization"],
    "participating-organization": ["Organization"],
    meeting: ["Basic"],
  },
  Practitioner: {},
  Communication: {
    sender: ["Device", "Organization", "Patient", "Practitioner", "PractitionerRole", "RelatedPerson", "HealthcareService"],
    recipient: ["Device", "Organization", "Patient", "Practitioner", "PractitionerRole", "RelatedPerson", "Group", "CareTeam", "HealthcareService"],
    "part-of": undefined,
    "based-on": undefined,
    subject: ["Group", "Patient"],
    about: ["Basic", "Appointment"],
  },
  List: {
    item: undefined,
    source: ["Practitioner", "Device", "Patient", "PractitionerRole"],
    subject: ["Group", "Device", "Patient", "Location"],
  },
  Basic: {},
};

/** Extract all search parameter values directly from raw FHIR JSON. */
export function extractField(r: any, code: string): ExtractedField | undefined {
  // Common Resource parameters
  switch (code) {
    case "_id":
      return primitiveToken(r.id);
    case "_lastUpdated":
      return datesFromPrimitive([r.meta?.lastUpdated]);
    case "_profile":
      return urisFrom(r.meta?.profile ?? [], { canonical: true });
    case "_source":
      return urisFrom([r.meta?.source]);
    case "_tag":
      return mergeTokenList(r.meta?.tag ?? [], tokensFromCoding);
    case "_security":
      return mergeTokenList(r.meta?.security ?? [], tokensFromCoding);
  }

  const kind: string = r.resourceType;
  switch (kind) {
    case "Task":
      switch (code) {
        case "status":
          return primitiveToken(r.status);
        case "intent":
          return primitiveToken(r.intent);
        case "priority":
          return primitiveToken(r.priority);
        case "code":
          return mergeTokenList([r.code], tokensFromCodeableConcept);
        case "business-status":
          return mergeTokenList([r.businessStatus], tokensFromCodeableConcept);
        case "resolution":
          return mergeTokenList([r.statusReason], tokensFromCodeableConcept);
        case "performer":
          return mergeTokenList(r.performerType ?? [], tokensFromCodeableConcept);
        case "identifier":
          return mergeTokenList(r.identifier ?? [], tokensFromIdentifier);
        case "group-identifier":
          return mergeTokenList([r.groupIdentifier], tokensFromIdentifier);
        case "label":
          return mergeTokenList(
            extensionsByUrl(r, EXT_PREFIX + "label").map((e) => e.valueCoding ?? e.valueCodeableConcept),
            (x) => (x?.coding ? tokensFromCodeableConcept(x) : tokensFromCoding(x)),
          );
        case "field":
          return mergeTokenList(
            extensionsByUrl(r, EXT_PREFIX + "issue-field").flatMap((e) =>
              (e.extension ?? []).filter((sub: any) => sub.url === "index").map((sub: any) => sub.valueCoding),
            ),
            tokensFromCoding,
          );
        case "authored-on":
          return datesFromPrimitive([r.authoredOn]);
        case "modified":
          return datesFromPrimitive([r.lastModified]);
        case "due":
          return datesFromPrimitive([r.restriction?.period?.end]);
        case "period":
          return datesFromPeriods([r.executionPeriod]);
        case "summary":
          return stringsFrom([r.description]);
        case "text":
          return stringsFrom([r.description, ...(r.note ?? []).map((n: any) => n?.text)]);
        case "rank":
          return numbersFrom(extensionsByUrl(r, EXT_PREFIX + "rank").map((e) => e.valueDecimal));
        case "priority-order":
          return numbersFrom([r.priority ? PRIORITY_ORDER[r.priority] ?? 4 : undefined]);
        case "status-order":
          return numbersFrom([statusOrderFor(r.status)]);
        case "owner":
          return refsFrom([r.owner], ALL_LOCAL_REF_TARGETS.Task.owner);
        case "requester":
          return refsFrom([r.requester], ALL_LOCAL_REF_TARGETS.Task.requester);
        case "part-of":
          return refsFrom(r.partOf ?? [], ALL_LOCAL_REF_TARGETS.Task["part-of"]);
        case "focus":
          return refsFrom([r.focus]);
        case "based-on":
          return refsFrom(r.basedOn ?? []);
        case "subject":
          return refsFrom([r.for]);
        case "tracker":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "issue-tracker").map((e) => e.valueReference),
            ALL_LOCAL_REF_TARGETS.Task.tracker,
          );
        case "space":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "issue-space").map((e) => e.valueReference),
            ALL_LOCAL_REF_TARGETS.Task.space,
          );
        case "sprint":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "sprint").map((e) => e.valueReference),
            ALL_LOCAL_REF_TARGETS.Task.sprint,
          );
        case "link-target":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "issue-link").flatMap((e) =>
              (e.extension ?? []).filter((sub: any) => sub.url === "target").map((sub: any) => sub.valueReference),
            ),
          );
        case "involves":
          return refsFrom(
            [
              r.owner,
              r.requester,
              ...extensionsByUrl(r, EXT_PREFIX + "issue-involved").map((e) => e.valueReference),
            ],
            ALL_LOCAL_REF_TARGETS.Task.involves,
          );
        case "responsible-unit":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "responsible-unit").map((e) => e.valueReference),
            ALL_LOCAL_REF_TARGETS.Task["responsible-unit"],
          );
      }
      break;

    case "Appointment":
      switch (code) {
        case "status":
          return primitiveToken(r.status);
        case "date":
          return datesFromPrimitive([r.start]);
        case "identifier":
          return mergeTokenList(r.identifier ?? [], tokensFromIdentifier);
        case "appointment-type":
          return mergeTokenList([r.appointmentType], tokensFromCodeableConcept);
        case "service-category":
          return mergeTokenList(r.serviceCategory ?? [], tokensFromCodeableConcept);
        case "service-type":
          return mergeTokenList(r.serviceType ?? [], tokensFromCodeableConcept);
        case "part-status":
          return primitiveToken((r.participant ?? []).map((p: any) => p?.status).filter(Boolean));
        case "actor":
          return refsFrom(
            (r.participant ?? []).map((p: any) => p?.actor),
            ALL_LOCAL_REF_TARGETS.Appointment.actor,
          );
        case "practitioner":
          return refsFrom(
            (r.participant ?? [])
              .map((p: any) => p?.actor)
              .filter((a: any) => typeof a?.reference === "string" && a.reference.includes("Practitioner/")),
            ["Practitioner"],
          );
        case "location":
          return refsFrom(
            (r.participant ?? [])
              .map((p: any) => p?.actor)
              .filter((a: any) => typeof a?.reference === "string" && a.reference.includes("Location/")),
            ["Location"],
          );
        case "supporting-info":
          return refsFrom(r.supportingInformation ?? []);
      }
      break;

    case "DocumentReference":
      switch (code) {
        case "status":
          return primitiveToken(r.status);
        case "date":
          return datesFromPrimitive([r.date]);
        case "description":
          return stringsFrom([r.description]);
        case "identifier":
          return mergeTokenList([r.masterIdentifier, ...(r.identifier ?? [])], tokensFromIdentifier);
        case "type":
          return mergeTokenList([r.type], tokensFromCodeableConcept);
        case "category":
          return mergeTokenList(r.category ?? [], tokensFromCodeableConcept);
        case "security-label":
          return mergeTokenList(r.securityLabel ?? [], tokensFromCodeableConcept);
        case "contenttype":
          return primitiveToken((r.content ?? []).map((c: any) => c?.attachment?.contentType).filter(Boolean));
        case "format":
          return mergeTokenList((r.content ?? []).map((c: any) => c?.format), tokensFromCoding);
        case "location":
          return urisFrom((r.content ?? []).map((c: any) => c?.attachment?.url));
        case "period":
          return datesFromPeriods([r.context?.period]);
        case "author":
          return refsFrom(r.author ?? [], ALL_LOCAL_REF_TARGETS.DocumentReference.author);
        case "subject":
          return refsFrom([r.subject], ALL_LOCAL_REF_TARGETS.DocumentReference.subject);
        case "related":
          return refsFrom(r.context?.related ?? []);
        case "relatesto":
          return refsFrom((r.relatesTo ?? []).map((x: any) => x?.target), ["DocumentReference"]);
        case "relation":
          return primitiveToken((r.relatesTo ?? []).map((x: any) => x?.code).filter(Boolean));
      }
      break;

    case "Questionnaire":
      switch (code) {
        case "status":
          return primitiveToken(r.status);
        case "date":
          return datesFromPrimitive([r.date]);
        case "effective":
          return datesFromPeriods([r.effectivePeriod]);
        case "title":
          return stringsFrom([r.title]);
        case "name":
          return stringsFrom([r.name]);
        case "description":
          return stringsFrom([r.description]);
        case "publisher":
          return stringsFrom([r.publisher]);
        case "url":
          return urisFrom([r.url], { canonicalDef: true });
        case "version":
          return primitiveToken(r.version);
        case "identifier":
          return mergeTokenList(r.identifier ?? [], tokensFromIdentifier);
        case "code":
          return mergeTokenList(
            (r.item ?? []).flatMap((i: any) => i?.code ?? []),
            tokensFromCoding,
          );
        case "space":
          return refsFrom(
            (r.useContext ?? []).map((uc: any) => uc?.valueReference),
            ["Group"],
          );
        case "meeting":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "meeting-reference").map((e) => e.valueReference),
            ["Basic"],
          );
        case "poll-subject":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "meeting-poll-subject").map((e) => e.valueReference),
            ["Appointment", "Basic"],
          );
      }
      break;

    case "QuestionnaireResponse":
      switch (code) {
        case "status":
          return primitiveToken(r.status);
        case "authored":
          return datesFromPrimitive([r.authored]);
        case "identifier":
          return mergeTokenList([r.identifier], tokensFromIdentifier);
        case "questionnaire":
          return refsFrom([r.questionnaire], ["Questionnaire"], true);
        case "author":
          return refsFrom([r.author], ALL_LOCAL_REF_TARGETS.QuestionnaireResponse.author);
        case "source":
          return refsFrom([r.source], ALL_LOCAL_REF_TARGETS.QuestionnaireResponse.source);
        case "subject":
          return refsFrom([r.subject]);
        case "based-on":
          return refsFrom(r.basedOn ?? [], ["CarePlan", "ServiceRequest"]);
        case "part-of":
          return refsFrom(r.partOf ?? [], ["Observation", "Procedure"]);
        case "collection":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "form-collection").map((e) => e.valueReference),
            ["Basic"],
          );
        case "transition":
          return mergeTokenList(
            extensionsByUrl(r, EXT_PREFIX + "transition-record").flatMap((e) =>
              (e.extension ?? []).filter((sub: any) => sub.url === "code").map((sub: any) => sub.valueCode ?? sub.valueCoding),
            ),
            (x) => (typeof x === "string" ? { values: [{ code: x }], present: true } : tokensFromCoding(x)),
          );
        case "item-subject":
          return refsFrom(
            (r.item ?? [])
              .filter((i: any) =>
                (i?.extension ?? []).some(
                  (e: any) => e.url === "http://hl7.org/fhir/StructureDefinition/questionnaireresponse-isSubject",
                ),
              )
              .flatMap((i: any) => (i.answer ?? []).map((a: any) => a?.valueReference)),
          );
      }
      break;

    case "Group":
      switch (code) {
        case "actual":
          return primitiveToken(r.actual, true);
        case "type":
          return primitiveToken(r.type);
        case "code":
          return mergeTokenList([r.code], tokensFromCodeableConcept);
        case "identifier":
          return mergeTokenList(r.identifier ?? [], tokensFromIdentifier);
        case "characteristic":
          return mergeTokenList((r.characteristic ?? []).map((c: any) => c?.code), tokensFromCodeableConcept);
        case "value": {
          const vals: TokenValue[] = [];
          let present = false;
          for (const c of r.characteristic ?? []) {
            if (c?.valueCodeableConcept) {
              const res = tokensFromCodeableConcept(c.valueCodeableConcept);
              if (res.present) present = true;
              vals.push(...res.values);
            } else if (typeof c?.valueBoolean === "boolean") {
              present = true;
              vals.push({ code: String(c.valueBoolean) });
            }
          }
          return { type: "token", values: vals, present };
        }
        case "member":
          return refsFrom((r.member ?? []).map((m: any) => m?.entity), ALL_LOCAL_REF_TARGETS.Group.member);
        case "tracker":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "space-tracker").map((e) => e.valueReference),
            ["Basic"],
          );
        case "home-unit":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "home-unit").map((e) => e.valueReference),
            ["Organization"],
          );
      }
      break;

    case "Organization":
      switch (code) {
        case "active":
          return primitiveToken(r.active, true);
        case "identifier":
          return mergeTokenList(r.identifier ?? [], tokensFromIdentifier);
        case "name":
          return stringsFrom([r.name, ...(r.alias ?? [])]);
        case "type":
          return mergeTokenList(r.type ?? [], tokensFromCodeableConcept);
        case "partof":
          return refsFrom([r.partOf], ["Organization"]);
      }
      break;

    case "OrganizationAffiliation":
      switch (code) {
        case "active":
          return primitiveToken(r.active, true);
        case "date":
          return datesFromPeriods([r.period]);
        case "role":
          return mergeTokenList(r.code ?? [], tokensFromCodeableConcept);
        case "primary-organization":
          return refsFrom([r.organization], ["Organization"]);
        case "participating-organization":
          return refsFrom([r.participatingOrganization], ["Organization"]);
        case "meeting":
          return refsFrom(
            extensionsByUrl(r, EXT_PREFIX + "meeting-reference").map((e) => e.valueReference),
            ["Basic"],
          );
      }
      break;

    case "Practitioner":
      switch (code) {
        case "active":
          return primitiveToken(r.active, true);
        case "identifier":
          return mergeTokenList(r.identifier ?? [], tokensFromIdentifier);
        case "name":
          return stringsFrom(humanNameStrings(r.name));
        case "family":
          return stringsFrom((r.name ?? []).map((n: any) => n?.family));
        case "given":
          return stringsFrom((r.name ?? []).flatMap((n: any) => n?.given ?? []));
      }
      break;

    case "Communication":
      switch (code) {
        case "status":
          return primitiveToken(r.status);
        case "sent":
          return datesFromPrimitive([r.sent]);
        case "received":
          return datesFromPrimitive([r.received]);
        case "category":
          return mergeTokenList(r.category ?? [], tokensFromCodeableConcept);
        case "medium":
          return mergeTokenList(r.medium ?? [], tokensFromCodeableConcept);
        case "identifier":
          return mergeTokenList(r.identifier ?? [], tokensFromIdentifier);
        case "instantiates-uri":
          return urisFrom(r.instantiatesUri ?? []);
        case "sender":
          return refsFrom([r.sender], ALL_LOCAL_REF_TARGETS.Communication.sender);
        case "recipient":
          return refsFrom(r.recipient ?? [], ALL_LOCAL_REF_TARGETS.Communication.recipient);
        case "part-of":
          return refsFrom(r.partOf ?? []);
        case "based-on":
          return refsFrom(r.basedOn ?? []);
        case "subject":
          return refsFrom([r.subject], ["Group", "Patient"]);
        case "about":
          return refsFrom(r.about ?? [], ["Basic", "Appointment"]);
      }
      break;

    case "List":
      switch (code) {
        case "status":
          return primitiveToken(r.status);
        case "title":
          return stringsFrom([r.title]);
        case "notes":
          return stringsFrom((r.note ?? []).map((n: any) => n?.text));
        case "date":
          return datesFromPrimitive([r.date]);
        case "code":
          return mergeTokenList([r.code], tokensFromCodeableConcept);
        case "empty-reason":
          return mergeTokenList([r.emptyReason], tokensFromCodeableConcept);
        case "identifier":
          return mergeTokenList(r.identifier ?? [], tokensFromIdentifier);
        case "item":
          return refsFrom((r.entry ?? []).map((e: any) => e?.item));
        case "source":
          return refsFrom([r.source], ALL_LOCAL_REF_TARGETS.List.source);
        case "subject":
          return refsFrom([r.subject], ALL_LOCAL_REF_TARGETS.List.subject);
      }
      break;
  }
  return undefined;
}

function ownerTaskOfBody(key: string, body: any): string | null {
  if (key.startsWith("Task/")) return key;
  if (key.startsWith("Communication/")) {
    if (Array.isArray(body.partOf) && body.partOf.length === 1) {
      const ref = body.partOf[0]?.reference;
      if (typeof ref === "string" && /^Task\/[A-Za-z0-9.-]{1,64}$/.test(ref)) return ref;
    }
    return null;
  }
  if (key.startsWith("QuestionnaireResponse/")) {
    const ref = body.subject?.reference;
    if (typeof ref === "string" && /^Task\/[A-Za-z0-9.-]{1,64}$/.test(ref)) return ref;
    return null;
  }
  return null;
}

function computeOwnerTask(rec: OracleRecord): string | null {
  let owner: string | null | undefined = undefined;
  for (const h of rec.history) {
    if (h.body === null) continue;
    const o = ownerTaskOfBody(`${rec.resource.resourceType}/${rec.resource.id}`, h.body);
    if (owner === undefined) owner = o;
    else if (owner !== o) owner = null;
  }
  return owner ?? null;
}

function stripBase(ref: string, base: string): string {
  const prefix = base.replace(/\/+$/, "") + "/";
  if (ref.startsWith(prefix)) {
    const tail = ref.slice(prefix.length);
    if (/^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}(?:\/_history\/[A-Za-z0-9.-]{1,64})?$/.test(tail)) {
      return tail;
    }
  }
  return ref;
}

function matchTokenSingle(t: TokenValue, parts: string[]): boolean {
  if (parts.length === 1) {
    return t.code !== undefined && t.code === parts[0];
  }
  const [sys, code] = parts;
  if (sys === "" && code !== "") {
    return t.system === undefined && t.code === code;
  }
  if (sys !== "" && code === "") {
    return t.system === sys;
  }
  return t.system === sys && t.code === code;
}

function matchCanonical(stored: string, parts: string[], mod: string): boolean {
  const [qBase, qVer] = parts;
  const [qUrl, qFrag = ""] = qBase.includes("#")
    ? [qBase.slice(0, qBase.indexOf("#")), qBase.slice(qBase.indexOf("#"))]
    : [qBase, ""];
  const sHashIdx = stored.indexOf("#");
  const sNoFrag = sHashIdx >= 0 ? stored.slice(0, sHashIdx) : stored;
  const sFrag = sHashIdx >= 0 ? stored.slice(sHashIdx) : "";
  const sPipeIdx = sNoFrag.indexOf("|");
  const sBase = sPipeIdx >= 0 ? sNoFrag.slice(0, sPipeIdx) : sNoFrag;
  const sVer = sPipeIdx >= 0 ? sNoFrag.slice(sPipeIdx + 1) : undefined;
  if (sBase !== qUrl || sFrag !== qFrag) return false;
  if (!qVer) return true;
  if (mod === "below") {
    return sVer !== undefined && (sVer === qVer || sVer.startsWith(qVer + ".") || sVer.startsWith(qVer + "-") || sVer.startsWith(qVer + "+"));
  }
  return sVer === qVer;
}

function matchUri(stored: string, parts: string[], mod: string, resource: any, canonicalDef?: boolean): boolean {
  if (canonicalDef) {
    const [qBase, qVer] = parts;
    if (mod === "below") {
      if (qVer) {
        if (stored !== qBase) return false;
        const rVer = resource.version;
        return typeof rVer === "string" && (rVer === qVer || rVer.startsWith(qVer + ".") || rVer.startsWith(qVer + "-") || rVer.startsWith(qVer + "+"));
      }
      return stored === qBase || stored.startsWith(qBase.endsWith("/") ? qBase : qBase + "/");
    }
    if (mod === "above") {
      return qBase === stored || qBase.startsWith(stored.endsWith("/") ? stored : stored + "/");
    }
    if (qVer) return stored === qBase && resource.version === qVer;
    return stored === qBase;
  }
  const v = parts[0];
  if (mod === "below") {
    return stored === v || stored.startsWith(v.endsWith("/") ? v : v + "/");
  }
  if (mod === "above") {
    return v === stored || v.startsWith(stored.endsWith("/") ? stored : stored + "/");
  }
  return stored === v;
}

export type OracleSearchResult = {
  total: number;
  /** Full ordered list of matching logical keys `Type/id` before `_offset`/`_count`. */
  allKeys: string[];
  /** Current page matching keys `Type/id` (sliced by `_offset`, `_count`). */
  pageKeys: string[];
  /** Current page matching versions aligned with `pageKeys`. */
  pageVersions: number[];
  /** Included keys `Type/id` (or `Type/id/_history/v`) for the current page, deduplicated against matches. */
  includeKeys: string[];
};

/**
 * Pure in-memory FHIR search reference oracle supporting mutations,
 * RLS visibility, all 11 resource types, modifiers, sorting, pagination,
 * FTS, includes/revincludes, and projections.
 */
export class ReferenceOracle {
  readonly records = new Map<string, OracleRecord>();

  constructor(readonly base = "http://localhost/fhir") {}

  /** Insert or update a resource (mirrors commit/seed semantics). */
  put(scope: string, resource: any, explicitVersion?: number): void {
    const key = `${resource.resourceType}/${resource.id}`;
    const existing = this.records.get(key);
    const version = explicitVersion ?? (existing ? existing.version + 1 : 1);
    const stored = structuredClone(resource);
    stored.meta = {
      ...(stored.meta ?? {}),
      versionId: String(version),
    };
    if (existing) {
      existing.resource = stored;
      existing.version = version;
      existing.deleted = false;
      existing.history.push({ version, body: structuredClone(stored) });
    } else {
      this.records.set(key, {
        scope,
        resource: stored,
        version,
        deleted: false,
        history: [{ version, body: structuredClone(stored) }],
      });
    }
  }

  /** Soft-delete a resource (mirrors FHIR DELETE semantics). */
  delete(key: string): void {
    const existing = this.records.get(key);
    if (!existing) return;
    existing.version += 1;
    existing.deleted = true;
    existing.history.push({ version: existing.version, body: null });
  }

  /** Compute the exact set of visible live records for `access`. */
  visibleRecords(access: OracleAccess): Map<string, OracleRecord> {
    const allowedScopes = new Set(access.scopes.filter((s) => !INTERNAL_SCOPES.has(s)));
    const onlySet = access.only ? new Set(access.only) : undefined;
    const result = new Map<string, OracleRecord>();

    const isIssueOwnedVisible = (key: string, rec: OracleRecord): boolean => {
      if (rec.deleted) return false;
      const ownerKey = computeOwnerTask(rec);
      if (!ownerKey) return false;
      const taskRec = this.records.get(ownerKey);
      if (!taskRec || taskRec.deleted || taskRec.scope !== rec.scope) return false;
      if (access.ownerTask && ownerKey === access.ownerTask) return true;
      if (access.issuesOnly && !rec.scope.startsWith("user:")) return true;
      return false;
    };

    for (const [key, rec] of this.records) {
      if (rec.deleted) continue;
      if (!allowedScopes.has(rec.scope)) continue;
      if (rec.scope === "public") {
        result.set(key, rec);
        continue;
      }
      if (!onlySet && !access.ownerTask && !access.issuesOnly) {
        result.set(key, rec);
        continue;
      }
      if (onlySet && onlySet.has(key)) {
        result.set(key, rec);
        continue;
      }
      if ((access.ownerTask || (access.issuesOnly && !rec.scope.startsWith("user:"))) && isIssueOwnedVisible(key, rec)) {
        result.set(key, rec);
      }
    }
    return result;
  }

  private matchesParam(
    rec: OracleRecord,
    rawName: string,
    rawValue: string,
    visible: Map<string, OracleRecord>,
    now: Date,
  ): boolean {
    const r = rec.resource;
    if (!rawValue) return true;

    // Reverse chaining: _has:SourceType:refParam:searchParam
    if (rawName.startsWith("_has:")) {
      const rest = rawName.slice(5);
      const firstColon = rest.indexOf(":");
      const secondColon = rest.indexOf(":", firstColon + 1);
      const sourceType = rest.slice(0, firstColon);
      const refCode = rest.slice(firstColon + 1, secondColon);
      const innerParam = rest.slice(secondColon + 1);
      const targetKey = `${r.resourceType}/${r.id}`;
      for (const candidate of visible.values()) {
        if (candidate.resource.resourceType !== sourceType) continue;
        const refField = extractField(candidate.resource, refCode);
        if (!refField || refField.type !== "reference") continue;
        const pointsToTarget = refField.values.some((rv) => {
          if (!rv.reference) return false;
          const local = stripBase(rv.reference, this.base);
          return local === targetKey || local.startsWith(targetKey + "/_history/");
        });
        if (pointsToTarget && this.matchesParam(candidate, innerParam, rawValue, visible, now)) {
          return true;
        }
      }
      return false;
    }

    // FTS parameters
    if (rawName === "_text") {
      const div = r.text?.div;
      if (typeof div !== "string") return false;
      const phrase = rawValue.startsWith('"') && rawValue.endsWith('"');
      return matchesSimpleFts([stripNarrativeHtml(div)], rawValue, phrase);
    }
    if (rawName === "payload-text") {
      // Documented Stoke contract: payload-text matches within a single payload
      // (unlike _content, which combines unquoted words across all primitive fields).
      const payloads = (r.payload ?? [])
        .map((p: any) => p?.contentString)
        .filter((s: any): s is string => typeof s === "string");
      const phrase = rawValue.startsWith('"') && rawValue.endsWith('"');
      return payloads.some((p: string) => matchesSimpleFts([p], rawValue, phrase));
    }
    if (rawName === "_content") {
      const fields = new Set<string>();
      collectWholePrimitives(r, fields);
      const phrase = rawValue.startsWith('"') && rawValue.endsWith('"');
      return matchesSimpleFts([...fields], rawValue, phrase);
    }
    if (rawName === "issue-discovery") {
      const phrase = rawValue.startsWith('"') && rawValue.endsWith('"');
      const div = r.text?.div;
      if (typeof div === "string" && matchesSimpleFts([stripNarrativeHtml(div)], rawValue, phrase)) {
        return true;
      }
      if (!phrase) {
        const qWords = discoveryWords(rawValue);
        if (qWords.length > 1) {
          const summaryWords = new Set(discoveryWords(r.description ?? ""));
          const wgCodes = extensionsByUrl(r, EXT_PREFIX + "issue-field")
            .flatMap((e) => (e.extension ?? []).filter((sub: any) => sub.url === "index").map((sub: any) => sub.valueCoding))
            .filter(
              (c: any) =>
                c?.system === "https://stoke.exe.xyz/fhir/field/workgroup" ||
                c?.system === "https://stoke.exe.xyz/fhir/field/specification",
            )
            .map((c: any) => c.code ?? "");
          const combined = new Set([...summaryWords, ...discoveryWords(wgCodes.join(" "))]);
          if (qWords.every((w) => combined.has(w)) && qWords.some((w) => summaryWords.has(w))) {
            return true;
          }
        }
      }
      return false;
    }

    // Forward chaining: refParam(:TargetType)?.childParam
    const chainMatch = /^([\w-]+)(?::([A-Z]\w*))?\.(.+)$/.exec(rawName);
    if (chainMatch) {
      const [, refCode, targetType, childParam] = chainMatch;
      const refField = extractField(r, refCode);
      if (!refField || refField.type !== "reference") return false;
      for (const rv of refField.values) {
        if (!rv.reference) continue;
        const local = stripBase(rv.reference, this.base);
        const [targetKey] = local.split("/_history/");
        const targetRec = visible.get(targetKey);
        if (!targetRec) continue;
        if (targetType && targetRec.resource.resourceType !== targetType) continue;
        if (this.matchesParam(targetRec, childParam, rawValue, visible, now)) return true;
      }
      return false;
    }

    const colonIdx = rawName.indexOf(":");
    const code = colonIdx >= 0 ? rawName.slice(0, colonIdx) : rawName;
    const mod = colonIdx >= 0 ? rawName.slice(colonIdx + 1) : "";

    const field = extractField(r, code);
    if (!field) throw new Error(`Oracle: unknown param ${r.resourceType}.${code}`);

    if (mod === "missing") {
      if (code === "_id") return rawValue === "false";
      return rawValue === "true" ? !field.present : field.present;
    }

    const maxParts = mod === "of-type" ? 3 : 2;
    const choices = parseAlternatives(rawValue, maxParts);

    if (field.type === "token") {
      if (mod === "text") {
        return choices.some(([needle]) => {
          const fn = foldString(needle);
          return field.values.some((tv) => (tv.texts ?? []).some((txt) => foldString(txt).startsWith(fn)));
        });
      }
      if (mod === "of-type") {
        return choices.some(([sys, tcode, val]) =>
          field.values.some((tv) => tv.idType?.system === sys && tv.idType?.code === tcode && tv.code === val),
        );
      }
      const matched = choices.some((parts) => field.values.some((tv) => matchTokenSingle(tv, parts)));
      return mod === "not" ? !matched : matched;
    }

    if (field.type === "string") {
      return choices.some(([needle]) => {
        if (mod === "exact") return field.values.some((s) => s === needle);
        const fn = foldString(needle);
        if (mod === "contains") return field.values.some((s) => foldString(s).includes(fn));
        return field.values.some((s) => foldString(s).startsWith(fn));
      });
    }

    if (field.type === "reference") {
      if (field.canonical) {
        const matched = choices.some((parts) =>
          field.values.some((rv) => rv.reference !== undefined && matchCanonical(rv.reference, parts, mod)),
        );
        return mod === "not" ? !matched : matched;
      }
      if (mod === "identifier") {
        return choices.some((parts) =>
          field.values.some(
            (rv) =>
              rv.identifier !== undefined &&
              matchTokenSingle({ system: rv.identifier.system, code: rv.identifier.value }, parts),
          ),
        );
      }
      const isTypedMod = /^[A-Z][A-Za-z]+$/.test(mod);
      const matched = choices.some(([rawChoice]) => {
        const queryRef = isTypedMod ? `${mod}/${rawChoice}` : stripBase(rawChoice, this.base);
        return field.values.some((rv) => {
          if (!rv.reference) return false;
          const storedLocal = stripBase(rv.reference, this.base);
          if (queryRef.includes("/_history/")) {
            return storedLocal === queryRef;
          }
          if (queryRef.includes("/")) {
            return storedLocal === queryRef || storedLocal.startsWith(queryRef + "/_history/");
          }
          // Bare logical ID: match Type/id or Type/id/_history/v for allowed targets
          const m = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9.-]{1,64})(?:\/_history\/[A-Za-z0-9.-]{1,64})?$/.exec(storedLocal);
          if (!m) return false;
          if (field.targets && !field.targets.includes(m[1])) return false;
          return m[2] === queryRef;
        });
      });
      return mod === "not" ? !matched : matched;
    }

    if (field.type === "date") {
      return choices.some(([rawChoice]) => {
        const pm = /^(eq|ne|gt|lt|ge|le|sa|eb|ap)?(.+)$/.exec(rawChoice);
        if (!pm) throw new Error("Oracle: invalid date query " + rawChoice);
        const prefix = pm[1] ?? "eq";
        const dateStr = pm[2];
        return field.values.some((iv) => matchDateInterval(iv, prefix, dateStr, now));
      });
    }

    if (field.type === "uri") {
      return choices.some((parts) =>
        field.values.some((s) =>
          field.canonical
            ? matchCanonical(s, parts, mod)
            : matchUri(s, parts, mod, r, field.canonicalDef),
        ),
      );
    }

    if (field.type === "number") {
      return choices.some(([rawChoice]) => field.values.some((n) => matchNumber(n, rawChoice)));
    }

    throw new Error("Oracle: unhandled field type");
  }

  private sortKeyFor(rec: OracleRecord, fieldName: string, desc: boolean): bigint | number | string | null {
    const r = rec.resource;
    if (fieldName === "_id") return `${r.resourceType}/${r.id}`;
    const field = extractField(r, fieldName);
    if (!field) throw new Error(`Oracle: unknown sort field ${r.resourceType}.${fieldName}`);
    if (field.type === "date") {
      if (!field.values.length) return null;
      const nums = field.values.map((iv) => (desc && field.isInterval ? iv.high : iv.low));
      return nums.reduce((acc, v) => (desc ? (v > acc ? v : acc) : v < acc ? v : acc));
    }
    if (field.type === "number") {
      if (!field.values.length) return null;
      const decs = field.values.map(parseDecimal);
      const best = decs.reduce((acc, v) => {
        const cmp = compareDecimal(v, acc);
        return desc ? (cmp > 0 ? v : acc) : cmp < 0 ? v : acc;
      });
      // Return normalized numeric value (safe for test numbers)
      return Number(best.unscaled) / 10 ** best.scale;
    }
    if (field.type === "string") {
      if (!field.values.length) return null;
      const folded = field.values.map(foldString);
      return folded.reduce((acc, v) => {
        const cmp = compareC(v, acc);
        return desc ? (cmp > 0 ? v : acc) : cmp < 0 ? v : acc;
      });
    }
    if (field.type === "token") {
      const codes = field.values.map((tv) => tv.code).filter((c): c is string => c !== undefined);
      if (!codes.length) return null;
      return codes.reduce((acc, v) => {
        const cmp = compareC(v, acc);
        return desc ? (cmp > 0 ? v : acc) : cmp < 0 ? v : acc;
      });
    }
    if (field.type === "uri") {
      if (!field.values.length) return null;
      return field.values.reduce((acc, v) => {
        const cmp = compareC(v, acc);
        return desc ? (cmp > 0 ? v : acc) : cmp < 0 ? v : acc;
      });
    }
    if (field.type === "reference") {
      const refs = field.values.map((rv) => rv.reference).filter((x): x is string => x !== undefined);
      if (!refs.length) return null;
      return refs.reduce((acc, v) => {
        const cmp = compareC(v, acc);
        return desc ? (cmp > 0 ? v : acc) : cmp < 0 ? v : acc;
      });
    }
    return null;
  }

  /** Execute a FHIR type-level search against the in-memory dataset. */
  search(
    kind: string,
    paramsInput: string | URLSearchParams,
    access: OracleAccess,
    now = new Date(),
  ): OracleSearchResult {
    const params = typeof paramsInput === "string" ? new URLSearchParams(paramsInput) : paramsInput;
    const visible = this.visibleRecords(access);

    const filterPairs: Array<[string, string]> = [];
    let count = 50;
    let offset = 0;
    let sortSpec = "";
    const includes: Array<{ source: string; code: string; target?: string; reverse: boolean }> = [];

    for (const [k, v] of params) {
      if (k === "_count") {
        count = Number(v);
        continue;
      }
      if (k === "_offset") {
        offset = Number(v);
        continue;
      }
      if (k === "_sort") {
        sortSpec = v;
        continue;
      }
      if (k === "_summary") {
        if (v === "count") count = 0;
        continue;
      }
      if (k === "_total" || k === "_elements" || k === "_maxresults" || k === "_stoke-excerpt") {
        continue;
      }
      if (k === "_include" || k === "_revinclude") {
        const reverse = k === "_revinclude";
        const [source, code, target] = v.split(":");
        includes.push({ source, code, target, reverse });
        continue;
      }
      filterPairs.push([k, v]);
    }

    const matches: OracleRecord[] = [];
    for (const rec of visible.values()) {
      if (rec.resource.resourceType !== kind) continue;
      if (filterPairs.every(([k, v]) => this.matchesParam(rec, k, v, visible, now))) {
        matches.push(rec);
      }
    }

    const sortItems = sortSpec
      ? sortSpec.split(",").map((item) => ({
          desc: item.startsWith("-"),
          field: item.replace(/^-/, ""),
        }))
      : [];

    matches.sort((a, b) => {
      for (const { field, desc } of sortItems) {
        const va = this.sortKeyFor(a, field, desc);
        const vb = this.sortKeyFor(b, field, desc);
        if (va === null && vb === null) continue;
        if (va === null) return 1; // NULLS LAST
        if (vb === null) return -1;
        let cmp = 0;
        if (typeof va === "bigint" && typeof vb === "bigint") {
          cmp = va < vb ? -1 : va > vb ? 1 : 0;
        } else if (typeof va === "number" && typeof vb === "number") {
          cmp = va < vb ? -1 : va > vb ? 1 : 0;
        } else {
          cmp = compareC(String(va), String(vb));
        }
        if (cmp !== 0) return desc ? -cmp : cmp;
      }
      const ka = `${a.resource.resourceType}/${a.resource.id}`;
      const kb = `${b.resource.resourceType}/${b.resource.id}`;
      return compareC(ka, kb);
    });

    const allKeys = matches.map((m) => `${m.resource.resourceType}/${m.resource.id}`);
    const page = count === 0 ? [] : matches.slice(offset, offset + count);
    const pageKeys = page.map((m) => `${m.resource.resourceType}/${m.resource.id}`);
    const pageVersions = page.map((m) => m.version);

    const includeSet = new Set<string>();
    const pageKeySet = new Set(pageKeys);
    if (page.length && includes.length) {
      for (const inc of includes) {
        if (!inc.reverse) {
          for (const rec of page) {
            if (inc.source !== "*" && rec.resource.resourceType !== inc.source) continue;
            const codes =
              inc.code === "*"
                ? Object.keys(ALL_LOCAL_REF_TARGETS[rec.resource.resourceType] ?? {})
                : [inc.code];
            for (const c of codes) {
              const f = extractField(rec.resource, c);
              if (!f || f.type !== "reference" || f.canonical) continue;
              for (const rv of f.values) {
                if (!rv.reference) continue;
                const local = stripBase(rv.reference, this.base);
                const [targetKey, verStr] = local.split("/_history/");
                if (inc.target && !targetKey.startsWith(inc.target + "/")) continue;
                const targetRec = visible.get(targetKey);
                if (!targetRec) continue;
                if (verStr !== undefined) {
                  const ver = Number(verStr);
                  const rev = targetRec.history.find((h) => h.version === ver);
                  if (!rev || rev.body === null) continue;
                  const pageMatch = page.find(
                    (p) => `${p.resource.resourceType}/${p.resource.id}` === targetKey && p.version === ver,
                  );
                  if (!pageMatch) includeSet.add(`${targetKey}@${ver}`);
                } else {
                  if (!pageKeySet.has(targetKey)) includeSet.add(`${targetKey}@${targetRec.version}`);
                }
              }
            }
          }
        } else {
          // Reverse include
          for (const candidate of visible.values()) {
            if (inc.source !== "*" && candidate.resource.resourceType !== inc.source) continue;
            const codes =
              inc.code === "*"
                ? Object.keys(ALL_LOCAL_REF_TARGETS[candidate.resource.resourceType] ?? {})
                : [inc.code];
            for (const c of codes) {
              const f = extractField(candidate.resource, c);
              if (!f || f.type !== "reference" || f.canonical) continue;
              for (const rv of f.values) {
                if (!rv.reference) continue;
                const local = stripBase(rv.reference, this.base);
                const [targetKey, verStr] = local.split("/_history/");
                if (inc.target && !targetKey.startsWith(inc.target + "/")) continue;
                const matchedPage = page.find((p) => {
                  const pk = `${p.resource.resourceType}/${p.resource.id}`;
                  if (pk !== targetKey) return false;
                  return verStr === undefined || Number(verStr) === p.version;
                });
                if (matchedPage) {
                  const ck = `${candidate.resource.resourceType}/${candidate.resource.id}`;
                  if (!pageKeySet.has(ck)) includeSet.add(`${ck}@${candidate.version}`);
                }
              }
            }
          }
        }
      }
    }

    return {
      total: allKeys.length,
      allKeys,
      pageKeys,
      pageVersions,
      includeKeys: [...includeSet].sort(compareC),
    };
  }
}
