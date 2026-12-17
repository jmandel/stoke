import { content } from "./contentPolicy";
// Offline proposal only. Directory names and wiki matches suggest links. Only
// the reviewed manifest can produce an Organization or an assignment.
import { createHash } from "node:crypto";
import { COMMUNITY, EXT } from "../model";
import { FHIR_RESOLUTIONS } from "../workflow/hl7";
import { WORK_GROUPS, workgroupName, workgroupSpaces } from "../workgroups";

export const projects = content.jira.projects;
export const unitKinds = [
  "workgroup",
  "accelerator",
  "committee",
  "council",
  "management-group",
  "board",
  "affiliate",
  "region",
  "organization",
];
type Directory = { path: string; name: string };
type Space = { key: string; name: string };
type IssuePin = {
  key: string; jiraId: string; updated: string; code: string; headSHA256: string;
};
type SourceReview = {
  resolution: string | null; rawSHA256: string; docSHA256: string; reviewer: string; reason: string;
};
export const routeStates = ["triaged", "waiting-for-input", "resolved-change-required", "applied"] as const;
export type IssueRoute = IssuePin & SourceReview & {
  state: typeof routeStates[number]; version: 1;
  unit: string; unitSHA256: string; decisionReference: string;
};
export type Review = {
  // A private, explicit placement decision for exactly one existing Task.
  // Never an alias for this Jira option, or a source of office/triage authority.
  issueRoutes?: IssueRoute[];
  sources?: { space: string; page: string; version: number; hash: string; isHome: boolean }[];
  version: string;
  reviewer: string;
  reason: string;
  // Private decisions about one original Jira revision at a time. Never
  // registers a route for this code, a successor unit or an entitlement.
  historyOnly?: {
    reviewer: string;
    reason: string;
    issues: (IssuePin & {
      // Separate review of a final Jira status with an atypical resolution.
      // Both source representations must match the approved revision.
      finalStatus?: SourceReview & { state: "published" | "duplicate"; version: 1 | 2 };
    })[];
  };
  units: {
    id: string;
    name: string;
    kind: string;
    path?: string;
    home?: string;
    parent?: string;
    // A reviewed home absent from the historical public export. Its Group
    // stays restricted regardless of the Organization's independent audience.
    newHome?: { scope: "restricted"; organization: "public" | "restricted"; reason: string };
    routes: { code: string; tracker: string }[];
  }[];
};
export const reviewHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text = (s: unknown): s is string => typeof s === "string" && !!s.trim() && s.trim() === s;
const id = (s: unknown) => text(s) && /^[A-Za-z0-9.-]{1,64}$/.test(s);
const ref = (url: string, reference: string) => ({ url, valueReference: { reference } });
export function inventory(directory: Directory[], spaces: Space[]) {
  const paths = new Set<string>();
  for (const u of directory) {
    if (!text(u.path) || !text(u.name) || paths.has(u.path)) throw Error("Invalid directory unit");
    paths.add(u.path);
  }
  const keys = new Set<string>();
  for (const s of spaces) {
    if (!text(s.key) || !id("cf-" + s.key) || !s.name?.trim() || keys.has(s.key.toUpperCase()))
      throw Error("Invalid or ambiguous space");
    keys.add(s.key.toUpperCase());
  }
  const codes = Object.entries(WORK_GROUPS).map(([code, label]) => {
    const binding = workgroupSpaces.find((b) => b.code === code);
    const home =
      binding &&
      spaces.find(
        (s) => s.key.toUpperCase() === binding.key && workgroupName(s.name) === workgroupName(binding.name)
      );
    const candidates = directory.filter((u) => workgroupName(u.name) === workgroupName(label));
    return { code, label, paths: candidates.map((c) => c.path), home: home?.key };
  });
  const units = directory.map((u) => ({
    ...u,
    homes: spaces.filter((s) => workgroupName(u.name) === workgroupName(s.name)).map((s) => s.key),
  }));
  const evidence = { units, spaces, codes, projects, unitKinds };
  return { version: createHash("sha256").update(JSON.stringify(evidence)).digest("hex"), ...evidence };
}

