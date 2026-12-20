// SDC expressions (Structured Data Capture), evaluated with a real FHIRPath engine (fhirpath.js and
// its R4 model) in the browser and in the proxy alike, so what the fill page shows and what the proxy
// accepts agree. Supported on a Questionnaire:
//  - launchContext (declares %issue, %user, %space: the Task, the Practitioner filling it, the space Group)
//  - variable (Questionnaire- or item-level, name + FHIRPath expression; evaluated in order)
//  - initialExpression (pre-population: the item's first answers when the form opens)
//  - calculatedExpression (an answer kept equal to the expression; shown read-only)
//  - enableWhenExpression (shown only when true; R4 enableWhen and required work as before)
//  - answerExpression (the choices, computed: Codings or strings)
// Expressions see %resource (the response as filled so far), %questionnaire, the launch context
// names and the variables. Language text/fhirpath only; anything else is ignored with a note.

import { compileExpression } from "#sdc-compiler";

const SDC_BASE = "http://hl7.org/fhir/uv/sdc/StructureDefinition";
export const SDC = {
  launchContext: `${SDC_BASE}/sdc-questionnaire-launchContext`,
  initialExpression: `${SDC_BASE}/sdc-questionnaire-initialExpression`,
  calculatedExpression: `${SDC_BASE}/sdc-questionnaire-calculatedExpression`,
  enableWhenExpression: `${SDC_BASE}/sdc-questionnaire-enableWhenExpression`,
  answerExpression: `${SDC_BASE}/sdc-questionnaire-answerExpression`,
  variable: "http://hl7.org/fhir/StructureDefinition/variable",
};

export type ExprKind = "initialExpression" | "calculatedExpression" | "enableWhenExpression" | "answerExpression";
/** What expressions can see, besides %resource: the launch context (issue, user, space) and anything else by name. */
export type LaunchContext = Record<string, any>;

const exprOf = (holder: any, url: string): string | undefined => {
  const e = (holder?.extension || []).find((x: any) => x.url === url)?.valueExpression;
  return e && (!e.language || e.language === "text/fhirpath") ? e.expression : undefined;
};
export const itemExpression = (item: any, kind: ExprKind) => exprOf(item, SDC[kind]);
const expressionExtensions = new Set<string>(Object.values(SDC));
/** Detect SDC before loading the browser evaluator, including nested groups. */
export function hasExpressions(node: any): boolean {
  return !!(node.extension?.some((e: any) => expressionExtensions.has(e.url)) ||
    node.item?.some(hasExpressions));
}

/** An expression that does not parse or fails: the message, for the builder and the proxy's refusal. */
export class ExprError extends Error { constructor(message: string, public expression: string) { super(message); } }

/** Bounded LRU cache for compiled FHIRPath expressions (avoids 2,000-entry cliff-clear thrashing). */
export const MAX_COMPILED_EXPRESSIONS = 2000;
export const MAX_EXPRESSION_LENGTH = 2048;
export const MAX_EXPRESSION_DEPTH = 32;
const MAX_VARS_COUNT = 64;
const MAX_VARS_BYTES = 262_144;
const UNSAFE_VAR_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const compiled = new Map<string, any>();

const ESCAPES: Record<string, string> = { r: "\r", n: "\n", t: "\t", f: "\f" };
/** The name a backtick-quoted identifier stands for, with escapes read as the evaluator reads them. */
const unescapeIdentifier = (s: string) => s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, e: string) =>
  e.length > 1 ? String.fromCharCode(parseInt(e.slice(1), 16)) : ESCAPES[e] ?? e);
