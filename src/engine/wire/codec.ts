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

/** Lossless JSON parse preserving exact FHIR numeric lexemes (for JSON Patch arrays or FHIR resources). */
export function parseJson(text: string): any {
  try {
    checkKeys(text);
    return needsTokens.test(text) ? JSON.parse(text, revive) : JSON.parse(text);
  } catch (e) {
    if (e instanceof SyntaxError) throw Error("Invalid JSON");
    throw e;
  }
}

/** Copy preserved numeric lexeme metadata onto a newly constructed plain object/array copy. */
export function copyLexemes(from: any, to: any): void {
  if (from && typeof from === "object" && from[lexemes] && to && typeof to === "object") {
    to[lexemes] = Object.assign(Object.create(null), from[lexemes]);
  }
}

export function lexemeOf(parent: any, key: string | number): Token | undefined {
  return parent && typeof parent === "object" ? parent[lexemes]?.[String(key)] : undefined;
}

export function setLexeme(parent: any, key: string | number, token: Token | undefined): void {
  if (!parent || typeof parent !== "object") return;
  const k = String(key);
  if (token) {
    (parent[lexemes] ??= Object.create(null))[k] = { ...token };
  } else if (parent[lexemes] && k in parent[lexemes]) {
    delete parent[lexemes][k];
    if (!Object.keys(parent[lexemes]).length) delete parent[lexemes];
  }
}

export function shiftArrayLexemes(arr: any[], start: number, delta: number): void {
  const map = (arr as any)?.[lexemes];
  if (!map) return;
  const next: Record<string, Token> = Object.create(null);
  let hasAny = false;
  for (const [k, tok] of Object.entries<Token>(map)) {
    const idx = Number(k);
    if (!Number.isInteger(idx)) continue;
    if (delta < 0 && idx >= start + delta && idx < start) continue;
    const dst = idx >= start ? idx + delta : idx;
    if (dst >= 0) {
      next[String(dst)] = tok;
      hasAny = true;
    }
  }
  if (hasAny) (arr as any)[lexemes] = next;
  else delete (arr as any)[lexemes];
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

export function serializeJson(value: any): string {
  return JSON.stringify(value, function (key, v) {
    if (typeof v === "number") {
      const token = numericToken(this, key)!;
      if (token !== String(v)) return raw(token);
    }
    return v;
  });
}

export function serializeResource(resource: any): string {
  if (!resource || typeof resource.resourceType !== "string" || !resource.resourceType)
    throw Error("Expected a FHIR JSON resource");
  return serializeJson(resource);
}

// Deep-copy a parsed FHIR object while preserving exact numeric lexemes.
export function cloneResource<T>(value: T): T {
  if (value === null || typeof value !== "object" || value instanceof ExactNumber) return value;
  if (Array.isArray(value)) {
    const out = value.map(cloneResource) as any;
    if ((value as any)[lexemes]) out[lexemes] = Object.assign(Object.create(null), (value as any)[lexemes]);
    return out;
  }
  const out: any = {};
  for (const [k, v] of Object.entries(value)) out[k] = cloneResource(v);
  if ((value as any)[lexemes]) out[lexemes] = Object.assign(Object.create(null), (value as any)[lexemes]);
  return out;
}
