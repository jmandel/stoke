import r4 from "./r4.json";
import summaries from "./summaries.json";
import modifiers from "./modifiers.json";
import { maxDepth, numericToken } from "./codec";
export { cloneResource, parseJson, parseResource, parseRevision, serializeJson, serializeResource } from "./codec";

const resources = new Set<string>(r4.resources);
export const isResourceType = (name: string) => resources.has(name);
const primitives = new Map(
  Object.entries(r4.primitives).map(([name, pattern]) => [name, new RegExp("^(?:" + pattern + ")$", "u")])
);
// Avoid the ambiguous nested whitespace repetition in the package's base64 regex.
primitives.set("base64Binary", /^[a-zA-Z0-9+/]+={0,2}$/);
// The base patterns use an XML whitespace class. JavaScript \s also includes
// Unicode text such as non-breaking spaces found in imported wiki pages.
primitives.set("string", /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f]+$/u);
primitives.set("markdown", primitives.get("string")!);
const expansions = new Map(Object.entries(r4.codes).map(([url, codes]) => [url, new Set<string>(codes)]));
const bindings = new Map<string, string>(Object.entries(r4.bindings));
type Field = { binding?: string; name: string; type: string; group: string; repeat: boolean; primitive: boolean };
type Shape = { fields: Map<string, Field>; required: string[] };
const shapes = new Map<string, Shape>();
for (const [name, spec] of Object.entries(r4.shapes)) {
  const fields = new Map<string, Field>();
  const required: string[] = [];
  for (const [group, code] of Object.entries(spec)) {
    const repeat = code.includes("*");
    if (code.startsWith("!")) required.push(group);
    for (const type of code.replace(/^!?\*?/, "").split("|")) {
      const key = group.replace("[x]", type[0].toUpperCase() + type.slice(1));
      if (fields.has(key)) throw Error("Duplicate R4 field " + name + "." + key);
      const binding = bindings.get(name + "." + group);
      if (binding && !expansions.has(binding)) throw Error("Missing R4 binding " + binding);
      fields.set(key, { name: key, type, group, repeat, primitive: primitives.has(type), binding });
    }
  }
  shapes.set(name, { fields, required });
}

// Walk actual R4 values, including primitive extensions and contained
// resources. JSON property names and choice suffixes are never values.
export function visitPrimitives(resource: any, emit: (type: string, value: string) => void,
  skip: (type: string, obj: any) => boolean) {
  function visit(type: string, obj: any) {
    if (type === "Resource") type = obj.resourceType;
    const shape = shapes.get(type);
    if (!shape || skip(type, obj)) return;
    for (const name of Object.keys(obj)) {
      const field = shape.fields.get(name.startsWith("_") ? name.slice(1) : name);
      if (!field) continue;
      const child = name.startsWith("_") ? "Element" : field.type;
      const walk = (parent: any, key: string) => {
        const value = parent[key];
        if (value == null) return;
        if (primitives.has(child)) emit(child, numericToken(parent, key) ?? String(value));
        else visit(child, value);
      };
      if (Array.isArray(obj[name])) obj[name].forEach((_: unknown, i: number) => walk(obj[name], String(i)));
      else walk(obj, name);
    }
  }
  visit(resource.resourceType, resource);
}

export const subsettedTag = Object.freeze({
  system: "http://terminology.hl7.org/CodeSystem/v3-ObservationValue",
  code: "SUBSETTED",
});
export function isSubsetted(resource: any) {
  const tags = resource?.meta?.tag;
  return Array.isArray(tags) && tags.some(t => t?.system === subsettedTag.system && t.code === subsettedTag.code);
}

