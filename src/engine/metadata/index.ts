import { actionState } from "./composite";
import { createHash } from "node:crypto";
import fhirpath from "fhirpath";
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
}>;

const definitions = [
  ...core.definitions.map((d) => ({ ...d, version: "4.0.1" })),
  ...SEARCH_PARAMS.map(searchParameter),
];
// Bump the first input when conversion or path semantics change.
export const generation = createHash("sha256")
  .update(JSON.stringify([3, core.package, core.sourceHash, fhirpath.version, definitions, actionState]))
  .digest("hex");

function compile(expression: string) {
  return fhirpath.compile(expression, r4 as any, { resolveInternalTypes: false, async: false });
}
type Entry = { param: Parameter; evaluate: ReturnType<typeof compile> };
const byType = new Map<string, Entry[]>();
for (const d of definitions) {
  const { url, code, type, expression, target } = d;
  if (!["token", "reference", "date", "number", "uri", "string"].includes(type) || !expression)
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
  const evaluate = compile(expression);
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
export function parametersFor(resourceType: string): readonly Parameter[] {
  const params = entriesFor(resourceType).map((e) => e.param);
  return resourceType === "Composition" ? [...params, actionState] : params;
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

function visit(resource: any, locate: boolean, emit: (value: SearchValue, path: string) => void) {
  const root = resource?.resourceType;
  if (typeof root !== "string" || !root) throw Error("Missing resourceType");
  for (const { param, evaluate } of entriesFor(root)) {
    const { code, type } = param;
    for (const item of evaluate(resource)) {
      const node = item?.parentResNode ? (item as ResourceNode) : undefined;
      const v = node ? node.data : fhirpath.resolveInternalTypes(item);
      if (v == null) continue; // extension-only primitive
      const path = locate && node ? pathOf(node, root) : root;
      const add = (value: unknown, system?: string, suffix = "") => {
        if (value == null || value === "") return;
        if (
          !["string", "boolean", "number"].includes(typeof value) ||
          (system != null && typeof system !== "string")
        )
          throw Error("Unexpected value for " + param.url);
        const row: SearchValue = { code, type, value: String(value) };
        if (system) row.system = system;
        emit(row, path + suffix);
      };
      if (type === "number" && typeof v === "object" && typeof v.toNumber === "function") {
        add(v.toString());
      } else if (type === "reference") {
        // Canonicals and versioned references retain the original lexical form.
        add(typeof v === "string" ? v : v.reference);
      } else if (type === "token" && typeof v === "object") {
        if (Array.isArray(v.coding)) {
          v.coding.forEach((c: any, i: number) => add(c?.code, c?.system, ".coding[" + i + "]"));
        } else if (node?.fhirNodeDataType === "Identifier") {
          add(v.value, v.system);
        } else {
          add(v.code, v.system);
        }
      } else if (type === "string" && node?.fhirNodeDataType === "HumanName") {
        add(v.text, undefined, ".text");
        add(v.family, undefined, ".family");
        for (const key of ["given", "prefix", "suffix"])
          v[key]?.forEach((s: string, i: number) => add(s, undefined, "." + key + "[" + i + "]"));
      } else add(v);
    }
  }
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
const components = new Set(actionState.component!.map(c=>{
  const field=entriesFor("Composition").find(e=>e.param.url===c.definition)?.param;
  if(!field || field.expression!==actionState.expression+"."+c.expression)throw Error("Unbound composite component "+c.definition);
  return field.code;
}));
export function indexTerms(resource:any):IndexedValue[] {
  if(resource.resourceType!=="Composition" || !resource.extension?.length)return extract(resource);
  const rows:IndexedValue[]=[];
  const seen=new Set<string>();
  visit(resource,true,(row,path)=>{
    if(components.has(row.code)){
      const match=/^Composition\.extension\[(\d+)\]\./.exec(path);
      if(!match)throw Error("Missing action occurrence for "+row.code);
      rows.push({...row,occurrence:Number(match[1])});
    }else{
      const k=JSON.stringify([row.code,row.system,row.value]);
      if(!seen.has(k)){seen.add(k);rows.push(row)}
    }
  });
  return rows;
}
