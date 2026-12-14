import fixture from "./records.json";
import answers from "./cases.json";

type RecordRow = { scope: string; resource: any };
type QueryCase = {
  name: string;
  scopes: string[];
  only?: string[];
  path: string;
  expected: string[];
  includes?: string[];
};

// The JSON is the portable contract. The evaluator intentionally has no dependency
// on the engine's authorization code, search parser, definitions or projections.
export const records: RecordRow[] = fixture;
export const cases: QueryCase[] = answers;
const key = (r: any) => r.resourceType + "/" + r.id;

function visible(c: QueryCase, rows: RecordRow[]) {
  const allowed = new Map<string, any>();
  for (const { scope, resource } of rows) {
    if (!c.scopes.includes(scope)) continue;
    if (scope !== "public" && c.only && !c.only.includes(key(resource))) continue;
    allowed.set(key(resource), resource);
  }
  return allowed;
}

function matches(r: any, name: string, value: string, allowed: Map<string, any>) {
  const refs = (items: any[] = []) => items.some((item) => item.reference === value);
  if (name === "status") return r.status === value;
  switch (r.resourceType + "." + name) {
    case "Task.tracker":
    case "Task.space":
      return r.extension?.some(
        (e: any) =>
          e.url === "https://stoke.exe.xyz/fhir/StructureDefinition/issue-" + name &&
          e.valueReference?.reference === value
      );
    case "Task.part-of":
      return refs(r.partOf);
    case "Task.owner:Practitioner.family": {
      const owner = allowed.get(r.owner?.reference);
      return (
        owner?.resourceType === "Practitioner" &&
        owner.name?.some((n: any) => n.family?.toLowerCase().startsWith(value.toLowerCase()))
      );
    }
    case "Composition.subject":
      return r.subject?.reference === value;
    case "Composition.author":
      return refs(r.author);
    default:
      throw Error("Outside fixture vocabulary: " + name);
  }
}

// All fixture dates are complete UTC dateTimes with second precision.
// Return all matches in global order. The driver compares concatenated pages.
function result(c: QueryCase, rows: RecordRow[]) {
  const allowed = visible(c, rows);
  const [kind, query] = c.path.split("?");
  const params = new URLSearchParams(query);
  const field = kind === "Task" ? "authored-on" : "date";
  const sort = params.get("_sort");
  if (!["Task", "Composition"].includes(kind) || (sort !== field && sort !== "-" + field))
    throw Error("Outside fixture sort vocabulary: " + c.path);
  const filters = [...params].filter(([name]) => !["_sort", "_include", "_count"].includes(name));
  const primary = [...allowed.values()].filter(
    (r) => r.resourceType === kind && filters.every(([name, value]) => matches(r, name, value, allowed))
  );
  const date = kind === "Task" ? "authoredOn" : "date";
  const direction = sort === field ? 1 : -1;
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  primary.sort((a, b) => direction * compare(a[date], b[date]) || compare(a.id, b.id));
  const included = new Set<string>();
  for (const include of params.getAll("_include")) {
    if (include !== (kind === "Task" ? "Task:owner" : "Composition:author"))
      throw Error("Outside fixture include vocabulary: " + include);
    for (const resource of primary) {
      for (const ref of kind === "Task" ? [resource.owner] : resource.author) {
        if (allowed.has(ref?.reference)) included.add(ref.reference);
      }
    }
  }
  return { primary: primary.map(key), includes: [...included] };
}

export function evaluate(c: QueryCase, rows = records): string[] {
  return result(c, rows).primary;
}

export function evaluateIncludes(c: QueryCase, rows = records): string[] {
  return result(c, rows).includes;
}
