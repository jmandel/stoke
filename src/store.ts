import { useSyncExternalStore } from "react";
import { fhir, FhirError, fhirRequest, searchAll, setActingAs, update } from "./fhir";
import { provenanceAgent, viaOf } from "./agent/model";
import {
  CS_KIND, EXT, PRIORITIES, SYS_ISSUE_KEY, SYS_SPACE_KEY, TRACKERS_QUERY, backlogState, joinTrackers, type FieldSet, type Workflow, groupToSpace, resolutionName, basicToSprint, commToComment, issueToTask, practitionerToUser,
  sprintToBasic, statusLabel, taskSpaceId, taskTrackerId, taskToIssue, transitionsFrom, typeName, type Comment, type Issue, type Space, type Sprint, type Tracker, type Transition, type User,
} from "./model";
import type { Questionnaire, QuestionnaireResponse } from "./forms/model";
import { definitionItems } from "./workflow/engine";
import { FIELD_LABEL, applyEdit, bulkPatch, changedFields, fieldPatch, hasSetChanges, seenValue, setChanges, setOps, touchOps, unlinkPatch, type IssueField } from "./issuePatch";
import { JSON_PATCH_TYPE, fhirPathPatch } from "./patch";
import type { QueryContext } from "./query";

/**
 * What an Issues view shows is a scope: one tracker's issues (`/t/FHIR`), one tracker's in one space
 * (`/t/FHIR?space=FHIRI`), or one space's across trackers (the space home, Create, the issue page). By
 * ids; `scopeKey` names it in `data`.
 */
export interface Scope { tracker?: string; space?: string }
export const scopeKey = (sc: Scope) => `${sc.tracker ?? "*"}|${sc.space ?? "*"}`;
const scopeOf = (key: string): Scope => { const [t, sp] = key.split("|"); return { tracker: t === "*" ? undefined : t, space: sp === "*" ? undefined : sp }; };
export const inScope = (sc: Scope, i: Pick<Issue, "tracker" | "space">) => (!sc.tracker || i.tracker === sc.tracker) && (!sc.space || i.space === sc.space);
/** A space's own scope (every tracker), by Group id. */
export const spaceScope = (spaceId: string) => scopeKey({ space: spaceId });
/**
 * What is loaded for one scope: every open issue in it (the OPEN_LOADED most recently changed, in a big
 * mirrored tracker; the first FIRST_LOADED arrive first and the view shows them while the rest load,
 * `complete` once they are in), its DONE_LOADED most recently changed done ones (`doneMore` when there are
 * more), and the sprints of its spaces (`sprintSpaces`: the space, or every space using the tracker).
 * `openTotal`: how many open issues the scope has.
 */
interface ScopeData { issues: Map<string, Issue>; sprints: Sprint[]; sprintSpaces: string[]; loaded: boolean; complete?: boolean; since?: string; error?: string; doneMore?: boolean; openTotal?: number }
/** Done issues a scope keeps in memory (the newest first); older ones are found by search. */
export const DONE_LOADED = 200;
/** Open issues a scope keeps in memory: all of them up to here; a bigger (mirrored) one loads its most recently changed. */
export const OPEN_LOADED = 1000;
/** Open issues of the first answer, shown while the rest load (1,000 lean Tasks of the 51k-issue FHIR tracker take 1-2 s cold). */
export const FIRST_LOADED = 100;
/**
 * What boards, backlogs and lists read of each issue: everything but the description (note) and the
 * narrative, which are most of a mirrored issue's bytes. HAPI marks such a copy SUBSETTED; the issue page
 * reads the whole Task before it shows or edits the description (isPartial).
 */
export const LIST_ELEMENTS = "identifier,extension,status,statusReason,businessStatus,code,priority,description,owner,requester,partOf,authoredOn,lastModified,executionPeriod,restriction,input,output";
export const isPartial = (i: Issue) => Boolean(i.raw?.meta?.tag?.some((t: any) => t.code === "SUBSETTED"));
interface Toast { id: number; text: string; kind: "info" | "error" | "success"; action?: { label: string; run: () => void } }

interface State {
  users: Map<string, User>;
  spaces: Space[];
  spacesLoaded: boolean;
  /** Every tracker (few: Stoke's own and the mirrors), joined with its workflow and field set, loaded with the spaces. */
  trackers: Tracker[];
  /** Every workflow and field set (shared by trackers). */
  workflows: Workflow[];
  fieldSets: FieldSet[];
  /** Every sprint's id, name and space, for resolving names in queries. */
  sprintNames: { id: string; name: string; space: string }[];
  /** Loaded issues and sprints, by scopeKey. */
  data: Record<string, ScopeData>;
  me: string;
  toasts: Toast[];
  live: boolean;
  accountPrompt: boolean;
  /** The space a page outside /s/<KEY> belongs to (a form's page), so the sidebar can show it. */
  pageSpace?: string;
  /** The tracker of the issue on screen (an issue page), so the Issues sidebar can show it. */
  pageTracker?: string;
  /** A transition someone started (a board drop, a status button): the dialog shows its form. */
  transitionAsk?: TransitionAsk;
  auth: { githubEnabled: boolean; user: { login: string; practitioner: string; name: string; avatar?: string } | null; loaded: boolean; canWrite: boolean; exeUser?: string };
}

let state: State = {
  users: new Map(),
  spaces: [],
  spacesLoaded: false,
  trackers: [],
  workflows: [],
  fieldSets: [],
  sprintNames: [],
  data: {},
  me: localStorage.getItem("stoke.me") || "",
  toasts: [],
  live: true,
  auth: { githubEnabled: false, user: null, loaded: false, canWrite: false },
  accountPrompt: false,
};
setActingAs(state.me);
const subs = new Set<() => void>();
function set(patch: Partial<State> | ((s: State) => Partial<State>)) {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  subs.forEach((f) => f());
}
export function useStore<T>(sel: (s: State) => T): T {
  return useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => sel(state));
}
export const getState = () => state;