export function prepareUnits(source: ReturnType<typeof inventory>, review?: Review) {
  if (
    review !== undefined &&
    (!review ||
      review.version !== source.version ||
      !text(review.reviewer) ||
      !text(review.reason) ||
      !Array.isArray(review.units))
  )
    throw Error("Invalid or stale unit review");
  const units = review?.units ?? [];
  const parents = new Map<string, string | undefined>();
  const bound = new Set<string>();
  const homes = new Map<string, string>();
  const routes = new Map<string, string>();
  const organizations = units.map((u) => {
    if (
      !u ||
      !id(u.id) ||
      parents.has(u.id) ||
      !text(u.name) ||
      !unitKinds.includes(u.kind) ||
      !Array.isArray(u.routes) ||
      (u.parent !== undefined && !id(u.parent))
    )
      throw Error("Invalid or duplicate unit");
    const placement = u.newHome;
    if (placement !== undefined && (
      !u.home || !placement || placement.scope !== "restricted" ||
      !["public", "restricted"].includes(placement.organization) || !text(placement.reason) ||
      !review?.sources?.some(s => s.space === u.home && s.isHome === true &&
        /^[1-9][0-9]*$/.test(s.page) && Number.isSafeInteger(s.version) && s.version > 0 && /^[a-f0-9]{64}$/.test(s.hash))
    )) throw Error("Invalid restricted home decision or missing source");
    parents.set(u.id, u.parent);
    if (u.path !== undefined) {
      if (bound.has(u.path) || !source.units.some((d) => d.path === u.path))
        throw Error("Duplicate or unknown directory binding");
      bound.add(u.path);
    }
    if (u.home !== undefined) {
      if (homes.has(u.home) || !source.spaces.some((s) => s.key === u.home))
        throw Error("Duplicate or unknown home");
      homes.set(u.home, u.id);
    } else if (u.kind === "workgroup" || u.kind === "accelerator") {
      throw Error("Required home missing");
    }
    for (const r of u.routes) {
      if (
        !r ||
        !text(r.code) ||
        !Object.hasOwn(WORK_GROUPS, r.code) ||
        r.code === "director" ||
        !projects.includes(r.tracker) ||
        routes.has(r.tracker + "/" + r.code)
      )
        throw Error("Unknown, disputed or duplicate tracker route");
      routes.set(r.tracker + "/" + r.code, u.id);
    }
    return {
      resourceType: "Organization",
      id: u.id,
      active: true,
      name: u.name,
      type: [{ coding: [{ system: COMMUNITY.unitKind, code: u.kind }] }],
      ...(u.parent ? { partOf: { reference: "Organization/" + u.parent } } : {}),
    };
  });
  for (const start of parents.keys()) {
    const visited = new Set<string>();
    for (let current: string | undefined = start; current; current = parents.get(current)) {
      if (!parents.has(current) || visited.has(current)) throw Error("Missing or cyclic parent");
      visited.add(current);
    }
  }

  // An assignment and a historical-only disposition cannot coexist. Also
  // prevent a new whole-code route from silently superseding either.
  const keys = new Set<string>(), ids = new Set<string>();
  const digest = (s: unknown) => text(s) && /^[a-f0-9]{64}$/.test(s);
  function checkIssue(item: IssuePin) {
    if (!item || !text(item.key) || !/^FHIR-[1-9]\d*$/.test(item.key) ||
        !text(item.jiraId) || !/^[1-9]\d*$/.test(item.jiraId) ||
        !text(item.updated) || !Number.isFinite(Date.parse(item.updated)) ||
        !digest(item.headSHA256) || !source.codes.some(c => c.code === item.code) ||
        keys.has(item.key) || ids.has(item.jiraId) || routes.has("FHIR/" + item.code))
      throw Error("Invalid or conflicting historical issue review");
    keys.add(item.key);
    ids.add(item.jiraId);
  }
  function witnessed(item: SourceReview) {
    return item && text(item.reviewer) && text(item.reason) && digest(item.rawSHA256) &&
      digest(item.docSHA256) && (item.resolution === null || FHIR_RESOLUTIONS.some(r => r.code === item.resolution));
  }
  if (review?.historyOnly !== undefined) {
    const history = review.historyOnly;
    if (!history || !text(history.reviewer) || !text(history.reason) ||
        !Array.isArray(history.issues) || !history.issues.length)
      throw Error("Invalid or empty historical issue review");
    for (const item of history.issues) {
      checkIssue(item);
      const final = item.finalStatus;
      if (final !== undefined && (!witnessed(final) || (final.version !== 1 && final.version !== 2) ||
          (final.state !== "published" && final.state !== "duplicate") ||
          (final.resolution === null && final.state !== "duplicate")))
        throw Error("Invalid final status review");
    }
  }
  if (review?.issueRoutes !== undefined) {
    if (!Array.isArray(review.issueRoutes) || !review.issueRoutes.length)
      throw Error("Invalid or empty issue route review");
    for (const item of review.issueRoutes) {
      checkIssue(item);
      const unit = units.find(u => u.id === item.unit);
      if (!witnessed(item) || item.version !== 1 || !routeStates.includes(item.state) ||
          !text(item.decisionReference) || !unit?.home || unit.newHome?.organization === "restricted" ||
          !unit.routes.some(r => r.tracker === "FHIR") || item.unitSHA256 !== reviewHash(unit))
        throw Error("Invalid or stale issue route review");
    }
  }

  const known = new Set(source.codes.map((c) => c.code));
  const routed = new Set(units.flatMap((u) => u.routes.map((r) => r.code)));
  function issue(
    d: { key: string; work_group?: unknown; project: string; updated_at?: string },
    jiraId?: string
  ) {
    const { key, project } = d;
    if (!projects.includes(project) || !new RegExp("^" + project + "-[0-9]+$").test(key))
      throw Error("Unexpected Jira project or key");
    const raw = d.work_group;
    const values = raw == null ? [] : Array.isArray(raw) ? raw : [raw];
    const code = values.length === 1 && text(values[0]) ? values[0] : undefined;
    const target = code ? routes.get(project + "/" + code) : undefined;
    function disposition() {
      if (!jiraId) return "identity-review";
      if (!values.length) return "unassigned";
      if (values.length > 1) return "multiple";
      if (!code || !known.has(code)) return "unknown";
      if (code === "director") return "title";
      if (target) return "assigned";
      return routed.has(code) ? "ineligible" : "review";
    }
    const status = disposition();
    return {
      key,
      jiraId,
      updated: d.updated_at,
      values,
      status,
      subject: "Task/jira-" + key.toLowerCase(),
      tracker: ref(EXT.issueTracker, "Basic/tracker-" + project.toLowerCase()),
      ...(target && status === "assigned"
        ? { responsibility: ref(COMMUNITY.responsibleUnit, "Organization/" + target) }
        : {}),
    };
  }
  return {
    organizations,
    homes: [...homes].map(([key, unit]) => ({
      subject: "Group/cf-" + key.toLowerCase(),
      home: ref(COMMUNITY.homeUnit, "Organization/" + unit),
    })),
    pendingPaths: source.units.filter((u) => !bound.has(u.path)).map((u) => u.path),
    issue,
  };
}
