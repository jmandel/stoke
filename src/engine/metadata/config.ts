// Offline only. A deployed engine has one catalog for the lifetime of the build.
import fhirpath from "fhirpath";
import r4 from "fhirpath/fhir-context/r4";
import { SEARCH_PARAMS } from "../../conformance/search-params";
import wire from "../wire/r4.json";
import { actionState, normalizeComposite, scalarTypes } from "./composite";
import { expressionTypes } from "./expression-types";

export const REQUIRED_COMMON_ASSIGNMENTS: readonly string[] = [
  "Resource._id",
  "Resource._lastUpdated",
  "Resource._profile",
  "Resource._security",
  "Resource._source",
  "Resource._tag",
];

const REQUIRED_COMMON_SET = new Set(REQUIRED_COMMON_ASSIGNMENTS);
const CONCRETE_RESOURCES = new Set<string>(wire.resources);
const SPECIAL_ASSIGNMENTS: Readonly<Record<string, string>> = {
  "DomainResource._text": "special:narrative",
  "Resource._content": "special:communication-only",
  "Resource._filter": "special:expression",
};

// Official complete R4 Practitioner compartment linkage parameters verified in
// src/engine/search/compartment.ts.
export const PRACTITIONER_COMPARTMENT_LINKS: Readonly<Record<string, readonly string[]>> = {
  Appointment: ["actor"],
  Basic: ["author"],
  Communication: ["sender", "recipient"],
  Composition: ["subject", "author", "attester"],
  Group: ["member"],
  List: ["source"],
  Practitioner: ["_id"],
  PractitionerRole: ["practitioner"],
  Provenance: ["agent"],
  QuestionnaireResponse: ["author", "source"],
};

// Required core & custom Task parameters for the full Stoke workbench (Task/$or,
// facets, and all Stoke union sort keys).
export const WORKBENCH_REQUIRED_CORE: readonly string[] = [
  "Task.authored-on",
  "Task.code",
  "Task.identifier",
  "Task.modified",
  "Task.owner",
  "Task.part-of",
  "Task.priority",
  "Task.status",
];

export const WORKBENCH_REQUIRED_CUSTOM: readonly string[] = [
  "Task.due",
  "Task.field",
  "Task.label",
  "Task.priority-order",
  "Task.resolution",
  "Task.space",
  "Task.status-order",
  "Task.summary",
  "Task.tracker",
];

const ALL_CUSTOM_KEYS = new Set<string>([
  ...SEARCH_PARAMS.map((p) => p.base + "." + p.code),
  "Composition." + actionState.code,
]);

const CUSTOM_COMPOSITE_DEPS: Readonly<Record<string, readonly string[]>> = {
  "Composition.action-owner-state": [
    "Composition.action-owner",
    "Composition.action-done",
  ],
};

// Legacy exact-list config parser (used by reviewed configs/stoke.json and
// legacy experimental additions).
export function assignments(config: unknown): Set<string> {
  if (!config || typeof config !== "object" || Object.keys(config).length !== 1 ||
      !("include" in config) || !Array.isArray(config.include) || !config.include.length)
    throw Error("Expected only a nonempty include array");
  const keys = new Set<string>();
  for (const key of config.include) {
    if (typeof key !== "string" || !/^[A-Z][a-zA-Z0-9]*\.[_a-zA-Z0-9-]+$/.test(key))
      throw Error("Expected an exact ResourceType.code in include");
    if (keys.has(key)) throw Error("Duplicate search parameter " + key);
    keys.add(key);
  }
  return keys;
}

export type Definition = {
  url: string;
  base?: string[];
  code: string;
  type: string;
  expression?: string;
  target?: string[];
  component?: { definition: string; expression: string }[];
};

// Limit legacy experimental additions to direct paths with known extractor semantics.
// Compiling a FHIRPath does not prove every choice branch can be indexed.
const directTypes = new Map([
  ["string", ["string"]],
  ["token", ["boolean", "code", "Coding", "CodeableConcept", "Identifier"]],
  ["reference", ["Reference"]],
  ["date", ["date", "dateTime", "instant", "Period"]],
  ["number", ["integer", "decimal", "positiveInt", "unsignedInt"]],
  ["uri", ["uri", "url"]],
]);

export function additions(
  config: unknown,
  baseline: ReadonlySet<string>,
  source: readonly { base?: string[]; code: string; type: string; expression?: string }[]
) {
  const selected = new Set(baseline);
  for (const key of assignments(config)) {
    if (selected.has(key)) throw Error("Already installed " + key);
    const [base, code] = key.split(".");
    const matches = source.filter(d => d.code === code && d.base?.includes(base));
    if (matches.length !== 1) throw Error("Unknown or ambiguous search parameter " + key);
    const { expression, type } = matches[0];
    const types = expression ? expressionTypes(expression, base) : [];
    if (!expression?.startsWith(base + ".") || !/^\w+(\.\w+)+$/.test(expression) ||
        code === "phonetic" || !types.length || !types.every(t => directTypes.get(type)?.includes(t)))
      throw Error("Unsupported search parameter " + key);
    selected.add(key);
  }
  return selected;
}

// --- Versioned offline profile/preset configuration (Q1) ---

export type ProfileBase = "stoke" | "minimal" | "none" | "all";

export type ProfileRequirements = {
  list?: boolean;
  compartments?: readonly string[] | Readonly<Record<string, readonly string[]>>;
  chains?: readonly string[];
  includes?: readonly string[];
  workbench?: boolean;
  sort?: readonly string[];
  canonicalDefinitions?: boolean;
};

export type ProfileConfig = {
  version: 1;
  name?: string;
  base?: ProfileBase;
  resources?: readonly string[];
  include?: readonly string[];
  exclude?: readonly string[];
  custom?: boolean | readonly string[];
  contained?: boolean;
  require?: ProfileRequirements;
};

