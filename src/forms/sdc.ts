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
/** The launch context codes SDC defines that Stoke supplies. */
export const LAUNCH_CONTEXT_SYSTEM = "http://hl7.org/fhir/uv/sdc/CodeSystem/launchContext";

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

/**
 * Validate an untrusted SDC FHIRPath expression before compiling/evaluating it:
 * - Bounded length and parenthesis/bracket nesting depth (prevents parser CPU/stack exhaustion)
 * - No NUL bytes
 * - Blocks JS-RegExp FHIRPath functions (`matches`, `matchesFull`, `replaceMatches`) outside string
 *   literals to prevent catastrophic-backtracking ReDoS on the server event loop.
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
      stripped += " ";
      while (++i < expression.length && expression[i] !== "`") {
        if (expression[i] === "\\") i++;
      }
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

/** Evaluate one FHIRPath expression; the result is always a list (FHIRPath collections). */
export function evaluate(expression: string, resource: any, vars: Record<string, any>): any[] {
  try {
    const out = compile(expression)(resource ?? {}, vars);
    // fhirpath.js wraps FHIR primitives (FP_Type) for dates and quantities; plain JSON keeps answers simple.
    return (Array.isArray(out) ? out : [out]).map((v: any) => (v && typeof v === "object" && typeof v.toString === "function" && v.constructor?.name?.startsWith("FP_") ? v.toString() : v));
  } catch (e) {
    if (e instanceof ExprError) throw e;
    throw new ExprError(`FHIRPath "${expression}" failed: ${(e as Error).message}`, expression);
  }
}

/**
 * The variables an expression on `item` sees: launch context, Questionnaire variables, then those
 * of the item's ancestors and the item. Broken variable expressions propagate `ExprError` rather
 * than being silently coerced to `[]` (callers may handle or surface them explicitly).
 */
export function varsFor(q: any, qr: any, ctx: LaunchContext, chain: any[] = []): Record<string, any> {
  const vars: Record<string, any> = Object.assign(Object.create(null), { resource: qr, questionnaire: q, ...ctx });
  let count = 0;
  let totalBytes = 0;
  for (const holder of [q, ...chain]) {
    for (const e of (holder?.extension || []).filter((x: any) => x.url === SDC.variable)) {
      const v = e.valueExpression;
      if (!v?.name || !v.expression || (v.language && v.language !== "text/fhirpath")) continue;
      if (UNSAFE_VAR_NAMES.has(v.name) || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(v.name)) {
        throw new ExprError(`Invalid SDC variable name "${v.name}"`, v.expression);
      }
      if (++count > MAX_VARS_COUNT) {
        throw new ExprError(`Too many SDC variables (limit ${MAX_VARS_COUNT})`, v.expression);
      }
      const val = evaluate(v.expression, qr, vars);
      totalBytes += JSON.stringify(val).length;
      if (totalBytes > MAX_VARS_BYTES) {
        throw new ExprError("SDC variable evaluation exceeded memory budget", v.expression);
      }
      vars[v.name] = val;
    }
  }
  return vars;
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
