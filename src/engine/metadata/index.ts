import { quantityTerm } from "../search/quantity";
import { validIndexedNumber } from "../search/number";
import { dateBoundsMicros } from "../search/date";
import { phoneticTokens } from "../search/phonetic";
import { numericToken } from "../wire/codec";
import { actionState, repetition, normalizeComposite, scalarTypes } from "./composite";
import { createHash } from "node:crypto";
import fhirpath, { type UserInvocationTable } from "fhirpath";
import type { ResourceNode } from "fhirpath";
import r4 from "fhirpath/fhir-context/r4";
import { SEARCH_PARAMS, searchParameter } from "../../conformance/search-params";
import core from "./r4.json";

export type SearchValue = { code: string; type: string; value: string; system?: string };
export type Parameter = Readonly<{
  url: string;
  version?: string;
  code: string;
  type: string;
  expression: string;
  target?: readonly string[];
  component?: readonly { definition: string; expression: string }[];
}>;

const customSelection = (core as { custom?: boolean | readonly string[] }).custom;
export const containedEnabled = (core as { contained?: boolean }).contained === true;
const includeActionState =
  customSelection === undefined ||
  customSelection === true ||
  (Array.isArray(customSelection) &&
    customSelection.includes("Composition." + actionState.code));
const selectedCustomParams =
  customSelection === undefined || customSelection === true
    ? SEARCH_PARAMS.map(searchParameter)
    : customSelection === false
    ? []
    : SEARCH_PARAMS.filter((p) =>
        customSelection.includes(p.base + "." + p.code)
      ).map(searchParameter);

const definitions = [
  ...core.definitions.map((d) => ({ ...d, version: "4.0.1" })),
  ...selectedCustomParams,
];
// Bump the first input when conversion or path semantics change.
// Keep default (custom omitted/true) input payload identical to generation 15.
const fingerprint = (revision: number) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        revision,
        core.package,
        core.sourceHash,
        fhirpath.version,
        definitions,
        includeActionState ? actionState : null,
        ...(customSelection === undefined || customSelection === true ? [] : [customSelection]),
        "@canonical-v1",
        ...(containedEnabled ? ["@contained-v1"] : []),
      ])
    )
    .digest("hex");
// Historical digests belong to the definitions and package in use at that
// time. Recomputing them against the expanded catalog would strand upgrades.
export const preRepeatGeneration = "0e17cc7944d87f6b6f25cf3c9d79b50f2f9e63084484713c5e9e6bcaf2b0112f";
export const preDateIntervalGeneration = "e24aba517dd9eda10d6bfd878a84f651be513516587e2523ce789068a8d7ef93";
export const preDecimalGeneration = "90f4f34e2eac2fe4c93815e74bc134bece1fc49b560b8f3c04814d1b35084a70";
export const preOfTypeGeneration = "5149557fccb5383715e5d8cf91d58dadf75efd5336e375742752cb50431ade64";
export const preOutlineGeneration = "8811a5da2dbfc20a954c572ff1176805f98c0eec423dd27a30719a4bd91b3b42";
export const prePresenceGeneration = "79fd3bc1bf2d273a6a5854d1cd6f8564919c6d2468b76bebfded94a0f44102c3";
export const preRefIdentifierGeneration = "dcedf9c66e2c8325382323782f6b73760ec4a4cb59d00450afc039adcf07dc4d";
export const preSystemTokenGeneration = "8d1d84e804f616882aec8a61ba4dfcc008c6718a22b5de45b87fe5961f8ba270";
export const preTokenTextGeneration = "0a009066483c11ae319e3b38632a862feb9b5766b5af285564de3152d23feba6";
export const preContentGeneration = "1261cd97bed7979246039779d8b823459602f53e5e090b57bb211f8acc38b814";
export const preCatalogGeneration = "b8f0a095e472261900047438522d3b2daebabdc8ba6348bbc1357c3176c63c3d";
export const preCommunityGeneration = "0d4bd09f80320ec9597b0f7f9ef2376a21cb56b3fdef8ce303420eb257272234";
export const preCollectionGeneration = "6b1a9e211929487a840bdf45c7ea99f1bec7a72dbe14bd1f40ab7ccd9ecaa5bc";
export const preStructuredGeneration = "4c9103b84f481996d65126a33cbed05bd1cfaa26fb83e43e3607f7d935ac739d";
export const preTrackEventGeneration = "68a3e25581d8bbf0ddce3b7ba7a88c2a0315f184587577d13adcc079e4df887f";
export const defaultGeneration18 = "327c5643df6c45342e2b82a2832ddbfe1b69f959ae5c282c656cdd6efe4119d3";
export const generation = fingerprint(18);

