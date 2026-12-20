// Field-level writes (docs/realtime-design.md section 4): JSON Patch (RFC 6902, with `test`) and
// FHIRPath Patch (a Parameters resource, elements addressed by FHIRPath), applied to a resource
// in memory. Pure: the proxy uses it to compute the result it runs the write rules on, the
// browser to apply its own edits optimistically, and the unit tests exercise it directly.
//
// Supported:
//  - JSON Patch: add, remove, replace, move, copy, test; JSON Pointer with ~0/~1 escapes and
//    `-` (append). A failing `test` throws PatchConflict (the proxy answers 409, naming the path).
//  - FHIRPath Patch: operation types add, insert, delete, replace, move. Paths use this FHIRPath
//    subset: the resource type as root, member access (choice elements by their base name, e.g.
//    `.value` matches valueDecimal), indexers `[n]`, and the functions where(…), extension('url'),
//    first(), last(), exists(), empty(), not(); inside where(): `=`, `!=`, `and`, `or`, `(…)`,
//    string / number / boolean literals and relative paths (incl. nested where).
//    Values are `value[x]` or `part`s (an element built from its parts). Anything else (other
//    functions, operators, `$this`-less arithmetic) is refused with a PatchError (422).
// The proxy refuses conditional and bulk PATCH; this module only patches one resource.

import {
  cloneResource,
  lexemeOf,
  parseJson,
  serializeJson,
  setLexeme,
  shiftArrayLexemes,
} from "./engine/wire/codec";
import { EXT } from "./model";

/** A patch that can't be applied (malformed, a path that doesn't resolve): 400/422. */
export class PatchError extends Error {
  constructor(message: string, public path?: string, public status = 422) { super(message); }
}
/** A `test` that failed: the resource changed under the caller (409). */
export class PatchConflict extends Error {
  constructor(message: string, public path: string, public expected: unknown, public actual: unknown) { super(message); }
}

export type JsonPatchOp =
  | { op: "add" | "replace" | "test"; path: string; value: any }
  | { op: "remove"; path: string }
  | { op: "move" | "copy"; from: string; path: string };

export type Patch = { format: "json-patch"; ops: JsonPatchOp[] } | { format: "fhirpath-patch"; parameters: any };

export const JSON_PATCH_TYPE = "application/json-patch+json";

function mediaBase(contentType: string | undefined): string {
  return (contentType ?? "").split(";", 1)[0].trim().toLowerCase();
}

export function parsePatch(body: any, contentType: string | undefined, inBundle = false): Patch {
  const mime = mediaBase(contentType);
  if (inBundle && body?.resourceType === "Binary") {
    if (mediaBase(body.contentType) !== JSON_PATCH_TYPE) {
      throw new PatchError(`A PATCH entry's Binary must have contentType ${JSON_PATCH_TYPE}`, undefined, 415);
    }
    let ops: any;
    try {
      ops = parseJson(Buffer.from(body.data ?? "", "base64").toString("utf8"));
    } catch {
      throw new PatchError("The PATCH entry's Binary.data is not base64 of a JSON Patch array", undefined, 400);
    }
    if (!Array.isArray(ops)) throw new PatchError("A JSON Patch is an array of operations", undefined, 400);
    return { format: "json-patch", ops };
  }
  if (Array.isArray(body)) {
    if (mime && mime !== JSON_PATCH_TYPE && mime !== "application/json") {
      throw new PatchError(`A JSON Patch needs Content-Type: ${JSON_PATCH_TYPE}`, undefined, 415);
    }
    return { format: "json-patch", ops: body };
  }
  if (body?.resourceType === "Parameters") {
    if (mime && mime !== "application/fhir+json" && mime !== "application/json") {
      throw new PatchError("A FHIRPath Patch needs Content-Type: application/fhir+json", undefined, 415);
    }
    return { format: "fhirpath-patch", parameters: body };
  }
  throw new PatchError(
    `PATCH takes a JSON Patch (Content-Type: ${JSON_PATCH_TYPE}, an array of operations) or a FHIRPath Patch (a Parameters resource)${inBundle ? "; in a transaction the JSON Patch is a Binary" : ""}`,
    undefined,
    415,
  );
}

const MAX_PATCH_DEPTH = 96;
const MAX_JSON_PATCH_OPS = 256;
const MAX_PATCH_NODES = 50_000;
const MAX_FHIRPATH_LENGTH = 2048;
const MAX_FHIRPATH_TOKENS = 256;
const MAX_FHIRPATH_DEPTH = 32;
const MAX_EVAL_STEPS = 10_000;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
function safeKey(k: unknown, path?: string): string {
  if (typeof k !== "string" || !k) throw new PatchError(`${path ?? String(k)}: element name must be a non-empty string`, path, 400);
  if (UNSAFE_KEYS.has(k)) throw new PatchError(`${path ?? k}: "${k}" is not an element name`, path, 400);
  return k;
}

