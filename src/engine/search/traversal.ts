import { expressionTypes } from "../metadata/expression-types";
export { expressionTypes } from "../metadata/expression-types";
import { parametersFor } from "../metadata";
import wire from "../wire/r4.json";

export class SearchError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

// Bound the entire plan, including separate ordinary parameters, Boolean
// branches and iterative expansions. A level-d edge extends d nested joins
// or frontier rounds. Charge its depth to allow more short independent
// paths than long ones. The separate snapshot budget bounds fan-out.
export const MAX_TRAVERSAL_UNITS = 64;

export class TraversalBudget {
  private remaining = MAX_TRAVERSAL_UNITS;
  // One full-sized reverse rule requires two possible reference forms
  // for each of 100,000 roots. Bound empty probes as well as returned edges.
  private probes = 200000;
  probe(count: number, reverse: boolean) {
    this.probes -= count * (reverse ? 2 : 1);
    if (this.probes < 0)
      throw new SearchError("Include graph exceeds lookup budget", 422);
  }
  spend(units: number) {
    this.remaining -= units;
    if (this.remaining < 0)
      throw new SearchError("Search exceeds reference traversal budget", 422);
  }
}

export type IncludeRule = {
  source: string;
  code: string;
  target?: string;
  targets?: readonly string[];
  reverse: boolean;
  iterate: boolean;
};

const kinds = new Set<string>(wire.resources);
export function hasNarrative(kind: string) {
  return (
    kinds.has(kind) &&
    Object.hasOwn(wire.shapes[kind as keyof typeof wire.shapes], "text")
  );
}

export function isCanonical(expression: string) {
  const types = expressionTypes(expression);
  return types.length > 0 && types.every((t) => t === "canonical");
}

// Reference parameters whose source elements are solely canonical or uri (such
// as PlanDefinition.definition: canonical | uri) are canonical-style references,
// never local Resource references eligible for _include/_revinclude/:identifier.
export function isCanonicalReference(p: { type: string; expression: string }) {
  if (p.type !== "reference") return false;
  const types = expressionTypes(p.expression);
  return types.length > 0 && types.every((t) => t === "canonical" || t === "uri");
}

// Definitional resources (such as Questionnaire and Library) store their
// canonical URL and business version in separate `url` (uri) and `version`
// (token) search parameters rather than a single `canonical` string.
export function isCanonicalDefinition(kind: string, p: { code: string; type: string }) {
  return (
    p.type === "uri" &&
    p.code === "url" &&
    parametersFor(kind).some((x) => x.code === "version" && x.type === "token")
  );
}

// Identifier-typed token parameters (such as Practitioner.identifier,
// Organization.identifier, Task.identifier, Task.group-identifier) support the
// FHIR R4 :of-type modifier matching Identifier.type.coding and Identifier.value
// on the same Identifier repetition.
export function isIdentifierToken(kind: string, p: { type: string; expression: string }) {
  return p.type === "token" && expressionTypes(p.expression, kind).includes("Identifier");
}

// Extension SearchParameters whose FHIRPath ends in polymorphic `.value`
// cannot narrow their datatype from Extension's R4 shape alone.
const extensionTokenTypes: Record<string, readonly string[]> = {
  "https://stoke.exe.xyz/fhir/SearchParameter/task-label": ["Coding"],
  "https://stoke.exe.xyz/fhir/SearchParameter/task-field": ["Coding"],
  "https://stoke.exe.xyz/fhir/SearchParameter/composition-property": ["Coding"],
  "https://stoke.exe.xyz/fhir/SearchParameter/composition-action-owner-done": ["Coding"],
  "https://stoke.exe.xyz/fhir/SearchParameter/composition-action-done": ["boolean"],
  "http://hl7.org/fhir/SearchParameter/Patient-deceased": ["boolean"],
};

// Only parameters whose source can supply text or display have a :text index.
export function supportsTokenText(kind: string, p: { url: string; type: string; expression: string }) {
  if (p.type !== "token") return false;
  const types = extensionTokenTypes[p.url] ?? expressionTypes(p.expression, kind);
  return types.some((type) => type === "CodeableConcept" || type === "Coding" || type === "Identifier");
}

