import type { Space } from "../../src/model";

// Keep the persisted space key for routing. Hyphens are optional in the query,
// including the familiar FHIR-I spelling of Confluence's FHIRI.
export const scopeCode = (space: Space) => (space.key === "FHIRI" ? "FHIR-I" : space.key);
const normalize = (value: string) => value.toLowerCase().replaceAll("&", "and").replace(/[\s-]/g, "");

export function exactSpace(term: string, spaces: Space[]) {
  const needle = normalize(term);
  if (!needle || term.endsWith("-")) return;
  const codes = spaces.filter((s) => normalize(s.key) === needle);
  const matches = codes.length ? codes : spaces.filter((s) => s.name && normalize(s.name) === needle);
  return matches.length === 1 ? matches[0] : undefined;
}

export function matchingSpaces(term: string, spaces: Space[], current?: string, frequent: string[] = []) {
  const needle = normalize(term);
  const priority = [current, ...frequent];
  const score = (s: Space) => {
    const key = normalize(s.key),
      name = normalize(s.name);
    if (!needle) return 0;
    if (term.endsWith("-") && !scopeCode(s).toLowerCase().startsWith(term.toLowerCase())) return -1;
    if (needle === key) return 0;
    if (needle === name) return 1;
    if (key.startsWith(needle) || name.startsWith(needle)) return 2;
    return key.includes(needle) || name.includes(needle) ? 3 : -1;
  };
  return spaces
    .map((space) => {
      const pos = priority.indexOf(space.key);
      return { space, score: score(space), order: pos < 0 ? Infinity : pos };
    })
    .filter((s) => s.score >= 0)
    .sort((a, b) => a.score - b.score || a.order - b.order || a.space.name.localeCompare(b.space.name))
    .map((s) => s.space);
}

export interface ScopeToken {
  start: number;
  end: number;
  value: string;
  selected: Space[];
  valid: boolean;
  // Complete one comma-delimited value without rewriting neighboring text.
  values: { start: number; end: number; value: string; space?: Space }[];
}

const qualifier = "space:";

// Retain offsets into the original text for editing. A name can span words,
// but the ordinary words following a code must stay in the query.
export function scopeTokens(raw: string, spaces: Space[]): ScopeToken[] {
  const tokens: ScopeToken[] = [];
  for (const match of raw.matchAll(/(?:^|\s)(spaces?:(\S*))/gi)) {
    const start = match.index + match[0].length - match[1].length;
    let end = start + match[1].length;
    const valueStart = end - match[2].length;
    if (match[2] && !exactSpace(match[2], spaces)) {
      for (const part of raw.slice(end).matchAll(/\s+\S+/g)) {
        const candidate = normalize(raw.slice(valueStart, end + part[0].length));
        if (!spaces.some((s) => normalize(s.name).startsWith(candidate))) break;
        end += part[0].length;
      }
    }
    const value = raw.slice(valueStart, end);
    let offset = valueStart;
    const values = value.split(",").map((entry) => {
      const field = { start: offset, end: offset + entry.length, value: entry, space: exactSpace(entry, spaces) };
      offset = field.end + 1;
      return field;
    });
    const selected = [...new Set(values.flatMap((v) => (v.space ? [v.space] : [])))];
    tokens.push({ start, end, value, values, selected, valid: values.every((v) => !!v.space) });
  }
  return tokens;
}

export function parseScope(
  raw: string,
  spaces: Space[],
): { text: string; space?: Space; selected: Space[]; invalid?: string } {
  const [token, extra] = scopeTokens(raw, spaces);
  if (!token) return { text: raw.trim(), selected: [] };
  if (extra)
    return { text: "", selected: [], invalid: "Separate spaces with commas, for example space:OO,FMG" };
  const text = [raw.slice(0, token.start).trim(), raw.slice(token.end).trim()].filter(Boolean).join(" ");
  if (!token.valid) return { text, selected: [], invalid: "Choose a matching space" };
  const selected = token.selected;
  return selected.length === 1 ? { text, selected, space: selected[0] } : { text, selected };
}

export interface Edit {
  start: number;
  end: number;
  text: string;
}
export function enterScope(raw: string, token: ScopeToken | undefined, value: string): Edit {
  const separator = !token && raw && !/\s$/.test(raw) ? " " : "";
  return {
    start: token?.start ?? raw.length,
    end: token?.end ?? raw.length,
    text: separator + qualifier + value,
  };
}

export function chooseSpace(raw: string, token: ScopeToken | undefined, space: Space, at?: number): Edit {
  if (!token) return enterScope(raw, token, scopeCode(space));
  const field =
    token.values.find((v) => at != null && v.start <= at && v.end >= at) ??
    token.values.find((v) => !v.space) ??
    token.values[token.values.length - 1];
  return { start: field.start, end: field.end, text: scopeCode(space) };
}

export function toggleSpace(raw: string, token: ScopeToken | undefined, space: Space): Edit {
  const before = token?.selected ?? [];
  const after = before.includes(space) ? before.filter((s) => s !== space) : [...before, space];
  if (token && !after.length) return removeScope(raw, token);
  const edit = enterScope(raw, token, after.map(scopeCode).join(","));
  if (!raw) edit.text += " ";
  return edit;
}

export function removeScope(raw: string, token: ScopeToken): Edit {
  return { start: token.start, end: token.end + Number(raw[token.end] === " "), text: "" };
}

export function deletion(
  raw: string,
  token: ScopeToken,
  a: number,
  b: number,
  backward: boolean,
): Edit | undefined {
  if (a === token.start && b === token.end) return removeScope(raw, token);
  if (a !== b) return;
  if (!token.value && (a === token.end || (!backward && a === token.start))) return removeScope(raw, token);
  const field = backward ? token.values[token.values.length - 1] : token.values[0];
  if (field.space && a === (backward ? token.end : token.start)) {
    return { start: field.start, end: field.end, text: "" };
  }
  if (!backward && a === token.start && !field.value && token.values.length > 1) {
    return { start: field.start, end: field.start + 1, text: "" };
  }
}

// Some keyboards report an already-applied edit as insertCompositionText.
// Repair only the exact one-character deletion at a structural boundary.
export function imeDeletion(raw: string, next: string, token: ScopeToken, caret: number): Edit | undefined {
  if (raw.length !== next.length + 1 || next !== raw.slice(0, caret) + raw.slice(caret + 1)) return;
  const backward = caret === token.end - 1;
  if (!backward && caret !== token.start) return;
  const pos = backward ? token.end : token.start;
  const edit = deletion(raw, token, pos, pos, backward);
  if (!edit) return;
  return { ...edit, start: token.start, end: edit.end - 1, text: raw.slice(token.start, edit.start) };
}

// A jump changes location. Keep only state shared by the two destinations.
export function spaceDestination(href: string, key: string) {
  const [path, params] = href.split("?");
  const base = "/s/" + key;
  if (path.endsWith("/calendar")) {
    const query = new URLSearchParams(params);
    const keep = new URLSearchParams();
    for (const name of ["date", "view"]) if (query.has(name)) keep.set(name, query.get(name)!);
    return base + "/calendar" + (keep.size ? "?" + keep : "");
  }
  if (path.endsWith("/issues")) return base + "/issues";
  return base + (path.endsWith("/pages") ? "/pages" : "");
}