function countNodes(v: unknown, budget: { remaining: number }, depth = 0): void {
  if (depth > MAX_PATCH_DEPTH) throw new PatchError("Patch value exceeds maximum nesting depth", undefined, 400);
  if (--budget.remaining < 0) throw new PatchError("Patch exceeds maximum document complexity", undefined, 413);
  if (Array.isArray(v)) {
    for (const item of v) countNodes(item, budget, depth + 1);
  } else if (v && typeof v === "object") {
    for (const [k, val] of Object.entries(v)) {
      safeKey(k);
      countNodes(val, budget, depth + 1);
    }
  }
}

/** Structural equality, ignoring key order. */
export function deepEqual(a: any, b: any, depth = 0): boolean {
  if (depth > MAX_PATCH_DEPTH) throw new PatchError("Patch value exceeds maximum nesting depth", undefined, 400);
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, k) => deepEqual(x, b[k], depth + 1));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k], depth + 1));
}

const clone = <T>(x: T): T => cloneResource(x);
const show = (v: unknown) => (v === undefined ? "nothing" : JSON.stringify(v)?.slice(0, 200));

/** Drop empty arrays and objects (FHIR JSON never has them), e.g. after removing the last extension. */
const empty = (p: any) => p === undefined || (Array.isArray(p) && !p.length) || (p && typeof p === "object" && !Array.isArray(p) && !Object.keys(p).length);
export function prune(x: any, depth = 0): any {
  if (depth > MAX_PATCH_DEPTH) throw new PatchError("Patch value exceeds maximum nesting depth", undefined, 400);
  if (Array.isArray(x)) {
    const out: any[] = [];
    for (let i = 0; i < x.length; i++) {
      const p = prune(x[i], depth + 1);
      if (!empty(p)) {
        const dst = out.length;
        out.push(p);
        const tok = lexemeOf(x, i);
        if (tok) setLexeme(out, dst, tok);
      }
    }
    return out;
  }
  if (x && typeof x === "object" && !(x instanceof Number)) {
    const out: any = {};
    for (const [k, v] of Object.entries(x)) {
      safeKey(k);
      const p = prune(v, depth + 1);
      if (!empty(p)) {
        out[k] = p;
        const tok = lexemeOf(x, k);
        if (tok) setLexeme(out, k, tok);
      }
    }
    return out;
  }
  return x;
}

// ---------------- JSON Patch ----------------

function pointer(path: string): string[] {
  if (typeof path !== "string") throw new PatchError("A JSON Patch path must be a string", undefined, 400);
  if (path === "") return [];
  if (!path.startsWith("/")) throw new PatchError(`Bad JSON Pointer ${path} (it must start with /)`, path, 400);
  return path.slice(1).split("/").map((s) => safeKey(s.replace(/~1/g, "/").replace(/~0/g, "~"), path));
}

function arrayIndex(arr: any[], tok: string, path: string, forAdd: boolean): number {
  if (tok === "-" && forAdd) return arr.length;
  if (!/^(0|[1-9]\d*)$/.test(tok)) throw new PatchError(`${path}: "${tok}" is not an array index`, path);
  const i = Number(tok);
  if (i > arr.length || (!forAdd && i === arr.length)) throw new PatchError(`${path}: index ${i} is out of range (the array has ${arr.length} items)`, path);
  return i;
}

/** The parent container and last token of a pointer (throws if the parent does not exist). */
function locate(doc: any, path: string): { parent: any; key: string } {
  const toks = pointer(path);
  if (!toks.length) throw new PatchError("Patching the whole document (path \"\") is not supported", path);
  let cur = doc;
  for (const t of toks.slice(0, -1)) {
    if (Array.isArray(cur)) cur = cur[arrayIndex(cur, t, path, false)];
    else if (cur && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, t)) cur = cur[t];
    else throw new PatchError(`${path}: there is nothing at ${"/" + toks.slice(0, toks.indexOf(t) + 1).join("/")}`, path);
  }
  if (cur === null || typeof cur !== "object") throw new PatchError(`${path}: the parent is not an object or array`, path);
  return { parent: cur, key: toks[toks.length - 1] };
}

function getAt(doc: any, path: string): any {
  let cur = doc;
  for (const t of pointer(path)) {
    if (Array.isArray(cur)) { if (!/^(0|[1-9]\d*)$/.test(t) || Number(t) >= cur.length) return undefined; cur = cur[Number(t)]; }
    else if (cur && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, t)) cur = cur[t];
    else return undefined;
  }
  return cur;
}

