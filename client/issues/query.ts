import { dispositionHeading } from "../../src/workflow/preferred";
import { nativeIssueFilter } from "../api";
import { tableMarkdown } from "../../src/wiki/table";
import { compileQuery, type QueryContext } from "../../src/query";
import { listedTaskUnit, PRIORITIES, type Issue, type Tracker, type Space, type User, statusLabel, typeName, resolutionName } from "../../src/model";
export const defaultFields = ["key", "summary", "status", "assignee", "priority", "updated"];
export const openQuery = "done = false ORDER BY updated DESC";
export const noResponsibleGroup = "No responsible group";
// Keep the native placement predicate in saved queries and old tracker links.
// It says nothing about the workflow state. Open is a separate filter.
export const triageQuery = "triage = true AND " + openQuery;
export const triagePath = (tracker: string) => "/t/" + tracker + "?" + new URLSearchParams({ q: triageQuery });
export const viewPath = (q: string, columns?: string[]) =>
  "/issues?" + new URLSearchParams({ q, ...(columns?.length ? { cols: columns.join(",") } : {}) });
import { atom, parts, join } from "../../src/views";
import type { Suggestion } from "../../src/querySuggest";
export { parts, join, render, atom, type Parsed, columnExt } from "../../src/views";
export function spaceFilter(space: Pick<Space,"id"|"key"|"name"|"homeUnit">) {
  if (space.homeUnit) return { field: "responsible", value: space.key };
  if(space.id==="cf-fhir"&&space.key==="FHIR")return {field:"tracker",value:"FHIR"};
  if(space.id==="cf-cpf"&&space.key==="CPF")return {field:"tracker",value:"CDA"};
  return {field:"space",value:space.key};
}
export function inSpace(query:string,scope:ReturnType<typeof spaceFilter>){
  const {terms,order}=parts(query);
  return join([{kind:"clause",field:scope.field,op:"=",values:[scope.value]},...terms],order);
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
// Both the visual filter and the query editor use the label as a value.
// Keep names and handles searchable, but persist the Practitioner id.
export const peopleFields = new Set(["assignee", "reporter", "involves", "commenter", "mentioned"]);
export function queryPeople(users: Directory["users"]) {
  const people = Array.from(users.values(), ({ id, name, login }) => {
    const hint = login && login !== id ? name + " · " + login : name;
    return { id, hint, key: (id + " " + hint).toLowerCase() };
  });
  return (term: string) => {
    const needle = term.trim().toLowerCase();
    const matches: Suggestion[] = [];
    if ("currentuser() you".includes(needle)) matches.push({kind:"function", insert:"currentUser()", label:"currentUser()", hint:"you"});
    for (const { id, hint, key } of people) {
      if (!key.includes(needle)) continue;
      matches.push({ kind: "value", label: id, insert: atom(id), hint });
      if (matches.length >= 40) break;
    }
    return matches;
  };
}
function accountId(users: Directory["users"], value: string) {
  if (users.has(value)) return value;
  const term = value.toLowerCase();
  const matches = [...users.values()].filter(u => u.login?.toLowerCase() === term || u.name.toLowerCase() === term);
  if (matches.length > 1) {
    const ids = matches.map(u => u.id).sort().slice(0, 4).join(", ");
    throw Error(`Multiple accounts match “${value}”. Choose a suggestion or enter an account ID (${ids}${matches.length > 4 ? ", …" : ""}).`);
  }
  return matches[0]?.id;
}
export function compile(q: string, d: Directory, issueDiscovery = false) {
  const ctx: QueryContext = {
    issueDiscovery,
    nativeFilter: nativeIssueFilter,
    trackers: d.trackers,
    homes: d.spaces,
    me: d.me,
    issueIdByKey: () => undefined,
    spaceIdByKey: (key) => d.spaces.find((s) => s.key.toLowerCase() === key.toLowerCase())?.id,
    userByName: (name) => accountId(d.users, name),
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
  responsible: "Responsible group",
  statuscategory: "Status category",
  statuscode: "Status code",
  labels: "Labels",
  resolution: "Disposition",
  due: "Due",
  resolved: "Resolved",
};
export const name = (x: string) => names[x] || x[0].toUpperCase() + x.slice(1);
export const user = (d: Directory, id?: string) => (id ? d.users.get(id)?.name || id : "Unassigned");
// Listing projections include extensions. A positive reference is enough
// for display, but only a complete Task can establish placement for a write.
export function listedUnit(i: Issue): string | undefined {
  if (i.placement) return i.placement.responsibleUnit;
  return i.raw && listedTaskUnit(i.raw);
}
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
    case "responsible": {
      const unit = listedUnit(i);
      const homes = unit && d.spaces.filter(s => s.homeUnit === unit);
      return homes && homes.length === 1 ? homes[0].name : "";
    }
    case "space":
      return d.spaces.find((s) => s.id === i.space)?.key || i.space;
    case "tracker":
      return t?.key || i.tracker;
    case "status":
      return statusLabel(t, i);
    case "type":
      return typeName(t, i.type);
    case "resolution": {
      const label = resolutionName(t, i.resolution) || "";
      return t && dispositionHeading(t, i) === "Proposed disposition"
        ? "Proposed · " + label : label;
    }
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
  "selectedballot = " + JSON.stringify(key) + " ORDER BY updated DESC";
export const ballotFields = ["key", "summary", "status", "responsible", "field:specification", "updated"];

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

/** Where an /issues/ address leads, if not to the issue list itself: the issue's own page, or nowhere. */
export function issueRoute(path: string) {
  if (!path.startsWith("/issues/") || path === "/issues/" || path === "/issues/new" ||
      /^\/issues\/workflows\/[a-zA-Z0-9.-]{1,64}$/.test(path)) return;
  const key = /^\/issues\/([A-Z][A-Z0-9_]*-\d+)\/?$/i.exec(path);
  return key ? "/browse/" + key[1].toUpperCase() : "missing";
}
