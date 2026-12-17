import { addProjectionFields, isResourceType, isSubsetted, subsettedTag, summarizeBackbones, visitPrimitives } from "../wire";
import type { Summary } from "../wire";
import { SearchError } from "./traversal";

export type Projection = string[] | Summary;

// Search, read, vread and batch use one grammar. Count is search-only and
// changes the result envelope, so it never reaches the row projector.
export function parseProjection(params: URLSearchParams, readType?: string): Projection | undefined {
  if (readType && [...params.keys()].some((k) => k !== "_summary" && k !== "_elements"))
    throw new SearchError("Unsupported read parameters");
  const modes = params.getAll("_summary");
  if (modes.length > 1) throw new SearchError("Duplicate _summary");
  const mode = modes[0];
  if (mode !== undefined && mode !== "false") {
    if (params.has("_elements")) throw new SearchError("Use either _summary or _elements");
    if (mode === "count" && !readType) return;
    if (mode !== "true" && mode !== "text" && mode !== "data") throw new SearchError("Unsupported summary");
    if (mode === "text" && [...params.keys()].some((k) => /^_(rev)?include(:|$)/.test(k)))
      throw new SearchError("_summary=text cannot be combined with includes");
    return mode;
  }
  if (!params.has("_elements")) return;
  const fields = new Set<string>();
  for (const value of params.getAll("_elements")) {
    for (const name of value.split(",")) {
      const dot = name.indexOf(".");
      const qualifier = name.slice(0, dot);
      if (
        (dot >= 0 && (!isResourceType(qualifier) || (readType && qualifier !== readType))) ||
        !/^[a-z][A-Za-z0-9]*$/.test(name.slice(dot + 1))
      )
        throw new SearchError("Expected top-level element names with optional resource type");
      fields.add(name);
    }
  }
  return [...fields];
}

function localFragments(value: unknown, ids: Set<string>) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) localFragments(item, ids);
    return;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.reference === "string" && obj.reference.length > 1 && obj.reference[0] === "#")
    ids.add(obj.reference.slice(1));
  for (const v of Object.values(obj)) if (v && typeof v === "object") localFragments(v, ids);
}

// Only follow Attachment.url on fields explicitly requested via _elements.
// In particular, mandatory content in a summary must not pull in file bytes.
function localAttachments(resource: any, elements: string[], contained: any[], needed: Set<string>) {
  const selected: Record<string, unknown> = { resourceType: resource.resourceType };
  for (const key of Object.keys(resource))
    if (elements.includes(key) || elements.includes(resource.resourceType + "." + key))
      selected[key] = resource[key];
  const ids = new Set<string>();
  visitPrimitives(selected, () => {}, (type, value) => {
    if (type === "Attachment" && typeof value.url === "string" && /^#[A-Za-z0-9.-]{1,64}$/.test(value.url))
      ids.add(value.url.slice(1));
    return false;
  });
  if (ids.size)
    for (const child of contained)
      if (child.resourceType === "Binary" && ids.has(child.id)) needed.add(child.id);
}

export function retainContained(resource: any, source: any[], needed: Set<string>) {
  const byId = new Map<string, any>();
  for (const item of source) if (typeof item?.id === "string") byId.set(item.id, item);
  for (const id of needed) {
    const target = byId.get(id);
    if (target) localFragments(target, needed);
  }
  const kept = source.filter((item) => typeof item?.id === "string" && needed.has(item.id));
  if (kept.length) resource.contained = kept;
}

export function projection(spec: Projection) {
  const elements = Array.isArray(spec) ? spec : [];
  const qualified = elements.some((name) => name.includes("."));
  const fields = new Map<string, Set<string>>();
  return (type: string, include = false) => {
    // Only a qualified field list or a summary also projects included rows.
    if (include && Array.isArray(spec) && !qualified) return;
    let keep = fields.get(type);
    if (!keep) {
      keep = new Set(["resourceType", "id", "meta", "modifierExtension"]);
      for (const name of elements) {
        if (!name.includes(".")) keep.add(name);
        else if (name.startsWith(type + ".")) keep.add(name.slice(type.length + 1));
      }
      addProjectionFields(type, keep, Array.isArray(spec) ? undefined : spec);
      fields.set(type, keep);
    }
    return keep;
  };
}

// Mutate only a newly parsed, authorized revision. A Composition header can
// omit referenced contained resources. Ask the caller to fetch those in bulk.
export function projectResource(r: any, keep: Set<string>, spec: Projection, header = false) {
  const contained = r.contained;
  for (const key of Object.keys(r)) if (!keep.has(key.replace(/^_/, ""))) delete r[key];
  if (spec === "true") summarizeBackbones(r.resourceType, r);
  r.meta ??= {};
  r.meta.tag ??= [];
  if (!isSubsetted(r)) r.meta.tag.push({ ...subsettedTag });
  if (!keep.has("contained") && (Array.isArray(contained) || header)) {
    const needed = new Set<string>();
    localFragments(r, needed);
    if (Array.isArray(spec) && Array.isArray(contained)) localAttachments(r, spec, contained, needed);
    if (needed.size) {
      if (Array.isArray(contained)) retainContained(r, contained, needed);
      else return needed;
    }
  }
}