// Discriminate local/contained/typed references by target type at write time
// without performing remote lookups or network I/O. Traversal and includes
// still require a visible local target.
function targetType(resource: any, value: any) {
  if (!value || typeof value !== "object") return undefined;
  const ref = value.reference;
  if (typeof ref === "string") {
    if (ref.startsWith("#"))
      return resource.contained?.find((child: any) => child.id === ref.slice(1))?.resourceType;
    const literal = /^(?:https?:\/\/[^?#\s]+\/)?([A-Z][A-Za-z]*)\/[A-Za-z0-9.-]{1,64}(?:\/_history\/[A-Za-z0-9.-]{1,64})?$/.exec(ref);
    if (literal) return literal[1];
  }
  // Existing generation 15 postings used literal Reference.type. Keep read,
  // update and rebuild semantics identical until that index is replaced.
  if ([preCollectionGeneration, preStructuredGeneration, preTrackEventGeneration, defaultGeneration18].includes(generation))
    return value.type;
  const rawType = value.type;
  return typeof rawType === "string"
    ? rawType.replace(/^http:\/\/hl7\.org\/fhir\/StructureDefinition\//, "")
    : rawType;
}

const resolveWherePattern = /\.where\(\s*resolve\(\)\s+is\s+([A-Z][A-Za-z]+)\s*\)/g;
const scalarAsCastPattern = /\((\w+(?:\.\w+)+)\s+as\s+([A-Za-z]+)\)/g;
const scalarUserInvocationTable: UserInvocationTable = {
  stokeTargetIs: {
    fn: (inputs: any[], resArg: any, expectedType: string) => {
      const resource = Array.isArray(resArg) ? resArg[0]?.data ?? resArg[0] : resArg?.data ?? resArg;
      return inputs.map((item: any) => targetType(resource, item?.data ?? item) === expectedType);
    },
    arity: { 2: ["Any", "String"] },
  },
};

// fhirpath.js union (|) invokes convertData() during distinctness checks,
// which throws on FHIR.Quantity elements that carry a comparator. Use
// combine() for quantity-typed expressions; extract() and indexTermsWithPresence()
// deduplicate emitted terms without disturbing non-quantity union semantics.
function quantityCombine(expr: string): string {
  const parts: string[] = [];
  let depth = 0, quote = "", start = 0;
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "|" && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (!parts.length) return expr;
  parts.push(expr.slice(start).trim());
  return parts.reduce((acc, next) => `(${acc}).combine(${next})`);
}

function compile(expression: string, type?: string): (resource: any, env?: Record<string, any>) => any[] {
  // Official R4.0.1 SearchParameters apply singleton `as` on repeating paths
  // (e.g. relatesTo, Observation.component.value, useContext.value, Age/Range
  // choices) and use `.where(resolve() is Type)` inside single- and multi-branch
  // unions. Normalizing inside a single FHIRPath expression preserves native `|`
  // union deduplication (e.g. Organization.name|alias, AuditEvent.patient).
  let normalized = expression
    .replace(scalarAsCastPattern, "$1.ofType($2)")
    .replace(/\.as\(\s*([A-Za-z]+)\s*\)/g, ".ofType($1)")
    .replace(/hasExtension\(('[^']+')\)/g, "extension($1).exists()")
    .replace(resolveWherePattern, ".where(stokeTargetIs(%resource, '$1'))");
  if (type === "quantity") normalized = quantityCombine(normalized);
  const needsResourceEnv = normalized.includes("stokeTargetIs(");
  const evaluate = fhirpath.compile(normalized, r4 as any, {
    resolveInternalTypes: false,
    async: false,
    ...(needsResourceEnv ? { userInvocationTable: scalarUserInvocationTable } : {}),
  });
  if (!needsResourceEnv) return (resource, env) => evaluate(resource, env);
  return (resource, env) => evaluate(resource, env ?? { resource });
}
// Composite-only FHIRPath compilation: normalizes R4.0.1 `.as(Type)` and capital-D
// `.as(DateTime)` casts to `.ofType(...)` and passes `{ resource }` env for `%resource`.
function compileComposite(expression: string, type?: string): (node: any, env?: Record<string, any>) => any[] {
  let normalized = normalizeComposite(expression);
  if (type === "quantity") normalized = quantityCombine(normalized);
  const evaluate = fhirpath.compile(normalized, r4 as any, {
    resolveInternalTypes: false,
    async: false,
  });
  return (node, env) => evaluate(node, env);
}

// True when a composite's component terms are already stored with matching
// occurrence indices under ordinary component codes (Composition.action-owner-state
// and repetition()-backed Group.characteristic-value), preserving R149's exact
// index layout and generation 15 fingerprint.
export function usesOrdinaryCompositeTerms(
  kind: string,
  p: Parameter,
  resolvedComponents: readonly Parameter[]
): boolean {
  if (p.url === actionState.url) return true;
  const repeat = repetition(kind);
  if (!repeat) return false;
  const repeatCodes = new Set(repeat.fields.values());
  return resolvedComponents.every((c) => repeatCodes.has(c.code));
}

type Entry = { param: Parameter; evaluate: (node: any, env?: Record<string, any>) => any[] };
type GeneralComposite = {
  param: Parameter;
  evaluateRoot: (node: any, env?: Record<string, any>) => any[];
  components: Entry[];
};
const supportedSpecialUrls = new Set([
  "http://hl7.org/fhir/SearchParameter/Location-near",
]);
const dateChoiceTypes = new Set(["date", "dateTime", "instant", "Period", "Timing"]);
const quantityChoiceTypes = new Set(["Quantity", "Range", "Age", "Duration", "Count", "Distance"]);
const primitiveExtensionTypes = new Set([
  "base64Binary",
  "boolean",
  "canonical",
  "code",
  "date",
  "dateTime",
  "decimal",
  "id",
  "instant",
  "integer",
  "markdown",
  "oid",
  "positiveInt",
  "string",
  "time",
  "unsignedInt",
  "uri",
  "url",
  "uuid",
]);

function unwrapExtensionValue(ext: Record<string, any>): { value: any; dataType: string; valueKey: string } | undefined {
  for (const key of Object.keys(ext)) {
    if (!key.startsWith("value") || key.length <= 5) continue;
    const rawSuffix = key.slice(5);
    if (!/^[A-Z]/.test(rawSuffix)) continue;
    const lowerFirst = rawSuffix[0].toLowerCase() + rawSuffix.slice(1);
    const dataType = primitiveExtensionTypes.has(lowerFirst) ? lowerFirst : rawSuffix;
    return { value: ext[key], dataType, valueKey: key };
  }
  return undefined;
}

const byType = new Map<string, Entry[]>();
const composites = new Map<string, Parameter[]>(
  includeActionState ? [["Composition", [actionState]]] : []
);
const pendingComposites: Array<typeof definitions[number]> = [];
for (const d of definitions) {
  const { url, code, type, expression, target } = d;
  if (type === "composite" && "component" in d) {
    if (!expression || !d.component?.length || !d.base.length) throw Error("Invalid composite " + url);
    pendingComposites.push(d);
    continue;
  }
  if ((!scalarTypes.has(type) && !(type === "special" && supportedSpecialUrls.has(url))) || !expression)
    throw Error("Unsupported SearchParameter " + url);
  const version = "version" in d ? d.version : undefined;
  const param = Object.freeze({
    url,
    code,
    type,
    expression,
    version,
    target: target && Object.freeze([...target]),
  });
  const evaluate = compile(expression, type);
  for (const base of d.base) {
    const entries = byType.get(base) ?? [];
    if (entries.some((e) => e.param.code === code)) throw Error("Duplicate SearchParameter " + base + "." + code);
    entries.push({ param, evaluate });
    byType.set(base, entries);
  }
}
const common = byType.get("Resource")!;
function entriesFor(type: string) {
  return type === "Resource" ? common : common.concat(byType.get(type) ?? []);
}
const generalComposites = new Map<string, GeneralComposite[]>();
for (const d of pendingComposites) {
  const { url, code, type, expression } = d;
  const rawComponents = "component" in d ? d.component! : [];
  const frozenComponents = Object.freeze(
    rawComponents.map(({ definition, expression: expr }) => Object.freeze({ definition, expression: expr }))
  );
  const param: Parameter = Object.freeze({
    url,
    code,
    type,
    expression,
    version: "version" in d ? d.version : undefined,
    component: frozenComponents,
  });
  const evaluateRoot = compileComposite(expression);
  for (const base of d.base) {
    const baseEntries = entriesFor(base);
    const existingComps = composites.get(base) ?? [];
    if (
      baseEntries.some((e) => e.param.code === code) ||
      existingComps.some((p) => p.code === code)
    )
      throw Error("Duplicate SearchParameter " + base + "." + code);
    const resolvedComponents = frozenComponents.map((c) => {
      const compParam = baseEntries.find((e) => e.param.url === c.definition)?.param;
      if (!compParam || !scalarTypes.has(compParam.type) || !c.expression) {
        throw Error(
          `Invalid composite ${url} on ${base}: component ${c.definition} is missing or unsupported`
        );
      }
      return compParam;
    });
    composites.set(base, [...existingComps, param]);
    if (!usesOrdinaryCompositeTerms(base, param, resolvedComponents)) {
      const compiledComponents: Entry[] = frozenComponents.map((c, idx) => ({
        param: Object.freeze({
          ...resolvedComponents[idx],
          code: `@comp:${code}:${idx}`,
        }),
        evaluate: compileComposite(c.expression, resolvedComponents[idx].type),
      }));
      const list = generalComposites.get(base) ?? [];
      list.push({ param, evaluateRoot, components: compiledComponents });
      generalComposites.set(base, list);
    }
  }
}
export function parametersFor(resourceType: string): readonly Parameter[] {
  const params = entriesFor(resourceType).map((e) => e.param);
  return params.concat(composites.get(resourceType) ?? []);
}

// Retain repeat indices while the interpreter's ResourceNodes are available.
// Paths describe FHIRPath elements (value[x] has name "value"). Calculated
// scalars such as priority-order have no input node of their own.
function pathOf(node: ResourceNode, root: string) {
  const parts: string[] = [];
  for (let n: ResourceNode | null = node; n?.parentResNode; n = n.parentResNode) {
    parts.push("." + n.propName + (n.index == null ? "" : "[" + n.index + "]"));
  }
  return root + parts.reverse().join("");
}

// True when a complex FHIR value carries meaningful non-extension data
// (e.g., CodeableConcept.text, display/identifier-only Reference, system-only
// Coding/Identifier, or HumanName.use/period) even when no searchable token or
// reference string is emitted.
function hasComplexContent(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "boolean" || typeof value === "number" || value instanceof Number) return true;
  if (Array.isArray(value)) return value.some(hasComplexContent);
  if (!value || typeof value !== "object") return false;
  for (const [k, v] of Object.entries(value)) {
    if (k === "id" || k === "extension" || k === "modifierExtension" || k.startsWith("_")) continue;
    if (hasComplexContent(v)) return true;
  }
  return false;
}

function visitEntries(
  resource: any,
  entries: readonly Entry[],
  locate: boolean,
  emit: (value: SearchValue, path: string) => void,
  onPresence?: (code: string) => void,
  onSystemOnly?: (code: string, system: string) => void,
  onExtra?: (value: SearchValue) => void,
  rootType?: string,
  env?: Record<string, any>
) {
  const root = rootType ?? resource?.resourceType;
  if (typeof root !== "string" || !root) throw Error("Missing resourceType");
  for (const { param, evaluate } of entries) {
    const { code, type } = param;
    let emitted = 0;
    let complexPresent = false;
    let seenSystems: Set<string> | undefined;
    for (const item of evaluate(resource, env)) {
      const node = item?.parentResNode ? (item as ResourceNode) : undefined;
      let v = node ? node.data : fhirpath.resolveInternalTypes(item);
      if (v == null) continue; // extension-only primitive
      let dataType = node?.fhirNodeDataType;
      let decimalParent = node?.parentResNode?.data;
      let decimalKey = node?.propName;
      if (dataType === "Extension" && typeof v === "object") {
        const unwrapped = unwrapExtensionValue(v);
        if (!unwrapped || unwrapped.value == null) continue;
        decimalParent = v;
        decimalKey = unwrapped.valueKey;
        v = unwrapped.value;
        dataType = unwrapped.dataType;
      }
      const path = locate && node ? pathOf(node, root) : root;
      const before = emitted;
      const emitRow = (value: unknown, system?: string, suffix = "") => {
        if (value == null || value === "") return;
        if (
          !["string", "boolean", "number"].includes(typeof value) ||
          (system != null && typeof system !== "string")
        )
          throw Error("Unexpected value for " + param.url);
        const row: SearchValue = { code, type, value: String(value) };
        if (type === "number") {
          const s = row.value;
          const valid = s.includes("/")
            ? (() => {
                const parts = s.split("/");
                return (
                  parts.length === 2 &&
                  (parts[0] !== "" || parts[1] !== "") &&
                  (parts[0] === "" || validIndexedNumber(parts[0])) &&
                  (parts[1] === "" || validIndexedNumber(parts[1]))
                );
              })()
            : validIndexedNumber(s);
          if (!valid) throw Error("Invalid or unsupported indexed number for " + param.url);
        }
        if (system) row.system = system;
        emitted++;
        emit(row, path + suffix);
      };
      const add = (value: unknown, system?: string, suffix = "") => {
        if (type === "string" && code === "phonetic") {
          if (value == null || value === "") return;
          if (typeof value !== "string") throw Error("Unexpected value for " + param.url);
          const tokens = phoneticTokens(value);
          if (tokens.length) {
            for (const tok of tokens) emitRow(tok, undefined, suffix);
          } else if (value.trim().length > 0 && !complexPresent) {
            complexPresent = true;
          }
          return;
        }
        emitRow(value, system, suffix);
      };
      // ResourceNode.data may already have lost scale or been rounded.
      // Use the original JSON leaf for primitive decimals. Computed numbers
      // (such as priority-order) have no source leaf.
      if (type === "special" && code === "near" && typeof v === "object") {
        const lat = v.latitude;
        const lon = v.longitude;
        if (
          typeof lat === "number" &&
          typeof lon === "number" &&
          Number.isFinite(lat) &&
          Number.isFinite(lon) &&
          lat >= -90 &&
          lat <= 90 &&
          lon >= -180 &&
          lon <= 180
        ) {
          const latStr = numericToken(v, "latitude") ?? String(lat);
          const lonStr = numericToken(v, "longitude") ?? String(lon);
          emitRow(`${latStr},${lonStr}`);
        }
        if (emitted === before && !complexPresent && hasComplexContent(v))
          complexPresent = true;
      } else if (type === "number" && dataType === "decimal" && decimalParent && decimalKey) {
        const key = Object.hasOwn(decimalParent, decimalKey) ? decimalKey : decimalKey + "Decimal";
        const token = numericToken(decimalParent, key);
        if (!token) throw Error("Missing source decimal for " + param.url);
        add(token);
      } else if (type === "number" && typeof v === "object" && typeof v.toNumber === "function") {
        add(v.toString());
      } else if (type === "number" && typeof v === "object" && dataType === "Range") {
        // Numeric Range choice branches (e.g. RiskAssessment.prediction.probabilityRange)
        // encode as "low/high" (omitting an open bound) while preserving decimal tokens.
        const low = v.low && typeof v.low === "object" ? numericToken(v.low, "value") : undefined;
        const high = v.high && typeof v.high === "object" ? numericToken(v.high, "value") : undefined;
        const lowStr = low ?? "";
        const highStr = high ?? "";
        if (lowStr || highStr) add(lowStr + "/" + highStr);
        if (emitted === before && !complexPresent && hasComplexContent(v))
          complexPresent = true;
      } else if (type === "quantity" && dataType && !quantityChoiceTypes.has(dataType)) {
        // Alternate non-quantity choice branches (e.g. Observation.valueSampledData,
        // Observation.component.valueSampledData) must not fail extraction or emit
        // bogus quantity/@present postings.
        continue;
      } else if (type === "quantity" && typeof v === "object") {
        add(quantityTerm(v, dataType === "Range"));
        if (emitted === before && !complexPresent && hasComplexContent(v))
          complexPresent = true;
      } else if (type === "date" && dataType && !dateChoiceTypes.has(dataType)) {
        // Alternate non-date choice branches (e.g. Procedure.performedString/Age/Range,
        // Immunization.occurrenceString, CarePlan.activity.detail.scheduledString)
        // must not fail extraction or emit bogus date/@present postings.
        continue;
      } else if (type === "date" && typeof v === "object") {
        const addPeriod = (period: any, suffix = "") => {
          if (!period || typeof period !== "object")
            throw Error("Unexpected value for " + param.url);
          const s = period.start;
          const e = period.end;
          if (
            (s != null && (typeof s !== "string" || s.includes("/"))) ||
            (e != null && (typeof e !== "string" || e.includes("/")))
          )
            throw Error("Unexpected value for " + param.url);
          const startStr = s || "";
          const endStr = e || "";
          if (startStr || endStr) add(startStr + "/" + endStr, undefined, suffix);
        };
        if (dataType === "Period") {
          addPeriod(v);
        } else if (dataType === "Timing") {
          // FHIR R4 Timing date search uses outer limits (one spanning interval
          // across Timing.event[] and Timing.repeat.boundsPeriod). Repeats with
          // recurrence rules or boundsDuration/boundsRange (without boundsPeriod)
          // leave the upper bound open when anchored by event[] and record
          // @present only when unanchored.
          let openStart = false;
          let openEnd = false;
          let minStart: { raw: string; bound: bigint } | undefined;
          let maxEnd: { raw: string; bound: bigint } | undefined;
          const includeStart = (raw: unknown) => {
            if (typeof raw !== "string" || raw.includes("/"))
              throw Error("Unexpected value for " + param.url);
            const { low } = dateBoundsMicros(raw);
            if (!openStart && (!minStart || low < minStart.bound))
              minStart = { raw, bound: low };
          };
          const includeEnd = (raw: unknown) => {
            if (typeof raw !== "string" || raw.includes("/"))
              throw Error("Unexpected value for " + param.url);
            const { high } = dateBoundsMicros(raw);
            if (!openEnd && (!maxEnd || high > maxEnd.bound))
              maxEnd = { raw, bound: high };
          };
          if (v.event != null) {
            if (!Array.isArray(v.event)) throw Error("Unexpected value for " + param.url);
            for (const ev of v.event) {
              if (ev == null) continue;
              includeStart(ev);
              includeEnd(ev);
            }
          }
          if (v.repeat != null) {
            if (typeof v.repeat !== "object") throw Error("Unexpected value for " + param.url);
            const bp = v.repeat.boundsPeriod;
            let hasBoundsPeriod = false;
            if (bp != null) {
              if (typeof bp !== "object") throw Error("Unexpected value for " + param.url);
              const s = bp.start;
              const e = bp.end;
              if (s != null || e != null) {
                hasBoundsPeriod = true;
                if (s != null && s !== "") includeStart(s);
                else openStart = true;
                if (e != null && e !== "") includeEnd(e);
                else openEnd = true;
              }
            }
            if (!hasBoundsPeriod && minStart && hasComplexContent(v.repeat)) {
              openEnd = true;
            }
          }
          const startStr = openStart ? "" : minStart?.raw ?? "";
          const endStr = openEnd ? "" : maxEnd?.raw ?? "";
          if (startStr || endStr) add(startStr + "/" + endStr);
        } else {
          throw Error("Unexpected value for " + param.url);
        }
        if (emitted === before && !complexPresent && hasComplexContent(v))
          complexPresent = true;
      } else if (type === "date") {
        if (typeof v !== "string" || v.includes("/"))
          throw Error("Unexpected value for " + param.url);
        add(v);
      } else if (type === "reference") {
        // Alternate non-Reference choice branches (e.g. Consent.sourceAttachment)
        // must not produce a reference term or a bogus @present exception.
        if (typeof v === "object" && typeof v.resourceType === "string") {
          // Inline entry resources (e.g. Bundle.entry[0].resource for Bundle.composition/message):
          // match only declared target resource types; ignore wrong-type entries completely.
          if (param.target?.length && !param.target.includes(v.resourceType)) continue;
          if (typeof v.id === "string" && v.id) {
            add(v.resourceType + "/" + v.id);
          } else if (typeof node?.parentResNode?.data?.fullUrl === "string" && node.parentResNode.data.fullUrl) {
            add(node.parentResNode.data.fullUrl);
          }
          if (emitted === before && !complexPresent && hasComplexContent(v))
            complexPresent = true;
          continue;
        }
        if (typeof v === "object" && dataType && dataType !== "Reference") {
          continue;
        }
        // Canonicals and versioned references retain the original lexical form.
        add(typeof v === "string" ? v : v.reference);
        if (typeof v === "object" && v.identifier && typeof v.identifier === "object") {
          const refIdCode = "@ref-id:" + code;
          const idVal = v.identifier.value;
          const idSys = v.identifier.system;
          if (idSys != null && typeof idSys !== "string")
            throw Error("Unexpected value for " + param.url);
          if (idVal != null && idVal !== "") {
            if (typeof idVal !== "string")
              throw Error("Unexpected value for " + param.url);
            onExtra?.({
              code: refIdCode,
              type: "token",
              value: idVal,
              ...(idSys ? { system: idSys } : {}),
            });
          } else if (idSys && onSystemOnly) {
            seenSystems ??= new Set();
            const sysKey = refIdCode + "\0" + idSys;
            if (!seenSystems.has(sysKey)) {
              seenSystems.add(sysKey);
              onSystemOnly(refIdCode, idSys);
            }
          }
        }
        if (emitted === before && typeof v === "object" && !complexPresent && hasComplexContent(v))
          complexPresent = true;
      } else if (type === "token" && typeof v === "object") {
        const addText = (text: unknown) => {
          if (text == null || text === "") return;
          if (typeof text !== "string")
            throw Error("Unexpected value for " + param.url);
          onExtra?.({ code: "@text:" + code, type: "string", value: text });
        };
        const addToken = (val: unknown, sys: unknown, suffix = "") => {
          if (sys != null && typeof sys !== "string")
            throw Error("Unexpected value for " + param.url);
          if (val != null && val !== "") {
            add(val, sys ?? undefined, suffix);
          } else if (sys && onSystemOnly) {
            seenSystems ??= new Set();
            if (!seenSystems.has(sys)) {
              seenSystems.add(sys);
              onSystemOnly(code, sys);
            }
          }
        };
        if (dataType === "CodeableConcept" || Array.isArray(v.coding)) {
          addText(v.text);
          if (Array.isArray(v.coding)) {
            v.coding.forEach((c: any, i: number) => {
              addToken(c?.code, c?.system, ".coding[" + i + "]");
              addText(c?.display);
            });
          }
        } else if (dataType === "Identifier") {
          addToken(v.value, v.system);
          if (
            typeof v.value === "string" &&
            v.value !== "" &&
            Array.isArray(v.type?.coding)
          ) {
            for (const c of v.type.coding) {
              if (
                c &&
                typeof c.system === "string" &&
                c.system !== "" &&
                typeof c.code === "string" &&
                c.code !== ""
              ) {
                onExtra?.({
                  code: "@id-type:" + code,
                  type: "token",
                  system: JSON.stringify([c.system, c.code]),
                  value: v.value,
                });
              }
            }
          }
          if (v.type && typeof v.type === "object") {
            addText(v.type.text);
            if (Array.isArray(v.type.coding)) {
              for (const c of v.type.coding) addText(c?.display);
            }
          }
        } else if (dataType === "Coding") {
          addToken(v.code, v.system);
          addText(v.display);
        } else if (dataType === "ContactPoint") {
          add(v.value);
        } else if (
          !env || !dataType ||
          !["Quantity", "Age", "Duration", "Count", "Distance", "Range", "Reference", "Period", "Timing", "Attachment", "Address", "HumanName"].includes(
            dataType
          )
        ) {
          add(v.code, v.system);
          addText(v.display);
          addText(v.text);
        }
        if (emitted === before && !complexPresent && hasComplexContent(v))
          complexPresent = true;
      } else if (type === "string" && dataType === "HumanName") {
        add(v.text, undefined, ".text");
        add(v.family, undefined, ".family");
        for (const key of ["given", "prefix", "suffix"])
          v[key]?.forEach((s: string, i: number) => add(s, undefined, "." + key + "[" + i + "]"));
        if (emitted === before && !complexPresent && hasComplexContent(v))
          complexPresent = true;
      } else if (type === "string" && dataType === "Address") {
        add(v.text, undefined, ".text");
        v.line?.forEach((s: string, i: number) => add(s, undefined, ".line[" + i + "]"));
        for (const key of ["city", "district", "state", "postalCode", "country"])
          add(v[key], undefined, "." + key);
        if (emitted === before && !complexPresent && hasComplexContent(v))
          complexPresent = true;
      } else add(v);
    }
    if (emitted === 0 && complexPresent) onPresence?.(code);
  }
}

function visit(
  resource: any,
  locate: boolean,
  emit: (value: SearchValue, path: string, occurrence?: number) => void,
  onPresence?: (code: string, occurrence?: number) => void,
  onSystemOnly?: (code: string, system: string, occurrence?: number) => void,
  onExtra?: (value: SearchValue) => void
) {
  const root = resource?.resourceType;
  if (typeof root !== "string" || !root) throw Error("Missing resourceType");
  const entries = entriesFor(root);
  const repeat = repetition(root);
  if (!repeat) return visitEntries(resource, entries, locate, emit, onPresence, onSystemOnly, onExtra);
  const fields = new Set(repeat.fields.values());
  visitEntries(resource, entries.filter(e => !fields.has(e.param.code)), locate, emit, onPresence, onSystemOnly, onExtra);
  const children = entries.filter(e => fields.has(e.param.code));
  // Evaluate the original relative expressions on one repetition at a time.
  // A FHIRPath 'as' cast requires a singleton and union removes duplicates.
  // These four definitions depend only on this child of the resource.
  for (const [index, item] of (resource[repeat.path] ?? []).entries()) {
    const one = {resourceType: root, [repeat.path]: [item]};
    visitEntries(one, children, locate,
      (row, path) => emit(row, locate ? path.replace("[0]", "[" + index + "]") : path, index),
      onPresence && (code => onPresence(code, index)),
      onSystemOnly && ((code, system) => onSystemOnly(code, system, index)), onExtra);
  }
}

// Evaluate an arbitrary set of R4 SearchParameter definitions with the same
// extractor semantics (deduplication, located paths, @present, @system).
export function extractForParameters(
  resource: any,
  params: readonly Parameter[]
): {
  terms: SearchValue[];
  located: Array<SearchValue & { path: string }>;
  presence: SearchValue[];
  systemTokens: SearchValue[];
} {
  const compiled: Entry[] = params.map((param) => ({ param, evaluate: compile(param.expression, param.type) }));
  const terms: SearchValue[] = [];
  const located: Array<SearchValue & { path: string }> = [];
  const presence: SearchValue[] = [];
  const systemTokens: SearchValue[] = [];
  const seen = new Set<string>();
  visitEntries(
    resource,
    compiled,
    true,
    (row, path) => {
      located.push({ ...row, path });
      const key = JSON.stringify([row.code, row.system, row.value]);
      if (!seen.has(key)) {
        seen.add(key);
        terms.push(row);
      }
    },
    (code) => presence.push({ code: "@present", type: "string", value: code }),
    (code, system) => systemTokens.push({ code: "@system", type: "token", value: code, system })
  );
  return { terms, located, presence, systemTokens };
}

export function extractLocated(resource: any): Array<SearchValue & { path: string }> {
  const rows: Array<SearchValue & { path: string }> = [];
  visit(resource, true, (value, path) => rows.push({ ...value, path }));
  return rows;
}

// Ordinary parameter membership is a set. Keep independent repeat occurrences
// via extractLocated when evaluating explicit same-element predicates.
export function extract(resource: any): SearchValue[] {
  const seen = new Set<string>();
  const rows: SearchValue[] = [];
  visit(resource, false, (row) => {
    const key = JSON.stringify([row.code, row.system, row.value]);
    if (!seen.has(key)) {
      seen.add(key);
      rows.push(row);
    }
  });
  return rows;
}

// Ordinary searches use set membership. A composite needs each occurrence,
// including a repeated owner on a later row. The extension index belongs
// to the source revision and is never used as a permanent action ID.
export type IndexedValue = SearchValue & {occurrence?:number};
const components = new Set(
  includeActionState
    ? actionState.component!.map((c) => {
        const field = entriesFor("Composition").find((e) => e.param.url === c.definition)?.param;
        if (!field || field.expression !== actionState.expression + "." + c.expression)
          throw Error("Unbound composite component " + c.definition);
        return field.code;
      })
    : []
);
// Reserved internal postings for complex values that produced no searchable
// token/reference/string term (so :missing and _filter pr stay exact without
// fabricating searchable values). Appended last in indexedValues so prior
// generations can backfill without renumbering existing ordinals.
export function presenceTerms(resource: any): SearchValue[] {
  const rows: SearchValue[] = [];
  visit(resource, false, () => {}, (code) =>
    rows.push({ code: "@present", type: "string", value: code })
  );
  return rows;
}

// Reserved internal postings for Coding/Identifier repetitions that supply a
// system without a code/value. Appended after @present in indexedValues so
// generations 5 and 6 backfill without renumbering existing ordinals, and
// without fabricating codes or polluting sort/facet projections.
export function systemTokenTerms(resource: any): SearchValue[] {
  const rows: SearchValue[] = [];
  visit(resource, false, () => {}, undefined, (code, system) =>
    rows.push({ code: "@system", type: "token", value: code, system })
  );
  return rows;
}

export function indexTermsWithPresence(resource: any): {
  terms: IndexedValue[];
  extras: IndexedValue[];
  presence: IndexedValue[];
  systemTokens: IndexedValue[];
} {
  const trackOccurrence = resource.resourceType === "Composition" && !!resource.extension?.length;
  const terms: IndexedValue[] = [];
  const extras: IndexedValue[] = [];
  const presence: IndexedValue[] = [];
  const systemTokens: IndexedValue[] = [];
  const repeat = repetition(resource.resourceType);
  if (repeat) {
    const installedFields = new Set(entriesFor(resource.resourceType).map((e) => e.param.code));
    if ([...repeat.fields.values()].some((code) => installedFields.has(code))) {
      for (const occurrence of (resource[repeat.path] ?? []).keys())
        terms.push({code:"@repeat",type:"string",value:repeat.path,occurrence});
    }
  }
  const seen = new Set<string>();
  const seenExtras = new Set<string>();
  const pushExtra = (row: IndexedValue) => {
    const k = JSON.stringify([row.code, row.system, row.value, row.occurrence]);
    if (!seenExtras.has(k)) {
      seenExtras.add(k);
      extras.push(row);
    }
  };
  visit(
    resource,
    trackOccurrence,
    (row, path, occurrence) => {
      if (occurrence !== undefined) terms.push({ ...row, occurrence });
      else if (trackOccurrence && components.has(row.code)) {
        const match = /^Composition\.extension\[(\d+)\]\./.exec(path);
        if (!match) throw Error("Missing action occurrence for " + row.code);
        terms.push({ ...row, occurrence: Number(match[1]) });
      } else {
        const k = JSON.stringify([row.code, row.system, row.value]);
        if (!seen.has(k)) {
          seen.add(k);
          terms.push(row);
        }
      }
    },
    (code, occurrence) => presence.push({ code: "@present", type: "string", value: code, occurrence }),
    (code, system, occurrence) => systemTokens.push({ code: "@system", type: "token", value: code, system, occurrence }),
    (row) => pushExtra(row)
  );
  // Index generalized composite SearchParameters per root occurrence under internal
  // @comp:<code>:<idx> and @comp-sys:<code>:<idx> postings, emitting only complete
  // occurrences where every component produced a value or system-only token.
  const compEntries = generalComposites.get(resource.resourceType);
  if (compEntries?.length) {
    const env = { resource };
    for (const comp of compEntries) {
      const nodes = comp.evaluateRoot(resource);
      const expected = comp.components.length;
      for (let occ = 0; occ < nodes.length; occ++) {
        const node = nodes[occ];
        if (node == null) continue;
        const occRows: IndexedValue[] = [];
        const covered = new Set<string>();
        visitEntries(
          node,
          comp.components,
          false,
          (row) => {
            covered.add(row.code);
            occRows.push({ ...row, occurrence: occ });
          },
          undefined,
          (compFieldCode, sys) => {
            covered.add(compFieldCode);
            occRows.push({
              code: "@comp-sys:" + compFieldCode.slice(6),
              type: "token",
              value: "",
              system: sys,
              occurrence: occ,
            });
          },
          undefined,
          resource.resourceType,
          env
        );
        if (covered.size === expected) {
          for (const row of occRows) pushExtra(row);
        }
      }
    }
  }
  return { terms, extras, presence, systemTokens };
}

export const containedCompositeStride = 65536;

// Extract per-occurrence searchable postings for a single contained resource at
// index `cIdx` inside its parent's `contained[]`. Ordinary terms share
// `occurrence = cIdx` so combined filters correlate strictly on the same child;
// composite components pack `(cIdx * 65536 + innerOcc)` so crossed pairs across
// separate repetitions inside the same contained child never falsely match.
export function indexContainedChild(child: any, cIdx: number): IndexedValue[] {
  if (!Number.isInteger(cIdx) || cIdx < 0 || cIdx >= 32767)
    throw Error("Contained resource index out of range");
  const childType = child?.resourceType;
  if (typeof childType !== "string" || !childType || typeof child.id !== "string" || !child.id)
    return [];
  const { terms, extras, presence, systemTokens } = indexTermsWithPresence(child);
  const out: IndexedValue[] = [
    { code: "@contained:" + childType, type: "string", value: child.id, occurrence: cIdx },
  ];

  const seenTerm = new Set<string>();
  for (const row of terms) {
    if (row.code === "@repeat" || row.code === "_id") continue;
    const k = JSON.stringify([row.code, row.system, row.value]);
    if (seenTerm.has(k)) continue;
    seenTerm.add(k);
    out.push({
      code: `@c:${childType}:${row.code}`,
      type: row.type,
      value: row.value,
      ...(row.system !== undefined ? { system: row.system } : {}),
      occurrence: cIdx,
    });
  }

  // Emit packed composite postings for ordinary-term composites (e.g.
  // Group.characteristic-value and Composition.action-owner-state) so
  // contained composite search shares one uniform @cc:<Type>:<code>:<idx> path.
  const childComps = composites.get(childType);
  if (childComps?.length) {
    const baseEntries = entriesFor(childType);
    const seenComp = new Set<string>();
    for (const comp of childComps) {
      const resolved = comp.component
        ?.map((c) => baseEntries.find((e) => e.param.url === c.definition)?.param)
        .filter((p): p is Parameter => Boolean(p));
      if (!resolved || resolved.length !== (comp.component?.length ?? 0)) continue;
      if (!usesOrdinaryCompositeTerms(childType, comp, resolved)) continue;
      const byOcc = new Map<number, { covered: Set<number>; rows: IndexedValue[] }>();
      const addRow = (innerOcc: number, idx: number, row: IndexedValue) => {
        if (innerOcc < 0 || innerOcc >= containedCompositeStride)
          throw Error("Contained composite occurrence out of range");
        let bucket = byOcc.get(innerOcc);
        if (!bucket) byOcc.set(innerOcc, (bucket = { covered: new Set(), rows: [] }));
        bucket.covered.add(idx);
        bucket.rows.push(row);
      };
      for (let idx = 0; idx < resolved.length; idx++) {
        const compParam = resolved[idx];
        for (const row of terms) {
          if (row.code !== compParam.code || row.occurrence === undefined) continue;
          addRow(row.occurrence, idx, {
            code: `@cc:${childType}:${comp.code}:${idx}`,
            type: compParam.type,
            value: row.value,
            ...(row.system !== undefined ? { system: row.system } : {}),
            occurrence: cIdx * containedCompositeStride + row.occurrence,
          });
        }
        for (const row of systemTokens) {
          if (row.value !== compParam.code || row.occurrence === undefined) continue;
          addRow(row.occurrence, idx, {
            code: `@cc-sys:${childType}:${comp.code}:${idx}`,
            type: "token",
            value: "",
            system: row.system,
            occurrence: cIdx * containedCompositeStride + row.occurrence,
          });
        }
      }
      for (const bucket of byOcc.values()) {
        if (bucket.covered.size !== resolved.length) continue;
        for (const row of bucket.rows) {
          const k = JSON.stringify([row.code, row.system, row.value, row.occurrence]);
          if (seenComp.has(k)) continue;
          seenComp.add(k);
          out.push(row);
        }
      }
    }
  }

  const seenExtra = new Set<string>();
  for (const row of extras) {
    if (row.code.startsWith("@comp:") || row.code.startsWith("@comp-sys:")) {
      const innerOcc = row.occurrence ?? 0;
      if (innerOcc < 0 || innerOcc >= containedCompositeStride)
        throw Error("Contained composite occurrence out of range");
      const isSys = row.code.startsWith("@comp-sys:");
      const suffix = row.code.slice(isSys ? 10 : 6);
      const packed = cIdx * containedCompositeStride + innerOcc;
      const code = (isSys ? `@cc-sys:${childType}:` : `@cc:${childType}:`) + suffix;
      const k = JSON.stringify([code, row.system, row.value, packed]);
      if (seenExtra.has(k)) continue;
      seenExtra.add(k);
      out.push({
        code,
        type: row.type,
        value: row.value,
        ...(row.system !== undefined ? { system: row.system } : {}),
        occurrence: packed,
      });
    } else {
      const code = `@c:${childType}:${row.code}`;
      const k = JSON.stringify([code, row.system, row.value]);
      if (seenExtra.has(k)) continue;
      seenExtra.add(k);
      out.push({
        code,
        type: row.type,
        value: row.value,
        ...(row.system !== undefined ? { system: row.system } : {}),
        occurrence: cIdx,
      });
    }
  }

  const seenPresent = new Set<string>();
  for (const row of presence) {
    if (seenPresent.has(row.value)) continue;
    seenPresent.add(row.value);
    out.push({
      code: `@c-present:${childType}`,
      type: "string",
      value: row.value,
      occurrence: cIdx,
    });
  }

  const seenSys = new Set<string>();
  for (const row of systemTokens) {
    const code = `@c-system:${childType}:${row.value}`;
    const k = JSON.stringify([code, row.system]);
    if (seenSys.has(k)) continue;
    seenSys.add(k);
    out.push({
      code,
      type: "token",
      value: "",
      system: row.system,
      occurrence: cIdx,
    });
  }

  return out;
}