function getAtWithLexeme(doc: any, path: string): { value: any; lexeme: ReturnType<typeof lexemeOf> } {
  const toks = pointer(path);
  if (!toks.length) return { value: doc, lexeme: undefined };
  let cur = doc;
  for (const t of toks.slice(0, -1)) {
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9]\d*)$/.test(t) || Number(t) >= cur.length) return { value: undefined, lexeme: undefined };
      cur = cur[Number(t)];
    } else if (cur && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, t)) cur = cur[t];
    else return { value: undefined, lexeme: undefined };
  }
  const last = toks[toks.length - 1];
  if (Array.isArray(cur)) {
    if (!/^(0|[1-9]\d*)$/.test(last) || Number(last) >= cur.length) return { value: undefined, lexeme: undefined };
    const idx = Number(last);
    return { value: cur[idx], lexeme: lexemeOf(cur, idx) };
  }
  if (cur && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, last)) {
    return { value: cur[last], lexeme: lexemeOf(cur, last) };
  }
  return { value: undefined, lexeme: undefined };
}

function addAt(doc: any, path: string, value: any, lexeme?: ReturnType<typeof lexemeOf>) {
  const { parent, key } = locate(doc, path);
  if (Array.isArray(parent)) {
    const idx = arrayIndex(parent, key, path, true);
    parent.splice(idx, 0, value);
    shiftArrayLexemes(parent, idx, 1);
    setLexeme(parent, idx, lexeme);
  } else {
    parent[key] = value;
    setLexeme(parent, key, lexeme);
  }
}
function removeAt(doc: any, path: string): { value: any; lexeme: ReturnType<typeof lexemeOf> } {
  const { parent, key } = locate(doc, path);
  if (Array.isArray(parent)) {
    const idx = arrayIndex(parent, key, path, false);
    const lexeme = lexemeOf(parent, idx);
    const value = parent.splice(idx, 1)[0];
    shiftArrayLexemes(parent, idx + 1, -1);
    return { value, lexeme };
  }
  if (!Object.prototype.hasOwnProperty.call(parent, key)) throw new PatchError(`${path}: there is nothing to remove`, path);
  const value = parent[key];
  const lexeme = lexemeOf(parent, key);
  delete parent[key];
  setLexeme(parent, key, undefined);
  return { value, lexeme };
}

/** Apply an RFC 6902 JSON Patch to a copy of `doc`. Throws PatchConflict on a failed test, PatchError otherwise. */
export function applyJsonPatch(doc: any, ops: JsonPatchOp[]): any {
  if (!Array.isArray(ops)) throw new PatchError("A JSON Patch is an array of operations", undefined, 400);
  if (ops.length > MAX_JSON_PATCH_OPS) throw new PatchError(`A JSON Patch is limited to ${MAX_JSON_PATCH_OPS} operations`, undefined, 413);
  const out = clone(doc);
  const budget = { remaining: MAX_PATCH_NODES };
  countNodes(out, budget);
  for (const [k, o] of ops.entries()) {
    if (!o || typeof o !== "object") throw new PatchError(`Operation ${k} is not an object`, undefined, 400);
    const path = (o as any).path;
    switch (o.op) {
      case "test": {
        if (!("value" in o)) throw new PatchError(`Operation ${k} (test) needs a value`, path, 400);
        const actual = getAt(out, path);
        if (!deepEqual(actual, o.value)) throw new PatchConflict(`test failed at ${path}: expected ${show(o.value)}, found ${show(actual)}`, path, o.value, actual);
        break;
      }
      case "add":
        if (!("value" in o)) throw new PatchError(`Operation ${k} (add) needs a value`, path, 400);
        countNodes(o.value, budget);
        addAt(out, path, clone(o.value), lexemeOf(o, "value"));
        break;
      case "remove":
        removeAt(out, path);
        break;
      case "replace": {
        if (!("value" in o)) throw new PatchError(`Operation ${k} (replace) needs a value`, path, 400);
        countNodes(o.value, budget);
        const { parent, key } = locate(out, path);
        const tok = lexemeOf(o, "value");
        if (Array.isArray(parent)) {
          const idx = arrayIndex(parent, key, path, false);
          parent[idx] = clone(o.value);
          setLexeme(parent, idx, tok);
        } else if (Object.prototype.hasOwnProperty.call(parent, key)) {
          parent[key] = clone(o.value);
          setLexeme(parent, key, tok);
        } else throw new PatchError(`${path}: there is nothing to replace (use add)`, path);
        break;
      }
      case "move": case "copy": {
        const from = (o as any).from;
        pointer(from);
        pointer(path);
        if (o.op === "move") {
          if (path === from) {
            if (getAt(out, from) === undefined) throw new PatchError(`${from}: there is nothing to move`, from);
            break;
          }
          if (path.startsWith(from + "/")) throw new PatchError(`Cannot move ${from} into itself`, path);
        }
        if (o.op === "copy") {
          const src = getAtWithLexeme(out, from);
          if (src.value === undefined) throw new PatchError(`${from}: there is nothing to copy`, from);
          countNodes(src.value, budget);
          addAt(out, path, clone(src.value), src.lexeme);
        } else {
          const removed = removeAt(out, from);
          if (removed.value === undefined) throw new PatchError(`${from}: there is nothing to move`, from);
          addAt(out, path, removed.value, removed.lexeme);
        }
        break;
      }
      default: throw new PatchError(`Unknown JSON Patch operation ${(o as any).op}`, path, 400);
    }
  }
  return out;
}