// ---------- toasts ----------
let toastSeq = 0;
export function toast(text: string, kind: Toast["kind"] = "info", action?: Toast["action"]) {
  const id = ++toastSeq;
  set((s) => ({ toasts: [...s.toasts, { id, text, kind, action }] }));
  // An error with an action (a conflict: "Apply mine anyway") stays long enough to read and decide.
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), action ? (kind === "error" ? 15000 : 7000) : 4000);
}
export const dismissToast = (id: number) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));

/**
 * Run a write from the UI. On failure, toast what went wrong (the server's OperationOutcome
 * diagnostics when there is one) and resolve to undefined, so callers keep the user's input.
 */
export async function attempt<T>(what: string, fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e: any) {
    toast(`${what}: ${e?.message ?? e}`, "error");
  }
}

// ---------- bootstrap ----------
export async function loadAuth() {
  const a = await fetch("/auth/me").then((r) => r.json()).catch(() => ({ githubEnabled: false, user: null, canWrite: false }));
  set({ auth: { githubEnabled: a.githubEnabled, user: a.user, loaded: true, canWrite: a.canWrite, exeUser: a.exeUser } });
  if (a.user) set({ me: a.user.practitioner });
}

/** Anyone can write once they have picked (or created) an account; a GitHub session also counts. */
export const canWrite = (s: State) => Boolean(s.auth.user || s.me);

/** Open the account chooser; resolves once an account is picked (false if dismissed). */
let accountWaiters: ((ok: boolean) => void)[] = [];
export function requireAccount(): Promise<boolean> {
  if (canWrite(state)) return Promise.resolve(true);
  set({ accountPrompt: true });
  return new Promise((res) => accountWaiters.push(res));
}
export function closeAccountPrompt(ok: boolean) {
  set({ accountPrompt: false });
  accountWaiters.forEach((f) => f(ok));
  accountWaiters = [];
}

export async function createAccount(name: string, githubLogin?: string): Promise<User> {
  const p = await fhir("POST", "Practitioner", {
    resourceType: "Practitioner", name: [{ text: name }],
    ...(githubLogin ? { extension: [{ url: EXT.githubLogin, valueString: githubLogin }] } : {}),
  });
  const u = practitionerToUser(p);
  set((s) => ({ users: new Map(s.users).set(u.id, u) }));
  return u;
}

export async function loadBase() {
  const [practs, groups, trackers, sprints] = await Promise.all([
    searchAll("Practitioner?_count=1000&_elements=name,photo,extension,telecom"),
    searchAll(spacesQuery),
    searchAll(trackersQuery),
    searchAll(`Basic?code=${encodeURIComponent(CS_KIND + "|sprint")}&_count=1000&_elements=code,subject`),
  ]);
  set({
    users: new Map(practs.map((p) => [p.id, practitionerToUser(p)])),
    spaces: groups.map(groupToSpace).sort((a, b) => a.name.localeCompare(b.name)),
    ...(() => { const j = joinTrackers(trackers); return { trackers: j.trackers.sort((a, b) => a.key.localeCompare(b.key)), workflows: j.workflows, fieldSets: j.fieldSets }; })(),
    sprintNames: sprints.map(basicToSprint).map((s) => ({ id: s.id, name: s.name, space: s.space })),
    spacesLoaded: true,
  });
}
const trackersQuery = TRACKERS_QUERY;

// ---------- lookups ----------
export const trackerById = (id: string | undefined, s: State = state) => s.trackers.find((t) => t.id === id);
export const trackerByKey = (key: string, s: State = state) => s.trackers.find((t) => t.key.toUpperCase() === key.toUpperCase());
export const spaceById = (id: string | undefined, s: State = state) => s.spaces.find((p) => p.id === id);
export const spaceByKey = (key: string | undefined, s: State = state) => s.spaces.find((p) => p.key === key);
/** An issue's tracker (every issue has one; the migration gave the old ones theirs). */
export const trackerOf = (i: Pick<Issue, "tracker">) => {
  const t = trackerById(i.tracker);
  if (!t) throw new Error(`Unknown tracker Basic/${i.tracker}`);
  return t;
};
export function useTracker(id: string | undefined) { return useStore((s) => trackerById(id, s)); }
/** A space's loaded issue data (every tracker), by space key; spaceData by Group id. */
export const spaceDataOf = (s: State, key: string | undefined) => { const sp = spaceByKey(key, s); return sp ? s.data[spaceScope(sp.id)] : undefined; };
export const spaceData = (s: State, spaceId: string | undefined) => (spaceId ? s.data[spaceScope(spaceId)] : undefined);
/** The spaces that use a tracker. */
export const trackerSpaces = (trackerId: string, s: State = state) => s.spaces.filter((p) => p.trackers.includes(trackerId));
/** The trackers a space uses, in its order (the first is Create's default). */
export const spaceTrackers = (sp: Space | undefined, s: State = state) => (sp?.trackers ?? []).map((id) => trackerById(id, s)).filter((t): t is Tracker => Boolean(t));

/** Names the query language resolves (people, sprints, trackers, spaces, workflow names, fields). */
export function queryContext(extra: Partial<QueryContext> = {}): QueryContext {
  const s = state;
  const users = [...s.users.values()];
  return {
    me: s.me,
    userByName: (v: string) => {
      const n = v.toLowerCase().replace(/^@/, "");
      return (users.find((u) => u.id.toLowerCase() === n || u.login?.toLowerCase() === n || u.name.toLowerCase() === n) ?? users.find((u) => u.name.toLowerCase().includes(n)))?.id;
    },
    sprintByName: (v: string) => s.sprintNames.find((sp) => sp.name.toLowerCase() === v.toLowerCase() || sp.id === v)?.id,
    issueIdByKey: (k: string) => findIssueByKey(k)?.id,
    trackers: s.trackers,
    spaceIdByKey: (k: string) => spaceByKey(k.toUpperCase(), s)?.id ?? s.spaces.find((p) => p.key.toLowerCase() === k.toLowerCase())?.id,
    ...extra,
  };
}