export type RejectionDiagnostic = {
  code: string;
  target: string;
  reason: string;
};

export type OmissionDiagnostic = {
  url: string;
  base: string;
  code: string;
  reason: string;
};

export type ResolvedProfile = {
  name: string;
  base: ProfileBase;
  selected: Set<string>;
  custom: boolean | string[];
  contained: boolean;
  resources?: string[];
  omissions: OmissionDiagnostic[];
  omissionCounts: Record<string, number>;
};

export class ProfileValidationError extends Error {
  constructor(readonly diagnostics: readonly RejectionDiagnostic[]) {
    super(
      "Invalid offline profile configuration:\n" +
        diagnostics.map((d) => `- [${d.code}] ${d.target}: ${d.reason}`).join("\n")
    );
    this.name = "ProfileValidationError";
  }
}

export function isVersionedProfile(config: unknown): config is ProfileConfig {
  return Boolean(config && typeof config === "object" && "version" in config);
}

const ALLOWED_TOP_KEYS = new Set([
  "version",
  "name",
  "base",
  "resources",
  "include",
  "exclude",
  "custom",
  "contained",
  "require",
]);

const ALLOWED_REQUIRE_KEYS = new Set([
  "list",
  "compartments",
  "chains",
  "includes",
  "workbench",
  "sort",
  "canonicalDefinitions",
]);

