import { tableMarkdown } from "../../src/wiki/table";
import { parseQuery, compileQuery, type Node, type QueryContext } from "../../src/query";
import { PRIORITIES, NS, type Issue, type Tracker, type Space, type User, statusLabel, typeName, resolutionName } from "../../src/model";
export const defaultFields = ["key", "summary", "status", "assignee", "priority", "updated"];
export const openQuery = "done = false ORDER BY updated DESC";
export const viewPath = (q: string, columns?: string[]) =>
  "/issues?" + new URLSearchParams({ q, ...(columns?.length ? { cols: columns.join(",") } : {}) });
export const atom = (v: string) => (/^(?:[\w.-]+|currentUser\(\))$/i.test(v) && !/^(and|not|or)$/i.test(v) ? v : JSON.stringify(v));
export type Parsed = ReturnType<typeof parseQuery>;
export function render(n: Node): string {
  if (n.kind === "not") return "NOT (" + render(n.item) + ")";
  if (n.kind === "and" || n.kind === "or") return "(" + n.items.map(render).join(" " + n.kind.toUpperCase() + " ") + ")";
  if (n.kind !== "clause") throw Error("Unknown expression");
  const raw = n.values.map(atom).join(", ");
  return atom(n.field) + " " + n.op.toUpperCase() + (n.op.endsWith("in") ? " (" + raw + ")" : raw ? " " + raw : "");
}
export function parts(query: string) {
  const { root, order } = parseQuery(query);
  const terms = root?.kind === "and" ? root.items : root ? [root] : [];
  return { terms, order };
}
export function join(terms: Node[], order: Parsed["order"]) {
  const body = terms.map(render).join(" AND ");
  return [body, order.length ? "ORDER BY " + order.map((o) => o.field + " " + o.dir.toUpperCase()).join(", ") : ""].filter(Boolean).join(" ");
}
export function scoped(query: string, tracker?: string, space?: string) {
  if (!tracker && !space) return query;
  const { terms, order } = parts(query);
  for (const [field, v] of [
    ["space", space],
    ["tracker", tracker],
  ] as const)
    if (v) terms.unshift({ kind: "clause", field, op: "=", values: [v] });
  return join(terms, order);
}
export interface Directory {
  trackers: Tracker[];
  users: Map<string, User>;
  spaces: Space[];
  me: string;
}
export function compile(q: string, d: Directory) {
  const ctx: QueryContext = {
    trackers: d.trackers,
    me: d.me,
    issueIdByKey: () => undefined,
    spaceIdByKey: (key) => d.spaces.find((s) => s.key.toLowerCase() === key.toLowerCase())?.id,
    userByName: (name) =>
      d.users.get(name)?.id || [...d.users.values()].find((u) => [u.login, u.name].some((x) => x?.toLowerCase() === name.toLowerCase()))?.id,
  };
  if (!d.me && /\bcurrentuser\(\)/i.test(q)) throw Error("Choose an account to search your own work.");
  return compileQuery(q, ctx);
}
export {issueSearchPath as requestPath} from "../../src/query";
export const names: Record<string, string> = {
  key: "Key",
  summary: "Summary",
  status: "Status",
  reporter: "Reporter",
  assignee: "Assignee",
  priority: "Priority",
  updated: "Updated",
  created: "Created",
  type: "Type",
  tracker: "Tracker",
  space: "Space",
  labels: "Labels",
  resolution: "Disposition",
  due: "Due",
  resolved: "Resolved",
};
export const name = (x: string) => names[x] || x[0].toUpperCase() + x.slice(1);
export const columnExt = NS + "/StructureDefinition/filter-column";
export const user = (d: Directory, id?: string) => (id ? d.users.get(id)?.name || id : "Unassigned");
export function field(i: Issue, id: string, d: Directory) {
  const t = d.trackers.find((t) => t.id === i.tracker);
  switch (id) {
    case "key":
    case "summary":
    case "updated":
    case "created":
    case "due":
    case "resolved":
      return i[id] || "";
    case "priority":
      return PRIORITIES.find((p) => p.id === i.priority)?.name || i.priority;
    case "space":
      return d.spaces.find((s) => s.id === i.space)?.key || i.space;
    case "tracker":
      return t?.key || i.tracker;
    case "status":
      return statusLabel(t, i);
    case "type":
      return typeName(t, i.type);
    case "resolution":
      return resolutionName(t, i.resolution) || "";
    case "labels":
      return i.labels.join(", ");
    case "assignee":
    case "reporter":
      return user(d, i[id]);
    default: {
      const k = id.replace(/^field:/, "");
      return i.fields[k]?.join(", ") ?? (t?.fields.some((f) => f.key === k) ? "" : "N/A");
    }
  }
}
export function csv(issues: Issue[], columns: string[], d: Directory, labels: Record<string, string>) {
  const data = [
    ["Key", "Version", ...columns.filter((c) => c !== "key").map((c) => labels[c])],
    ...issues.map((i) => [i.key, i.versionId, ...columns.filter((c) => c !== "key").map((c) => field(i, c, d))]),
  ];
  return data
    .map((row) =>
      row
        .map((cell) => {
          const s = cell || "";
          return '"' + (/^\s*[-+=@]/.test(s) ? "'" : "") + s.replaceAll('"', '""') + '"';
        })
        .join(","),
    )
    .join("\r\n");
}

export const ballotQuery = (key: string) =>
  "tracker = FHIR AND selectedballot = " + JSON.stringify(key) + " ORDER BY updated DESC";
export const ballotFields = ["key", "summary", "status", "field:workgroup", "field:specification", "updated"];

// Preserve the workbench selection as ordinary page content. The revision URL
// identifies the exact Task even when another issue later has the same key.
export function revisionTable(issues: Issue[], columns: string[], d: Directory, labels: Record<string, string>) {
  const rest = columns.filter((c) => c !== "key");
  const literal = (s: string) => s.replace(/\s+/g, " ").trim().replace(/([\\`*_[\]<>!~&])/g, "\\$1");
  return tableMarkdown([
    ["Issue revision", ...rest.map((c) => literal(labels[c] || c))],
    ...issues.map((i) => {
      if (!/^[A-Za-z0-9_-]+$/.test(i.key) || !/^[a-zA-Z0-9.-]{1,64}$/.test(i.id) || !/^\d+$/.test(i.versionId || ""))
        throw Error("An issue has no usable revision. Refresh the results and select it again.");
      const link = "[" + i.key + " · v" + i.versionId + "](/browse/" + i.key + "?revision=Task/" + i.id + "/_history/" + i.versionId + ")";
      return [link, ...rest.map((c) => literal(field(i, c, d) || ""))];
    }),
  ]);
}