export function setMe(id: string) {
  if (id) localStorage.setItem("stoke.me", id);
  else localStorage.removeItem("stoke.me");
  setActingAs(id);
  set({ me: id });
}

/** Every space: a Group with a space key (`identifier=system|` matches any value in that system). */
const spacesQuery = `Group?identifier=${encodeURIComponent(SYS_SPACE_KEY + "|")}&_count=100`;

/** A scope's data, by scopeKey. */
const pd = (key: string): ScopeData => state.data[key] ?? { issues: new Map(), sprints: [], sprintSpaces: [], loaded: false };
function setPD(key: string, patch: Partial<ScopeData>) {
  set((s) => ({ data: { ...s.data, [key]: { ...pd(key), ...patch } } }));
}
const maxUpdated = (rs: any[], prev?: string) =>
  rs.reduce((m, r) => (r.meta?.lastUpdated && (!m || r.meta.lastUpdated > m) ? r.meta.lastUpdated : m), prev);
/** The spaces whose sprints a scope shows: its space, or every space using its tracker. */
const sprintSpacesOf = (sc: Scope) => (sc.space ? [sc.space] : sc.tracker ? trackerSpaces(sc.tracker).map((p) => p.id) : []);
/**
 * Tasks from a list, merged into a scope's issues: a whole copy already here (an issue page read it)
 * beats the list's partial one of the same version. `fresh`: the first answer of a (re)load, after which
 * only whole copies of what was there stay (issues read one by one that the load does not cover).
 */
function mergeTasks(key: string, tasks: any[], fresh: boolean) {
  const d = pd(key);
  const keep = fresh ? [...d.issues].filter(([, i]) => !isPartial(i)) : [...d.issues];
  return new Map([...keep, ...tasks.map((t): [string, Issue] => { const had = d.issues.get(t.id); return [t.id, had && !isPartial(had) && had.versionId === t.meta?.versionId ? had : taskToIssue(t)]; })]);
}

const inflight = new Map<string, Promise<void>>();
/**
 * Load a scope's issues and sprints. The FIRST_LOADED most recently changed open issues come first (the
 * view shows them), then, when there are more, the OPEN_LOADED most recently changed; the DONE_LOADED most
 * recently changed done ones load alongside.
 */