// ---------------- FHIRPath (a subset, with locations so it can be patched) ----------------

/** One item of a FHIRPath result, with where it lives (so it can be replaced or deleted). */
interface Node { value: any; parent?: any; key?: string; index?: number; choiceBase?: string }

type Ast =
  | { t: "lit"; v: any }
  | { t: "root"; name: string }
  | { t: "this" }
  | { t: "member"; of: Ast; name: string }
  | { t: "index"; of: Ast; i: number }
  | { t: "fn"; of: Ast; name: string; args: Ast[] }
  | { t: "bin"; op: "=" | "!=" | "and" | "or"; l: Ast; r: Ast };

const FUNCTIONS = new Set(["where", "extension", "first", "last", "exists", "empty", "not"]);

const TOKEN_RE = /(\$this|[A-Za-z_][A-Za-z0-9_]*|\d+(?:\.\d+)?)/y;

function tokenize(src: string): string[] {
  if (src.length > MAX_FHIRPATH_LENGTH) throw new PatchError(`FHIRPath exceeds ${MAX_FHIRPATH_LENGTH} characters`, undefined, 400);
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    if (out.length >= MAX_FHIRPATH_TOKENS) throw new PatchError(`FHIRPath exceeds ${MAX_FHIRPATH_TOKENS} tokens`, undefined, 400);
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") {
      let j = i + 1, s = "";
      while (j < src.length && src[j] !== "'") { if (src[j] === "\\") { if (j + 1 >= src.length) break; s += src[j + 1]; j += 2; } else s += src[j++]; }
      if (j >= src.length) throw new PatchError(`Unterminated string in ${src}`, src, 400);
      out.push("'" + s); i = j + 1; continue;
    }
    if (c === "`") { const j = src.indexOf("`", i + 1); if (j < 0) throw new PatchError(`Unterminated \` in ${src}`, src, 400); out.push("#" + src.slice(i + 1, j)); i = j + 1; continue; }
    if (src.startsWith("!=", i)) { out.push("!="); i += 2; continue; }
    if ("().,[]=".includes(c)) { out.push(c); i++; continue; }
    TOKEN_RE.lastIndex = i;
    const m = TOKEN_RE.exec(src);
    if (!m) throw new PatchError(`FHIRPath Patch supports a subset of FHIRPath; can't read "${src.slice(i, i + 12)}" in ${src}`, src, 400);
    out.push(m[1]); i += m[1].length;
  }
  return out;
}

export function parseFhirPath(src: string): Ast {
  if (typeof src !== "string" || !src.trim()) throw new PatchError("A FHIRPath Patch operation needs a path", undefined, 400);
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const eat = (t?: string) => { const x = toks[p++]; if (t && x !== t) throw new PatchError(`Expected ${t} in ${src}`, src, 400); if (x === undefined) throw new PatchError(`Unexpected end of ${src}`, src, 400); return x; };
  const isIdent = (t?: string) => !!t && /^[A-Za-z_]/.test(t) && !["and", "or", "true", "false"].includes(t);
  const checkDepth = (d: number) => { if (d > MAX_FHIRPATH_DEPTH) throw new PatchError(`FHIRPath nesting exceeds depth ${MAX_FHIRPATH_DEPTH}`, src, 400); };
  function orE(d: number): Ast { checkDepth(d); let l = andE(d); while (peek() === "or") { p++; l = { t: "bin", op: "or", l, r: andE(d) }; } return l; }
  function andE(d: number): Ast { checkDepth(d); let l = eqE(d); while (peek() === "and") { p++; l = { t: "bin", op: "and", l, r: eqE(d) }; } return l; }
  function eqE(d: number): Ast { checkDepth(d); const l = path(d); if (peek() === "=" || peek() === "!=") { const op = eat() as "=" | "!="; return { t: "bin", op, l, r: path(d) }; } return l; }
  function call(of: Ast, name: string, d: number): Ast {
    checkDepth(d + 1);
    if (!FUNCTIONS.has(name)) throw new PatchError(`FHIRPath function ${name}() is not supported here (supported: ${[...FUNCTIONS].join(", ")})`, src, 400);
    eat("(");
    const args: Ast[] = [];
    if (peek() !== ")") { args.push(orE(d + 1)); while (peek() === ",") { p++; args.push(orE(d + 1)); } }
    eat(")");
    return { t: "fn", of, name, args };
  }
  function primary(d: number): Ast {
    checkDepth(d);
    const t = peek();
    if (t === undefined) throw new PatchError(`Unexpected end of ${src}`, src, 400);
    if (t === "(") { p++; const e = orE(d + 1); eat(")"); return e; }
    if (t.startsWith("'")) { p++; return { t: "lit", v: t.slice(1) }; }
    if (/^\d/.test(t)) { p++; return { t: "lit", v: Number(t) }; }
    if (t === "true" || t === "false") { p++; return { t: "lit", v: t === "true" }; }
    if (t === "$this") { p++; return { t: "this" }; }
    const name = safeKey(t.startsWith("#") ? t.slice(1) : t, src);
    if (isIdent(t) || t.startsWith("#")) {
      p++;
      if (peek() === "(") return call({ t: "this" }, name, d);
      return { t: "root", name };
    }
    throw new PatchError(`Unexpected "${t}" in ${src}`, src, 400);
  }
  function path(d: number): Ast {
    let e = primary(d);
    for (;;) {
      if (peek() === ".") {
        p++;
        const t = eat();
        const name = safeKey(t.startsWith("#") ? t.slice(1) : t, src);
        if (!isIdent(t) && !t.startsWith("#")) throw new PatchError(`Expected a name after . in ${src}`, src, 400);
        e = peek() === "(" ? call(e, name, d) : { t: "member", of: e, name };
      } else if (peek() === "[") {
        p++;
        const n = eat();
        if (!/^\d+$/.test(n)) throw new PatchError(`Only number indexers are supported (${src})`, src, 400);
        eat("]");
        e = { t: "index", of: e, i: Number(n) };
      } else return e;
    }
  }
  const ast = orE(0);
  if (p !== toks.length) throw new PatchError(`Unexpected "${toks[p]}" in ${src}`, src, 400);
  return ast;
}