// FHIR R4 disallows pipe (`system|code`) token syntax for boolean, uri
// (including its uri specializations), and ContactPoint sources.
const noTokenSystemTypes = new Set(["boolean", "uri", "url", "oid", "uuid", "canonical", "ContactPoint"]);
export function disallowsTokenSystem(p: { url?: string; type: string; expression: string }) {
  if (p.type !== "token") return false;
  const types = (p.url && extensionTokenTypes[p.url]) || expressionTypes(p.expression);
  return types.length > 0 && types.every((t) => noTokenSystemTypes.has(t));
}

export function localBasePrefix(base?: string) {
  return base ? base.replace(/\/+$/, "") + "/" : undefined;
}

const localRefPattern =
  /^([A-Z][A-Za-z]+)\/([A-Za-z0-9.-]{1,64})(?:\/_history\/([A-Za-z0-9.-]{1,64}))?$/;

// Only strip an exact match against this server's configured base URL.
// Never conflate external hosts, ports, schemes or sibling base paths.
export function stripLocalBase(value: string, basePrefix?: string) {
  if (!basePrefix || !value.startsWith(basePrefix)) return;
  const tail = value.slice(basePrefix.length);
  const match = localRefPattern.exec(tail);
  if (match && kinds.has(match[1])) return tail;
}

export function localReference(p: { type: string; expression: string }) {
  return p.type === "reference" && !isCanonicalReference(p);
}

// Keep wildcard expansion, ordinary rules and advertised joins on the same
// inventory. A canonical or an unindexed Reference is never a wildcard edge.
// Only advertise wildcard include/revinclude rules whose expansion stays within
// MAX_TRAVERSAL_UNITS so CapabilityStatement never advertises guaranteed-422 wildcards.
const references = wire.resources.flatMap((source) =>
  parametersFor(source)
    .filter((p) => localReference(p))
    .map((p) => ({ source, code: p.code, targets: p.target }))
);

type ReferenceField = typeof references[number];
function applicable(field: ReferenceField, kind: string, reverse: boolean) {
  return reverse
    ? !field.targets || field.targets.includes(kind)
    : field.source === kind;
}

export function supportedIncludes(kind: string, reverse: boolean) {
  const fields = references.filter((f) => applicable(f, kind, reverse));
  if (!fields.length) return [];
  const bySource = new Map<string, number>();
  for (const f of fields) bySource.set(f.source, (bySource.get(f.source) ?? 0) + 1);
  const sourceWildcards = [...bySource.entries()]
    .filter(([, count]) => count <= MAX_TRAVERSAL_UNITS)
    .map(([source]) => source + ":*");
  return [
    ...fields.map((f) => f.source + ":" + f.code),
    ...sourceWildcards,
    ...(fields.length <= MAX_TRAVERSAL_UNITS ? ["*"] : []),
  ];
}

export function addIncludes(
  rules: IncludeRule[],
  budget: TraversalBudget,
  kind: string,
  name: string,
  value: string
) {
  if (kind === "Resource")
    throw new SearchError("Includes require a type-level search");
  const reverse = name.startsWith("_revinclude");
  const iterate = name.endsWith(":iterate");
  const [source, code, target, ...extra] = value.split(":");
  const fields = references.filter(
    (f) =>
      (value === "*" ||
        (source === f.source && (code === "*" || code === f.code))) &&
      (iterate || applicable(f, kind, reverse)) &&
      (target === undefined ||
        (code !== "*" &&
          kinds.has(target) &&
          (!f.targets || f.targets.includes(target)) &&
          (!reverse || iterate || target === kind)))
  );
  if (extra.length || !fields.length)
    throw new SearchError(
      "Expected a local reference include with a compatible type"
    );

  // Charge each expression at least once, including duplicates. Wildcards
  // pay for every field applicable to the root. Later rounds are charged
  // only for the fields reachable from that round's visible frontier.
  budget.spend(
    Math.max(1, fields.filter((f) => applicable(f, kind, reverse)).length)
  );
  for (const field of fields) {
    if (
      !rules.some(
        (r) =>
          r.source === field.source &&
          r.code === field.code &&
          r.target === target &&
          r.reverse === reverse &&
          r.iterate === iterate
      )
    )
      rules.push({ ...field, target, reverse, iterate });
  }
}