export function loadScope(sc: Scope, force = false): Promise<void> {
  const key = scopeKey(sc);
  if (!force && (pd(key).loaded || inflight.has(key))) return inflight.get(key) ?? Promise.resolve();
  const filter = [sc.tracker && `tracker=Basic/${sc.tracker}`, sc.space && `space=Group/${sc.space}`].filter(Boolean).join("&");
  const open = (n: number, total: boolean) => `Task?${filter}&status:not=completed,cancelled&_sort=-_lastUpdated&_count=${n}${total ? "&_total=accurate" : ""}&_elements=${LIST_ELEMENTS}`;
  const sprintSpaces = sprintSpacesOf(sc);
  const p = (async () => {
    setPD(key, { error: undefined });
    const done = fhir("GET", `Task?${filter}&status=completed,cancelled&_sort=-_lastUpdated&_count=${DONE_LOADED}&_elements=${LIST_ELEMENTS}`);
    const [first, sprints] = await Promise.all([fhir("GET", open(FIRST_LOADED, true)), sprintSpaces.length ? searchAll(sprintsQuery(sprintSpaces)) : Promise.resolve([])]);
    const firstTasks = (first.entry || []).map((e: any) => e.resource);
    const total: number = first.total ?? firstTasks.length;
    setPD(key, {
      issues: mergeTasks(key, firstTasks, true), sprints: sprints.map(basicToSprint).sort(sprintOrder), sprintSpaces,
      loaded: true, complete: total <= FIRST_LOADED, since: maxUpdated(firstTasks, pd(key).since), openTotal: total,
    });
    const doneIn = done.then((b) => {
      const tasks = (b.entry || []).map((e: any) => e.resource);
      setPD(key, { issues: mergeTasks(key, tasks, false), since: maxUpdated(tasks, pd(key).since), doneMore: Boolean(b.link?.some((l: any) => l.relation === "next")) });
    });
    if (total > FIRST_LOADED) {
      const rest = ((await fhir("GET", open(OPEN_LOADED, false))).entry || []).map((e: any) => e.resource);
      setPD(key, { issues: mergeTasks(key, rest, false), since: maxUpdated(rest, pd(key).since), complete: true });
    }
    await doneIn;
  })().catch((e) => setPD(key, { error: e.message })).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
/** A space's own scope (every tracker it holds issues of), by space key. */
export function loadSpace(spaceKey: string, force = false): Promise<void> {
  const space = spaceByKey(spaceKey);
  return space ? loadScope({ space: space.id }, force) : Promise.resolve();
}
const sprintsQuery = (groupIds: string[]) => `Basic?code=${encodeURIComponent(CS_KIND + "|sprint")}&subject=${groupIds.map((g) => `Group/${g}`).join(",")}&_count=200`;
const sprintOrder = (a: Sprint, b: Sprint) => {
  const o = { closed: 0, active: 1, future: 2 };
  return o[a.state] - o[b.state] || (a.start ?? "9").localeCompare(b.start ?? "9") || a.name.localeCompare(b.name, undefined, { numeric: true });
};

/**
 * Pull what others changed since our last look (live board), for one scope. Type-level
 * `Task/_history?_since=` returns new versions and deletions alike (a DELETE leaves a version with no
 * resource); sprints are few, so they are simply re-read.
 */
export async function pollScope(sc: Scope) {
  const key = scopeKey(sc);
  const d = pd(key);
  if (!d.loaded || !d.since || !state.live) return;
  const [entries, sprintRes] = await Promise.all([historySince(d.since), d.sprintSpaces.length ? searchAll(sprintsQuery(d.sprintSpaces), true) : Promise.resolve([])]);
  const issues = new Map(pd(key).issues);
  const seen = new Set<string>();
  const notes: string[] = [];
  const live: any[] = [];
  for (const e of entries) { // newest first: the first entry per id is its current state
    const id = e.fullUrl?.match(/Task\/([^/]+)/)?.[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const prev = issues.get(id);
    if (e.request?.method === "DELETE") {
      if (prev) { issues.delete(id); notes.push(`${prev.key} was deleted`); }
      continue;
    }
    const t = e.resource;
    if (!t) continue;
    if (!inScope(sc, { tracker: taskTrackerId(t) ?? "", space: taskSpaceId(t) ?? "" })) {
      // Moved to another space: it leaves this view.
      if (prev) { issues.delete(t.id); notes.push(`${prev.key} moved to ${spaceById(taskSpaceId(t))?.name ?? "another space"}`); }
      continue;
    }
    live.push(t);
    if (prev && prev.versionId === t.meta?.versionId) continue;
    const next = taskToIssue(t);
    issues.set(id, next);
    // Your own edits need no toast, but your agent's do.
    if (next.modifiedBy !== state.me || viaOf(t)) notes.push(describeChange(prev, next));
  }
  const sprints = sprintRes.map(basicToSprint).sort(sprintOrder);
  const sprintNote = sprintChange(pd(key).sprints, sprints);
  setPD(key, { issues, since: maxUpdated(live, d.since), ...(sprintNote !== null ? { sprints } : {}) });
  if (sprintNote) notes.push(sprintNote);
  if (notes.length) toast(notes.length > 3 ? `${notes.length} changes: ${notes.slice(0, 2).join("; ")}; …` : notes.join("; "), "info");
}

async function historySince(since: string) {
  const out: any[] = [];
  let b = await fhir("GET", `Task/_history?_since=${encodeURIComponent(since)}&_count=200`, undefined, {}, true);
  for (;;) {
    out.push(...(b.entry || []));
    const next = b.link?.find((l: any) => l.relation === "next")?.url;
    if (!next) return out;
    b = await fhir("GET", next.replace(/^.*?\/fhir\/?/, ""), undefined, {}, true);
  }
}

/** "lloydbot moved SIA-12 to In Review", for the live-update toast. */
function describeChange(prev: Issue | undefined, next: Issue) {
  const via = viaOf(next.raw);
  const who = (next.modifiedBy ? state.users.get(next.modifiedBy)?.name ?? "Someone" : "Someone") + (via ? ` via agent (${via.label})` : "");
  if (!prev) return `${who} created ${next.key}`;
  if (prev.status !== next.status || prev.resolution !== next.resolution) return `${who} moved ${next.key} to ${statusLabel(trackerById(next.tracker), next)}`;
  if (prev.assignee !== next.assignee) return `${who} assigned ${next.key} to ${next.assignee ? state.users.get(next.assignee)?.name ?? next.assignee : "nobody"}`;
  return `${who} updated ${next.key}`;
}

/** null when nothing changed; "" when something changed that needs no toast. */
function sprintChange(before: Sprint[], after: Sprint[]): string | null {
  const sig = (xs: Sprint[]) => xs.map((s) => `${s.id}@${s.versionId}`).join(",");
  if (sig(before) === sig(after)) return null;
  for (const s of after) {
    const old = before.find((x) => x.id === s.id);
    if (!old) return `Sprint “${s.name}” was created`;
    if (old.state !== s.state) return `Sprint “${s.name}” ${s.state === "active" ? "was started" : s.state === "closed" ? "was completed" : "was reopened"}`;
  }
  return "";
}

// ---------- issues ----------
export function findIssueByKey(issueKey: string): Issue | undefined {
  for (const d of Object.values(state.data)) for (const i of d.issues.values()) if (i.key === issueKey) return i;
}
export function findIssueById(id: string | undefined): Issue | undefined {
  if (id) for (const d of Object.values(state.data)) { const i = d.issues.get(id); if (i) return i; }
}

/**
 * Issues referenced in Markdown (FHIR-123 in a ported page) that no loaded space holds: fetched by key in
 * batches, for the reference chips (summary, status). null = no such issue.
 */
const refIssues = new Map<string, Issue | null>();
let refTick = 0;
export const useRefTick = () => useStore(() => refTick);
export const refIssue = (key: string) => findIssueByKey(key) ?? refIssues.get(key);
const refPending = new Set<string>();
export async function fetchRefIssues(keys: string[]) {
  const want = [...new Set(keys)].filter((k) => !findIssueByKey(k) && !refIssues.has(k) && !refPending.has(k));
  if (!want.length) return;
  want.forEach((k) => refPending.add(k));
  try {
    for (let i = 0; i < want.length; i += 100) {
      const chunk = want.slice(i, i + 100);
      const ts = await searchAll(`Task?identifier=${chunk.map((k) => encodeURIComponent(`${SYS_ISSUE_KEY}|${k}`)).join(",")}&_count=100&_elements=identifier,description,status,statusReason,businessStatus,extension`, true);
      const got = new Map(ts.map(taskToIssue).map((x) => [x.key, x]));
      for (const k of chunk) refIssues.set(k, got.get(k) ?? null);
    }
  } finally {
    want.forEach((k) => refPending.delete(k));
    refTick++;
    set({});
  }
}

export async function fetchIssueByKey(issueKey: string): Promise<Issue | undefined> {
  const [t] = await searchAll(`Task?identifier=${encodeURIComponent(SYS_ISSUE_KEY + "|" + issueKey)}`);
  if (!t) return;
  const i = taskToIssue(t);
  putLocal(i);
  return i;
}

/** An issue as saved: into every loaded scope it is in (always its space's own), out of every other. */
function putLocal(i: Issue) {
  const own = spaceScope(i.space);
  set((s) => {
    const data = { ...s.data };
    if (!data[own]) data[own] = pd(own);
    for (const [key, d] of Object.entries(data)) {
      const fits = key === own || (d.loaded && inScope(scopeOf(key), i));
      if (!fits && !d.issues.has(i.id)) continue;
      const issues = new Map(d.issues);
      if (fits) issues.set(i.id, i); else issues.delete(i.id);
      data[key] = { ...d, issues, since: fits && d.since && i.raw?.meta?.lastUpdated > d.since ? i.raw.meta.lastUpdated : d.since };
    }
    return { data };
  });
}
/** An issue gone: out of every scope. */
function dropLocal(id: string) {
  set((s) => ({ data: Object.fromEntries(Object.entries(s.data).map(([k, d]) => { if (!d.issues.has(id)) return [k, d]; const issues = new Map(d.issues); issues.delete(id); return [k, { ...d, issues }]; })) }));
}

/** PATCH a Task: a JSON Patch (array) or a FHIRPath Patch (Parameters). Resolves to the stored Task. */
const patchTask = (id: string, body: any) => fhir("PATCH", `Task/${id}`, body, Array.isArray(body) ? { "content-type": JSON_PATCH_TYPE } : {});

/**
 * Save an edit to an issue as field intents (src/issuePatch.ts): label and link changes as a
 * FHIRPath Patch (never conflicts), the other fields as a JSON Patch that tests each field as
 * the user saw it (`i`). If someone changed one of those fields since, nothing is overwritten:
 * the issue is refreshed and a toast says who changed what, offering "Apply mine anyway".
 * A 409 that was only about positions (another field moved an extension) re-reads and retries.
 */
export async function saveIssue(i: Issue, patch: Partial<Issue>, _opts: { silent?: boolean } = {}): Promise<Issue | undefined> {
  // State and resolution change only through a transition (askTransition); the proxy refuses them in a patch.
  if (("status" in patch && patch.status !== i.status) || ("resolution" in patch && patch.resolution !== i.resolution)) throw new Error("Status changes go through a transition");
  const now = new Date().toISOString();
  const tr = trackerOf(i);
  const next = applyEdit(i, patch, state.me, now, tr);
  const fields = changedFields(i, next);
  const sets = setChanges(i, next);
  if (!fields.length && !hasSetChanges(sets)) return i;
  putLocal(next); // optimistic
  try {
    let raw = i.raw;
    if (hasSetChanges(sets)) raw = await patchTask(i.id, fhirPathPatch([...setOps(sets, tr), ...touchOps(now)]));
    for (let tries = 0; fields.length; tries++) {
      // Did someone change a field this edit sets since the user looked? Then it's not ours to overwrite.
      const fresh = taskToIssue(raw);
      const lost = fields.filter((f) => seenValue(f, fresh) !== seenValue(f, i));
      if (lost.length) { conflict(i, fresh, lost, patch); return; }
      try {
        raw = await patchTask(i.id, fieldPatch(raw, applyEdit(fresh, patch, state.me, now, tr), fields, now, tr));
        break;
      } catch (e) {
        if (!(e instanceof FhirError) || e.status !== 409 || tries >= 3) throw e;
        raw = await fhir("GET", `Task/${i.id}`, undefined, { "cache-control": "no-cache" }, true);
      }
    }
    const out = taskToIssue(raw);
    putLocal(out);
    return out;
  } catch (e: any) {
    putLocal(i);
    toast(`Could not save ${i.key}: ${e.message}`, "error");
  }
}

/** "Lloyd changed Status to Done while you were editing; your change wasn't applied", with "Apply mine anyway". */
function conflict(seen: Issue, fresh: Issue, fields: IssueField[], patch: Partial<Issue>) {
  putLocal(fresh);
  const via = viaOf(fresh.raw);
  const who = (fresh.modifiedBy ? state.users.get(fresh.modifiedBy)?.name ?? fresh.modifiedBy : "Someone") + (via ? ` via agent (${via.label})` : "");
  const what = fields.map((f) => describeField(f, fresh)).join(" and ");
  toast(`${who} changed ${what} while you were editing; your change wasn't applied`, "error", { label: "Apply mine anyway", run: () => { saveIssue(fresh, patch); } });
}

function describeField(f: IssueField, i: Issue): string {
  const label = FIELD_LABEL[f];
  const to = (v: string | undefined) => `${label} to ${v ?? "None"}`;
  const issueKey = (id?: string) => (id ? findIssueById(id)?.key ?? id : undefined);
  const tr = trackerById(i.tracker);
  switch (f) {
    case "status": return to(statusLabel(tr, i));
    case "assignee": return to(i.assignee ? state.users.get(i.assignee)?.name ?? i.assignee : undefined);
    case "priority": return to(PRIORITIES.find((p) => p.id === i.priority)?.name);
    case "type": return to(typeName(tr, i.type));
    case "summary": return to(`“${i.summary.length > 60 ? i.summary.slice(0, 57) + "…" : i.summary}”`);
    case "sprint": return to(i.sprint ? state.sprintNames.find((s) => s.id === i.sprint)?.name ?? i.sprint : undefined);
    case "points": return to(i.points != null ? String(i.points) : undefined);
    case "parent": return to(issueKey(i.parent));
    case "due": return to(i.due?.slice(0, 10));
    case "description": return "the Description";
    case "rank": return "its position (Rank)";
    case "space": return to(spaceById(i.space)?.name);
  }
}

/**
 * Create an issue owned by a space (key) in a tracker (Basic id; default the space's first), through
 * the tracker's Create transition: its form is pre-filled by the server ($populate), the summary (and
 * type, priority, description when given) go into the form's items for them, and everything the form
 * does not cover (parent, sprint, assignee, labels, a form request's input) travels as the draft Task.
 * A Create form that needs more (the FHIR workflow's work group) refuses with its message: use the
 * full Create dialog then.
 */
export function createIssue(spaceKey: string, fields: Partial<Issue>, trackerId?: string): Promise<Issue | undefined> {
  return attempt("Could not create the issue", () => createIssueOrThrow(spaceKey, fields, trackerId));
}

async function createIssueOrThrow(spaceKey: string, fields: Partial<Issue>, trackerId?: string): Promise<Issue | undefined> {
  const space = spaceByKey(spaceKey);
  if (!space) throw new Error(`No space ${spaceKey}`);
  const tr = trackerById(trackerId ?? space.trackers[0]);
  if (!tr) throw new Error(`${space.name} uses no tracker; choose one`);
  const { questionnaire: q, response } = await populateCreate(tr, space);
  const qr = withAnswers(q, response, {
    "Task.description": fields.summary ? [{ valueString: fields.summary }] : undefined,
    "Task.note": fields.description ? [{ valueString: fields.description }] : undefined,
    "Task.code": fields.type && tr.types.find((t) => t.code === fields.type)?.pickable ? [{ valueCoding: { code: fields.type, display: typeName(tr, fields.type) } }] : undefined,
    "Task.priority": fields.priority ? [{ valueCoding: { code: fields.priority, display: PRIORITIES.find((p) => p.id === fields.priority)?.name } }] : undefined,
  });
  const out = await createFromForm(tr, space, qr, draftTask(tr, space, fields));
  if ("errors" in out) throw new Error(out.errors.map((e) => e.message).join("; "));
  return out.issue;
}

// ---------- workflow transitions (docs/workflows.md) ----------
export interface TransitionAsk { issue: Issue; choices: Transition[]; /** Non-workflow fields to save after (a drop's rank, swimlane). */ then?: Partial<Issue> }
export type TransitionOutcome = { issue: Issue } | { status: number; errors: { linkId?: string; message: string }[] };
export interface Populated { questionnaire: Questionnaire; response: QuestionnaireResponse }

/** Open the transition dialog: one transition goes straight to its form, several offer a choice. */
export function askTransition(issue: Issue, choices: Transition[], then?: Partial<Issue>) {
  if (!choices.length) { toast(`No transition of ${trackerById(issue.tracker)?.workflowName ?? "its workflow"} goes there from ${statusLabel(trackerById(issue.tracker), issue)}`, "error"); return; }
  requireAccount().then((ok) => { if (ok) set({ transitionAsk: { issue, choices, then } }); });
}
/** A drop into a column (its states): the transitions from the issue's state into one of them. */
export function askTransitionTo(issue: Issue, states: string[], then?: Partial<Issue>) {
  const tr = trackerById(issue.tracker);
  askTransition(issue, tr ? transitionsFrom(tr, issue.status).filter((t) => states.includes(t.to)) : [], then);
}
export const closeTransition = () => set({ transitionAsk: undefined });

const populated = (p: any): Populated => ({
  questionnaire: p.parameter?.find((x: any) => x.name === "questionnaire")?.resource,
  response: p.parameter?.find((x: any) => x.name === "response")?.resource,
});
/** The transition's form and its pre-filled response (the server's $populate). */
export const populateTransition = async (i: Issue, code: string) => populated(await fhir("GET", `Task/${i.id}/$populate?transition=${encodeURIComponent(code)}`));
export const populateCreate = async (tr: Tracker, space: Space, code?: string) =>
  populated(await fhir("GET", `Task/$populate?tracker=${encodeURIComponent(tr.key)}&space=${encodeURIComponent(space.key)}${code ? `&transition=${encodeURIComponent(code)}` : ""}`));

/** A response with these targets' answers replaced (by the items whose definition fills them). */
export function withAnswers(q: Questionnaire, qr: QuestionnaireResponse, byTarget: Record<string, any[] | undefined>): QuestionnaireResponse {
  const items = [...(qr.item || [])];
  for (const { item, target } of definitionItems(q)) {
    const want = target.kind === "core" ? byTarget[target.path] : undefined;
    if (!want) continue;
    const at = items.findIndex((x) => x.linkId === item.linkId);
    const next = { linkId: item.linkId, ...(item.text ? { text: item.text } : {}), answer: want };
    if (at >= 0) items[at] = next; else items.push(next);
  }
  return { ...qr, item: items };
}

/** The parts of a new issue its Create form does not fill, as the draft Task $create takes. */
export function draftTask(tr: Tracker, space: Space, fields: Partial<Issue>): any {
  const t = issueToTask({
    id: "", key: "", tracker: tr.id, space: space.id, summary: fields.summary ?? "", description: "", type: fields.type ?? tr.types.find((x) => x.pickable)?.code ?? "",
    status: tr.states[0]?.code ?? "", done: false, priority: fields.priority ?? "urgent", labels: fields.labels ?? [], fields: {}, links: fields.links ?? [], rank: fields.rank ?? 0,
    created: "", updated: "", parent: fields.parent, sprint: fields.sprint, points: fields.points, assignee: fields.assignee, due: fields.due, raw: fields.raw,
  }, tr);
  delete t.id;
  // Only the type of an issue no form offers (a form request) comes from the draft; the rest is the form's.
  if (!fields.type || tr.types.find((x) => x.code === fields.type)?.pickable) delete t.code;
  if (!fields.priority) delete t.priority;
  return t;
}

const outcomeErrors = (json: any) => (json?.issue || []).map((x: any) => ({ linkId: /linkId = '([^']+)'/.exec(x.expression?.[0] ?? "")?.[1], message: x.diagnostics ?? "Refused" }));
const params = (parts: any[]) => ({ resourceType: "Parameters", parameter: parts });

/** POST Task/<id>/$transition, If-Match on the version the person saw. */
export async function makeTransition(i: Issue, code: string, qr: QuestionnaireResponse): Promise<TransitionOutcome> {
  const r = await fhirRequest("POST", `Task/${i.id}/$transition`, params([{ name: "transition", valueCode: code }, { name: "questionnaireResponse", resource: qr }]), i.versionId ? { "if-match": `W/"${i.versionId}"` } : {});
  if (!r.ok) return { status: r.status, errors: outcomeErrors(r.json) };
  const out = taskToIssue(r.json);
  putLocal(out);
  return { issue: out };
}
/** POST Task/$create: the Create transition's response and the draft for the rest. */
export async function createFromForm(tr: Tracker, space: Space, qr: QuestionnaireResponse, draft?: any, code?: string): Promise<TransitionOutcome> {
  const r = await fhirRequest("POST", "Task/$create", params([
    { name: "tracker", valueString: tr.key }, { name: "space", valueString: space.key }, ...(code ? [{ name: "transition", valueCode: code }] : []),
    { name: "questionnaireResponse", resource: qr }, ...(draft ? [{ name: "issue", resource: draft }] : []),
  ]));
  if (!r.ok) return { status: r.status, errors: outcomeErrors(r.json) };
  const out = taskToIssue(r.json);
  putLocal(out);
  return { issue: out };
}

/**
 * Delete the Task, its comments and the links other issues have to it, in one transaction
 * (HAPI blocks deleting a Task that is still referenced).
 */
export async function deleteIssue(i: Issue): Promise<boolean> {
  const [comms, linking] = await Promise.all([
    searchAll(`Communication?part-of=Task/${i.id}&_elements=id&_count=500`),
    searchAll(`Task?link-target=Task/${i.id}&_count=200`),
  ]);
  // Each unlink is a patch removing the links by value, so it can't clobber other edits to those issues.
  const unlink = linking.map(taskToIssue).map((src) => ({
    resource: unlinkPatch(src, i.id, new Date().toISOString()),
    request: { method: "PATCH", url: `Task/${src.id}` },
  }));
  try {
    await fhir("POST", "", {
      resourceType: "Bundle", type: "transaction",
      entry: [...unlink, ...comms.map((c) => ({ request: { method: "DELETE", url: `Communication/${c.id}` } })), { request: { method: "DELETE", url: `Task/${i.id}` } }],
    });
    for (const u of unlink) putLocal(taskToIssue(await fhir("GET", u.request.url, undefined, {}, true)));
  } catch (e: any) {
    toast(/reference/i.test(e.message) ? `${i.key} is still the parent of other issues; move them first` : `Could not delete ${i.key}: ${e.message}`, "error");
    return false;
  }
  dropLocal(i.id);
  return true;
}

/** Rank so that the issue lands between `before` and `after` (either may be missing). */
export function rankBetween(before?: Issue, after?: Issue) {
  if (before && after) return (before.rank + after.rank) / 2;
  if (before) return before.rank + 1;
  if (after) return after.rank - 1;
  return 0;
}

/**
 * Move between two issues, into one of `states` (a board column); `extra` carries other fields a drop
 * changes (a swimlane's assignee or epic). Leaving the issue's state is a transition: its form opens,
 * and the position is saved once it is made.
 */
export async function moveIssue(i: Issue, states: string[], before?: Issue, after?: Issue, extra: Partial<Issue> = {}) {
  const rank = rankBetween(before, after);
  if (!states.includes(i.status)) return askTransitionTo(i, states, { ...extra, rank });
  if (i.rank === rank && !Object.keys(extra).length) return;
  return saveIssue(i, { ...extra, rank });
}

/**
 * Apply `change` to many issues and save them as ONE FHIR transaction Bundle of PATCH entries
 * (FHIRPath Patch per issue: the chosen fields overwritten, labels added or removed by value).
 * A bulk edit sets the chosen values on every selected issue whatever they were, so the patches
 * carry no preconditions; the proxy re-reads and re-applies if someone saves at the same moment.
 * A transaction is all-or-nothing. Resolves to the saved issues, or undefined (the error is toasted).
 */
export async function bulkUpdate(issues: Issue[], change: (i: Issue) => Partial<Issue>): Promise<Issue[] | undefined> {
  const now = new Date().toISOString();
  const next = issues.map((i) => applyEdit(i, change(i), state.me, now, trackerOf(i)));
  next.forEach(putLocal); // optimistic
  try {
    const res = await fhir("POST", "", {
      resourceType: "Bundle", type: "transaction",
      entry: issues.map((i, k) => ({ resource: bulkPatch(i, next[k], changedFields(i, next[k]), now, trackerOf(i)), request: { method: "PATCH", url: `Task/${i.id}` } })),
    }, { prefer: "return=representation" });
    const out = (res.entry || []).map((e: any, ix: number) =>
      e.resource?.resourceType === "Task" ? taskToIssue(e.resource) : { ...next[ix], versionId: e.response?.location?.split("/_history/")[1] ?? next[ix].versionId });
    out.forEach(putLocal);
    return out;
  } catch (e: any) {
    issues.forEach(putLocal);
    toast(`Nothing was saved (the transaction is all-or-nothing): ${e.message}`, "error");
  }
}

// ---------- sprints ----------
export async function saveSprint(s: Sprint) {
  const res = s.id ? await update({ ...sprintToBasic(s), meta: { versionId: s.versionId } }) : await fhir("POST", "Basic", sprintToBasic(s));
  const out = basicToSprint(res);
  // Every loaded scope that shows the space's sprints.
  for (const [key, d] of Object.entries(state.data)) if (d.sprintSpaces.includes(out.space)) setPD(key, { sprints: d.sprints.filter((x) => x.id !== out.id).concat(out).sort(sprintOrder) });
  if (!state.sprintNames.some((x) => x.id === out.id && x.name === out.name)) set((st) => ({ sprintNames: [...st.sprintNames.filter((x) => x.id !== out.id), { id: out.id, name: out.name, space: out.space }] }));
  return out;
}

/** Close a sprint; its unfinished issues move to `moveTo`, or out of any sprint (their state stays: it changes only by a transition). */
export async function completeSprint(key: string, s: Sprint, moveTo: string | undefined) {
  // The sprint holds issues of every tracker the space uses: its own scope has them all.
  await loadSpace(key);
  const open = [...pd(spaceScope(spaceByKey(key)!.id)).issues.values()].filter((i) => i.sprint === s.id && !i.done);
  // One FHIR transaction moves every unfinished issue atomically.
  if (open.length) {
    const now = new Date().toISOString();
    const updated = open.map((i) => applyEdit(i, { sprint: moveTo }, state.me, now, trackerOf(i)));
    const res = await fhir("POST", "", {
      resourceType: "Bundle", type: "transaction",
      entry: updated.map((u, k) => ({ resource: bulkPatch(open[k], u, changedFields(open[k], u), now, trackerOf(u)), request: { method: "PATCH", url: `Task/${u.id}` } })),
    });
    for (const e of res.entry || []) {
      const loc = e.response?.location?.match(/Task\/([^/]+)/)?.[1];
      const u = updated.find((x) => x.id === loc);
      if (u) putLocal({ ...u, versionId: e.response.location.split("/_history/")[1] });
    }
  }
  await saveSprint({ ...s, state: "closed", end: localDay() });
}

// ---------- comments & history (any resource, addressed by reference: "Task/x") ----------
export async function loadComments(target: string, quiet = false): Promise<Comment[]> {
  const cs = await searchAll(`Communication?part-of=${target}&_sort=sent&_count=500`, quiet);
  return cs.map(commToComment);
}

/** @handles in a comment become Communication.recipient, so mentions are searchable (recipient=Practitioner/x). */
function mentioned(body: string) {
  const byHandle = new Map<string, string>();
  for (const u of state.users.values()) {
    byHandle.set(u.id.toLowerCase(), u.id);
    if (u.login) byHandle.set(u.login.toLowerCase(), u.id);
    if (!/\s/.test(u.name)) byHandle.set(u.name.toLowerCase(), u.id);
  }
  const ids = new Set<string>();
  const prose = body.replace(/```[\s\S]*?```|`[^`]*`/g, "");
  for (const m of prose.matchAll(/(?:^|[^\w`])@([A-Za-z0-9][\w-]{0,38})/g)) {
    const id = byHandle.get(m[1].toLowerCase());
    if (id) ids.add(id);
  }
  return [...ids].map((id) => ({ reference: `Practitioner/${id}` }));
}