function children(n: Node, name: string): Node[] {
  const v = n.value;
  if (!v || typeof v !== "object" || Array.isArray(v)) return [];
  let key = name, choiceBase: string | undefined;
  if (!Object.prototype.hasOwnProperty.call(v, name)) {
    // A choice element by its base name: `value` matches valueString, valueDecimal, …
    const k = Object.keys(v).find((x) => x.startsWith(name) && /^[A-Z]/.test(x.slice(name.length)));
    if (!k) return [];
    key = k; choiceBase = name;
  }
  const c = v[key];
  if (Array.isArray(c)) return c.map((x, index) => ({ value: x, parent: v, key, index, choiceBase }));
  return c === undefined || c === null ? [] : [{ value: c, parent: v, key, choiceBase }];
}

const truthy = (c: Node[]) => c.length === 1 && c[0].value === true;
const boolNode = (b: boolean | undefined): Node[] => (b === undefined ? [] : [{ value: b }]);

function evaluate(ast: Ast, ctx: Node[], root: Node, steps = { remaining: MAX_EVAL_STEPS }): Node[] {
  if (--steps.remaining < 0) throw new PatchError("FHIRPath evaluation exceeds complexity budget", undefined, 422);
  switch (ast.t) {
    case "lit": return [{ value: ast.v }];
    case "this": return ctx;
    case "root":
      // The resource type names the root; any other name is a member of the context.
      if (ast.name === root.value?.resourceType && ctx.length === 1 && ctx[0] === root) return [root];
      return ctx.flatMap((n) => children(n, ast.name));
    case "member": return evaluate(ast.of, ctx, root, steps).flatMap((n) => children(n, ast.name));
    case "index": { const c = evaluate(ast.of, ctx, root, steps); return c[ast.i] ? [c[ast.i]] : []; }
    case "bin": {
      if (ast.op === "and" || ast.op === "or") {
        const l = evaluate(ast.l, ctx, root, steps), r = evaluate(ast.r, ctx, root, steps);
        const lb = l.length ? truthy(l) : undefined, rb = r.length ? truthy(r) : undefined;
        if (ast.op === "and") return boolNode(lb === false || rb === false ? false : lb === undefined || rb === undefined ? undefined : true);
        return boolNode(lb === true || rb === true ? true : lb === undefined || rb === undefined ? undefined : false);
      }
      const l = evaluate(ast.l, ctx, root, steps), r = evaluate(ast.r, ctx, root, steps);
      if (!l.length || !r.length) return [];
      const eq = l.length === r.length && l.every((x, k) => deepEqual(x.value, r[k].value));
      return boolNode(ast.op === "=" ? eq : !eq);
    }
    case "fn": {
      const input = evaluate(ast.of, ctx, root, steps);
      switch (ast.name) {
        case "where": {
          if (ast.args.length !== 1) throw new PatchError("where() takes one argument");
          return input.filter((n) => truthy(evaluate(ast.args[0], [n], root, steps)));
        }
        case "extension": {
          const a = ast.args[0];
          if (ast.args.length !== 1 || a.t !== "lit" || typeof a.v !== "string") throw new PatchError("extension() takes one string argument (the url)");
          return input.flatMap((n) => children(n, "extension")).filter((n) => n.value?.url === a.v);
        }
        case "first": return input.slice(0, 1);
        case "last": return input.slice(-1);
        case "exists": return boolNode(input.length > 0);
        case "empty": return boolNode(input.length === 0);
        case "not": return input.length === 1 && typeof input[0].value === "boolean" ? boolNode(!input[0].value) : [];
      }
      throw new PatchError(`Unsupported function ${ast.name}()`);
    }
  }
}

