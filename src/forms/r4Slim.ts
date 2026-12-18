// Compact R4 FHIRPath model builder for the browser Forms/FHIRPath chunk.
// Keeps ALL R4 datatypes/primitives plus all Stoke workspace FHIR resource types,
// pruning ~116 unused clinical resources (~450 KB raw) from the default browser chunk.
// Full R4 model can still be loaded on demand if a form references another clinical resource.

export const STOKE_R4_RESOURCES = new Set([
  "Resource",
  "DomainResource",
  "Questionnaire",
  "QuestionnaireResponse",
  "Task",
  "Practitioner",
  "PractitionerRole",
  "Group",
  "Organization",
  "OrganizationAffiliation",
  "Basic",
  "Composition",
  "DocumentReference",
  "Communication",
  "List",
  "Appointment",
  "Parameters",
  "Bundle",
  "Binary",
  "OperationOutcome",
  "Location",
  "Provenance",
]);

export interface CompactR4Data {
  version: string;
  score: Record<string, any>;
  choiceTypePaths: Record<string, string[]>;
  pathsDefinedElsewhere: Record<string, string>;
  type2Parent: Record<string, string>;
  /** Grouped by root type to avoid repeating root prefixes in JSON. */
  p2t: Record<string, Record<string, any>>;
  /** Grouped by root type to avoid repeating root prefixes in JSON. */
  p2r: Record<string, string[]>;
  resourcesWithUrlParam: string[];
}

function isResourceType(type: string, type2Parent: Record<string, string>): boolean {
  let cur: string | undefined = type;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    if (cur === "Resource" || cur === "DomainResource") return true;
    seen.add(cur);
    cur = type2Parent[cur];
  }
  return false;
}

/** Build a compact, pruned R4 model representation from fhirpath/fhir-context/r4. */
export function buildCompactR4(r4: any): CompactR4Data {
  const parents: Record<string, string> = r4.type2Parent;
  const keepRoot = (root: string) => !isResourceType(root, parents) || STOKE_R4_RESOURCES.has(root);

  const filterFlat = <T>(obj: Record<string, T>): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (keepRoot(k.split(".")[0])) out[k] = v;
    }
    return out;
  };

  const p2t: Record<string, Record<string, any>> = {};
  for (const [k, v] of Object.entries(r4.path2Type as Record<string, any>)) {
    const dot = k.indexOf(".");
    const root = dot === -1 ? k : k.slice(0, dot);
    if (!keepRoot(root)) continue;
    const rest = dot === -1 ? "" : k.slice(dot + 1);
    const refType = r4.path2RefType?.[k];
    (p2t[root] ??= {})[rest] = refType ? { code: v, refType } : v;
  }

  const p2r: Record<string, string[]> = {};
  for (const k of Object.keys(r4.path2Repeating as Record<string, boolean>)) {
    const dot = k.indexOf(".");
    const root = dot === -1 ? k : k.slice(0, dot);
    if (!keepRoot(root)) continue;
    const rest = dot === -1 ? "" : k.slice(dot + 1);
    (p2r[root] ??= []).push(rest);
  }

  const resourcesWithUrlParam = Object.keys(r4.resourcesWithUrlParam as Record<string, boolean>).filter(keepRoot);

  return {
    version: r4.version,
    score: r4.score,
    choiceTypePaths: filterFlat(r4.choiceTypePaths),
    pathsDefinedElsewhere: filterFlat(r4.pathsDefinedElsewhere),
    type2Parent: Object.fromEntries(Object.entries(parents).filter(([k]) => keepRoot(k))),
    p2t,
    p2r,
    resourcesWithUrlParam,
  };
}

/** Expand compact pruned R4 data back into the exact modelInfo shape expected by fhirpath.js. */
export function expandCompactR4(data: CompactR4Data): any {
  const path2Type: Record<string, any> = {};
  const path2TypeWithoutElements: Record<string, any> = {};
  const path2RefType: Record<string, any> = {};

  for (const [root, entries] of Object.entries(data.p2t)) {
    for (const [rest, val] of Object.entries(entries)) {
      const full = rest ? `${root}.${rest}` : root;
      if (val && typeof val === "object" && "refType" in val) {
        path2RefType[full] = val.refType;
        path2Type[full] = val.code;
        path2TypeWithoutElements[full] = val.code;
      } else {
        path2Type[full] = val;
        if (val !== "Element" && val !== "BackboneElement") {
          path2TypeWithoutElements[full] = val;
        }
      }
    }
  }

  const path2Repeating: Record<string, true> = {};
  for (const [root, list] of Object.entries(data.p2r)) {
    for (const rest of list) {
      path2Repeating[rest ? `${root}.${rest}` : root] = true;
    }
  }

  const resourcesWithUrlParam: Record<string, true> = {};
  for (const r of data.resourcesWithUrlParam) resourcesWithUrlParam[r] = true;

  const availableTypes = new Set<string>(Object.keys(data.type2Parent));
  for (const parent of Object.values(data.type2Parent)) availableTypes.add(parent);

  return {
    version: data.version,
    score: data.score,
    choiceTypePaths: data.choiceTypePaths,
    pathsDefinedElsewhere: data.pathsDefinedElsewhere,
    type2Parent: data.type2Parent,
    path2Type,
    path2TypeWithoutElements,
    path2RefType,
    path2Repeating,
    resourcesWithUrlParam,
    availableTypes,
  };
}
