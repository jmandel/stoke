export function issueCode(status: number) {
  return (
    ({
      401: "login",
      403: "forbidden",
      404: "not-found",
      405: "not-supported",
      406: "not-supported",
      409: "conflict",
      410: "deleted",
      412: "conflict",
      413: "too-costly",
      415: "not-supported",
      422: "business-rule",
      503: "transient",
      500: "exception",
    } as Record<number, string>)[status] ?? "invalid"
  );
}

function parseAcceptRange(part: string) {
  const [rawType, ...params] = part.split(";");
  const type = rawType.trim().toLowerCase();
  let q = 1;
  for (const p of params) {
    const [k, v] = p.split("=", 2);
    if (k.trim().toLowerCase() === "q" && v !== undefined) {
      const parsed = Number(v.trim());
      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) q = parsed;
    }
  }
  return { type, q };
}

// Ordinary reads default to FHIR JSON. Native Binary delivery needs
// an explicit JSON request since browsers commonly send wildcards.
function jsonAccepted(header: string | null, explicit: boolean) {
  if (!header || !header.trim()) return !explicit;
  let exactFhir = -1;
  let exactJson = -1;
  let appWild = -1;
  let anyWild = -1;
  for (const part of header.split(",")) {
    const { type, q } = parseAcceptRange(part);
    if (type === "application/fhir+json") exactFhir = Math.max(exactFhir, q);
    else if (type === "application/json" || (!explicit && type === "text/json"))
      exactJson = Math.max(exactJson, q);
    else if (type === "application/*") appWild = Math.max(appWild, q);
    else if (type === "*/*") anyWild = Math.max(anyWild, q);
  }
  // RFC 9110 §12.5.1: most specific matching range for application/fhir+json wins.
  if (exactFhir >= 0) return exactFhir > 0;
  if (exactJson > 0) return true;
  if (explicit) return false;
  if (appWild >= 0) return appWild > 0;
  if (anyWild >= 0) return anyWild > 0;
  return false;
}

export const acceptsJson = (header: string | null) => jsonAccepted(header, false);
export const requestsFhirJson = (header: string | null) => jsonAccepted(header, true);

export function withFormat(href: string, format?: string) {
  if (!format) return href;
  const u = new URL(href);
  u.searchParams.set("_format", format);
  return u.href;
}

const jsonFormatValues = new Set([
  "json",
  "application/json",
  "application/fhir+json",
  "text/json",
]);

export function acceptsFormat(value: string) {
  const base = value.split(";", 1)[0].trim().toLowerCase();
  return jsonFormatValues.has(base);
}

export type HandlingPreference = {
  mode: "strict" | "lenient";
  requested: boolean;
};

function splitPreferences(header: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === "\\" && inQuotes) {
      i++;
      continue;
    }
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === "," && !inQuotes) {
      parts.push(header.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(header.slice(start));
  return parts;
}

function findPreference(header: string | null, key: string): string | undefined {
  if (!header) return undefined;
  for (const raw of splitPreferences(header)) {
    const first = raw.split(";", 1)[0].trim();
    const eq = first.indexOf("=");
    if (eq < 0) continue;
    if (first.slice(0, eq).trim().toLowerCase() !== key) continue;
    let value = first.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"'))
      value = value.slice(1, -1);
    return value.toLowerCase();
  }
  return undefined;
}

// RFC 7240 + FHIR R4 Prefer handling: defaults to strict; only the first
// handling token is considered, and unrecognized values fall back to strict.
export function parseHandlingPreference(header: string | null): HandlingPreference {
  const lower = findPreference(header, "handling");
  if (lower === "lenient" || lower === "strict")
    return { mode: lower, requested: true };
  return { mode: "strict", requested: false };
}

// A Stoke preference. A client requiring this boundary must verify the acknowledgement.
export function prefersR4Filter(header: string | null) {
  return findPreference(header, "filter-profile") === "r4";
}