/** Evaluate a FHIRPath (the supported subset) against a resource; the plain values. */
export function fhirPath(resource: any, path: string): any[] {
  const root: Node = { value: resource };
  return evaluate(parseFhirPath(path), [root], root).map((n) => n.value);
}

// ---------------- FHIRPath Patch ----------------

/** Elements that repeat (max = *), for adding to an element that is not there yet. */
const ALWAYS_REPEATING = new Set([
  // every resource / element
  "extension", "modifierExtension", "contained", "identifier", "coding", "note", "contact", "telecom", "given", "prefix", "suffix", "line", "profile", "tag", "security",
  // Task
  "basedOn", "partOf", "performerType", "reasonReference", "insurance", "relevantHistory", "input", "output", "recipient",
  // Communication
  "instantiatesCanonical", "instantiatesUri", "inResponseTo", "category", "medium", "about", "reasonCode", "payload",
  // Group, Questionnaire, QuestionnaireResponse, Basic
  "characteristic", "member", "useContext", "jurisdiction", "derivedFrom", "subjectType", "item", "answer", "enableWhen", "answerOption", "initial", "photo", "address", "qualification", "communication",
]);
function repeatsIn(name: string, parentKey: string | undefined, rootType?: string): boolean {
  if (ALWAYS_REPEATING.has(name)) return true;
  // Context-dependent FHIR R4 cardinalities:
  // - `code` repeats on Questionnaire.code and Questionnaire.item.code (Coding.code, Task.code, Basic.code, Group.code are 0..1).
  if (name === "code") return parentKey === "item" || (!parentKey && rootType === "Questionnaire");
  // - `name` repeats only at Practitioner.name (Group.name, Questionnaire.name, Device.deviceName.name are 0..1).
  if (name === "name") return !parentKey && rootType === "Practitioner";
  return false;
}

/** The value of a FHIRPath Patch `value` parameter: value[x] (with its type) or an element built from parts. */
function partValue(p: any, depth = 0, parentKey?: string): { value: any; type?: string; lexeme?: ReturnType<typeof lexemeOf> } | undefined {
  if (depth > MAX_PATCH_DEPTH) throw new PatchError("Patch parameter exceeds maximum nesting depth", undefined, 400);
  if (!p) return;
  const k = Object.keys(p).find((x) => /^value[A-Z]/.test(x));
  if (k) return { value: clone(p[k]), type: k.slice(5), lexeme: lexemeOf(p, k) };
  if (Array.isArray(p.part)) return { value: partsToElement(p.part, depth + 1, parentKey) };
}
function partsToElement(parts: any[], depth = 0, parentKey?: string): any {
  if (depth > MAX_PATCH_DEPTH) throw new PatchError("Patch parameter exceeds maximum nesting depth", undefined, 400);
  const out: any = {};
  const counts = new Map<string, number>();
  for (const q of parts) counts.set(q.name, (counts.get(q.name) ?? 0) + 1);
  for (const q of parts) {
    safeKey(q.name);
    const pv = partValue(q, depth + 1, q.name);
    if (!pv || pv.value === undefined) continue;
    if (repeatsIn(q.name, parentKey) || (counts.get(q.name) ?? 0) > 1) {
      const arr = (out[q.name] ??= []);
      const idx = arr.length;
      arr.push(pv.value);
      if (pv.lexeme) setLexeme(arr, idx, pv.lexeme);
    } else {
      out[q.name] = pv.value;
      if (pv.lexeme) setLexeme(out, q.name, pv.lexeme);
    }
  }
  return out;
}

interface FpOp { type: string; path: string; name?: string; value?: { value: any; type?: string; lexeme?: ReturnType<typeof lexemeOf> }; index?: number; source?: number; destination?: number }

function targetMember(ast: Ast): string | undefined {
  let cur: Ast = ast;
  while (cur.t === "index" || (cur.t === "fn" && (cur.name === "where" || cur.name === "first" || cur.name === "last"))) cur = cur.of;
  if (cur.t === "fn" && cur.name === "extension") return "extension";
  return cur.t === "member" ? cur.name : undefined;
}

