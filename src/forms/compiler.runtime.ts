// Browser-only FHIRPath runtime chunk loaded dynamically by compiler.browser.ts.
// Imports modular `fhirpath/src/fhirpath.js` so production builds (via browserFhirpathPlugin)
// can split out @lhncbc/ucum-lhc and prune unused clinical R4 resources from r4BrowserContext.ts.
// If a form ever uses UCUM quantity conversion or a non-Stoke clinical R4 resource,
// full UCUM and/or full R4 context load dynamically on demand before evaluation.

import fhirpath from "fhirpath/src/fhirpath.js";
import r4Base from "./r4BrowserContext";
import { regexGuard } from "./regexGuard";
import { loadFullUcum } from "./ucumProxy";
import { STOKE_R4_RESOURCES } from "./r4Slim";

let activeModel: any = r4Base;
let fullModelPromise: Promise<void> | undefined;

const QUANTITY_EXPR_RE = /\b(?:toQuantity|convertsToQuantity)\s*\(|\d\s*'[^']+'/;

function collectExpressions(node: any, out: string[] = []): string[] {
  if (!node || typeof node !== "object") return out;
  for (const ext of node.extension ?? []) {
    const expr = ext?.valueExpression?.expression;
    if (typeof expr === "string") out.push(expr);
  }
  for (const item of node.item ?? []) collectExpressions(item, out);
  return out;
}

function hasQuantityItems(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (node.type === "quantity") return true;
  return Boolean(node.item?.some(hasQuantityItems));
}

function needsFullR4(exprs: string[]): boolean {
  const known = activeModel.availableTypes as Set<string> | undefined;
  for (const expr of exprs) {
    const matches = expr.matchAll(/\b([A-Z][a-zA-Z0-9]+)\b/g);
    for (const m of matches) {
      const token = m[1];
      if (STOKE_R4_RESOURCES.has(token)) continue;
      if (known && known.has(token)) continue;
      if (/^[A-Z0-9]+$/.test(token)) continue;
      if (
        new RegExp(
          `(?:\\b(?:is|as)\\s+${token}\\b|\\bofType\\s*\\(\\s*${token}\\s*\\)|(?:^|[^\\w.])${token}\\.[a-z])`,
        ).test(expr)
      ) {
        return true;
      }
    }
  }
  return false;
}

export async function ensureExtendedSupport(questionnaire?: any): Promise<void> {
  if (!questionnaire) return;
  const exprs = collectExpressions(questionnaire);
  const tasks: Promise<void>[] = [];
  if (hasQuantityItems(questionnaire) || exprs.some((e) => QUANTITY_EXPR_RE.test(e))) {
    tasks.push(loadFullUcum());
  }
  if (needsFullR4(exprs)) {
    fullModelPromise ??= import("fhirpath/fhir-context/r4").then((mod) => {
      activeModel = mod.default ?? mod;
    });
    tasks.push(fullModelPromise);
  }
  if (tasks.length) await Promise.all(tasks);
}

export const compileExpression = (expression: string) => (fhirpath as any).compile(expression, activeModel, regexGuard);