// _elements uses base choice names (value, medication, ...).
// Resolve the actual JSON names and mandatory/modifier fields from the pinned shape.
export type Summary = "true" | "text" | "data";
export function addProjectionFields(type: string, keep: Set<string>, summary?: Summary) {
  const shape = shapes.get(type);
  if (!shape) throw Error("Unknown resource shape");
  keep.add("implicitRules");
  if (summary === "text") keep.add("text");
  const summaryNames = summary === "true" ? summaries[type as keyof typeof summaries] : undefined;
  const modifier = modifiers[type as keyof typeof modifiers];
  for (const field of shape.fields.values()) {
    if ((summary === "data" && field.name !== "text") || summaryNames?.includes(field.group) ||
        shape.required.includes(field.group) || modifier?.includes(field.group) ||
        (field.group.endsWith("[x]") && keep.has(field.group.slice(0, -3))))
      keep.add(field.name);
  }
}

// Backbone fields carry their own isSummary flags in the base snapshot.
// Keep selected datatypes intact, including primitive extension companions.
export function summarizeBackbones(type: string, resource: any) {
  const shape = shapes.get(type)!;
  for (const key of Object.keys(resource)) {
    const child = shape.fields.get(key)?.type;
    if (!child?.includes(".")) continue;
    const keep = new Set(["id","modifierExtension"]);
    addProjectionFields(child, keep, "true");
    const prune = (part: any) => {
      for (const k of Object.keys(part))
        if (!keep.has(k.replace(/^_/, ""))) delete part[k];
      summarizeBackbones(child, part);
      return Object.keys(part).length > 0;
    };
    if (Array.isArray(resource[key])) {
      resource[key] = resource[key].filter(prune);
      if (!resource[key].length) delete resource[key];
    } else if (!prune(resource[key])) delete resource[key];
  }
}

function primitive(type: string, obj: any, key: string, path: string) {
  const v = obj[key];
  let lexical: string | undefined;
  if (type === "boolean") {
    if (typeof v === "boolean") return;
  } else if (["decimal", "integer", "positiveInt", "unsignedInt"].includes(type)) {
    lexical = numericToken(obj, key);
    if (type !== "decimal" && lexical && (Number(lexical) < -2147483648 || Number(lexical) > 2147483647))
      throw Error(path + " exceeds the R4 integer range");
  } else if (typeof v === "string") {
    if (!v.isWellFormed() || v.includes("\0")) throw Error(path + " invalid Unicode");
    lexical = v;
    if (type === "base64Binary") {
      lexical = v.replace(/\s/g, "");
      if (lexical.length % 4 !== 0) throw Error(path + " invalid base64Binary");
    }
    if (type === "xhtml" && v) return; // Markup safety requires a separate sanitizer.
    if (["date", "dateTime", "instant"].includes(type) && v.length >= 10) {
      const d = new Date(v.slice(0, 10) + "T00:00:00Z");
      if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== v.slice(0, 10))
        throw Error(path + " invalid calendar date");
    }
  }
  if (!lexical || !primitives.get(type)!.test(lexical)) throw Error(path + " expected " + type);
}