/** Read a FHIRPath Patch Parameters resource into operations (throws PatchError if malformed). */
export function readFhirPathPatch(params: any): FpOp[] {
  if (params?.resourceType !== "Parameters") throw new PatchError("A FHIRPath Patch is a Parameters resource", undefined, 400);
  const ops = (params.parameter || []).filter((p: any) => p.name === "operation");
  if (!ops.length || ops.length !== (params.parameter || []).length) throw new PatchError("A FHIRPath Patch has only parameters named operation", undefined, 400);
  return ops.map((o: any, k: number) => {
    const part = (n: string) => (o.part || []).find((x: any) => x.name === n);
    const str = (n: string) => { const x = part(n); return x?.valueCode ?? x?.valueString ?? x?.valueUri; };
    const int = (n: string) => {
      const p = part(n);
      if (!p) return undefined;
      if (typeof p.valueInteger !== "number" || !Number.isSafeInteger(p.valueInteger)) {
        throw new PatchError(`Operation ${k}: ${n} must be an integer`, undefined, 400);
      }
      return p.valueInteger;
    };
    const type = str("type");
    if (!["add", "insert", "delete", "replace", "move"].includes(type)) throw new PatchError(`Operation ${k}: type must be add, insert, delete, replace or move (got ${type ?? "none"})`, undefined, 400);
    const name = str("name");
    const path = str("path");
    let targetKey: string | undefined = name;
    if (!targetKey && typeof path === "string" && path.trim()) {
      try { targetKey = targetMember(parseFhirPath(path)); } catch { /* validated on apply */ }
    }
    const op: FpOp = { type, path, name, value: partValue(part("value"), 0, targetKey), index: int("index"), source: int("source"), destination: int("destination") };
    if (!op.path) throw new PatchError(`Operation ${k} (${type}) needs a path`, undefined, 400);
    if (op.name != null) safeKey(op.name, op.path);
    if (type === "add" && (!op.name || !op.value)) throw new PatchError(`Operation ${k} (add) needs a name and a value`, op.path, 400);
    if ((type === "insert" || type === "replace") && !op.value) throw new PatchError(`Operation ${k} (${type}) needs a value`, op.path, 400);
    if (type === "insert" && op.index == null) throw new PatchError(`Operation ${k} (insert) needs an index`, op.path, 400);
    if (type === "move" && (op.source == null || op.destination == null)) throw new PatchError(`Operation ${k} (move) needs a source and a destination`, op.path, 400);
    return op;
  });
}

/** The list a path names (its last step is a member): the element holding it and the member name. */
function listOf(ast: Ast, root: Node, path: string): { holder: any; name: string } {
  if (ast.t !== "member" && !(ast.t === "root" && ast.name !== root.value.resourceType)) throw new PatchError(`${path} must name a list (e.g. Task.extension)`, path);
  const prefix: Ast = ast.t === "member" ? ast.of : { t: "this" };
  const holders = evaluate(prefix, [root], root);
  if (holders.length !== 1 || typeof holders[0].value !== "object") throw new PatchError(`${path}: the element holding the list must be exactly one element (found ${holders.length})`, path);
  return { holder: holders[0].value, name: ast.name };
}

/** Apply a FHIRPath Patch (Parameters) to a copy of `resource`. Throws PatchError. */
export function applyFhirPathPatch(resource: any, params: any): any {
  const ops = readFhirPathPatch(params);
  const out = clone(resource);
  const budget = { remaining: MAX_PATCH_NODES };
  countNodes(out, budget);
  const root: Node = { value: out };
  for (const op of ops) {
    if (op.value) countNodes(op.value.value, budget);
    const ast = parseFhirPath(op.path);
    switch (op.type) {
      case "add": {
        const at = evaluate(ast, [root], root);
        if (at.length !== 1 || !at[0].value || typeof at[0].value !== "object") throw new PatchError(`add: ${op.path} must be exactly one element (found ${at.length})`, op.path);
        const el = at[0].value, name = op.name!;
        if (Array.isArray(el[name])) {
          const idx = el[name].length;
          el[name].push(op.value!.value);
          setLexeme(el[name], idx, op.value!.lexeme);
        } else if (el[name] === undefined) {
          if (repeatsIn(name, at[0].key, out.resourceType)) {
            el[name] = [op.value!.value];
            setLexeme(el[name], 0, op.value!.lexeme);
          } else {
            el[name] = op.value!.value;
            setLexeme(el, name, op.value!.lexeme);
          }
        } else throw new PatchError(`add: ${op.path}.${name} already has a value (use replace)`, op.path);
        break;
      }
      case "insert": case "move": {
        const { holder, name } = listOf(ast, root, op.path);
        const list = holder[name] === undefined ? (holder[name] = []) : holder[name];
        if (!Array.isArray(list)) throw new PatchError(`${op.type}: ${op.path} is not a list`, op.path);
        if (op.type === "insert") {
          if (op.index! < 0 || op.index! > list.length) throw new PatchError(`insert: index ${op.index} is out of range for ${op.path} (${list.length} items)`, op.path);
          list.splice(op.index!, 0, op.value!.value);
          shiftArrayLexemes(list, op.index!, 1);
          setLexeme(list, op.index!, op.value!.lexeme);
        } else {
          if (op.source! < 0 || op.source! >= list.length || op.destination! < 0 || op.destination! >= list.length) throw new PatchError(`move: source/destination out of range for ${op.path} (${list.length} items)`, op.path);
          const tok = lexemeOf(list, op.source!);
          const [moved] = list.splice(op.source!, 1);
          shiftArrayLexemes(list, op.source! + 1, -1);
          list.splice(op.destination!, 0, moved);
          shiftArrayLexemes(list, op.destination!, 1);
          setLexeme(list, op.destination!, tok);
        }
        break;
      }
      case "delete": {
        const at = evaluate(ast, [root], root);
        if (!at.length) break; // nothing there: nothing to do
        if (at.length > 1) throw new PatchError(`delete: ${op.path} matches ${at.length} elements; it must match one`, op.path);
        const n = at[0];
        if (!n.parent) throw new PatchError(`delete: ${op.path} is the resource itself`, op.path);
        if (n.index !== undefined) {
          n.parent[n.key!].splice(n.index, 1);
          shiftArrayLexemes(n.parent[n.key!], n.index + 1, -1);
        } else {
          delete n.parent[n.key!];
          setLexeme(n.parent, n.key!, undefined);
        }
        break;
      }
      case "replace": {
        const at = evaluate(ast, [root], root);
        if (at.length !== 1) throw new PatchError(`replace: ${op.path} must match exactly one element (found ${at.length})`, op.path);
        const n = at[0];
        if (!n.parent) throw new PatchError(`replace: ${op.path} is the resource itself`, op.path);
        const v = op.value!.value;
        if (n.index !== undefined) {
          n.parent[n.key!][n.index] = v;
          setLexeme(n.parent[n.key!], n.index, op.value!.lexeme);
        } else if (n.choiceBase && op.value!.type && n.key !== n.choiceBase + op.value!.type) {
          // A choice element takes the type of the new value (valueDecimal -> valueString).
          delete n.parent[n.key!];
          setLexeme(n.parent, n.key!, undefined);
          const nextKey = n.choiceBase + op.value!.type;
          n.parent[nextKey] = v;
          setLexeme(n.parent, nextKey, op.value!.lexeme);
        } else {
          n.parent[n.key!] = v;
          setLexeme(n.parent, n.key!, op.value!.lexeme);
        }
        break;
      }
    }
  }
  return out;
}

