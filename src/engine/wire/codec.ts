// Use the original numeric token from the JSON reviver. JavaScript has already
// rounded a number by the time ordinary JSON.parse returns it.
const raw = (JSON as typeof JSON & { rawJSON: (s: string) => unknown }).rawJSON;
const lexemes = Symbol("FHIR JSON numbers");
type Token = { value: number; source: string };

// A token whose numeric value cannot safely be represented by JS needs its
// own identity. Replacing it with a rounded number must invalidate the token.
class ExactNumber extends Number {
  constructor(readonly source: string) {
    super(source);
    Object.freeze(this);
  }
  toJSON() {
    return raw(this.source);
  }
}

export function numericToken(parent: any, key: string): string | undefined {
  const n = parent[key];
  if (n instanceof ExactNumber) return n.source;
  if (typeof n !== "number") return;
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n)))
    throw Error("Unsafe number. Supply the original FHIR JSON.");
  const token: Token | undefined = parent[lexemes]?.[key];
  return token && Object.is(n, token.value) ? token.source : String(n);
}

function revive(this: any, key: string, value: unknown, ctx?: { source?: string }) {
  if (typeof value !== "number") return value;
  const source = ctx?.source;
  if (!source || !raw) throw Error("Use a runtime with JSON source text and rawJSON support.");
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return new ExactNumber(source);
  if (String(value) === source) return value;
  // Only insignificant trailing zeroes can be represented as ordinary numbers
  // plus a scale hint. Keep exponent forms and rounded fractions opaque.
  if (!source.includes(".") || source.replace(/0+$/, "").replace(/\.$/, "") !== String(value))
    return new ExactNumber(source);
  (this[lexemes] ??= Object.create(null))[key] = { value, source };
  return value;
}

// JSON.parse silently collapses duplicate names. Scan names (including escaped
// spellings) before parsing, and bound recursion before the reviver executes.
export const maxDepth = 96;
function checkKeys(text: string) {
  const stack: Set<string>[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{" || c === "[") {
      if (stack.length === maxDepth) throw Error("FHIR JSON nesting limit exceeded");
      stack.push(new Set());
    } else if (c === "}" || c === "]") stack.pop();
    else if (c === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === "\\") i++;
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      const keys = stack.at(-1);
      if (text[j] === ":" && keys) {
        const key = JSON.parse(text.slice(start, i + 1));
        if (keys.has(key)) throw Error("Duplicate FHIR JSON property");
        keys.add(key);
      }
    }
  }
}
// In a JSON object, a number follows a colon, comma or opening bracket.
// Only small canonical integers can skip the reviver. A match inside a
// string just takes the lossless path. Check decimals through the delimiter
// so timestamps with fractional seconds don't trigger a full traversal.
const needsTokens = /[:,\[]\s*(?:-0|-?\d{16}|-?\d+[eE]|-?\d+\.\d+\s*[,}\]eE])/;

export function parseResource(text: string): any {
  return decode(text, false);
}

// Only for committed revision.body values. Ingress, import, verification
// and restore still check duplicate keys and depth before storage.
export function parseRevision(text: string, page?: { exactNumbers: boolean }): any {
  return decode(text, true, page);
}

function decode(text: string, stored: boolean, page?: { exactNumbers: boolean }): any {
  try {
    if (!stored) checkKeys(text);
    const exact = needsTokens.test(text);
    if (page && exact) page.exactNumbers = true;
    const resource = exact ? JSON.parse(text, revive) : JSON.parse(text);
    if (!resource || typeof resource.resourceType !== "string" || !resource.resourceType)
      throw Error("Expected a FHIR JSON resource");
    return resource;
  } catch (e) {
    if (e instanceof SyntaxError) throw Error("Invalid FHIR JSON");
    throw e;
  }
}

export function serializeResource(resource: any): string {
  if (!resource || typeof resource.resourceType !== "string" || !resource.resourceType)
    throw Error("Expected a FHIR JSON resource");
  return JSON.stringify(resource, function (key, v) {
    if (typeof v === "number") {
      const token = numericToken(this, key)!;
      if (token !== String(v)) return raw(token);
    }
    return v;
  });
}

// Deep-copy a parsed FHIR object while preserving exact numeric lexemes.
export function cloneResource<T>(value: T): T {
  if (value === null || typeof value !== "object" || value instanceof ExactNumber) return value;
  if (Array.isArray(value)) {
    const out = value.map(cloneResource) as any;
    if ((value as any)[lexemes]) out[lexemes] = { ...(value as any)[lexemes] };
    return out;
  }
  const out: any = {};
  for (const [k, v] of Object.entries(value)) out[k] = cloneResource(v);
  if ((value as any)[lexemes]) out[lexemes] = { ...(value as any)[lexemes] };
  return out;
}
