import r4 from "./r4.json";
import { maxDepth, numericToken } from "./codec";
export { parseResource, serializeResource } from "./codec";

const resources = new Set<string>(r4.resources);
const primitives = new Map(
  Object.entries(r4.primitives).map(([name, pattern]) => [name, new RegExp("^(?:" + pattern + ")$", "u")])
);
// Avoid the ambiguous nested whitespace repetition in the package's base64 regex.
primitives.set("base64Binary", /^[a-zA-Z0-9+/]+={0,2}$/);
type Field = { name: string; type: string; group: string; repeat: boolean; primitive: boolean };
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
      fields.set(key, { name: key, type, group, repeat, primitive: primitives.has(type) });
    }
  }
  shapes.set(name, { fields, required });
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

function check(obj: any, type: string, path: string, depth: number): void {
  if (depth > maxDepth) throw Error("FHIR JSON nesting limit exceeded");
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Error(path + " expected an object");
  const root = type === "Resource";
  if (root) {
    if (!Object.hasOwn(obj, "resourceType") || !resources.has(obj.resourceType))
      throw Error(path + " unknown R4 resource type");
    type = obj.resourceType;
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
      if (m != null) check(m, "Element", sub + " metadata", depth + 1);
      if (v == null) continue;
      if (field.primitive) primitive(field.type, field.repeat ? value : obj, field.repeat ? String(i) : name, sub);
      else check(v, field.type, sub, depth + 1);
    }
  }
  if (!root && !used.size) throw Error(path + " empty element");
  for (const k of required) if (!used.has(k)) throw Error(path + " missing " + k);
  if (type === "Extension" && used.has("extension") === used.has("value[x]"))
    throw Error(path + " expected either nested extensions or a value");
}

// R4 wire structure only. Profiles, bindings, invariants, ownership, modifier
// semantics and reference integrity must be checked by the caller.
export function validateResource(resource: any): void {
  check(resource, "Resource", typeof resource?.resourceType === "string" ? resource.resourceType : "Resource", 0);
}