type Fragments = { ids: Set<string>; inside: boolean; externalContainer?: boolean };
const containerFragmentUrl = /\/[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}#([A-Za-z0-9.-]{1,64})$/;
const fragmentRefPattern = /^#[A-Za-z0-9.-]{1,64}$/;
function check(
  obj: any,
  type: string,
  path: string,
  depth: number,
  fragments?: Fragments,
  hasValue = false,
  inSearchset = false
): void {
  if (depth > maxDepth) throw Error("FHIR JSON nesting limit exceeded");
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Error(path + " expected an object");
  const root = type === "Resource";
  if (root) {
    if (!Object.hasOwn(obj, "resourceType") || !resources.has(obj.resourceType))
      throw Error(path + " unknown R4 resource type");
    type = obj.resourceType;
    if (fragments?.inside) {
      if (obj.contained) throw Error(path + " nested contained resources");
      const m = obj.meta;
      if (m?.versionId || m?._versionId || m?.lastUpdated || m?._lastUpdated || m?.security)
        throw Error(path + " forbidden contained metadata");
    } else {
      // Bundle entries and Parameters resources each establish a fresh local
      // reference scope. Gather ids first so forward references are legal.
      const ids = new Set<string>();
      if (Array.isArray(obj.contained)) {
        for (const child of obj.contained) {
          if (typeof child?.id !== "string") continue;
          if (ids.has(child.id)) throw Error(path + " duplicate contained id");
          ids.add(child.id);
        }
      }
      fragments = { ids, inside: false };
    }
  }
  const { fields, required } = shapes.get(type)!;
  const used = new Map<string, string>();
  for (const key of Object.keys(obj)) {
    if (root && key === "resourceType") continue;
    const extension = key.startsWith("_");
    const field = fields.get(extension ? key.slice(1) : key);
    if (
      !field ||
      (extension &&
        (!field.primitive ||
          field.type === "xhtml" ||
          (type === "Extension" && field.name === "url") ||
          (!root && field.name === "id")))
    )
      throw Error(path + " unknown R4 field " + key);
    const { name, group } = field;
    const old = used.get(group);
    if (old && old !== name) throw Error(path + " multiple choices for " + group);
    if (old) continue;
    used.set(group, name);
    const here = path + "." + name;
    const value = Object.hasOwn(obj, name) ? obj[name] : undefined;
    const meta = Object.hasOwn(obj, "_" + name) ? obj["_" + name] : undefined;
    for (const item of [value, meta]) {
      if (item === undefined) continue;
      if (item === null || Array.isArray(item) !== field.repeat || (field.repeat && !item.length))
        throw Error(here + (field.repeat ? " expected a non-empty array" : " expected a single value"));
    }
    const n = field.repeat ? Math.max(value?.length ?? 0, meta?.length ?? 0) : 1;
    for (let i = 0; i < n; i++) {
      const sub = field.repeat ? here + "[" + i + "]" : here;
      const v = field.repeat ? value?.[i] : value;
      const m = field.repeat ? meta?.[i] : meta;
      if (v == null && m == null) throw Error(sub + " missing value and extension");
      if (m != null) check(m, "Element", sub + " metadata", depth + 1, fragments, v != null, false);
      if (v == null) continue;
      if (field.primitive) {
        primitive(field.type, field.repeat ? value : obj, field.repeat ? String(i) : name, sub);
        if (field.binding && !expansions.get(field.binding)!.has(v))
          throw Error(sub + " outside required " + field.binding);
      } else {
        let scope: Fragments | undefined;
        let childSearchset = false;
        if (field.type !== "Resource") {
          scope = fragments;
          childSearchset = type === "Bundle" && name === "entry" && obj.type === "searchset";
        } else if (name === "contained") scope = { ids: fragments!.ids, inside: true };
        else if (inSearchset && type === "Bundle.entry" && name === "resource" && typeof obj.fullUrl === "string") {
          const frag = containerFragmentUrl.exec(obj.fullUrl);
          if (frag && typeof v?.id === "string" && frag[1] === v.id)
            scope = { ids: new Set(), inside: true, externalContainer: true };
        }
        check(v, field.type, sub, depth + 1, scope, false, childSearchset);
      }
    }
  }
  if (!root && (!used.size || (!hasValue && used.size === 1 && used.has("id"))))
    throw Error(path + " empty element");
  if (
    type === "Reference" &&
    obj.reference?.startsWith("#") &&
    !(obj.reference === "#"
      ? fragments?.inside
      : fragments?.ids.has(obj.reference.slice(1)) ||
        (fragments?.externalContainer && fragmentRefPattern.test(obj.reference)))
  )
    throw Error(path + " unresolved local reference");
  if (type === "Attachment" && used.has("data") && !used.has("contentType"))
    throw Error(path + " attachment data requires contentType");
  for (const k of required) if (!used.has(k)) throw Error(path + " missing " + k);
  if (type === "Extension" && used.has("extension") === used.has("value[x]"))
    throw Error(path + " expected either nested extensions or a value");
}

// Base R4 structure, local required code bindings and selected invariants.
// The application still owns profiles, modifiers, policy and graph integrity.
export function validateResource(resource: any): void {
  check(resource, "Resource", typeof resource?.resourceType === "string" ? resource.resourceType : "Resource", 0);
}