export async function addComment(target: string, body: string): Promise<Comment> {
  const recipient = mentioned(body);
  const c = await fhir("POST", "Communication", {
    resourceType: "Communication", status: "completed",
    partOf: [{ reference: target }],
    ...(recipient.length ? { recipient } : {}),
    sender: { reference: `Practitioner/${state.me}` },
    sent: new Date().toISOString(),
    payload: [{ contentString: body }],
  });
  return commToComment(c);
}

export async function editComment(c: Comment, body: string): Promise<Comment> {
  const recipient = mentioned(body);
  const { recipient: _old, ...rest } = c.raw;
  const res = await update({ ...rest, ...(recipient.length ? { recipient } : {}), payload: [{ contentString: body }] });
  return commToComment(res);
}

export async function deleteComment(c: Comment) {
  await fhir("DELETE", `Communication/${c.id}`);
}

/** Every stored version of a resource, oldest first. */
export async function loadVersions(target: string): Promise<any[]> {
  // HAPI caches the version count of a plain instance `_history` for about a minute, so a
  // re-read right after an edit can come back short. With `_since` the count is not cached.
  const b = await fhir("GET", `${target}/_history?_since=1970-01-01T00:00:00Z&_count=200`);
  return (b.entry || []).filter((e: any) => e.resource).map((e: any) => e.resource).reverse();
}

