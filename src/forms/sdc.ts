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

import fhirpath from "fhirpath";
import r4 from "fhirpath/fhir-context/r4";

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
export const hasExpressions = (q: any): boolean => {
  let any = false;
  const visit = (items: any[] | undefined) => { for (const i of items || []) { if ((i.extension || []).some((e: any) => Object.values(SDC).includes(e.url))) any = true; visit(i.item); } };
  visit(q.item);
  return any || (q.extension || []).some((e: any) => e.url === SDC.variable || e.url === SDC.launchContext);
};

/** An expression that does not parse or fails: the message, for the builder and the proxy's refusal. */
export class ExprError extends Error { constructor(message: string, public expression: string) { super(message); } }

const compiled = new Map<string, any>();
function compile(expression: string) {
  let f = compiled.get(expression);
  if (!f) {
    try { f = fhirpath.compile(expression, r4 as any); } catch (e) { throw new ExprError(`Cannot read FHIRPath "${expression}": ${(e as Error).message}`, expression); }
    if (compiled.size > 2000) compiled.clear();
    compiled.set(expression, f);
  }
  return f;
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

/** The variables an expression on `item` sees: launch context, Questionnaire variables, then those of the item's ancestors and the item. */
export function varsFor(q: any, qr: any, ctx: LaunchContext, chain: any[] = []): Record<string, any> {
  const vars: Record<string, any> = { resource: qr, questionnaire: q, ...ctx };
  for (const holder of [q, ...chain]) {
    for (const e of (holder?.extension || []).filter((x: any) => x.url === SDC.variable)) {
      const v = e.valueExpression;
      if (!v?.name || !v.expression || (v.language && v.language !== "text/fhirpath")) continue;
      try { vars[v.name] = evaluate(v.expression, qr, vars); } catch { vars[v.name] = []; }
    }
  }
  return vars;
}

/** FHIRPath truth: a single true. */
export const truthy = (r: any[]) => r.length === 1 && r[0] === true;

/** Expression results as answer values for an item of this type. */
export function toAnswerValues(type: string, values: any[]): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const v of values) {
    if (v == null || v === "") continue;
    if (typeof v === "object" && Object.keys(v).some((k) => k.startsWith("value"))) { out.push(v); continue; }
    switch (type) {
      case "boolean": out.push({ valueBoolean: v === true || v === "true" }); break;
      case "integer": { const n = Number(v); if (Number.isInteger(n)) out.push({ valueInteger: n }); break; }
      case "decimal": { const n = Number(v); if (Number.isFinite(n)) out.push({ valueDecimal: n }); break; }
      case "date": out.push({ valueDate: String(v).slice(0, 10) }); break;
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
