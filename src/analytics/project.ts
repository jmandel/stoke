import { prefix } from "./revisions";
import { measure } from "./counts";
import fhirpath from "fhirpath";
import r4 from "fhirpath/fhir-context/r4";
import type { View } from "./catalog";
import { archiveRoot } from "../wiki/archive";
import { EXT_PAGE } from "../wiki/model";
import { COMMUNITY, NS, SYS_TRACKER_KEY, SYS_WORKFLOW_KEY, SYS_FIELD_SET_KEY } from "../model";

// Public demo only. Extraction filters are in addition to catalog predicates.
export function eligible(r: any) {
  if (r.meta?.security?.length) return false;
  switch (r.resourceType) {
    case "Organization":
      return !!r.type?.some((t: any) => t.coding?.some((c: any) => c.system === COMMUNITY.unitKind));
    case "Basic":
      return !!r.identifier?.some((x: any) =>
        [SYS_TRACKER_KEY, SYS_WORKFLOW_KEY, SYS_FIELD_SET_KEY].includes(x.system)
      );
    case "Composition":
      return (
        ["final", "amended"].includes(r.status) &&
        !archiveRoot(r) &&
        !r.extension?.some((x: any) => x.url === EXT_PAGE.draftOf)
      );
    case "QuestionnaireResponse":
      return (
        ["completed", "amended"].includes(r.status) ||
        (r.status === "in-progress" &&
          r.questionnaire?.startsWith(NS + "/Questionnaire/wgm-") &&
          r.questionnaire.endsWith("|1"))
      );
    case "Questionnaire":
      return r.status !== "draft";
    case "Communication":
      return r.status === "completed";
    case "Provenance":
      return (
        !!r.target?.length &&
        r.target.every(
          (t: any) =>
            /^(Task|Composition|QuestionnaireResponse|Communication)\/[^/]+(\/_history\/[^/]+)?$/.test(t.reference) &&
            !t.reference.split("/")[1].endsWith("-draft")
        )
      );
    case "List": return r.id?.startsWith(prefix) && r.status==="current" && r.mode==="snapshot";
    case "MeasureReport": return r.measure === measure && r.status === "complete" && r.type === "summary";
    case "Task":
    case "Group":
      return true;
    default:
      return false;
  }
}
const cache = new Map<string, ReturnType<typeof fhirpath.compile>>();
function compile(path: string) {
  if (!cache.has(path)) cache.set(path, fhirpath.compile(path, r4 as any));
  return cache.get(path)! as (r: any) => any[];
}
function columns(name: string, fields: Record<string, string>) {
  const entries = Object.entries(fields).map(([key, path]) => ({ key, fn: compile(path) }));
  return (r: any) => {
    const row: Record<string, string | null> = {};
    for (const { key, fn } of entries) {
      const values = fn(r);
      if (values.length > 1 || typeof values[0] === "object") throw Error("Expected scalar in " + name + "." + key);
      row[key] = values.length ? String(values[0]) : null;
    }
    return row;
  };
}
export function projector(v: View) {
  const filter = v.where && compile(v.where),
    each = v.forEach && compile(v.forEach);
  const root = columns(v.name, v.columns),
    child = columns(v.name, v.child || {});
  return (r: any, emit: (row: Record<string, string | null>) => void) => {
    if (filter && filter(r)[0] !== true) return;
    if (!each) return emit(root(r));
    const children = each(r);
    if (!children.length) return;
    const parent = root(r);
    for (const item of children) emit({ ...parent, ...child(item) });
  };
}
export const canonical = (name: string, report = false) =>
  NS + "/" + (report ? "Library" : "ViewDefinition") + "/analytics-" + name.replaceAll("_", "-");
export function definition(v: View) {
  const cols = (fields: Record<string, string>) => Object.entries(fields).map(([name, path]) => ({ name, path }));
  return {
    resourceType: "ViewDefinition",
    url: canonical(v.name),
    name: v.name,
    status: "active",
    title: v.title,
    description: v.description,
    resource: v.resource,
    ...(v.where ? { where: [{ path: v.where }] } : {}),
    select: [{ column: cols(v.columns) }, ...(v.forEach ? [{ forEach: v.forEach, column: cols(v.child!) }] : [])],
  };
}