/** What the Provenance of one version says: its id, the agent (Device) when a token made it, the version it restored. */
export interface ProvInfo {
  id: string; via?: { device: string; label: string }; restoredFrom?: string; patch?: string;
  /** A workflow transition: its name ("Resolve"), the summary ("Resolve by Lloyd: Persuasive"), its record (QuestionnaireResponse/<id>) and when it was made. */
  transition?: { code: string; name: string; summary?: string; record?: string; recorded?: string };
}
const CS_TRANSITION_SYS = "https://stoke.exe.xyz/fhir/CodeSystem/transition";
/** Version id -> the Provenance the proxy wrote for it (older versions have none). */
export async function loadProvenance(target: string): Promise<Map<string, ProvInfo>> {
  const ps = await searchAll(`Provenance?target=${target}&_count=500`, true);
  return new Map(ps.map((p) => [p.target?.[0]?.reference?.split("/_history/")[1], {
    id: p.id, via: provenanceAgent(p),
    restoredFrom: p.extension?.find((e: any) => e.url === EXT.restoredFrom)?.valueUri?.split("/_history/")[1],
    patch: p.extension?.find((e: any) => e.url === EXT.patch)?.extension?.find((x: any) => x.url === "format")?.valueCode,
    transition: transitionOf(p),
  }]));
}
function transitionOf(p: any): ProvInfo["transition"] {
  const c = p.activity?.coding?.find((x: any) => x.system === CS_TRANSITION_SYS);
  if (!c) return undefined;
  const record = [...(p.entity || []).map((e: any) => e.what?.reference), ...(p.target || []).map((t: any) => t.reference)].find((r: string) => r?.startsWith("QuestionnaireResponse/"))?.split("/_history/")[0];
  return { code: c.code, name: c.display ?? c.code, summary: p.reason?.[0]?.text ?? p.activity?.text, record, recorded: p.recorded };
}
/** The records of an issue's transitions (QuestionnaireResponses whose subject it is), by reference. */
export async function loadRecords(target: string): Promise<Map<string, any>> {
  const qs = await searchAll(`QuestionnaireResponse?subject=${target}&_count=500`, true);
  return new Map(qs.map((q) => [`QuestionnaireResponse/${q.id}`, q]));
}

/**
 * Write an earlier version again as a new version (PUT with X-Stoke-Restore-From; the proxy
 * reads that version, runs the usual rules and records the restore in Provenance).
 */
export async function restoreVersion(target: string, versionId: string, current?: string): Promise<any> {
  const r = await fhir("PUT", target, undefined, { "x-stoke-restore-from": versionId, ...(current ? { "if-match": `W/"${current}"` } : {}) });
  if (r?.resourceType === "Task") putLocal(taskToIssue(r));
  return r;
}

export const setLive = (live: boolean) => set({ live });
export const setPageSpace = (pageSpace: string | undefined) => { if (state.pageSpace !== pageSpace) set({ pageSpace }); };
export const setPageTracker = (pageTracker: string | undefined) => { if (state.pageTracker !== pageTracker) set({ pageTracker }); };

/** Today's calendar date in the browser's time zone, as YYYY-MM-DD. */
export function localDay(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