/** Apply either kind of patch. */
export function applyPatch(resource: any, patch: Patch): any {
  return prune(patch.format === "json-patch" ? applyJsonPatch(resource, patch.ops) : applyFhirPathPatch(resource, patch.parameters));
}

const MAX_PROVENANCE_PATCH_BYTES = 100_000;

/** Build a valid Provenance patch extension without mid-JSON truncation (falls back to sha256 digest over 100 KB). */
export function patchProvenanceExt(patch: Patch | undefined) {
  if (!patch) return [];
  const doc = serializeJson(patch.format === "json-patch" ? patch.ops : patch.parameters);
  if (Buffer.byteLength(doc) <= MAX_PROVENANCE_PATCH_BYTES) {
    return [
      {
        url: EXT.patch,
        extension: [
          { url: "format", valueCode: patch.format },
          { url: "document", valueString: doc },
        ],
      },
    ];
  }
  const sha256 = new Bun.CryptoHasher("sha256").update(doc).digest("hex");
  return [
    {
      url: EXT.patch,
      extension: [
        { url: "format", valueCode: patch.format },
        { url: "truncated", valueBoolean: true },
        { url: "sha256", valueString: sha256 },
      ],
    },
  ];
}

// ---------------- building patches (browser and prompts) ----------------

/** A JSON Pointer token. */
export const ptr = (...toks: (string | number)[]) => "/" + toks.map((t) => String(t).replace(/~/g, "~0").replace(/\//g, "~1")).join("/");

/** One FHIRPath Patch operation as a Parameters part. `value` is [type, value] (e.g. ["Coding", {...}]) or parts. */
export function fpOp(type: "add" | "insert" | "delete" | "replace" | "move", path: string, opts: { name?: string; value?: [string, any]; parts?: any[]; index?: number } = {}) {
  return {
    name: "operation",
    part: [
      { name: "type", valueCode: type },
      { name: "path", valueString: path },
      ...(opts.name ? [{ name: "name", valueString: opts.name }] : []),
      ...(opts.index != null ? [{ name: "index", valueInteger: opts.index }] : []),
      ...(opts.value ? [{ name: "value", [`value${opts.value[0]}`]: opts.value[1] }] : []),
      ...(opts.parts ? [{ name: "value", part: opts.parts }] : []),
    ],
  };
}
export const fhirPathPatch = (ops: any[]) => ({ resourceType: "Parameters", parameter: ops });

/** A FHIRPath string literal. */
export const fpString = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

/** An extension (with nested extensions) as FHIRPath Patch parts. */
export function extensionParts(e: any): any[] {
  const parts: any[] = [{ name: "url", valueUri: e.url }];
  for (const [k, v] of Object.entries(e)) {
    if (k === "url") continue;
    if (k === "extension") for (const x of v as any[]) parts.push({ name: "extension", part: extensionParts(x) });
    else if (k.startsWith("value")) parts.push({ name: k, [k]: v });
  }
  return parts;
}
