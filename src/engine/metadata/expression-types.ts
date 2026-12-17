import { TRACK_EVENT } from "../../connectathon/model";
import {NS} from "../../model";
import wire from "../wire/r4.json";

const typeCache = new Map<string, readonly string[]>();
function resolveTypes(shapeName: string, path: string[]): string[] {
  const shape = wire.shapes[shapeName as keyof typeof wire.shapes] as
    | Record<string, string>
    | undefined;
  if (!shape) return [];
  const [head, ...rest] = path;
  let types: string[] | undefined;
  const spec = shape[head] ?? shape[head + "[x]"];
  if (spec) {
    types = spec.replace(/^!?\*?/, "").split("|");
  } else {
    // Also resolve concrete choice field names such as effectivePeriod or boundsPeriod.
    for (const [field, fieldSpec] of Object.entries(shape)) {
      if (!field.endsWith("[x]")) continue;
      const prefix = field.slice(0, -3);
      if (!head.startsWith(prefix)) continue;
      const suffix = head.slice(prefix.length);
      const match = fieldSpec
        .replace(/^!?\*?/, "")
        .split("|")
        .find((t) => t[0].toUpperCase() + t.slice(1) === suffix);
      if (match) {
        types = [match];
        break;
      }
    }
  }
  if (!types) return [];
  if (!rest.length) return types;
  return types.flatMap((t) => resolveTypes(t, rest));
}

// Simple R4.0.1 extensions whose SearchParameter FHIRPath returns the
// Extension node directly (omitting `.value`) and whose StructureDefinition in
// hl7.fhir.r4.core#4.0.1 fixes a single simple `Extension.value[x]` datatype.
export const knownSimpleExtensionTypes: Readonly<Record<string, readonly string[]>> = {
  [NS+"/StructureDefinition/collection-questionnaire"]: ["canonical"],
  [TRACK_EVENT]: ["Reference"],
  [NS+"/StructureDefinition/structured-questionnaire"]: ["Reference"],
  [NS+"/StructureDefinition/collection-home"]: ["Reference"],
  [NS+"/StructureDefinition/form-collection"]: ["Reference"],
  "http://hl7.org/fhir/StructureDefinition/DiagnosticReport-geneticsAssessedCondition": ["Reference"],
  "http://hl7.org/fhir/StructureDefinition/observation-geneticsGene": ["CodeableConcept"],
};

// Resolve FHIR source datatypes from pinned R4 element shapes so canonical,
// date-interval and token-grammar rules follow metadata rather than
// hand-maintained code lists. When kind is provided, restrict union expressions
// (such as clinical-date) to branches rooted at that resource type or Resource.
export function expressionTypes(expression: string, kind?: string): readonly string[] {
  const cacheKey = kind ? kind + ":" + expression : expression;
  let cached = typeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const branches = expression.split("|").map((s) => s.trim());
  const types = branches.flatMap((branch) => {
    const stripped = branch
      .replace(/^\((.*)\)$/, "$1")
      .trim()
      .replace(/\.where\((?:[^()]|\([^()]*\))*\)/g, "");
    const rootMatch = /^([A-Z][A-Za-z]+)\./.exec(stripped);
    if (kind && rootMatch && rootMatch[1] !== kind && rootMatch[1] !== "Resource") return [];
    const extMatch = /^([A-Z][A-Za-z]+)\.extension\('([^']+)'\)(?:\.value)?$/.exec(stripped);
    if (extMatch) return [...(knownSimpleExtensionTypes[extMatch[2]] ?? [])];
    if (/\.exists\(\)/.test(stripped)) return ["boolean"];
    const cast =
      /\s+as\s+([A-Za-z]+)$/.exec(stripped) ??
      /\.ofType\(([A-Za-z]+)\)$/.exec(stripped) ??
      /\.as\(([A-Za-z]+)\)$/.exec(stripped);
    if (cast) return [cast[1]];
    const match = /^([A-Z][A-Za-z]+)\.([A-Za-z.]+)$/.exec(stripped);
    if (match) {
      const root = match[1] === "Resource" ? "Basic" : match[1];
      return resolveTypes(root, match[2].split("."));
    }
    if (kind && /^[a-z][A-Za-z.]*$/.test(stripped)) {
      const root = kind === "Resource" ? "Basic" : kind;
      return resolveTypes(root, stripped.split("."));
    }
    return [];
  });
  cached = Object.freeze([...new Set(types)]);
  typeCache.set(cacheKey, cached);
  return cached;
}
