import { parseIssueQuery, type Node } from "./query";
import { CS_KIND, EXT, NS } from "./model";

export const atom = (v: string) => (/^(?:[\w.-]+|currentUser\(\))$/i.test(v) && !/^(and|not|or)$/i.test(v) ? v : JSON.stringify(v));
export type Parsed = ReturnType<typeof parseIssueQuery>;
export function render(n: Node): string {
  if (n.kind === "not") return "NOT (" + render(n.item) + ")";
  if (n.kind === "and" || n.kind === "or") return "(" + n.items.map(render).join(" " + n.kind.toUpperCase() + " ") + ")";
  if (n.kind !== "clause") throw Error("Unknown expression");
  const raw = n.values.map(atom).join(", ");
  return atom(n.field) + " " + n.op.toUpperCase() + (n.op.endsWith("in") ? " (" + raw + ")" : raw ? " " + raw : "");
}
export function parts(query: string) {
  const { root, order } = parseIssueQuery(query);
  const terms = root?.kind === "and" ? root.items : root ? [root] : [];
  return { terms, order };
}
export function join(terms: Node[], order: Parsed["order"]) {
  const body = terms.map(render).join(" AND ");
  return [body, order.length ? "ORDER BY " + order.map((o) => o.field + " " + o.dir.toUpperCase()).join(", ") : ""].filter(Boolean).join(" ");
}

export const columnExt = NS + "/StructureDefinition/filter-column";
export const filterSearch = "Basic?code=" + encodeURIComponent(CS_KIND + "|filter") + "&_count=200";
export const namedPath = (id: string) => "/issues?view=" + encodeURIComponent(id);
export const validViewId = (id: string) => /^[A-Za-z0-9.-]{1,64}$/.test(id) && id !== "." && id !== "..";
const retiredSystem = NS + "/CodeSystem/filter-status";
export function savedView(r: any) {
  if (r?.resourceType !== "Basic" || !r.id || !r.code?.coding?.some((c: any) => c.system === CS_KIND && c.code === "filter")) return;
  const q: string = r.extension?.find((e: any) => e.url === EXT.query)?.valueString;
  if (!q?.trim()) return;
  return {
    id: String(r.id),
    version: String(r.meta?.versionId || ""),
    title: String(r.code.text || r.id),
    q,
    owner: String(r.author?.reference?.split("/")[1] || ""),
    retired: !!r.meta?.tag?.some((t: any) => t.system === retiredSystem && t.code === "retired"),
    columns: (r.extension || []).filter((e: any) => e.url === columnExt).map((e: any) => e.valueString) as string[],
    raw: r,
  };
}
export type Saved = NonNullable<ReturnType<typeof savedView>>;
export const activeViews = (rs: any[]) => rs.map(savedView).filter((v): v is Saved => !!v && !v.retired);
export function viewResource(title: string, q: string, columns: string[], current?: Saved) {
  const r = current?.raw;
  return {
    ...r,
    resourceType: "Basic",
    code: { ...(r?.code || { coding: [{ system: CS_KIND, code: "filter" }] }), text: title.trim() },
    extension: [
      ...(r?.extension || []).filter((e: any) => e.url !== EXT.query && e.url !== columnExt),
      { url: EXT.query, valueString: q || "ORDER BY updated DESC" },
      ...columns.map((valueString) => ({ url: columnExt, valueString })),
    ],
  };
}
export function retireView(v: Saved) {
  const meta = v.raw.meta;
  return { ...v.raw, meta: { ...meta, tag: [...(meta?.tag || []), { system: retiredSystem, code: "retired" }] } };
}
export function requireView(r: any, id: string) {
  const v = savedView(r);
  if (!v || v.id !== id) throw Error("Saved issue view unavailable.");
  if (v.retired) throw Error("“" + v.title + "” has been retired by its owner.");
  return v;
}