const EXACT_KEY_RE = /^[A-Z][a-zA-Z0-9]*\.[_a-zA-Z0-9-]+$/;
const TYPE_WILDCARD_RE = /^([A-Z][a-zA-Z0-9]*)\.\*$/;
const CODE_WILDCARD_RE = /^\*\.([_a-zA-Z0-9-]+)$/;
const CANONICAL_SELECTOR_RE = /^http:\/\/hl7\.org\/fhir\/SearchParameter\/[^\s|#]+$/;

const compileCache = new Map<string, boolean>();
function compiles(expr: string): boolean {
  let ok = compileCache.get(expr);
  if (ok !== undefined) return ok;
  try {
    fhirpath.compile(expr, r4 as any, {
      resolveInternalTypes: false,
      async: false,
    });
    ok = true;
  } catch {
    ok = false;
  }
  compileCache.set(expr, ok);
  return ok;
}

const SUPPORTED_SPECIAL_URLS = new Set([
  "http://hl7.org/fhir/SearchParameter/Location-near",
]);
const DATE_CHOICE_TYPES = new Set(["date", "dateTime", "instant", "Period", "Timing"]);
const QUANTITY_TYPES = new Set(["Quantity", "Range", "Age", "Duration", "Count", "Distance"]);
const RESOLVE_WHERE_RE = /\.where\(\s*resolve\(\)\s+is\s+[A-Z][A-Za-z]+\s*\)/g;

function normalizeScalarForCheck(expr: string): string {
  return expr
    .replace(/\((\w+(?:\.\w+)+)\s+as\s+([A-Za-z]+)\)/g, "$1.ofType($2)")
    .replace(/\.as\(\s*([A-Za-z]+)\s*\)/g, ".ofType($1)")
    .replace(/hasExtension\(('[^']+')\)/g, "extension($1).exists()")
    .replace(RESOLVE_WHERE_RE, "");
}

// Datatypes handled by src/engine/metadata/index.ts on the combined gen-15 stack.
const EXTRACTED_TYPES: Readonly<Record<string, ReadonlySet<string>>> = {
  string: new Set(["string", "markdown", "HumanName", "Address"]),
  token: new Set([
    "boolean",
    "code",
    "Coding",
    "CodeableConcept",
    "Identifier",
    "ContactPoint",
    "string",
    "id",
    "uri",
    "url",
    "canonical",
  ]),
  reference: new Set(["Reference", "canonical", "uri"]),
  date: DATE_CHOICE_TYPES,
  number: new Set(["integer", "decimal", "positiveInt", "unsignedInt", "Range"]),
  quantity: QUANTITY_TYPES,
  uri: new Set(["uri", "url", "canonical", "oid", "uuid"]),
};

// Known expressions whose runtime extractor handles dynamic/choice branches
// safely (relative root path, boolean predicate, inline Bundle entry, or
// skipped Attachment choice branch).
const HANDLED_DYNAMIC_KEYS = new Set([
  "InsurancePlan.name",
  "Patient.deceased",
  "Bundle.composition",
  "Bundle.message",
  "Consent.source-reference",
]);

// Classify why a core (sp, base) assignment cannot be selected by the current
// extractor, returning undefined when supported. Shared by both resolveProfile()
// and generate.ts (via assignmentDisposition) so inventory.json and profile
// validation cannot drift.
export function unsupportedReason(
  sp: Definition,
  base: string,
  byUrl: ReadonlyMap<string, Definition>,
  baseline: ReadonlySet<string>,
  simpleExtensions?: ReadonlyMap<string, readonly string[]>
): string | undefined {
  const key = base + "." + sp.code;
  if (SPECIAL_ASSIGNMENTS[key]) return SPECIAL_ASSIGNMENTS[key];
  if (baseline.has(key)) return undefined;
  const expr = sp.expression;
  if (!expr) return "blocked:missing-expression";
  if (sp.type === "composite") {
    if (
      (base === "DocumentReference" && sp.code === "relationship") ||
      sp.url === "http://hl7.org/fhir/SearchParameter/DocumentReference-relationship"
    )
      return "blocked:swapped-component-definitions";
    if (!sp.component?.length) return "blocked:composite-missing-components";
    if (!compiles(normalizeComposite(expr))) return "blocked:fhirpath-compile-unsupported";
    for (const c of sp.component) {
      if (!c.definition || !c.expression) return "blocked:composite-missing-components";
      const def = byUrl.get(c.definition);
      if (!def) return "blocked:composite-missing-component-definition";
      if (!scalarTypes.has(def.type)) return "blocked:composite-unsupported-component-type";
      if (!compiles(normalizeComposite(c.expression))) return "blocked:fhirpath-compile-unsupported";
      if (unsupportedReason(def, base, byUrl, baseline, simpleExtensions)) {
        return "blocked:composite-component-unsupported";
      }
    }
    return undefined;
  }
  if (sp.type === "special") {
    return SUPPORTED_SPECIAL_URLS.has(sp.url) ? undefined : "blocked:requires-special-handler";
  }
  const normalized = normalizeScalarForCheck(expr);
  if (/\bresolve\s*\(/.test(normalized)) return "blocked:requires-target-resolution";
  if (!compiles(normalized)) return "blocked:fhirpath-compile-unsupported";
  const types = expressionTypes(expr, base);
  if (sp.type === "quantity" && (!types.length || !types.some((t) => QUANTITY_TYPES.has(t)))) {
    return "blocked:unsupported-quantity-type";
  }
  if (sp.type === "date" && (!types.length || !types.some((t) => DATE_CHOICE_TYPES.has(t)))) {
    return "blocked:unsupported-date-type";
  }
  const extMatch = /\.extension\('([^']+)'\)/.exec(expr);
  if (extMatch) {
    if ((simpleExtensions && !simpleExtensions.has(extMatch[1])) || !types.length) {
      return "blocked:extension-definition-mismatch";
    }
  } else if (!types.length && expr.includes(".extension(")) {
    return "blocked:extension-definition-mismatch";
  }

  if (!HANDLED_DYNAMIC_KEYS.has(key)) {
    if (
      (sp.type === "date" && types.some((t) => DATE_CHOICE_TYPES.has(t))) ||
      (sp.type === "quantity" && types.some((t) => QUANTITY_TYPES.has(t)))
    ) {
      return undefined;
    }
    const allowed = EXTRACTED_TYPES[sp.type];
    if (!allowed || !types.length || !types.every((t) => allowed.has(t))) {
      return "blocked:unsupported-choice-branch";
    }
  }
  return undefined;
}

// Single source of truth for an assignment's routing disposition across both
// inventory.json generation and profile resolution.
export function assignmentDisposition(
  sp: Definition,
  base: string,
  byUrl: ReadonlyMap<string, Definition>,
  baseline: ReadonlySet<string>,
  simpleExtensions?: ReadonlyMap<string, readonly string[]>
): string {
  const key = base + "." + sp.code;
  if (baseline.has(key)) return "installed";
  return unsupportedReason(sp, base, byUrl, baseline, simpleExtensions) ?? "deferred";
}

function isLocalRef(sp: Definition, base: string): boolean {
  if (sp.type !== "reference" || !sp.expression) return false;
  const types = expressionTypes(sp.expression, base);
  return !(types.length > 0 && types.every((t) => t === "canonical" || t === "uri"));
}

export function resolveProfile(
  raw: unknown,
  baseline: ReadonlySet<string>,
  source: readonly Definition[],
  simpleExtensions?: ReadonlyMap<string, readonly string[]>
): ResolvedProfile {
  const errors: RejectionDiagnostic[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProfileValidationError([
      { code: "invalid-schema", target: "$", reason: "Expected a JSON object" },
    ]);
  }
  const cfg = raw as Record<string, unknown>;
  if (cfg.version !== 1) {
    errors.push({
      code: "unsupported-version",
      target: "version",
      reason: `Expected version 1, got ${JSON.stringify(cfg.version)}`,
    });
  }
  for (const key of Object.keys(cfg)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      errors.push({
        code: "unknown-field",
        target: key,
        reason: `Unknown configuration field "${key}"`,
      });
    }
  }
  const name = typeof cfg.name === "string" && cfg.name.trim() ? cfg.name.trim() : "custom";
  if (cfg.name !== undefined && (typeof cfg.name !== "string" || !cfg.name.trim())) {
    errors.push({
      code: "invalid-field",
      target: "name",
      reason: "Expected a nonempty string",
    });
  }
  if (cfg.contained !== undefined && typeof cfg.contained !== "boolean") {
    errors.push({
      code: "invalid-field",
      target: "contained",
      reason: "Expected a boolean",
    });
  }
  const contained = cfg.contained === true;

  const baseRaw = cfg.base ?? "minimal";
  if (baseRaw !== "stoke" && baseRaw !== "minimal" && baseRaw !== "none" && baseRaw !== "all") {
    errors.push({
      code: "invalid-base",
      target: "base",
      reason: `Expected one of "stoke", "minimal", "none", "all"; got ${JSON.stringify(baseRaw)}`,
    });
  }
  const base: ProfileBase =
    baseRaw === "stoke" || baseRaw === "minimal" || baseRaw === "none" || baseRaw === "all"
      ? baseRaw
      : "minimal";

  // Validate resource bounds
  let allowedResources: Set<string> | undefined;
  if (cfg.resources !== undefined) {
    if (!Array.isArray(cfg.resources) || !cfg.resources.length) {
      errors.push({
        code: "invalid-resources",
        target: "resources",
        reason: "Expected a nonempty array of R4 concrete resource types",
      });
    } else {
      allowedResources = new Set<string>();
      for (const r of cfg.resources) {
        if (typeof r !== "string" || !CONCRETE_RESOURCES.has(r)) {
          errors.push({
            code: "unknown-resource",
            target: String(r),
            reason: `Unknown R4 concrete resource type "${String(r)}"`,
          });
        } else if (allowedResources.has(r)) {
          errors.push({
            code: "duplicate-resource",
            target: r,
            reason: `Duplicate resource type "${r}" in resources`,
          });
        } else {
          allowedResources.add(r);
        }
      }
    }
  }

  const validateStringArray = (field: "include" | "exclude"): string[] => {
    const val = cfg[field];
    if (val === undefined) return [];
    if (!Array.isArray(val)) {
      errors.push({
        code: "invalid-field",
        target: field,
        reason: `Expected an array of selectors in "${field}"`,
      });
      return [];
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of val) {
      if (typeof item !== "string" || !item.trim()) {
        errors.push({
          code: "invalid-selector",
          target: field,
          reason: `Expected nonempty string selector in "${field}"`,
        });
        continue;
      }
      if (seen.has(item)) {
        errors.push({
          code: "duplicate-selector",
          target: item,
          reason: `Duplicate selector "${item}" in "${field}"`,
        });
        continue;
      }
      seen.add(item);
      out.push(item);
    }
    return out;
  };

  const includeSelectors = validateStringArray("include");
  const excludeSelectors = validateStringArray("exclude");

  // Validate custom search configuration
  let custom: boolean | string[];
  if (cfg.custom === undefined) {
    custom = base === "stoke";
  } else if (typeof cfg.custom === "boolean") {
    custom = cfg.custom;
  } else if (Array.isArray(cfg.custom)) {
    const picked = new Set<string>();
    for (const item of cfg.custom) {
      if (typeof item !== "string" || !ALL_CUSTOM_KEYS.has(item)) {
        errors.push({
          code: "unknown-custom-parameter",
          target: String(item),
          reason: `Unknown Stoke custom search parameter "${String(item)}"`,
        });
      } else if (picked.has(item)) {
        errors.push({
          code: "duplicate-custom-parameter",
          target: item,
          reason: `Duplicate custom parameter "${item}"`,
        });
      } else {
        picked.add(item);
      }
    }
    custom = [...picked].sort();
  } else {
    errors.push({
      code: "invalid-field",
      target: "custom",
      reason: "Expected boolean or array of Stoke custom ResourceType.code strings",
    });
    custom = false;
  }

  // Validate require block structure
  let requireCfg: ProfileRequirements = {};
  if (cfg.require !== undefined) {
    if (!cfg.require || typeof cfg.require !== "object" || Array.isArray(cfg.require)) {
      errors.push({
        code: "invalid-field",
        target: "require",
        reason: "Expected an object of dependency requirements",
      });
    } else {
      for (const k of Object.keys(cfg.require as Record<string, unknown>)) {
        if (!ALLOWED_REQUIRE_KEYS.has(k)) {
          errors.push({
            code: "unknown-requirement",
            target: "require." + k,
            reason: `Unknown dependency requirement "${k}"`,
          });
        }
      }
      requireCfg = cfg.require as ProfileRequirements;
    }
  }

  if (errors.length) throw new ProfileValidationError(errors);

  // Build lookup tables over the pinned R4 4.0.1 source definitions
  const byUrl = new Map<string, Definition>();
  const byKey = new Map<string, { sp: Definition; base: string }>();
  const allEntries: { key: string; base: string; code: string; sp: Definition; unsupported?: string }[] = [];
  for (const sp of source) {
    byUrl.set(sp.url, sp);
    for (const b of sp.base ?? []) {
      const key = b + "." + sp.code;
      byKey.set(key, { sp, base: b });
    }
  }
  for (const sp of source) {
    for (const b of sp.base ?? []) {
      const key = b + "." + sp.code;
      const reason = unsupportedReason(sp, b, byUrl, baseline, simpleExtensions);
      allEntries.push({ key, base: b, code: sp.code, sp, unsupported: reason });
    }
  }

  const inResourceBounds = (b: string) =>
    b === "Resource" || b === "DomainResource" || !allowedResources || allowedResources.has(b);

  // 1. Seed initial selection from `base`
  const selected = new Set<string>();
  const excludedKeys = new Set<string>();

  if (base === "minimal") {
    for (const k of REQUIRED_COMMON_ASSIGNMENTS) selected.add(k);
  } else if (base === "stoke") {
    for (const k of baseline) {
      const [b] = k.split(".");
      if (inResourceBounds(b)) selected.add(k);
    }
  } else if (base === "all") {
    for (const e of allEntries) {
      if (!e.unsupported && inResourceBounds(e.base)) selected.add(e.key);
    }
  }

  // Helper to resolve any selector form (exact, Type.*, *.code, *.*, canonical URL)
  const applySelector = (selector: string, mode: "include" | "exclude") => {
    if (selector === "*.*") {
      for (const e of allEntries) {
        if (mode === "include") {
          if (!e.unsupported && inResourceBounds(e.base)) selected.add(e.key);
        } else {
          if (inResourceBounds(e.base) && !REQUIRED_COMMON_SET.has(e.key)) {
            selected.delete(e.key);
            excludedKeys.add(e.key);
          }
        }
      }
      return;
    }

    const typeWild = TYPE_WILDCARD_RE.exec(selector);
    if (typeWild) {
      const targetType = typeWild[1];
      if (targetType !== "Resource" && !CONCRETE_RESOURCES.has(targetType)) {
        errors.push({
          code: "unknown-resource",
          target: selector,
          reason: `Unknown resource type "${targetType}" in wildcard "${selector}"`,
        });
        return;
      }
      if (mode === "include" && !inResourceBounds(targetType)) {
        errors.push({
          code: "outside-resource-bounds",
          target: selector,
          reason: `Resource "${targetType}" is outside configured resources subset`,
        });
        return;
      }
      const matches = allEntries.filter((e) => e.base === targetType);
      let matchedSupported = 0;
      for (const e of matches) {
        if (mode === "include") {
          if (!e.unsupported) {
            selected.add(e.key);
            matchedSupported++;
          }
        } else {
          if (REQUIRED_COMMON_SET.has(e.key)) {
            errors.push({
              code: "required-common-parameter",
              target: e.key,
              reason: `Cannot exclude required common parameter "${e.key}" via "${selector}"`,
            });
          } else {
            selected.delete(e.key);
            excludedKeys.add(e.key);
          }
        }
      }
      if (mode === "include" && matchedSupported === 0) {
        errors.push({
          code: "empty-selector",
          target: selector,
          reason: `Wildcard "${selector}" matched 0 supported parameters`,
        });
      }
      return;
    }

    const codeWild = CODE_WILDCARD_RE.exec(selector);
    if (codeWild) {
      const code = codeWild[1];
      const matches = allEntries.filter((e) => e.code === code);
      if (!matches.length) {
        errors.push({
          code: "unknown-parameter",
          target: selector,
          reason: `No R4 SearchParameter declares code "${code}"`,
        });
        return;
      }
      let matched = 0;
      for (const e of matches) {
        if (!inResourceBounds(e.base)) continue;
        if (mode === "include") {
          if (!e.unsupported) {
            selected.add(e.key);
            matched++;
          }
        } else {
          if (REQUIRED_COMMON_SET.has(e.key)) {
            errors.push({
              code: "required-common-parameter",
              target: e.key,
              reason: `Cannot exclude required common parameter "${e.key}" via "${selector}"`,
            });
          } else {
            selected.delete(e.key);
            excludedKeys.add(e.key);
            matched++;
          }
        }
      }
      if (mode === "include" && matched === 0) {
        errors.push({
          code: "empty-selector",
          target: selector,
          reason: `Wildcard "${selector}" matched 0 supported parameters within configured resource bounds`,
        });
      }
      return;
    }

    if (CANONICAL_SELECTOR_RE.test(selector)) {
      const def = byUrl.get(selector);
      if (!def) {
        errors.push({
          code: "unknown-canonical",
          target: selector,
          reason: `Unknown R4 SearchParameter canonical URL "${selector}"`,
        });
        return;
      }
      const bases = def.base ?? [];
      if (!bases.length) {
        errors.push({
          code: "unbound-definition",
          target: selector,
          reason: `Canonical "${selector}" has no declared base (missing-base)`,
        });
        return;
      }
      let matched = 0;
      const blockedReasons: string[] = [];
      let outsideBounds = 0;
      for (const b of bases) {
        const key = b + "." + def.code;
        if (!inResourceBounds(b)) {
          outsideBounds++;
          continue;
        }
        if (mode === "include") {
          const reason = unsupportedReason(def, b, byUrl, baseline, simpleExtensions);
          if (reason) {
            blockedReasons.push(`${key} (${reason})`);
          } else {
            selected.add(key);
            matched++;
          }
        } else {
          if (REQUIRED_COMMON_SET.has(key)) {
            errors.push({
              code: "required-common-parameter",
              target: key,
              reason: `Cannot exclude required common parameter "${key}" via "${selector}"`,
            });
          } else {
            selected.delete(key);
            excludedKeys.add(key);
            matched++;
          }
        }
      }
      if (mode === "include" && matched === 0) {
        errors.push({
          code: outsideBounds === bases.length ? "outside-resource-bounds" : "unsupported-parameter",
          target: selector,
          reason:
            outsideBounds === bases.length
              ? `All declared bases of "${selector}" are outside configured resources subset`
              : `No selectable base for "${selector}": ${blockedReasons.join(", ")}`,
        });
      }
      return;
    }

    if (EXACT_KEY_RE.test(selector)) {
      const entry = byKey.get(selector);
      if (!entry) {
        errors.push({
          code: "unknown-parameter",
          target: selector,
          reason: `Unknown R4 SearchParameter assignment "${selector}"`,
        });
        return;
      }
      if (mode === "include") {
        if (!inResourceBounds(entry.base)) {
          errors.push({
            code: "outside-resource-bounds",
            target: selector,
            reason: `Base resource "${entry.base}" is outside configured resources subset`,
          });
          return;
        }
        const reason = unsupportedReason(entry.sp, entry.base, byUrl, baseline, simpleExtensions);
        if (reason) {
          errors.push({
            code: "unsupported-parameter",
            target: selector,
            reason: `Cannot include "${selector}": ${reason}`,
          });
          return;
        }
        selected.add(selector);
      } else {
        if (REQUIRED_COMMON_SET.has(selector)) {
          errors.push({
            code: "required-common-parameter",
            target: selector,
            reason: `Cannot exclude required common parameter "${selector}"`,
          });
          return;
        }
        selected.delete(selector);
        excludedKeys.add(selector);
      }
      return;
    }

    errors.push({
      code: "invalid-selector",
      target: selector,
      reason: `Expected ResourceType.code, Type.*, *.code, *.*, or http://hl7.org/fhir/SearchParameter/...`,
    });
  };

  // 2. Apply includes, then exclusions (exclusions ALWAYS win!)
  for (const s of includeSelectors) applySelector(s, "include");
  for (const s of excludeSelectors) applySelector(s, "exclude");

  // 3. Enforce common Resource.* fields (mandatory for every build)
  for (const reqCommon of REQUIRED_COMMON_ASSIGNMENTS) {
    if (!selected.has(reqCommon)) {
      errors.push({
        code: "missing-common-parameter",
        target: reqCommon,
        reason: `Every engine build requires common parameter "${reqCommon}"`,
      });
    }
  }

  // 4. Enforce custom search resource bounds & custom composite dependencies
  const activeCustomSet = new Set<string>(
    custom === true ? ALL_CUSTOM_KEYS : custom === false ? [] : custom
  );
  if (allowedResources) {
    for (const cKey of activeCustomSet) {
      const [cBase] = cKey.split(".");
      if (!allowedResources.has(cBase)) {
        errors.push({
          code: "custom-outside-resource-bounds",
          target: cKey,
          reason: `Custom search "${cKey}" targets "${cBase}", which is outside configured resources subset (set custom: false or explicit custom subset)`,
        });
      }
    }
  }
  for (const [compKey, compDeps] of Object.entries(CUSTOM_COMPOSITE_DEPS)) {
    if (!activeCustomSet.has(compKey)) continue;
    for (const dep of compDeps) {
      if (!activeCustomSet.has(dep)) {
        errors.push({
          code: "missing-composite-component",
          target: compKey,
          reason: `Custom composite "${compKey}" requires custom component "${dep}"`,
        });
      }
    }
  }

  // 5. Enforce core composite component dependencies on the same base
  for (const key of selected) {
    const entry = byKey.get(key);
    if (!entry || entry.sp.type !== "composite") continue;
    for (const part of entry.sp.component ?? []) {
      const compDef = byUrl.get(part.definition);
      const depKey = compDef ? `${entry.base}.${compDef.code}` : part.definition;
      if (!compDef || !selected.has(depKey)) {
        errors.push({
          code: "missing-composite-component",
          target: key,
          reason: `Composite "${key}" requires component "${depKey}" (${part.definition}) on base "${entry.base}"`,
        });
      }
    }
  }

  const isInstalledOn = (type: string, code: string) =>
    selected.has(`${type}.${code}`) ||
    selected.has(`Resource.${code}`) ||
    activeCustomSet.has(`${type}.${code}`);

  const findInstalledParam = (type: string, code: string): Definition | undefined => {
    const coreEntry = byKey.get(`${type}.${code}`) ?? byKey.get(`Resource.${code}`);
    if (coreEntry && selected.has(`${coreEntry.base}.${code}`)) return coreEntry.sp;
    return undefined;
  };

  // 6. Enforce declarative requirements: list, compartments, chains, includes, workbench, sort, canonicalDefinitions
  if (requireCfg.list !== undefined) {
    if (typeof requireCfg.list !== "boolean") {
      errors.push({
        code: "invalid-field",
        target: "require.list",
        reason: `Expected a boolean for "require.list", got ${JSON.stringify(requireCfg.list)}`,
      });
    } else if (requireCfg.list) {
      if (allowedResources && !allowedResources.has("List")) {
        errors.push({
          code: "missing-list-resource",
          target: "require.list",
          reason: `_list requires "List" to be within configured resources subset`,
        });
      }
    }
  }

  if (requireCfg.compartments !== undefined) {
    const checkCompartment = (compName: string, requestedTypes?: readonly string[]) => {
      if (compName !== "Practitioner") {
        errors.push({
          code: "unsupported-compartment",
          target: `require.compartments.${compName}`,
          reason: `Unsupported compartment "${compName}" (only "Practitioner" is supported)`,
        });
        return;
      }
      const typesToCheck =
        requestedTypes ??
        (allowedResources
          ? Object.keys(PRACTITIONER_COMPARTMENT_LINKS).filter((t) => allowedResources!.has(t))
          : Object.keys(PRACTITIONER_COMPARTMENT_LINKS));
      if (!typesToCheck.length) {
        errors.push({
          code: "empty-compartment",
          target: "require.compartments.Practitioner",
          reason: "No Practitioner compartment member types are within configured resources subset",
        });
        return;
      }
      for (const memberType of typesToCheck) {
        const reqCodes = PRACTITIONER_COMPARTMENT_LINKS[memberType];
        if (!reqCodes) {
          errors.push({
            code: "unsupported-compartment-member",
            target: `Practitioner/${memberType}`,
            reason: `"${memberType}" is not a verified Practitioner compartment member type`,
          });
          continue;
        }
        if (allowedResources && !allowedResources.has(memberType)) {
          errors.push({
            code: "outside-resource-bounds",
            target: `Practitioner/${memberType}`,
            reason: `Compartment member "${memberType}" is outside configured resources subset`,
          });
          continue;
        }
        for (const c of reqCodes) {
          if (!isInstalledOn(memberType, c)) {
            errors.push({
              code: "incomplete-compartment",
              target: `Practitioner/${memberType}`,
              reason: `Practitioner compartment for "${memberType}" requires "${memberType}.${c}"`,
            });
          }
        }
      }
    };

    if (Array.isArray(requireCfg.compartments)) {
      if (!requireCfg.compartments.length) {
        errors.push({
          code: "invalid-field",
          target: "require.compartments",
          reason: "Expected a nonempty array of compartment names",
        });
      } else {
        for (const comp of requireCfg.compartments) {
          if (typeof comp !== "string" || !comp.trim()) {
            errors.push({
              code: "invalid-field",
              target: "require.compartments",
              reason: `Expected compartment name string, got ${JSON.stringify(comp)}`,
            });
          } else {
            checkCompartment(comp);
          }
        }
      }
    } else if (requireCfg.compartments && typeof requireCfg.compartments === "object") {
      const entries = Object.entries(requireCfg.compartments);
      if (!entries.length) {
        errors.push({
          code: "invalid-field",
          target: "require.compartments",
          reason: "Expected a nonempty compartment-to-types map",
        });
      } else {
        for (const [comp, members] of entries) {
          if (
            !Array.isArray(members) ||
            !members.length ||
            !members.every((m) => typeof m === "string" && m.trim().length > 0)
          ) {
            errors.push({
              code: "invalid-field",
              target: `require.compartments.${comp}`,
              reason: "Expected a nonempty array of resource type strings",
            });
          } else {
            checkCompartment(comp, members);
          }
        }
      }
    } else {
      errors.push({
        code: "invalid-field",
        target: "require.compartments",
        reason: "Expected an array of compartment names or a compartment-to-types map",
      });
    }
  }

  if (requireCfg.includes !== undefined) {
    if (!Array.isArray(requireCfg.includes)) {
      errors.push({
        code: "invalid-field",
        target: "require.includes",
        reason: "Expected an array of Source:ref or Source:ref:Target include specs",
      });
    } else {
      for (const spec of requireCfg.includes) {
        if (typeof spec !== "string") {
          errors.push({
            code: "invalid-include-spec",
            target: String(spec),
            reason: `Expected string "Source:ref" or "Source:ref:Target", got ${JSON.stringify(spec)}`,
          });
          continue;
        }
        const m = /^([A-Z][a-zA-Z0-9]*):([_a-zA-Z0-9-]+)(?::([A-Z][a-zA-Z0-9]*))?$/.exec(spec);
        if (!m) {
          errors.push({
            code: "invalid-include-spec",
            target: spec,
            reason: `Expected "Source:ref" or "Source:ref:Target", got "${spec}"`,
          });
          continue;
        }
        const [, src, refCode, target] = m;
        if (!CONCRETE_RESOURCES.has(src)) {
          errors.push({
            code: "unknown-resource",
            target: spec,
            reason: `Unknown include source type "${src}"`,
          });
          continue;
        }
        if (!inResourceBounds(src)) {
          errors.push({
            code: "outside-resource-bounds",
            target: spec,
            reason: `Include source "${src}" is outside configured resources subset`,
          });
          continue;
        }
        const refDef = findInstalledParam(src, refCode);
        const customRef = SEARCH_PARAMS.find(
          (p) => p.base === src && p.code === refCode && activeCustomSet.has(`${src}.${refCode}`)
        );
        if (!refDef && !customRef) {
          errors.push({
            code: "missing-include-reference",
            target: spec,
            reason: `Include "${spec}" requires installed reference parameter "${src}.${refCode}"`,
          });
          continue;
        }
        if (refDef && !isLocalRef(refDef, src)) {
          errors.push({
            code: "non-reference-include",
            target: spec,
            reason: `"${src}.${refCode}" is not a local reference parameter (type=${refDef.type})`,
          });
          continue;
        }
        if (customRef && customRef.type !== "reference") {
          errors.push({
            code: "non-reference-include",
            target: spec,
            reason: `Custom "${src}.${refCode}" is not a reference parameter (type=${customRef.type})`,
          });
          continue;
        }
        if (target) {
          if (!CONCRETE_RESOURCES.has(target)) {
            errors.push({
              code: "unknown-resource",
              target: spec,
              reason: `Unknown include target type "${target}"`,
            });
            continue;
          }
          if (!inResourceBounds(target)) {
            errors.push({
              code: "outside-resource-bounds",
              target: spec,
              reason: `Include target "${target}" is outside configured resources subset`,
            });
            continue;
          }
          const declaredTargets = refDef?.target ?? customRef?.target;
          if (
            declaredTargets?.length &&
            !declaredTargets.includes(target) &&
            !declaredTargets.includes("Resource")
          ) {
            errors.push({
              code: "incompatible-include-target",
              target: spec,
              reason: `"${src}.${refCode}" does not declare target type "${target}"`,
            });
          }
        }
      }
    }
  }

  if (requireCfg.chains !== undefined) {
    if (!Array.isArray(requireCfg.chains)) {
      errors.push({
        code: "invalid-field",
        target: "require.chains",
        reason: "Expected an array of Source.ref->Target.param chain specs",
      });
    } else {
      for (const spec of requireCfg.chains) {
        if (typeof spec !== "string") {
          errors.push({
            code: "invalid-chain-spec",
            target: String(spec),
            reason: `Expected string "Source.ref->Target.param", got ${JSON.stringify(spec)}`,
          });
          continue;
        }
        const m =
          /^([A-Z][a-zA-Z0-9]*)\.([_a-zA-Z0-9-]+)(?::([A-Z][a-zA-Z0-9]*))?->([A-Z][a-zA-Z0-9]*)\.([_a-zA-Z0-9-]+)$/.exec(
            spec
          );
        if (!m) {
          errors.push({
            code: "invalid-chain-spec",
            target: spec,
            reason: `Expected "Source.ref->Target.param", got "${spec}"`,
          });
          continue;
        }
        const [, src, refCode, explicitTarget, target, targetParam] = m;
        if (explicitTarget && explicitTarget !== target) {
          errors.push({
            code: "invalid-chain-spec",
            target: spec,
            reason: `Target modifier ":${explicitTarget}" disagrees with "${target}"`,
          });
          continue;
        }
        if (!CONCRETE_RESOURCES.has(src)) {
          errors.push({
            code: "unknown-resource",
            target: spec,
            reason: `Unknown chain source type "${src}"`,
          });
          continue;
        }
        if (!CONCRETE_RESOURCES.has(target)) {
          errors.push({
            code: "unknown-resource",
            target: spec,
            reason: `Unknown chain target type "${target}"`,
          });
          continue;
        }
        if (!inResourceBounds(src) || !inResourceBounds(target)) {
          errors.push({
            code: "outside-resource-bounds",
            target: spec,
            reason: `Chain "${spec}" references resource outside configured resources subset`,
          });
          continue;
        }
        const refDef = findInstalledParam(src, refCode);
        const customRef = SEARCH_PARAMS.find(
          (p) => p.base === src && p.code === refCode && activeCustomSet.has(`${src}.${refCode}`)
        );
        if (!refDef && !customRef) {
          errors.push({
            code: "missing-chain-reference",
            target: spec,
            reason: `Chain "${spec}" requires installed reference "${src}.${refCode}"`,
          });
          continue;
        }
        if (refDef && !isLocalRef(refDef, src)) {
          errors.push({
            code: "non-reference-chain",
            target: spec,
            reason: `"${src}.${refCode}" is not a local reference parameter`,
          });
          continue;
        }
        if (customRef && customRef.type !== "reference") {
          errors.push({
            code: "non-reference-chain",
            target: spec,
            reason: `Custom "${src}.${refCode}" is not a reference parameter`,
          });
          continue;
        }
        const declaredTargets = refDef?.target ?? customRef?.target;
        if (
          declaredTargets?.length &&
          !declaredTargets.includes(target) &&
          !declaredTargets.includes("Resource")
        ) {
          errors.push({
            code: "incompatible-chain-target",
            target: spec,
            reason: `"${src}.${refCode}" cannot target "${target}"`,
          });
          continue;
        }
        if (!isInstalledOn(target, targetParam)) {
          errors.push({
            code: "missing-chain-target-parameter",
            target: spec,
            reason: `Chain "${spec}" requires installed parameter "${target}.${targetParam}"`,
          });
        }
      }
    }
  }

  if (requireCfg.workbench !== undefined) {
    if (typeof requireCfg.workbench !== "boolean") {
      errors.push({
        code: "invalid-field",
        target: "require.workbench",
        reason: `Expected a boolean for "require.workbench", got ${JSON.stringify(requireCfg.workbench)}`,
      });
    } else if (requireCfg.workbench) {
      if (allowedResources && !allowedResources.has("Task")) {
        errors.push({
          code: "outside-resource-bounds",
          target: "require.workbench",
          reason: `Workbench requires "Task" to be within configured resources subset`,
        });
      } else {
        for (const reqCore of WORKBENCH_REQUIRED_CORE) {
          if (!selected.has(reqCore)) {
            errors.push({
              code: "missing-workbench-parameter",
              target: reqCore,
              reason: `Stoke workbench requires core parameter "${reqCore}"`,
            });
          }
        }
        for (const reqCustom of WORKBENCH_REQUIRED_CUSTOM) {
          if (!activeCustomSet.has(reqCustom)) {
            errors.push({
              code: "missing-workbench-parameter",
              target: reqCustom,
              reason: `Stoke workbench requires custom parameter "${reqCustom}"`,
            });
          }
        }
      }
    }
  }

  if (requireCfg.sort !== undefined) {
    if (!Array.isArray(requireCfg.sort)) {
      errors.push({
        code: "invalid-field",
        target: "require.sort",
        reason: "Expected an array of ResourceType.code sort fields",
      });
    } else {
      for (const spec of requireCfg.sort) {
        if (typeof spec !== "string" || !EXACT_KEY_RE.test(spec)) {
          errors.push({
            code: "invalid-sort-spec",
            target: String(spec),
            reason: `Expected "ResourceType.code", got "${String(spec)}"`,
          });
          continue;
        }
        const [type, code] = spec.split(".");
        if (!CONCRETE_RESOURCES.has(type)) {
          errors.push({
            code: "unknown-resource",
            target: spec,
            reason: `Unknown resource type "${type}" in sort requirement`,
          });
          continue;
        }
        if (!inResourceBounds(type)) {
          errors.push({
            code: "outside-resource-bounds",
            target: spec,
            reason: `Sort resource "${type}" is outside configured resources subset`,
          });
          continue;
        }
        if (!isInstalledOn(type, code)) {
          errors.push({
            code: "missing-sort-parameter",
            target: spec,
            reason: `Sort field "${spec}" is not installed`,
          });
          continue;
        }
        const def = findInstalledParam(type, code);
        if (def && (def.type === "composite" || def.type === "special")) {
          errors.push({
            code: "unsortable-parameter",
            target: spec,
            reason: `Sort field "${spec}" has unsortable type "${def.type}"`,
          });
        }
        if (spec === "Composition.action-owner-state") {
          errors.push({
            code: "unsortable-parameter",
            target: spec,
            reason: `Composite "${spec}" cannot be used for _sort`,
          });
        }
      }
    }
  }

  if (requireCfg.canonicalDefinitions !== undefined) {
    if (typeof requireCfg.canonicalDefinitions !== "boolean") {
      errors.push({
        code: "invalid-field",
        target: "require.canonicalDefinitions",
        reason: `Expected a boolean for "require.canonicalDefinitions", got ${JSON.stringify(requireCfg.canonicalDefinitions)}`,
      });
    } else if (requireCfg.canonicalDefinitions) {
      for (const key of selected) {
        const entry = byKey.get(key);
        if (!entry || entry.sp.type !== "uri" || entry.sp.code !== "url") continue;
        const versionKey = `${entry.base}.version`;
        const versionEntry = byKey.get(versionKey);
        if (versionEntry && versionEntry.sp.type === "token" && !selected.has(versionKey)) {
          errors.push({
            code: "missing-canonical-version",
            target: key,
            reason: `Canonical definition "${key}" requires "${versionKey}" for business version matching`,
          });
        }
      }
    }
  }

  if (errors.length) throw new ProfileValidationError(errors);

  // 7. Build explicit omission diagnostics for every non-selected R4 assignment
  const omissions: OmissionDiagnostic[] = [];
  const omissionCounts: Record<string, number> = {};
  for (const e of allEntries) {
    if (selected.has(e.key)) continue;
    let reason: string;
    if (e.unsupported) reason = e.unsupported;
    else if (!inResourceBounds(e.base)) reason = "outside-resource-bounds";
    else if (excludedKeys.has(e.key)) reason = "excluded-by-rule";
    else reason = "not-selected";
    omissions.push({ url: e.sp.url, base: e.base, code: e.code, reason });
    omissionCounts[reason] = (omissionCounts[reason] ?? 0) + 1;
  }
  omissions.sort(
    (a, b) =>
      a.base.localeCompare(b.base) ||
      a.code.localeCompare(b.code) ||
      a.url.localeCompare(b.url)
  );

  const sortedOmissionCounts = Object.fromEntries(
    Object.entries(omissionCounts).sort(([a], [b]) => a.localeCompare(b))
  );

  return {
    name,
    base,
    selected,
    custom,
    contained,
    ...(allowedResources ? { resources: [...allowedResources].sort() } : {}),
    omissions,
    omissionCounts: sortedOmissionCounts,
  };
}