/** An expression with its quoted identifiers spelled out, to look for the operations it uses. */
const plainNames = (expression: string) => !expression.includes("`") ? expression :
  expression.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|`((?:\\.|[^`\\])*)`/g, (all, name?: string) => name === undefined ? all : ` ${unescapeIdentifier(name)} `);

/**
 * Validate an untrusted SDC FHIRPath expression before compiling/evaluating it:
 * - Bounded length and parenthesis/bracket nesting depth (prevents parser CPU/stack exhaustion)
 * - No NUL bytes
 * - Blocks JS-RegExp FHIRPath functions (`matches`, `matchesFull`, `replaceMatches`) outside string
 *   literals to prevent catastrophic-backtracking ReDoS on the server event loop. The evaluator
 *   refuses them again when one is called (regexGuard.ts), whatever this scan made of the text.
 */
function checkSafeExpression(expression: string): void {
  if (typeof expression !== "string" || !expression.trim()) {
    throw new ExprError("Empty FHIRPath expression", String(expression ?? ""));
  }
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    throw new ExprError(`FHIRPath expression exceeds ${MAX_EXPRESSION_LENGTH} characters`, expression.slice(0, 120));
  }
  if (expression.includes("\0")) {
    throw new ExprError("FHIRPath expression contains NUL byte", expression.slice(0, 120));
  }
  // Scan outside single-quoted literals / backtick identifiers / comments to check nesting & blocked functions.
  let depth = 0;
  let stripped = "";
  for (let i = 0; i < expression.length; i++) {
    const ch = expression[i];
    if (ch === "'") {
      stripped += " ";
      while (++i < expression.length && expression[i] !== "'") {
        if (expression[i] === "\\") i++;
      }
      continue;
    }
    if (ch === "`") {
      // A quoted identifier can name a function too: compare the name the evaluator will see.
      const start = i + 1;
      while (++i < expression.length && expression[i] !== "`") {
        if (expression[i] === "\\") i++;
      }
      const name = unescapeIdentifier(expression.slice(start, i));
      stripped += /^\w+$/.test(name) ? ` ${name} ` : " _ ";
      continue;
    }
    if (ch === "/" && expression[i + 1] === "/") {
      while (i < expression.length && expression[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && expression[i + 1] === "*") {
      i += 2;
      while (i < expression.length && !(expression[i] === "*" && expression[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (ch === "(" || ch === "[") {
      if (++depth > MAX_EXPRESSION_DEPTH) {
        throw new ExprError(`FHIRPath expression exceeds nesting depth ${MAX_EXPRESSION_DEPTH}`, expression.slice(0, 120));
      }
    } else if (ch === ")" || ch === "]") {
      if (depth > 0) depth--;
    }
    stripped += ch;
  }
  if (/\b(?:matches|matchesFull|replaceMatches)\s*\(/i.test(stripped)) {
    throw new ExprError(
      "FHIRPath regex functions (matches, matchesFull, replaceMatches) are not permitted in SDC expressions",
      expression.slice(0, 120),
    );
  }
}

function compile(expression: string) {
  checkSafeExpression(expression);
  let f = compiled.get(expression);
  if (f) {
    // Refresh recency in O(1).
    compiled.delete(expression);
    compiled.set(expression, f);
    return f;
  }
  try {
    f = compileExpression(expression);
  } catch (e) {
    throw new ExprError(`Cannot read FHIRPath "${expression}": ${(e as Error).message}`, expression);
  }
  if (compiled.size >= MAX_COMPILED_EXPRESSIONS) {
    const oldest = compiled.keys().next().value;
    if (oldest !== undefined) compiled.delete(oldest);
  }
  compiled.set(expression, f);
  return f;
}

export function compiledCacheSize(): number {
  return compiled.size;
}

// ---------- bounded evaluation ----------
// Forms are authored by participants but evaluated on the shared server event loop, including for
// anonymous $validate callers. Every evaluation is charged an estimate of the nodes it visits.
// The estimate is deterministic, so the browser and the proxy accept the same responses.
export const MAX_EXPRESSION_WORK = 600_000;
/** Work shared by a set of evaluations, over a response of `nodes` items and answers. */
export interface Meter { nodes: number; spent: number }

export function spend(meter: Meter, cost: number, expression = "") {
  meter.spent += cost;
  if (meter.spent > MAX_EXPRESSION_WORK) {
    throw new ExprError("This form's calculations are too costly for a response of this size", expression.slice(0, 120));
  }
}

// ---------- measured work ----------
// The estimate in evaluateIn cannot see literal collections, or how often an expression loops.
// The evaluator reports every step it takes, so charge those too, before a long or
// endless loop can hold the event loop. A step costs its result: one unit per item, plus
// the text it built.
const WIDE_INTEGER = 64;
/** Operations that compare every pair of simple values, so cost grows with the square of their input. */
const PAIRWISE = /[|~]|\b(?:distinct|isDistinct|union|intersect|exclude|subsetOf|supersetOf)\b/;
/** Operations that read whole objects to compare them. */
const COMPARES = /[|~=]|\b(?:distinct|isDistinct|union|intersect|exclude|subsetOf|supersetOf|repeat)\b/;
const plain = (o: object) => { const p = Object.getPrototypeOf(o); return p === Object.prototype || p === null || Array.isArray(o); };

const weights = new WeakMap<object, number>();
/** Approximate number of values inside an object, worked out once. */
function weightOf(v: any): number {
  if (!v || typeof v !== "object" || !plain(v)) return 1;
  const known = weights.get(v);
  if (known !== undefined) return known;
  let n = 1;
  for (const k of Object.keys(v)) n += weightOf(v[k]);
  weights.set(v, n);
  return n;
}

/** Charges the steps of one evaluation, beyond the `prepaid` estimate. */
class StepCharge {
  private last: unknown;
  /** Arguments of `repeat`, with the number of simple values each has produced. */
  private repeats = new Map<object, number>();
  /** Text inserted once per item or character of the input: `replace` and `join`. */
  private inserts = new Map<object, number>();
  private pairwise: boolean;
  private compares: boolean;
  /** The refusal, kept because the evaluator may rewrap what a step throws. */
  refused?: ExprError;

  constructor(private meter: Meter, private prepaid: number, private expression: string) {
    const names = plainNames(expression);
    this.pairwise = PAIRWISE.test(names);
    this.compares = COMPARES.test(names);
  }

  charge(cost: number) {
    const covered = Math.min(cost, this.prepaid);
    this.prepaid -= covered;
    try {
      if (cost > covered) spend(this.meter, cost - covered, this.expression);
    } catch (e) {
      this.refused = e as ExprError;
      throw e;
    }
  }

  step = (_ctx: unknown, input: unknown, result: unknown, node: any) => {
    if (node.type === "Functn" && Array.isArray(result)) {
      const name = [result[0]].flat()[0];
      const args = result[1]?.children;
      if (name === "repeat" && args?.[0]) this.repeats.set(args[0], 0);
      if (name === "replace" && args?.[1]) this.inserts.set(args[1], this.textOf(input));
      if (name === "join" && args?.[0]) this.inserts.set(args[0], Array.isArray(input) ? input.length : 1);
      return this.charge(1);
    }
    if (!Array.isArray(result)) return this.charge(1);
    let cost = 1;
    let simple = 0;
    // Wrapping nodes (parentheses, terms) pass their child's result on without more work.
    if (result !== this.last || this.repeats.has(node)) {
      cost += result.length;
      for (const item of result) {
        // The evaluator wraps values read from a resource. Look at the value inside.
        const v = item && typeof item === "object" && !plain(item) && "data" in item ? item.data : item;
        if (typeof v === "string") cost += v.length / 16;
        else if (typeof v === "bigint" && BigInt.asIntN(WIDE_INTEGER, v) !== v) cost += MAX_EXPRESSION_WORK;
        if (!v || typeof v !== "object" || !plain(v)) simple++;
        else if (this.compares) cost += weightOf(v) / 8;
      }
      if (this.pairwise) cost += result.length ** 2 / (simple ? 16 : 32);
    }
    this.last = result;
    const repeated = this.repeats.get(node);
    if (repeated !== undefined && simple) {
      // Each new value is compared with all the earlier ones.
      this.repeats.set(node, repeated + simple);
      cost += (repeated * simple) / 4;
    }
    const inserted = this.inserts.get(node);
    if (inserted !== undefined) cost += (inserted * this.textOf(result)) / 16;
    this.charge(cost);
  };

  private textOf(values: unknown): number {
    let n = 0;
    for (const item of Array.isArray(values) ? values : [values]) {
      const v = (item as any)?.data ?? item;
      if (typeof v === "string") n += v.length;
    }
    return n;
  }
}

/** Evaluate one FHIRPath expression; the result is always a list (FHIRPath collections). */
export function evaluate(expression: string, resource: any, vars: Record<string, any>, meter: Meter = { nodes: 1, spent: 0 }, prepaid = 0): any[] {
  const steps = new StepCharge(meter, prepaid, expression);
  try {
    const out = compile(expression)(resource ?? {}, vars, { debugger: steps.step });
    // fhirpath.js wraps FHIR primitives (FP_Type) for dates and quantities; plain JSON keeps answers simple.
    const values = (Array.isArray(out) ? out : [out]).map((v: any) => (v && typeof v === "object" && typeof v.toString === "function" && v.constructor?.name?.startsWith("FP_") ? v.toString() : v));
    // Callers write results out as JSON, so a list of large objects costs its full size.
    let size = 0;
    for (const v of values) if (v !== resource && v && typeof v === "object") size += weightOf(v);
    steps.charge(size / 8);
    return values;
  } catch (e) {
    if (steps.refused) throw steps.refused;
    if (e instanceof ExprError) throw e;
    throw new ExprError(`FHIRPath "${expression}" failed: ${(e as Error).message}`, expression);
  }
}

// Macros that evaluate their argument once per item of the input collection.
const ITERATES = new Set(["where", "select", "all", "exists", "repeat", "aggregate", "sort"]);
/** Each %variable in an expression, with the number of iterating calls around it. */
interface VarRef { name: string; depth: number }
const refsOf = new Map<string, VarRef[]>();
function variableRefs(expression: string): VarRef[] {
  const known = refsOf.get(expression);
  if (known) return known;
  const refs: VarRef[] = [];
  const parens: boolean[] = [];
  const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|%?'(?:\\.|[^'\\])*'|%?`(?:\\.|[^`\\])*`|%[A-Za-z_]\w*|([A-Za-z_]\w*)?\s*\(|\)/g;
  for (const m of expression.matchAll(token)) {
    const t = m[0];
    if (t[0] === "%") refs.push({ name: t.slice(1).replace(/^['`]|['`]$/g, ""), depth: parens.filter(Boolean).length });
    else if (t === ")") parens.pop();
    else if (t.endsWith("(")) parens.push(ITERATES.has(m[1]));
  }
  if (refsOf.size >= MAX_COMPILED_EXPRESSIONS) refsOf.clear();
  refsOf.set(expression, refs);
  return refs;
}

/** Variables in scope, their approximate sizes in nodes, and which of them depend on the current row. */
export interface VarScope {
  vars: Record<string, any>;
  sizes: Map<string, number>;
  local: Set<string>;
  /** Values that are the same for every row, by the extension that defines them. */
  shared: Map<object, any[]>;
  count: number;
  bytes: number;
}

/**
 * Evaluate on a focus and report whether the result depends on it. A result that never read the
 * row (or a variable computed from it) is the same for every row, so callers can reuse it.
 */
export function evaluateIn(expression: string, focus: any, scope: VarScope, meter: Meter, isRow: boolean): { values: any[]; local: boolean } {
  let cost = isRow ? 8 : 1 + meter.nodes;
  for (const { name, depth } of variableRefs(expression)) {
    const size = name === "context" && isRow ? 8 : scope.sizes.get(name) ?? meter.nodes;
    cost += size * meter.nodes ** depth;
  }
  spend(meter, cost, expression);
  if (!isRow) return { values: evaluate(expression, focus, scope.vars, meter, cost), local: false };
  let local = false;
  const row = new Proxy(focus, {
    // The evaluator reads the type and path marker of every root. Neither differs between rows.
    get: (o, k) => { if (k !== "resourceType" && k !== "__path__") local = true; return o[k]; },
    has: (o, k) => { local = true; return k in o; },
    ownKeys: (o) => { local = true; return Reflect.ownKeys(o); },
    getOwnPropertyDescriptor: (o, k) => { local = true; return Reflect.getOwnPropertyDescriptor(o, k); },
  });
  const vars = !scope.local.size ? scope.vars : new Proxy(scope.vars, {
    get: (o, k) => { if (scope.local.has(k as string)) local = true; return o[k as string]; },
  });
  const values = evaluate(expression, row, vars, meter, cost);
  // Return the row itself rather than its tracking wrapper.
  return { values: values.map((v) => (v === row ? focus : v)), local };
}

function addVariables(scope: VarScope, holders: any[], focus: any, meter: Meter, isRow: boolean): VarScope {
  const next: VarScope = {
    ...scope, vars: Object.assign(Object.create(null), scope.vars), sizes: new Map(scope.sizes), local: new Set(scope.local),
  };
  for (const holder of holders) {
    for (const e of (holder?.extension || []).filter((x: any) => x.url === SDC.variable)) {
      const v = e.valueExpression;
      if (!v?.name || !v.expression || (v.language && v.language !== "text/fhirpath")) continue;
      if (UNSAFE_VAR_NAMES.has(v.name) || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(v.name)) {
        throw new ExprError(`Invalid SDC variable name "${v.name}"`, v.expression);
      }
      if (++next.count > MAX_VARS_COUNT) {
        throw new ExprError(`Too many SDC variables (limit ${MAX_VARS_COUNT})`, v.expression);
      }
      const known = next.shared.get(e);
      const { values, local } = known ? { values: known, local: false } : evaluateIn(v.expression, focus, next, meter, isRow);
      if (isRow && !local) next.shared.set(e, values);
      const bytes = JSON.stringify(values).length;
      next.bytes += bytes;
      if (next.bytes > MAX_VARS_BYTES) {
        throw new ExprError("SDC variable evaluation exceeded memory budget", v.expression);
      }
      next.vars[v.name] = values;
      next.sizes.set(v.name, 1 + Math.floor(bytes / 32));
      if (local) next.local.add(v.name);
      else next.local.delete(v.name);
    }
  }
  return next;
}

/** The launch context and Questionnaire variables: the same for every item. */
export function rootScope(q: any, qr: any, ctx: LaunchContext, meter: Meter): VarScope {
  const vars = Object.assign(Object.create(null), { resource: qr, questionnaire: q, ...ctx });
  const sizes = new Map(Object.keys(ctx).map((k) => [k, 1] as const));
  return addVariables({ vars, sizes, local: new Set(), shared: new Map(), count: 0, bytes: 0 }, [q], qr, meter, false);
}
/** Add the variables of an item and its ancestors. */
export const itemScope = (root: VarScope, chain: any[], focus: any, meter: Meter, isRow: boolean): VarScope =>
  chain.some((i) => i.extension?.some((e: any) => e.url === SDC.variable)) ? addVariables(root, chain, focus, meter, isRow) : root;

/**
 * The variables an expression on `item` sees: launch context, Questionnaire variables, then those
 * of the item's ancestors and the item. Broken variable expressions propagate `ExprError` rather
 * than being silently coerced to `[]` (callers may handle or surface them explicitly).
 */
export function varsFor(q: any, qr: any, ctx: LaunchContext, chain: any[] = [], focus = qr): Record<string, any> {
  const meter = { nodes: 1, spent: 0 };
  return itemScope(rootScope(q, qr, ctx, meter), chain, focus, meter, false).vars;
}

/** FHIRPath truth: a single true. */
export const truthy = (r: any[]) => r.length === 1 && r[0] === true;

function parseBooleanValue(v: any): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") {
    if (v === 1) return true;
    if (v === 0) return false;
    return undefined;
  }
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (s === "true" || s === "yes" || s === "1") return true;
    if (s === "false" || s === "no" || s === "0") return false;
  }
  return undefined;
}

/** Expression results as answer values for an item of this type. */
export function toAnswerValues(type: string, values: any[]): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const v of values) {
    if (v == null || v === "") continue;
    if (typeof v === "object" && Object.keys(v).some((k) => k.startsWith("value"))) { out.push(v); continue; }
    switch (type) {
      case "boolean": {
        const b = parseBooleanValue(v);
        if (b !== undefined) out.push({ valueBoolean: b });
        break;
      }
      case "integer": { const n = Number(v); if (Number.isInteger(n)) out.push({ valueInteger: n }); break; }
      case "decimal": { const n = Number(v); if (Number.isFinite(n)) out.push({ valueDecimal: n }); break; }
      case "date": out.push({ valueDate: String(v).slice(0, 10) }); break;
      case "time": out.push({ valueTime: String(v) }); break;
      case "dateTime": out.push({ valueDateTime: String(v) }); break;
      case "url": out.push({ valueUri: String(v) }); break;
      case "reference": out.push({ valueReference: typeof v === "object" ? { reference: v.reference, ...(v.display ? { display: v.display } : {}) } : { reference: String(v) } }); break;
      case "choice": case "open-choice":
        if (typeof v === "object" && (v.code || v.display)) out.push({ valueCoding: { ...(v.system ? { system: v.system } : {}), ...(v.code ? { code: v.code } : {}), ...(v.display ? { display: v.display } : {}) } });
        else out.push({ valueString: String(v) });
        break;
      default: out.push({ valueString: typeof v === "object" ? JSON.stringify(v) : String(v) });
    }
  }
  return out;
}

/** Choices from an answerExpression, as answerOptions (Codings stay Codings; anything else is a string). */
export function optionsFrom(values: any[]): { valueCoding?: any; valueString?: string }[] {
  return values.filter((v) => v != null && v !== "").map((v) => (typeof v === "object" && (v.code || v.display) ? { valueCoding: { ...(v.system ? { system: v.system } : {}), ...(v.code ? { code: v.code } : {}), ...(v.display ? { display: v.display } : {}) } } : { valueString: String(v) }));
}

/** FHIRPath for "this issue's value of custom field <key>": what a template's initialExpression uses to copy a field into the form. */
export const fieldExpression = (key: string, fieldExt: string) => `%issue.extension.where(url = '${fieldExt}' and extension('key').value = '${key}').extension('value').value`;
