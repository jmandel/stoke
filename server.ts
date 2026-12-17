import {dataOn} from "./src/wiki/structured";
import { autoVersion as AUTO_VERSION, operationCoding, type Operation } from "./src/provenance";
import { unitHomePath } from "./src/community/unitHome";
import { membershipPath } from "./src/community/membership";
import { contactPath, reviewPath } from "./src/community/account";
import { communityReader } from "./src/engine/service/directory";
import { describeStoke, stokeOperation } from "./src/conformance/operations";
import { reference } from "./src/conformance/reference";
import {browserEngine} from "./src/analytics/browser";
import { requestDrain, onTermination, restarting } from "./src/serverDrain";
import { viewEndpoint } from "./src/analytics/counts";
import {analytics,analyticsRoot,describeAnalytics,publication} from "./src/analytics/server";
import { rosterId,rosterSpace,rosterFor,termsOf } from "./src/wiki/membership";
import { AsyncLocalStorage } from "node:async_hooks";
import { submittedPage, submissionError } from "./src/wiki/submission";
// Stoke server: serves the SPA, proxies /fhir to the FHIR server, and signs
// users in with GitHub. All application data lives in the FHIR server.
import { pinsOf, preferenceId, pinResource } from "./src/preferenceModel";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import index from "./index.html";
import {
  COMMUNITY, CS_ISSUE_TYPE, CS_KIND, CS_RESOLUTION, CS_STATE, EXT, NS, SYS_ISSUE_KEY, SYS_SPACE_KEY, SYS_TRACKER_KEY, TRACKERS_QUERY, basicToTracker, groupToSpace, issueToTask, joinTrackers, startState,
  addInvolved, commentPeople, preserveCommentCredit, involvedOf, workspaceAccounts, taskToIssue, taskSpaceId, taskStatusOf, taskTrackerId, type Issue,
} from "./src/model";
import { adminGroup, administrators, authorityFor, permitted } from "./src/workflow/access";
import { workflowServer } from "./src/workflow/server";
import {schedulePrefix, scheduleIdOf, sessionsOf, schedule, visitResponse, visitsOf} from "./src/wiki/quarters";
import { isArchivedForm } from "./src/forms/archive";
import { startEventPath } from "./src/engine/service/connectathon";
import { collectionOperation } from "./src/engine/service/collections";
import { isCollection,collectionReferenceUrl } from "./src/forms/collection";
import { isPageSubmission, EXT_FORM, canonicalOf, spaceOf, isPublic, ownerOf, versionNumber } from "./src/forms/model";
import { extractIssue, readMapping, typeFromAnswer, formIssueRoute, type IssueMapping } from "./src/forms/extract";
import { requestDate, requestInput, completeRequest, isFillForm, requestedForm } from "./src/forms/requests";
import { calendarService } from "./src/calendar/service";
import { agentAuth, type Agent } from "./src/agent/server";
import { VIA_TYPES, basicToToken, formatScope, isTokenBasic, setVia, tokenState } from "./src/agent/model";
import { DocError } from "./src/live/server/docs";
import { editDraft } from "./src/live/server/draftEdit";
import {verifyDocument} from "./src/wiki/structuredWrite";
import { liveEvents } from "./src/live/server";
import { llmsFull, llmsShort } from "./src/agent/llms";
import { formRoleOf, participationId, type FormRole } from "./src/connectathon/questionnaires";
import { coordination, designate } from "./src/ballot/authority";
import { cycleCommand, cycleList } from "./src/ballot/cycles-operation";
import { ballotCommand, BallotError, ballotAccess, serialize as ballotExclusive, type IO as BallotIO } from "./src/ballot/operation";
import { protectedBallot } from "./src/ballot/model";
import { trackCancelled } from "./src/connectathon/directory";
import { TRACK_EVENT, TRACK_LEAD, eventPageOf, CAT_EXT_GROUP, spaceKindOf } from "./src/connectathon/model";
import { participationFromPage, trackTemplateId } from "./src/connectathon/pages";
import { isAttendanceResponse, attendanceCanonical, responseFor, attendanceOf, rollEntry, pageRolls, replaceRoll } from "./src/wiki/attendance-fhir";
import { EXT_PAGE, compositionToPage, contentOf, draftComposition, draftIdOf, isDraft, isPageResource, pageTypeOf, publishedFrom, withNarrative } from "./src/wiki/model";
import { LINEAGE_RE } from "./src/live/doc";
import { JSON_PATCH_TYPE, PatchConflict, PatchError, applyPatch, type Patch } from "./src/patch";
import {scanAll} from "./src/scan";
import { queuedSearch, searchConcurrency } from "./src/searchConcurrency";
import { taskSearchWindow } from "./src/taskSearchWindow";
import { taskSearchWithTotal } from "./src/readCacheTotals";
import { cacheWrites, depsOf, hasContinuation, readCache, type CacheWrite } from "./src/readCache";
import { localPath } from "./src/localPath";
import { MAX_IMAGE_BODY } from "./src/binary/model";
import { type BodyLease, type UploadAdmission, binaryProxy, bodyBudget, readLimited, uploadLimits, uploadLimitsFromEnv } from "./src/binary/server";
import { startSweeper } from "./src/binary/sweep";
import { appBundle, accountResponses, pickEncoding } from "./src/appBundle";
import { stampNarrative } from "./src/narrative";
import { countingFetch, noteCache, opsMetrics, routeKey, serverTiming, track, type ReqClass } from "./src/opsMetrics";
import { accountHandles, pageStamper, compositionMarkdown } from "./src/blocks/stamp";
import { renderBlocks } from "./src/blocks/render";
import { archivedAs, archiveRoot } from "./src/wiki/archive";
import { validateThread } from "./src/wiki/threads";
import { descendants, transferSummary } from "./src/wiki/transfer";
import { branchIds, placements, placed, type Placement } from "./src/wiki/placement";
import { workflowCoordination } from "./src/workflow/coordination";
import { warmWorkspace } from "./src/warmWorkspace";
import { outlineService, outlineRow, type OutlineRow } from "./src/wiki/outlineServer";
import { PUBLIC_URL } from "./src/serverOrigin";
import { orSearch } from "./src/orSearch";
import { MAX_BRANCHES } from "./src/query";
import { spacesFromGroups, type IO } from "./src/blocks/resolve";
import { actionsOf, checklistItems, tickInMarkdown } from "./src/blocks/checklist";
import { PAGE_SIZE, renameRefs } from "./src/blocks/model";
import { propsOf, renamePropLabel } from "./src/blocks/properties";

const PORT = Number(process.env.PORT ?? 8000);
const UPSTREAM = process.env.FHIR_UPSTREAM ?? "http://localhost:8080/fhir";
const rehearsal = process.env.STOKE_ENGINE_REHEARSAL
  ? await import("./src/engine/proxy").then(({ rehearsalEngine }) =>
      rehearsalEngine(process.env.STOKE_ENGINE_REHEARSAL!, UPSTREAM))
  : undefined;
// One demo process owns all drafts and streams. Only serve links for configured origins.
const tailnet = process.env.STOKE_DEMO === "1" ? process.env.STOKE_TAILNET_URL : undefined;
const tailHost = tailnet && new URL(tailnet).host;
const requestBase = (req: Request) => tailnet && req.headers.get("host") === tailHost ? tailnet : PUBLIC_URL;
const origins = new AsyncLocalStorage<string>();
const publicBase = () => origins.getStore() ?? PUBLIC_URL;
// Every call to HAPI is counted and timed against the request that made it (src/opsMetrics.ts, /ops/stats).
globalThis.fetch = countingFetch(UPSTREAM, globalThis.fetch);
const GH_ID = process.env.GITHUB_CLIENT_ID;
const GH_SECRET = process.env.GITHUB_CLIENT_SECRET;
const SECRET = process.env.SESSION_SECRET ?? randomBytes(32).toString("hex");
const githubEnabled = Boolean(GH_ID && GH_SECRET);
/** GET /fhir answers, kept until a write could change them (src/readCache.ts). READ_CACHE_MB=0 turns it off. */
const cache = readCache({ maxBytes: Number(process.env.READ_CACHE_MB ?? 64) * 2 ** 20, warm: process.env.READ_CACHE_WARM !== "0" });
const runSearch = searchConcurrency();
const cacheOn = process.env.READ_CACHE_MB !== "0";


interface Session { githubId?: number; login: string; practitioner: string; name: string; avatar?: string }

const sign = (v: string) => createHmac("sha256", SECRET).update(v).digest("base64url");
function makeCookie(s: Session) {
  const v = Buffer.from(JSON.stringify({ ...s, exp: Date.now() + 30 * 864e5 })).toString("base64url");
  return `stoke_session=${v}.${sign(v)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`;
}
function readCookie(req: Request, name: string) {
  return req.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(name + "="))?.slice(name.length + 1);
}
function session(req: Request): Session | undefined {
  const raw = readCookie(req, "stoke_session");
  if (!raw) return;
  const [v, mac] = raw.split(".");
  const want = sign(v);
  if (!mac || Buffer.byteLength(mac) !== want.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return;
  const s = JSON.parse(Buffer.from(v, "base64url").toString());
  if (!Number.isFinite(s.exp) || s.exp <= Date.now()) return;
  return s;
}

/**
 * The identity layer (docs/security-model.md): the one place that decides who a request acts as.
 * Everything below it (write rules, token scope, stamping, Provenance) uses only the Principal.
 *  - token:  Authorization: Bearer jft_… (an agent token); acts as its owner, within its scope.
 *  - github: a GitHub sign-in session, when GitHub sign-in is configured.
 *  - picked: X-Stoke-Acting-As: <Practitioner id>, an unverified claim (anyone may act as
 *            any existing account; no passwords). Provenance records it as such.
 * No identity at all is `{}` (anonymous). A bad token, or an acting-as header naming no
 * account, is refused (401) rather than treated as anonymous; any other failure refuses too.
 */
type AuthMethod = "picked" | "github" | "token" | "import";
interface Principal { practitioner?: string; method?: AuthMethod; tokenId?: string; scope?: string; agent?: Agent; /** The importer's historical time (X-Stoke-Time). */ time?: string }
const knownPractitioners = new Set<string>();
/**
 * The import credential (docs/security-model.md "Importing history"): `Authorization: Bearer
 * stoke-import.<STOKE_IMPORT_SECRET>` with X-Stoke-Acting-As (the person who made the change, a
 * mirrored account included) and optionally X-Stoke-Time (when they made it). Only this principal may
 * write a past time, set a mirrored issue's key and id on $create, and write mirrored workflows, field
 * sets and trackers. Without STOKE_IMPORT_SECRET configured it does not exist.
 */
const IMPORT_SECRET = process.env.STOKE_IMPORT_SECRET;
const IMPORT_PREFIX = "Bearer stoke-import.";
async function principal(req: Request): Promise<Principal> {
  const actor = await principalClaim(req);
  if (actor.practitioner && (actor.method === "picked" || actor.method === "import"))
    await knownPractitioner(actor.practitioner, actor.method === "import");
  return actor;
}
// A picked or imported account is unverified until principal() or the
// native calendar reader checks it against the current public directory.
async function principalClaim(req: Request): Promise<Principal> {
  const auth = req.headers.get("authorization")?.trim() ?? "";
  const time = req.headers.get("x-stoke-time") ?? undefined;
  if (auth.startsWith(IMPORT_PREFIX)) {
    const got = Buffer.from(auth.slice(IMPORT_PREFIX.length)), want = Buffer.from(IMPORT_SECRET ?? "");
    if (!IMPORT_SECRET || got.length !== want.length || !timingSafeEqual(got, want)) throw new Denied(401, "Unknown import credential", "login");
    const id = req.headers.get("x-stoke-acting-as");
    if (!id) throw new Denied(401, "The importer names who made each change: X-Stoke-Acting-As: <Practitioner id>", "login");
    if (time && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(time)) throw new Denied(400, "X-Stoke-Time is an ISO date-time with a zone", "invalid");
    checkPractitionerId(id);
    return { practitioner: id, method: "import", time };
  }
  if (time) throw new Denied(403, "X-Stoke-Time (writing a past time) is only for the import credential");
  const agent = await agents.fromBearer(req);
  if (agent) return { practitioner: agent.owner, method: "token", tokenId: agent.token, scope: formatScope(agent.scope), agent };
  const claim = browserClaim(req);
  if (!claim) return {};
  return { practitioner: claim.id, method: claim.method };
}
// A picker claim is unverified. Resolve it through principal() or a
// transactional account check before using it for access decisions.
function browserClaim(req: Request) {
  const gh = githubEnabled ? session(req)?.practitioner : undefined;
  if (gh) return { id: gh, method: "github" as const };
  const id = req.headers.get("x-stoke-acting-as");
  if (!id) return;
  checkPractitionerId(id);
  return { id, method: "picked" as const };
}
// Stewardship in a signed deployment always requires the provider session.
// Only a simulation with GitHub disabled can use an explicit picker claim.
function stewardClaim(req: Request) {
  const signed = githubEnabled ? session(req) : undefined;
  const picked = !githubEnabled && process.env.STOKE_DEMO === "1" ? req.headers.get("x-stoke-acting-as") : null;
  const id = signed?.practitioner ?? (picked && /^[A-Za-z0-9.-]{1,64}$/.test(picked) ? picked : undefined);
  return { signed, actor: id && "Practitioner/" + id, method: signed ? "github" as const : "picked" as const };
}
function checkPractitionerId(id: string) {
  if (!/^[A-Za-z0-9.-]{1,64}$/.test(id)) throw new Denied(401, "X-Stoke-Acting-As must be a Practitioner id", "login");
}
async function knownPractitioner(id: string, historical = false) {
  if (rehearsal) {
    if (!await rehearsal.knownPractitioner(id, historical))
      throw new Denied(401, "Account unavailable", "login");
    return;
  }
  if (knownPractitioners.has(id)) return;
  const r = await fetch(`${UPSTREAM}/Practitioner/${id}?_elements=id`, { headers: { accept: "application/fhir+json" } });
  if (r.status === 404 || r.status === 410) throw new Denied(401, `X-Stoke-Acting-As: no account Practitioner/${id}`, "login");
  if (!r.ok) throw new Error(`could not look up Practitioner/${id}: ${r.status}`);
  knownPractitioners.add(id);
}

/** Request bodies larger than this are refused (413). */
const MAX_BODY = 2_000_000;

/** New accounts: keep only a display name and an optional GitHub login (for the avatar). */
function sanitizePractitioner(body: any) {
  const name = String(body?.name?.[0]?.text ?? "").trim().slice(0, 80);
  const login = String(body?.extension?.find((e: any) => e.url === EXT.githubLogin)?.valueString ?? "").trim().replace(/^@/, "");
  if (!name) return;
  const okLogin = /^[A-Za-z0-9-]{1,39}$/.test(login) ? login : "";
  return {
    resourceType: "Practitioner", active: true, name: [{ text: name }],
    ...(okLogin ? {
      extension: [{ url: EXT.githubLogin, valueString: okLogin }],
      identifier: [{ system: "https://github.com", value: okLogin }],
      photo: [{ contentType: "image/png", url: `https://avatars.githubusercontent.com/${okLogin}?s=96` }],
    } : {}),
  };
}

const practitionerId = (login: string) => "gh-" + login.toLowerCase().replace(/[^a-z0-9-]/g, "-");

/** A read from the FHIR server that skips HAPI's search cache (counts and lists must be current). */
async function read(path: string): Promise<any> {
  const r = await fetch(`${UPSTREAM}/${path}`, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
  return r.ok ? r.json() : undefined;
}

// ---------- writes ----------
// See docs/security-model.md for the rules shared with /llms-full.txt.
// RULES and operation handlers below enforce them.
interface Write {
  // Only for single Communication POSTs, before stamping sender, time or identifiers.
  commentReceipt?: { operation:string; digest:string };
  createOnly?: boolean;
  fromRoll?: string;
  /** Generated by the ballot operation after checking registration and period. */
  ballot?: true;
  method: "POST" | "PUT" | "DELETE"; type: string; id?: string; resource?: any; ifMatch?: string; ifNoneExist?: string; fullUrl?: string; current?: any;
  /** A PATCH: applied to `current` to make `resource` (the write is then a PUT of the result). */
  patch?: Patch;
  /** A restore: `resource` is this earlier version of the resource. */
  restoreFrom?: string;
  /** Set only by the proxy's $publish: this PUT writes a page from its draft (Practitioner ids of the draft's contributors). */
  publishing?: { contributors: string[]; draft: string };
  /** A PUT of a page's draft from a co-editing session (X-Stoke-Doc-Lineage): stamped on the draft. */
  lineage?: string;
  /** Set by the rules: others who wrote this version with the principal (co-editors), for the Provenance. */
  coauthors?: string[];
  /**
   * Set only by the proxy's page operations: this PUT of a published page (or its draft) changes
   * only the Markdown the operation names ($tick: one action item's box; $rename: a property label
   * or a renamed page's title in references). What it does, for the Provenance.
   */
  editing?: string;
  placing?: boolean;
  archiving?: boolean;
  transferring?: boolean;
  /**
   * Set only by the proxy's workflow operations (src/workflow/server.ts): this Task write is a
   * transition (its Provenance names it: activity coding and summary, the record as a second target,
   * the importer's time); `creating`: by a Create transition; `importKey`: the importer's own key.
   */
  transition?: { coding: any; text: string; also: string; recorded?: string };
  creating?: boolean;
  importKey?: string;
  /** Set only by $transition / $create: this QuestionnaireResponse is the transition's record (the Task's Provenance covers it). */
  recording?: boolean;
  /** Set only by $update-workflow: the workflow write that moves issues (mapping), and each issue moved (remap). */
  mapping?: boolean;
  remap?: { workflow: string; from: string; to: string };
  /** Set from the principal: the write is the importer's, at this time. */
  importer?: boolean;
  time?: string;
}
/** A write the proxy adds to the caller's transaction (closing a form request, creating an issue, a tracker's counter: `counter` = its id). */
interface Extra { resource?: any; request: { ifNoneMatch?: string; method: "POST" | "PUT" | "DELETE"; url: string; ifMatch?: string; ifNoneExist?: string }; fullUrl?: string; activity: "CREATE" | "UPDATE" | "DELETE"; counter?: string;
  /** Only the proxy's index stamps (issue-involved): no "via agent" mark changes, no new narrative. */
  indexOnly?: Write }
class Denied extends Error { constructor(public status: number, message: string, public code = "forbidden", public path?: string) { super(message); } }

const CS_WIKI_TYPE = `${NS}/CodeSystem/wiki`;
const kindOf = (b: any) => b?.code?.coding?.find((c: any) => c.system === CS_KIND)?.code as string | undefined;
const refId = (ref: string | undefined, type: string) => (ref?.startsWith(`${type}/`) ? ref.slice(type.length + 1).split("/")[0] : undefined);

/** "Task" or "Task/abc"; anything else (queries, operations, _history, absolute URLs) is refused. */
function parseUrl(method: string, url: string): Pick<Write, "type" | "id"> {
  const m = /^([A-Z][A-Za-z]+)(?:\/([A-Za-z0-9.-]{1,64}))?$/.exec(url);
  if (!m) throw new Denied(403, url.includes("?") ? `Conditional and bulk requests (${method} ${url}) are not allowed; address one resource by id` : `${method} ${url} is not allowed in Stoke`);
  if (method === "POST" ? m[2] : !m[2]) throw new Denied(403, method === "POST" ? `POST ${url} is not allowed; POST to ${m[1]} to create` : `${method} needs a resource id: ${m[1]}/<id>`);
  return { type: m[1], id: m[2] };
}

/**
 * A resource read for the proxy's own checks, through the read cache (src/readCache.ts): as current
 * as HAPI for everything written through the proxy (writes drop what they may change before they are
 * answered), and within the backstop's few seconds for writes made around it. The text is kept as
 * HAPI sent it and parsed on each use, so callers get their own copy. `fresh` goes to HAPI.
 */
async function readCached(path: string, fresh = false): Promise<any> {
  const deps = cacheOn && !fresh ? depsOf(path) : undefined;
  const load = async () => {
    const r = await fetch(`${UPSTREAM}/${path}`, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } });
    return { status: r.status, headers: [] as [string, string][], body: await r.text() };
  };
  const value = deps ? (await cache.get(`internal\n${path}`, deps, load)).value : await load();
  return value.status === 200 && value.body ? JSON.parse(value.body) : undefined;
}
/** The newest version of each resource the proxy has written (so a late answer can't put back an older one). */
const primed = new Map<string, number>();
/** After a write: what HAPI answered with is the current version, for the next write's checks (a co-edited draft saved every few seconds). */
function primeCurrent(resource: any) {
  if (!cacheOn || !resource?.resourceType || !resource.id) return;
  const ref = `${resource.resourceType}/${resource.id}`, v = Number(resource.meta?.versionId);
  if (!(v > (primed.get(ref) ?? 0))) return;
  primed.set(ref, v);
  if (primed.size > 20_000) primed.delete(primed.keys().next().value!);
  const deps = depsOf(ref);
  if (deps) cache.put(`internal\n${ref}`, deps, { status: 200, headers: [], body: JSON.stringify(resource) });
}

/** The version a PUT or DELETE replaces (`fresh`: from HAPI itself, after a conflict). */
async function current(w: Write, fresh = false) {
  if (w.method === "POST") return undefined;
  return readCached(`${w.type}/${w.id}`, fresh);
}

const sortKeys = (v: any): any => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
/** A space Group minus its members and trackers, with keys sorted, so two versions can be compared. */
function groupSettings(g: any): string {
  const { meta: _m, text: _t, id: _i, member: _mem, quantity: _q, ...rest } = g;
  rest.extension = (rest.extension || []).filter((e: any) => e.url !== EXT.spaceTracker);
  return JSON.stringify(sortKeys(rest));
}
const counterOf = (b: any) => b?.extension?.find((e: any) => e.url === EXT.trackerCounter)?.valueInteger ?? 0;
const withCounter = (b: any, n: number) => ({ ...b, extension: (b.extension || []).filter((e: any) => e.url !== EXT.trackerCounter).concat({ url: EXT.trackerCounter, valueInteger: n }) });
const isTracker = (b: any) => kindOf(b) === "tracker";
const keyOfTask = (t: any) => t?.identifier?.find((i: any) => i.system === SYS_ISSUE_KEY)?.value as string | undefined;

/**
 * The next key of a tracker, for a new issue in this transaction: its counter + 1, written back by a
 * PUT of the tracker under If-Match that the proxy adds (a second create in the same transaction takes
 * the number after). Read from HAPI itself, so a retry after a lost race sees the winner's number.
 */
async function mintKey(trackerId: string, extra: Extra[], importKey?: string): Promise<string> {
  const prev = extra.find((x) => x.counter === trackerId);
  const b = prev?.resource ?? await read(`Basic/${trackerId}`);
  if (!isTracker(b)) throw new Denied(422, `Basic/${trackerId} is not a tracker`, "invalid");
  const tr = basicToTracker(b);
  // The importer keeps a mirrored issue's own key (FHIR-123); the counter moves past it.
  const given = importKey ? new RegExp(`^${tr.key}-(\\d{1,9})$`).exec(importKey) : undefined;
  if (importKey && !given) throw new Denied(422, `${importKey} is not a key of tracker ${tr.key} (${tr.key}-<n>)`, "invalid");
  const n = given ? Math.max(counterOf(b), Number(given[1])) : counterOf(b) + 1;
  if (given && n === counterOf(b) && !prev) return importKey!;
  if (prev) prev.resource = withCounter(prev.resource, n);
  else extra.push({ resource: withCounter(b, n), request: { method: "PUT", url: `Basic/${trackerId}`, ifMatch: `W/"${b.meta.versionId}"` }, activity: "UPDATE", counter: trackerId });
  return given ? importKey! : `${tr.key}-${n}`;
}
/** The tracker an issue names, joined with its workflow and field set (through the read cache). */
const trackerFor = (t: any) => workflows.trackerOfTask(t);

type Rule = (w: Write, who: string | undefined, all: Write[], extra: Extra[]) => void | Promise<void>;

/** Scope the search to the named version when filling a form, even for long version histories. */
async function versionsOf(url: string, version?: string) {
  const escape = (s: string) => s.replace(/[\\,$|]/g, "\\$&");
  const params = new URLSearchParams({ url: escape(url), _count: "100" });
  if (version) params.set("version", escape(version));
  const forms = await scanAll("Questionnaire?" + params, read);
  return forms.filter(q => q.url === url && (!version || q.version === version));
}
/** The form a canonical names: url|version exactly, or the latest version of a plain url. */
async function resolveForm(canonical: string | undefined) {
  if (typeof canonical !== "string") return undefined;
  const [url, version, extra] = canonical.split("|");
  if (!url || version === "" || extra !== undefined) return undefined;
  const vs = await versionsOf(url, version);
  return vs.sort((a, b) => versionNumber(a) - versionNumber(b)).pop();
}
async function countResponses(canonical: string) {
  return (await read(`QuestionnaireResponse?questionnaire=${encodeURIComponent(canonical)}&_summary=count`))?.total ?? 0;
}
const STATUS_NEXT: Record<string, string[]> = { "in-progress": ["in-progress", "completed"], completed: ["amended"], amended: ["amended"] };

async function requestForm(body:any,p:Principal) {
  const who=p.practitioner;
  if(!who)throw new Denied(401,"Choose an account first","login");
  const {form,assignee,tracker="REQUEST"}=body??{};
  let due: string | undefined;
  try { due=requestDate(body?.due); } catch(e) { throw new Denied(422,(e as Error).message,"invalid"); }
  if(![form,assignee].every(x=>typeof x==="string" && /^[A-Za-z0-9.-]{1,64}$/.test(x) && !/^\.+$/.test(x)))throw new Denied(422,"Provide the form and assignee ids","invalid");
  const q=await read("Questionnaire/"+form);
  if(!q || q.status!=="active" || formRoleOf(q) || q.extension?.some((e:any)=>e.url===EXT_FORM.workflow))throw new Denied(422,"Choose an active standalone questionnaire","invalid");
  if(ownerOf(q)!==who)throw new Denied(403,"Only the form owner may request responses");
  const space=spaceOf(q);
  if(!space||!await read("Practitioner/"+assignee))throw new Denied(422,"Choose a space and participant","invalid");
  const found=await read("Basic?identifier="+encodeURIComponent(SYS_TRACKER_KEY+"|"+tracker));
  const id=found?.entry?.[0]?.resource?.id;
  if(!id)throw new Denied(422,"No request tracker","invalid");
  const tr=await workflows.loadTracker(id);
  if(!tr.types.some(t=>t.code==="fill-form"))throw new Denied(422,"Tracker does not accept form requests","invalid");
  const now=new Date().toISOString();
  const resource=issueToTask({id:"",key:"",tracker:id,space,summary:q.title||q.name||q.id,description:"Please complete the requested form.",type:"fill-form",status:startState(tr),done:false,priority:"routine",labels:[],fields:{},links:[],reporter:who,assignee,due,created:now,updated:now},tr);
  delete resource.id;
  resource.input=requestInput(canonicalOf(q));
  return send([{type:"Task",method:"POST",creating:true,resource}],p,true);
}

/**
 * A response to a form request (form-request extension -> a fill-form Task): the request must
 * ask for this form; once the response is submitted, the request moves to Done.
 */
async function closeRequests(qr: any, previous:any, qrRef: string, form: any, who: string | undefined, all: Write[], extra: Extra[]) {
  const reqs = (qr.extension || []).filter((e: any) => e.url === EXT_FORM.request);
  if (reqs.length > 1) throw new Denied(422, "A response answers at most one form request", "invalid");
  for (const e of reqs) {
    const id = refId(e.valueReference?.reference, "Task");
    const t = id ? await read(`Task/${id}`) : undefined;
    if (!id || !t || !isFillForm(t)) throw new Denied(422, `form-request must point at a form request (a fill-form Task); ${e.valueReference?.reference ?? "nothing"} is not one`, "invalid");
    if(t.owner?.reference!=="Practitioner/"+who)throw new Denied(403,"Only the recipient may answer this request");
    if(requestedForm(t)!==qr.questionnaire || canonicalOf(form)!==qr.questionnaire)throw new Denied(422,"Answer the exact questionnaire version requested","invalid");
    if(previous && previous.status!=="in-progress")continue;
    if(["completed","cancelled"].includes(t.status))throw new Denied(409,"This request is already closed","conflict");
    if(qr.status!=="completed")continue;
    if(all.some(w=>w.type==="Task"&&w.id===id)||extra.some(x=>x.request.url==="Task/"+id))throw new Denied(409,"One completion per form request","conflict");
    extra.push({ resource: completeRequest(t, await trackerFor(t), qrRef, who), request: { method: "PUT", url: `Task/${id}`, ifMatch: `W/"${t.meta.versionId}"` }, activity: "UPDATE" });
  }
}

// Validate both when publishing and when completing a response. The space's
// tracker list can change between those operations.
async function mappedIssueTarget(form: any, mapping: IssueMapping) {
  const scoped = !!rehearsal?.service;
  const groups = [];
  if (!scoped) {
    const groupId = spaceOf(form);
    if (mapping.space) {
      const result = await read("Group?identifier=" + encodeURIComponent(SYS_SPACE_KEY + "|" + mapping.space) + "&_count=2");
      for (const entry of result?.entry ?? []) groups.push(entry.resource);
    } else if (groupId) {
      const group = await read("Group/" + groupId);
      if (group) groups.push(group);
    }
  }
  const route = formIssueRoute(scoped, groups.filter(g => g?.identifier?.some((i:any) =>
    i.system === SYS_SPACE_KEY && i.value && (!mapping.space || i.value === mapping.space))).map(groupToSpace));
  if (!route.trackerId || !route.spaceId) throw new Denied(422, route.error || "Invalid form destination", "invalid");
  const tracker = await workflows.loadTracker(route.trackerId);
  if (tracker.requiresPage) throw new Denied(422, "This tracker requires a page. File issues from the page instead.", "invalid");
  return { tracker, space: route.spaceId };
}

/** A submitted response to a form with the form-creates-issue mapping: create the issue and link both ways. */
async function createIssueFrom(qr: any, qrRef: string, form: any, who: string | undefined, extra: Extra[]) {
  const m = readMapping(form);
  if (!m) return;
  const {tracker: tr, space} = await mappedIssueTarget(form, m);
  const x = extractIssue(form, qr, m)!;
  const issueKey = await mintKey(tr.id, extra);
  const now = new Date().toISOString();
  const type = typeFromAnswer(x.type, tr.types) ?? tr.types.find((t) => t.pickable)?.code ?? tr.types[0].code;
  const issue: Issue = {
    id: "", key: issueKey, tracker: tr.id, space, summary: x.summary, description: x.description, type, status: startState(tr),
    done: false, priority: x.priority ?? "urgent", labels: x.labels, fields: {}, links: [], created: now, updated: now, reporter: who, modifiedBy: who,
  };
  const task = issueToTask(issue, tr);
  delete task.id;
  // The link's target is the response; for a new response that is its urn:uuid in this transaction.
  task.extension.push({ url: EXT.link, extension: [{ url: "type", valueCode: "relates to" }, { url: "target", valueReference: { reference: qrRef } }] });
  const taskUrl = `urn:uuid:${crypto.randomUUID()}`;
  extra.push({ resource: task, fullUrl: taskUrl, request: { method: "POST", url: "Task", ifNoneExist: `identifier=${encodeURIComponent(`${SYS_ISSUE_KEY}|${issue.key}`)}` }, activity: "CREATE" });
  qr.extension = [...(qr.extension || []).filter((e: any) => e.url !== EXT_FORM.responseIssue), { url: EXT_FORM.responseIssue, valueReference: { reference: taskUrl } }];
}

async function practitionerName(id: string) {
  const p = await read(`Practitioner/${id}?_elements=name`);
  return p?.name?.[0]?.text ?? id;
}
const MEMBER_ROLES = ["lead"];
/** The write rule for each writable resource type (see the list above). */
// Keep the shared text projection and the independently addressable roll in
// one HAPI transaction. A publication gets a distinct immutable snapshot.
async function stampRolls(w:Write,who:string,extra:Extra[]){
  const c=w.resource, draft=isDraft(c);
  const before=pageRolls(w.current,EXT_PAGE.markdown);
  const after=pageRolls(c,EXT_PAGE.markdown);
  const clean=(xs:any[])=>xs.forEach(s=>{
    if(s.entry){s.entry=s.entry.filter((e:any)=>!rollEntry(e));if(!s.entry.length)delete s.entry}
    if(s.section)clean(s.section);
  });
  clean(c.section??[]);
  const remaining=new Set(before.filter(b=>b.ref));
  if(draft&&before.length&&!w.ifMatch&&before.map(b=>b.text).join("\n")!==after.map(a=>a.text).join("\n"))
    throw new Denied(428,"Use If-Match when changing attendance.","required");
  for(const a of after){
    const same=[...remaining].find(b=>b.text===a.text);
    // Direct edits preserve the identity of every block, including identical rolls.
    const prev=w.fromRoll ? before[after.indexOf(a)] :
      same??(draft&&before.length===1&&after.length===1?[...remaining][0]:undefined);
    remaining.delete(prev);
    const id=prev?prev.ref.split("/")[1]:"roll-"+crypto.randomUUID();
    const url="QuestionnaireResponse/"+id;
    (a.section.entry??=[]).push({reference:url});
    if(w.fromRoll||same)continue;
    const prior=prev&&await read(url);
    const subject=w.method==="POST"?w.fullUrl:"Composition/"+w.id;
    if(prev&&(!isAttendanceResponse(prior)||prior.subject?.reference!==subject||prior.status!=="in-progress"))
      throw new Denied(409,"Reload the draft to review attendance.","conflict");
    const resource={...responseFor(a.block.attendance,id,draft),subject:{reference:subject},
      author:{reference:"Practitioner/"+who},authored:c.date};
    extra.push({resource,request:{method:"PUT",url,...(prior?{ifMatch:'W/"'+prior.meta.versionId+'"'}:{ifNoneMatch:"*"})},activity:prior?"UPDATE":"CREATE"});
  }
}

const RULES: Record<string, Rule> = {
  async Library(w) {
    if(w.method!=="POST"||w.ifNoneExist)throw new Denied(403,"Save a new report to keep existing shared links stable.");
    try{w.resource=await publication(w.resource)}
    catch(e){throw new Denied(422,(e as Error).message,"invalid")}
  },
  async Task(w, who, all, extra) {
    const r = w.resource, cur = w.current;
    if (w.method === "DELETE" && !cur) return; // nothing there: HAPI answers as for any delete
    // The tracker (with its workflow and field set); the tracker and the key never change.
    const tr = await trackerFor(cur ?? r);
    // Authorize against the stored issue, never a proposed owner or destination.
    if (cur && (tr.key === "FHIR" || tr.key === "CDA") && !w.importer) {
      const before=taskToIssue(cur), after=r && taskToIssue(r);
      if (after && before.reporter!==after.reporter) throw new Denied(403,"The original submitter cannot change.");
      const text=!after || before.summary!==after.summary || before.description!==after.description;
      const assignment=after && (before.space!==after.space || before.assignee!==after.assignee ||
        JSON.stringify(before.fields.workgroup)!==JSON.stringify(after.fields.workgroup));
      if(text || assignment || w.remap){
        const access=await authorityFor(before.space, read);
        if((text&&!permitted(access,who,after?"edit-text":"delete")) || (assignment&&!permitted(access,who,"assign-group")) ||
          (w.remap&&!permitted(access,who,"transition")))
          throw new Denied(403,"Only a co-chair of the responsible group or an issue administrator can change the submitted text, assignment or responsible group, move its status or delete this issue.");
      }
    }
    // State, resolution and the workflow's locked fields change only through a transition.
    if (r && cur && !w.transition && !w.remap) workflows.checkDirectEdit(cur, r, tr, Boolean(w.importer));
    if (r && !cur && !w.creating) throw new Denied(403, `Issues are created by their workflow's Create transition: POST Task/$create {tracker, space, questionnaireResponse} (the form is the transition's; GET Task/$populate?tracker=${tr.key}&space=<key> pre-fills it)`);
    if (r) {
      if (!cur && tr.requiresPage && !submittedPage(r)) throw new Denied(422, "Choose the published page revision to submit with this issue.", "required");
      const submissionProblem = await submissionError(r, cur, read);
      if (submissionProblem) throw new Denied(422, submissionProblem, "invalid");
      if (cur && taskTrackerId(r) !== tr.id) throw new Denied(403, `An issue's tracker never changes (${keyOfTask(cur)} is in ${tr.key})`);
      if (cur && keyOfTask(r) !== keyOfTask(cur)) throw new Denied(403, `An issue's key never changes (${keyOfTask(cur)})`);
      if (!cur) {
        if (keyOfTask(r) && !w.importKey) throw new Denied(422, `Leave the issue key out of a new issue: the proxy assigns ${tr.key}-<n> from the tracker's counter`, "invalid");
        if (w.importKey && !w.importer) throw new Denied(403, "Only the importer gives a new issue its key");
        r.identifier = [{ system: SYS_ISSUE_KEY, value: await mintKey(tr.id, extra, w.importKey) }, ...(r.identifier || []).filter((i: any) => i.system !== SYS_ISSUE_KEY)];
      }
      // The space that owns it: an existing space (it may change: the issue moves).
      const sid = taskSpaceId(r);
      const g = sid ? await readCached(`Group/${sid}`) : undefined;
      if (!g?.identifier?.some((i: any) => i.system === SYS_SPACE_KEY)) throw new Denied(422, `An issue names the space that owns it: extension issue-space -> an existing space Group (got ${sid ? `Group/${sid}` : "none"})`, "invalid");
      // Workflow, resolution and type are the workflow's, fields the field set's.
      const code = (cc: any, sys: string) => cc?.coding?.find((c: any) => c.system === sys)?.code as string | undefined;
      const state = code(r.businessStatus, CS_STATE);
      if (!state || !tr.states.some((s) => s.code === state)) throw new Denied(422, `Status ${state ?? "(none)"} is not a state of ${tr.key}'s workflow ${tr.workflowName} (${tr.states.map((s) => s.code).join(", ")}); businessStatus is a ${CS_STATE} code`, "invalid");
      const resolution = code(r.statusReason, CS_RESOLUTION);
      if (resolution && !tr.resolutions.some((x) => x.code === resolution)) throw new Denied(422, `Resolution ${resolution} is not one of workflow ${tr.workflowName}'s (${tr.resolutions.map((x) => x.code).join(", ")})`, "invalid");
      const type = code(r.code, CS_ISSUE_TYPE);
      if (!type || !tr.types.some((x) => x.code === type)) throw new Denied(422, `Type ${type ?? "(none)"} is not one of workflow ${tr.workflowName}'s (${tr.types.map((x) => x.code).join(", ")})`, "invalid");
      const want = taskStatusOf({ status: state, resolution }, tr);
      if (r.status !== want) throw new Denied(422, `Task.status must be ${want} for ${tr.key} state ${state}${resolution ? ` resolved ${resolution}` : ""} (got ${r.status})`, "invalid");
      for (const e of (r.extension || []).filter((e: any) => e.url === EXT.issueField)) {
        const k = e.extension?.find((x: any) => x.url === "key")?.valueCode;
        if (!tr.fields.some((f) => f.key === k)) throw new Denied(422, `${tr.key} has no field ${k ?? "(no key)"} (field set ${tr.fieldSetName}${tr.fields.length ? `: ${tr.fields.map((f) => f.key).join(", ")}` : ""})`, "invalid");
      }
    }
    // Deleting an issue takes its transition records with it (their Provenance goes with the Task's).
    if (w.method === "DELETE") {
      const recs = ((await read(`QuestionnaireResponse?subject=Task/${w.id}&_elements=id,extension&_count=1000`))?.entry || []).map((e: any) => e.resource).filter((q: any) => q.extension?.some((e: any) => e.url === EXT.transitionRecord));
      for (const q of recs) extra.push({ request: { method: "DELETE", url: `QuestionnaireResponse/${q.id}` }, activity: "DELETE" });
    }
    // Deleting an issue that a form response created: drop the response's response-issue
    // reference in the same transaction, or HAPI would refuse the delete.
    if (w.method === "DELETE") {
      for (const l of (w.current?.extension || []).filter((e: any) => e.url === EXT.link)) {
        const qrId = refId(l.extension?.find((x: any) => x.url === "target")?.valueReference?.reference, "QuestionnaireResponse");
        const qr = qrId && !all.some((x) => x.type === "QuestionnaireResponse" && x.id === qrId) ? await read(`QuestionnaireResponse/${qrId}`) : undefined;
        if (!qr?.extension?.some((e: any) => e.url === EXT_FORM.responseIssue && e.valueReference?.reference === `Task/${w.id}`)) continue;
        const extension = qr.extension.filter((e: any) => e.url !== EXT_FORM.responseIssue);
        const { extension: _e, ...rest } = qr;
        extra.push({ resource: extension.length ? { ...rest, extension } : rest, request: { method: "PUT", url: `QuestionnaireResponse/${qrId}`, ifMatch: `W/"${qr.meta.versionId}"` }, activity: "UPDATE" });
      }
    }
    if (r) {
      // Labels and links are sets: two people adding the same one at once (each a patch) keep one copy.
      const seen = new Set<string>();
      const keyOf = (e: any) => e.url === EXT.label ? `l|${e.valueCoding?.code}`
        : e.url === EXT.link ? `k|${e.extension?.find((x: any) => x.url === "type")?.valueCode}|${e.extension?.find((x: any) => x.url === "target")?.valueReference?.reference}` : undefined;
      r.extension = (r.extension || []).filter((e: any) => {
        const k = e.url !== EXT.modifiedBy && keyOf(e);
        if (!k) return e.url !== EXT.modifiedBy;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      r.extension.push({ url: EXT.modifiedBy, valueReference: { reference: `Practitioner/${who}` } });
      // Whoever changes an issue takes part in it (the `involves` index): kept across versions, added to.
      addInvolved(r, [...involvedOf(cur), who]);
      // An issue's "Updated" is Task.lastModified (lists sort on it: the `modified` SearchParameter), set
      // by every change made through here; the proxy's own index stamps (a comment's people) leave it.
      // The importer writes a mirrored change at the time it was made.
      r.lastModified = w.time ?? new Date().toISOString();
      if (w.time && !cur) r.authoredOn = r.executionPeriod.start = w.time;
    }
    // A form request names the form (input) and the person asked (owner).
    if (r && isFillForm(r)) {
      if (!/^Practitioner\/[^/]+$/.test(r.owner?.reference ?? "")) throw new Denied(422, "A form request (fill-form) needs owner = the Practitioner asked to fill it in", "invalid");
      if (!(await resolveForm(requestedForm(r)))) throw new Denied(422, `A form request (fill-form) needs input.valueCanonical = an existing form (got ${requestedForm(r) ?? "none"})`, "invalid");
    }
  },
  async Communication(w, who, all, extra) {
    const r = w.resource, cur = w.current;
    const sender = refId(cur?.sender?.reference, "Practitioner");
    if (cur && sender !== who) {
      // Deleting a resource takes its comments with it, whoever wrote them.
      const about = cur.partOf?.[0]?.reference as string | undefined;
      const targetDeleted = w.method === "DELETE" && about && all.some((x) => x.method === "DELETE" && `${x.type}/${x.id}` === about);
      if (!targetDeleted) throw new Denied(403, `Only the author of a comment can ${w.method === "DELETE" ? "delete" : "edit"} it (Communication/${w.id} was sent by ${sender ?? "nobody"})`);
    }
    if (r && !w.importer) preserveCommentCredit(r, cur);
    if (r) r.sender = { reference: `Practitioner/${who}` };
    // New comments get the server's clock, so they can't be backdated; edits keep the original time.
    if (r && w.method === "POST") r.sent = w.time ?? new Date().toISOString();
    if (r && w.method === "PUT" && cur?.sent) r.sent = cur.sent;
    if (r) {const problem = await validateThread(r,read,cur); if(problem)throw new Denied(422,problem,"invalid");}
    if (r) await involveInIssue(r, all, extra);
  },
  async Basic(w, who) {
    if (w.id?.startsWith("fc-") || [w.resource,w.current].some(isCollection)) throw new Denied(403,"Save collections individually.");
    if (w.id?.startsWith("cal-p-") || w.id === "calendar-directory") throw new Denied(403, "Use the calendar service");
    const r = w.resource, cur = w.current;
    // Every version involved must be a filter, a tracker, a workflow or a field set: a Basic of no kind
    // (the stored SubscriptionTopic Basics, say) can't be overwritten.
    const kinds = new Set([r, cur].filter(Boolean).map(kindOf));
    if (kinds.has("workspace-preferences")) {
      if (!who || w.method !== "PUT" || kinds.size !== 1 || w.id !== await preferenceId(who) ||
          (cur && cur.author?.reference !== "Practitioner/" + who))
        throw new Denied(403, "You can only update your own workspace preferences");
      const pins = pinsOf(r);
      if (pins.length !== (r.extension?.length ?? 0) || pins.length > 250 || new Set(pins).size !== pins.length)
        throw new Denied(422, "Use up to 250 distinct workspace pins", "invalid");
      w.resource = pinResource(w.id, who, pins);
      return;
    }
    if (kinds.has("workflow") || kinds.has("field-set")) {
      if (kinds.size > 1) throw new Denied(403, "A workflow or field set cannot become another kind of Basic");
      return kinds.has("workflow") ? workflows.workflowRule(w, Boolean(w.importer)) : workflows.fieldSetRule(w, Boolean(w.importer));
    }
    if (kinds.has("tracker")) {
      if (kinds.size > 1) throw new Denied(403, "A tracker cannot become another kind of Basic");
      const old = cur && basicToTracker(cur);
      if (w.method === "DELETE") {
        const n = (await read(`Task?tracker=Basic/${w.id}&_summary=count`))?.total ?? 0;
        if (n) throw new Denied(409, `Tracker ${old?.key} has ${n} issue${n === 1 ? "" : "s"}; it can't be deleted`, "conflict");
        return;
      }
      const tr = basicToTracker(r);
      if (old) {
        if (tr.key !== old.key) throw new Denied(403, `A tracker's key never changes (${old.key}): issue keys are made from it`);
        if (tr.counter !== old.counter) throw new Denied(403, "A tracker's counter is the proxy's: it moves only when an issue is created");
        if (tr.source !== old.source && !w.importer) throw new Denied(403, "A tracker's source (where it is mirrored from) is set by its import");
      } else {
        if (!/^[A-Z][A-Z0-9]{1,9}$/.test(tr.key)) throw new Denied(422, `A tracker key is 2-10 capital letters or digits, starting with a letter (got ${tr.key})`, "invalid");
        if ((r.identifier || []).filter((i: any) => i.system === SYS_TRACKER_KEY).length !== 1) throw new Denied(422, `A tracker has one identifier ${SYS_TRACKER_KEY}|<KEY>`, "invalid");
        if ((await read(`Basic?identifier=${encodeURIComponent(`${SYS_TRACKER_KEY}|${tr.key}`)}&_summary=count`))?.total) throw new Denied(409, `A tracker with key ${tr.key} already exists`, "duplicate");
        if (tr.counter !== 0 && !w.importer) throw new Denied(422, "A new tracker starts at counter 0", "invalid");
        if (tr.source && !w.importer) throw new Denied(403, "Mirrored trackers (with a source) are created by their import");
      }
      await workflows.trackerRefsRule(r, cur);
      return;
    }
    if (kinds.has("filter")) {
      if (kinds.size > 1) throw new Denied(403, "A saved filter cannot become another kind of Basic");
      const author = refId(cur?.author?.reference, "Practitioner");
      if (cur && author !== who) throw new Denied(403, `Only the owner of a saved filter can change it (it belongs to ${author ?? "nobody"})`);
      if (r) r.author = { reference: `Practitioner/${who}` };
    } else if (!(kinds.size === 1 && kinds.has("sprint") && w.method === "DELETE")) {
      throw new Denied(403, `Basic resources must be a saved filter, a tracker, a workflow or a field set (code ${CS_KIND}|filter, |tracker, |workflow or |field-set); sprints were removed`);
    }
  },
  async Group(w, who) {
    const r = w.resource, cur = w.current;
    if(w.id===adminGroup)throw new Denied(403,"Issue administrators are managed by the workspace operator.");
    const space=rosterSpace(r)??rosterSpace(cur);
    if(space||w.id?.startsWith("roster-")){
      if(!space||!/^[A-Za-z0-9.-]{1,57}$/.test(space)||w.method!=="PUT"||w.id!==rosterId(space)||cur&&rosterSpace(cur)!==space)
        throw new Denied(403,"Update the group roster in place.");
      if(!w.importer&&(!who||!administrators(await read("Group/"+adminGroup)).includes(who)))
        throw new Denied(403,"Only issue administrators can change terms that grant work group permissions.");
      if(cur&&!w.ifMatch)throw new Denied(428,"Supply the roster version in If-Match.","required");
      if(!(await readCached("Group/"+space))?.identifier?.some((i:any)=>i.system===SYS_SPACE_KEY))throw new Denied(422,"Unknown roster space.","invalid");
      let terms;
      try {terms=termsOf(r)}catch(e:any){throw new Denied(422,e.message,"invalid")}
      const people=[...new Set(terms.map(t=>t.person))];
      for(let i=0;i<people.length;i+=50){
        const ids=people.slice(i,i+50);
        const found=await read("Practitioner?_id="+ids.join(",")+"&_elements=id&_count=50");
        if(ids.some(id=>!found?.entry?.some((e:any)=>e.resource?.id===id)))throw new Denied(422,"Unknown roster participant.","invalid");
      }
      w.resource=rosterFor(space,terms);
      w.createOnly=!cur;
      return;
    }
    const same = w.method === "PUT" && cur && r.type === cur.type && groupSettings(r) === groupSettings(cur);
    if (!same) throw new Denied(403, "Spaces are read-only, apart from their members and the trackers they use");
    // The trackers it uses: existing trackers, each once.
    const ids = groupToSpace(r).trackers;
    if ((r.extension || []).filter((e: any) => e.url === EXT.spaceTracker).length !== ids.length || new Set(ids).size !== ids.length) throw new Denied(422, "space-tracker entries are distinct references to trackers (Basic/<id>)", "invalid");
    for (const id of ids) if (!groupToSpace(cur).trackers.includes(id) && !isTracker(await readCached(`Basic/${id}`))) throw new Denied(422, `space-tracker Basic/${id} is not a tracker`, "invalid");
    const badMember = (m: any) => !/^Practitioner\/[^/]+$/.test(m.entity?.reference ?? "") || Object.keys(m).some((k) => k !== "entity" && k !== "extension")
      || (m.extension || []).some((e: any) => e.url !== CAT_EXT_GROUP.memberRole || !MEMBER_ROLES.includes(e.valueCode) || Object.keys(e).some((k) => k !== "url" && k !== "valueCode"));
    if ((r.member || []).some(badMember)) throw new Denied(403, `A space's members are Practitioner references, optionally with a member-role extension (${MEMBER_ROLES.join(", ")}), nothing else`);
  },
  async Questionnaire(w, who) {
    const r = w.resource, cur = w.current;
    if (w.id?.startsWith("wgm-") || [cur,r].some(q=>q?.url?.startsWith(schedulePrefix))) {
      if (!who || w.method!=="PUT" || !w.id?.startsWith("wgm-") || (cur && ownerOf(cur)!==who))
        throw new Denied(403,"Only the schedule owner can revise this roll.");
      if (cur && !w.ifMatch) throw new Denied(428,"Supply the schedule version in If-Match.","required");
      const group=spaceOf(r);
      let sessions;
      try { sessions=sessionsOf(r); } catch(e:any) { throw new Denied(422,e.message,"invalid"); }
      if (!group || !await readCached("Group/"+group)) throw new Denied(422,"Unknown work group.","invalid");
      if (cur && (spaceOf(cur)!==group || sessionsOf(cur).some(old=>!sessions.some(s=>s.id===old.id))))
        throw new Denied(409,"Keep the group and existing session IDs so recorded attendance still resolves.","conflict");
      w.createOnly=!cur;
      w.resource={...schedule(w.id,group,r.title,sessions),
        extension:[{url:EXT_FORM.owner,valueReference:{reference:"Practitioner/"+who}}],
        publisher:cur?.publisher??await practitionerName(who)};
      return;
    }
    // Connectathon forms are generated from the track pages by the import; a track's participation
    // form is regenerated there when its roles or scenarios change.
    if ([cur,r].some(q=>q?.url===attendanceCanonical.split("|")[0])||w.id==="stoke-attendance-v1")
      throw new Denied(403,"The attendance form is part of the workspace configuration.");
    const role = (cur && formRoleOf(cur)) || (r && formRoleOf(r)) || (r?.url && (await versionsOf(r.url)).map(formRoleOf).find(Boolean));
    if (role) throw new Denied(403, `Connectathon forms (${role}) are generated by scripts/import-connectathon.ts and can't be ${w.method === "DELETE" ? "deleted" : "changed"} here`);
    // A transition's form belongs to its workflow: whoever may change the workflow may change it or add a version.
    if (await workflows.workflowFormRule(w, Boolean(w.importer))) {
      if (r && !cur && r.url && (await versionsOf(r.url)).some((v) => v.version === r.version)) throw new Denied(409, `Version ${r.version ?? "(none)"} of ${r.url} already exists`, "conflict");
      if (r) r.publisher = cur?.publisher ?? "Stoke";
      return;
    }
    const mapping = r?.status === "active" && readMapping(r);
    if (mapping) await mappedIssueTarget(r, mapping);
    if (cur) {
      const owner = ownerOf(cur);
      if (owner !== who) throw new Denied(403, `Only the form's owner (${owner ?? "nobody"}) can ${w.method === "DELETE" ? "delete" : "change"} Questionnaire/${w.id}`);
      if (w.method === "DELETE") {
        const only = (await versionsOf(cur.url)).length <= 1;
        const n = await countResponses(only ? cur.url : `${cur.url}|${cur.version}`);
        if (n) throw new Denied(409, `Questionnaire/${w.id} has ${n} response${n === 1 ? "" : "s"}; retire it instead of deleting it`, "conflict");
        return;
      }
      if (r.url !== cur.url) throw new Denied(403, `A form's url cannot change (${cur.url}); save a new version instead`);
      if (r.version !== cur.version) throw new Denied(403, `A form's version cannot change in place (${cur.version}); a new version is a new Questionnaire with the same url`);
      // The owner and publisher stay as they were set when the form was created.
      r.extension = [...(r.extension || []).filter((e: any) => e.url !== EXT_FORM.owner), ...(cur.extension || []).filter((e: any) => e.url === EXT_FORM.owner)];
      if (cur.publisher) r.publisher = cur.publisher; else delete r.publisher;
      return;
    }
    // A create: a new form, or a new version of one (same url).
    if (r.url) {
      const versions = await versionsOf(r.url);
      if (versions.length) {
        const owner = ownerOf([...versions].sort((a, b) => versionNumber(a) - versionNumber(b)).pop());
        if (owner !== who) throw new Denied(403, `Only the owner of ${r.url} (${owner ?? "nobody"}) can add a version of it`);
        if (versions.some((v) => v.version === r.version)) throw new Denied(409, `Version ${r.version ?? "(none)"} of ${r.url} already exists`, "conflict");
      }
    } else r.url = `${NS}/Questionnaire/${w.id ?? crypto.randomUUID()}`;
    r.extension = [...(r.extension || []).filter((e: any) => e.url !== EXT_FORM.owner), { url: EXT_FORM.owner, valueReference: { reference: `Practitioner/${who}` } }];
    r.publisher = await practitionerName(who!);
  },
  async Composition(w, who, all, extra) {
    const r = w.resource, cur = w.current;
    const name = `Composition/${w.id ?? "(new)"}`;
    if (cur && !isPageResource(cur)) throw new Denied(403, `${name} is not a wiki page; only pages, templates and their drafts can be written`);
    if (w.method === "DELETE") {
      if (!cur || isDraft(cur)) return; // nothing there (HAPI answers as for any delete), or a draft
      // A page with child pages can't go (unless they go in the same transaction).
      const siblings = await scanAll(`Composition?parent-page=Composition/${w.id}&_elements=id,extension&_count=500`,read);
      const kids = siblings.filter((c: any) => !isDraft(c) && c.extension?.some((e: any) => e.url === EXT_PAGE.parent && e.valueReference?.reference === `Composition/${w.id}`)
        && !all.some((x) => x.method === "DELETE" && x.type === "Composition" && x.id === c.id));
      if (kids.length) throw new Denied(409, `${name} has ${kids.length} child page${kids.length === 1 ? "" : "s"} (${kids.map((k: any) => k.id).join(", ")}); move or delete them first`, "conflict");
      return;
    }
    if (!isPageResource(r)) throw new Denied(403, `A Composition here is a wiki page or template: type ${CS_WIKI_TYPE}|wiki-page or |wiki-template`);
    // Only the proxy can change the space, in one whole-branch transaction.
    const treePage=async(id:string)=> (w.transferring && all.find(x=>x.transferring && x.id===id)?.resource) || await readCached("Composition/"+id);
    const subject = r.subject?.reference ?? "";
    if (cur && w.lineage && isDraft(cur) && subject!==cur.subject?.reference)
      throw new Denied(409,"The page moved. Refresh the draft.","conflict");
    if (cur && !w.transferring && subject !== cur.subject?.reference) throw new Denied(403, `A page's space (subject) cannot change (${cur.subject?.reference})`);
    const g = /^Group\/[A-Za-z0-9.-]{1,64}$/.test(subject) ? await readCached(subject) : undefined;
    if (!g?.identifier?.some((i: any) => i.system === SYS_SPACE_KEY)) throw new Denied(422, `A page's subject must be a space Group (got ${subject || "none"})`, "invalid");
    const category = (c: any) => JSON.stringify((c?.category || []).flatMap((cc: any) => (cc.coding || []).map((x: any) => `${x.system}|${x.code}`)).sort());
    const draft = isDraft(r);
    // A first draft may be copied from an archived page. Keep the archive
    // marker on its publication only, even across a concurrent restore.
    if (draft && archiveRoot(r)) r.category = archivedAs(r).category;
    if (cur) {
      if (isDraft(cur) !== draft) throw new Denied(403, "A draft cannot become a page, or a page a draft");
      if (pageTypeOf(cur) !== pageTypeOf(r)) throw new Denied(403, "A page's type (page or template) cannot change");
      if (!w.archiving && category(cur) !== category(r)) throw new Denied(403, "A page's category cannot change");
    }
    if (!draft && !w.archiving && !w.transferring && archiveRoot(cur)) throw new Denied(409, "Restore this branch before changing its published pages.", "conflict");
    // Authorship is the proxy's to write: refuse naming anyone it would not.
    const known = new Set<string>([`Practitioner/${who}`, ...(cur?.author || []).map((a: any) => a.reference)]);
    let page: any;
    if (draft) {
      // A first browser save can arrive after another participant created
      // the shared copy. Report the race so the editor reads and merges it.
      if (w.method === "PUT" && cur && !w.ifMatch)
        throw new Denied(409, "A shared draft already exists. Read and merge its latest version.", "conflict");
      const pageRef = r.extension.find((e: any) => e.url === EXT_PAGE.draftOf)?.valueReference?.reference ?? "";
      if (cur && pageRef !== cur.extension?.find((e: any) => e.url === EXT_PAGE.draftOf)?.valueReference?.reference) throw new Denied(403, "A draft's draft-of cannot change");
      const pageId = refId(pageRef, "Composition");
      page = pageId ? await treePage(pageId) : undefined;
      if (!page || isDraft(page)) throw new Denied(422, `draft-of must point at a page (got ${pageRef || "nothing"})`, "invalid");
      if (w.id !== draftIdOf(page.id)) throw new Denied(422, `The draft of Composition/${page.id} is Composition/${draftIdOf(page.id)}; write it with PUT`, "invalid");
      if (w.lineage && page.subject?.reference!==subject)
        throw new Denied(409,"The page moved. Refresh the draft.","conflict");
      if (page.subject?.reference !== subject || pageTypeOf(page) !== pageTypeOf(r) || category(archivedAs(page)) !== category(r)) throw new Denied(422, "A draft has its page's space, type and category", "invalid");
      if (r.status !== "preliminary") throw new Denied(422, "A draft's status is preliminary", "invalid");
      for (const a of page.author || []) known.add(a.reference);
    } else if (cur && !w.publishing && !w.editing) {
      throw new Denied(403, `A published page changes only by publishing its draft: PUT Composition/${draftIdOf(cur.id)} (draft-of Composition/${cur.id}), then POST Composition/${cur.id}/$publish`);
    } else if (!cur) {
      if (r.status !== "final" && !(r.status === "preliminary" && !r.section?.length)) throw new Denied(422, "A new page must be final or a title-only preliminary page", "invalid");
      if ((r.category || []).length) throw new Denied(403, "Home pages (category home) are created by scripts/import-connectathon.ts");
      const tpl = r.extension?.find((e: any) => e.url === EXT_PAGE.fromTemplate)?.valueUri;
      if (tpl && !/^Composition\/[A-Za-z0-9.-]{1,64}\/_history\/\d+$/.test(tpl)) throw new Denied(422, `from-template is Composition/<id>/_history/<version> (got ${tpl})`, "invalid");
    }
    if (!w.publishing && !w.placing) {
      const forged = [...(r.author || []).map((a: any) => a.reference), ...(r.attester || []).map((a: any) => a.party?.reference)].filter((x) => x && !known.has(x));
      if (forged.length) throw new Denied(403, `author and attester are set by the server; ${forged.join(", ")} did not write this ${draft ? "draft" : "page"}`);
    }
    // The first draft predates any event reference added at publication.
    // Refresh server-owned fields from the page when that draft is reused.
    const trackField = (e: any) => e.url === TRACK_EVENT || e.url === TRACK_LEAD;
    const trackMetadata = (x: any) => JSON.stringify((x?.extension ?? []).filter(trackField));
    if (trackMetadata(r) !== trackMetadata(draft ? page : cur)) {
      if (!draft || !cur || trackMetadata(r) !== trackMetadata(cur))
        throw new Denied(403, "Event and lead references are managed separately from page content");
      r.extension = [...r.extension.filter((e: any) => !trackField(e)), ...(page.extension ?? []).filter(trackField)];
    }
    if (draft && w.lineage && !w.placing) {
      // Editors checkpointing text may still have the pre-move outline.
      const canonical=compositionToPage(page);
      const next=placed(r,canonical);
      if(next.extension)r.extension=next.extension;
    }
    // The page tree: a parent is another page of the same space, without cycles.
    const parentRef = r.extension?.find((e: any) => e.url === EXT_PAGE.parent)?.valueReference?.reference;
    if (parentRef) {
      const self = draft ? page.id : w.id;
      let at = refId(parentRef, "Composition");
      for (let depth = 0; at; depth++) {
        if (at === self || depth > 50) throw new Denied(422, `parent-page ${parentRef} would make a cycle`, "invalid");
        const p = await treePage(at);
        if (!p || isDraft(p) || p.subject?.reference !== subject) throw new Denied(422, `parent-page must be another page in the same space (got ${parentRef})`, "invalid");
        if (archiveRoot(p) && !draft && !archiveRoot(r) && !(w.transferring && r.status==="preliminary") && !all.some(x=>x.archiving && x.id===at && !archiveRoot(x.resource)))
          throw new Denied(409,"Restore the archived parent first.","conflict");
        at = refId(p.extension?.find((e: any) => e.url === EXT_PAGE.parent)?.valueReference?.reference, "Composition");
      }
    }
    // Metadata-only operations leave content authorship and editorial dates intact.
    // Provenance records the move, archive or restore.
    if(w.placing) {
      if(!cur)throw new Denied(409,"The page was removed while moving.","conflict");
      return;
    }
    // Stamps: authors, attester, date, narrative.
    const now = new Date().toISOString();
    if (w.editing && !draft) {
      // A page operation ($tick, $rename) on a published page: a new version by the principal, the authors kept.
      r.author = [...new Set([...(cur?.author || []).map((a: any) => a.reference), `Practitioner/${who}`])].map((reference) => ({ reference }));
      r.date = now;
      r.attester = [{ mode: "official", time: now, party: { reference: `Practitioner/${who}` } }];
    } else if (!w.publishing) {
      const prior = draft ? (cur?.author || []) : [];
      // A draft's co-editors (everyone who typed in its co-editing session) are its contributors too.
      w.coauthors = draft ? live.docs.contributorsOf(`Composition/${w.id}`).filter((c) => c !== who) : [];
      r.author = [...new Set([...prior.map((a: any) => a.reference), `Practitioner/${who}`, ...w.coauthors.map((c) => `Practitioner/${c}`)])].map((reference) => ({ reference }));
      r.date = now;
      if (draft || r.status === "preliminary") delete r.attester; else r.attester = [{ mode: "official", time: now, party: { reference: `Practitioner/${who}` } }];
    }
    // Which co-editing session saved this draft version: only from the header, never from the body.
    r.extension = (r.extension || []).filter((e: any) => e.url !== EXT_PAGE.lineage);
    if (draft && w.lineage) r.extension.push({ url: EXT_PAGE.lineage, valueString: w.lineage });
    if (!r.extension.length) delete r.extension;
    await stampRolls(w,who!,extra);
    try { await verifyDocument(r,page??cur,cur,readCached); }
    catch(e) { throw new Denied(422,(e as Error).message,"invalid"); }
    Object.assign(r, withNarrative(r));
    // Page blocks (src/blocks/stamp.ts): properties, action items, references and mentions, derived
    // from the Markdown on every write. A new draft keeps its page's action item ids.
    const stamped = await stampPage(r, cur ?? page);
    for (const k of Object.keys(r)) delete r[k];
    Object.assign(r, stamped);
    // A new track is an ordinary child page made from its event's template.
    // Keep its event reference stable if the published page later moves.
    if (w.publishing && cur.status === "preliminary" && pageTypeOf(r) === "wiki-page" && parentRef) {
      const eventId = refId(parentRef, "Composition");
      const source = r.extension?.find((e: any) => e.url === EXT_PAGE.fromTemplate)?.valueUri;
      if (eventId && source?.startsWith(`Composition/${trackTemplateId(eventId)}/_history/`)) {
        const event = await readCached(parentRef);
        const template = await read(source);
        if (template?.subject?.reference === subject && pageTypeOf(template) === "wiki-template" &&
            template.status !== "preliminary" && propsOf(event).some(p => p.key === "connectathon-number")) {
          r.extension.push({ url: TRACK_EVENT, valueReference: { reference: parentRef } });
        }
      }
    }
    const trackId = eventPageOf(r) ? w.id : category(r).includes('|home"') && spaceKindOf(g) === "track" ? g.id : undefined;
    if (w.publishing && trackId) {
      const url = `Questionnaire/${participationId(trackId)}`;
      const gen = participationFromPage(trackId, compositionToPage(r));
      if (eventPageOf(r) && !eventPageOf(cur)) {
        if (gen.id !== trackId + "-participation" || await read(url)) throw new Denied(409, "Track sign-up form identifier conflicts with another form", "conflict");
        for (const context of gen.useContext ?? []) context.valueReference.reference = subject;
        extra.push({ resource: gen, request: { method: "PUT", url, ifNoneMatch: "*" }, activity: "CREATE" });
        return;
      }
      const q = await read(url);
      if (q && (JSON.stringify(q.item) !== JSON.stringify(gen.item) || q.title !== gen.title)) {
        const { meta: _m, ...rest } = q;
        extra.push({ resource: { ...rest, title: gen.title, name: gen.name, description: gen.description, item: gen.item }, request: { method: "PUT", url: `Questionnaire/${q.id}`, ifMatch: `W/"${q.meta.versionId}"` }, activity: "UPDATE" });
      }
    }
  },
  // Subscriptions are written one at a time through src/live/server (POST Subscription, PUT or
  // DELETE Subscription/<id>), never inside a transaction; see the rules there.
  // Images: src/binary/server.ts (POST only, type and size checked, immutable, delete = undo for a day).
  async Binary(w, who) {
    if (w.method === "DELETE" && w.current?.contentType === "application/octet-stream")
      throw new Denied(403,"Unused attachments are removed by the file sweeper.");
    await binary.rule(w, who);
  },
  async DocumentReference(w, who) {
    if (w.method === "DELETE") {
      if (w.current?.author?.[0]?.reference !== "Practitioner/"+who) throw new Denied(403,"Only the uploader can remove an attachment.");
      return;
    }
    if (w.method !== "POST" || w.ifNoneExist) throw new Denied(403,"Upload a new attachment with POST.");
    const parent=w.resource.context?.related?.[0]?.reference;
    const a=w.resource.content?.[0]?.attachment;
    const id=typeof a?.url==="string" && a.url.match(/^\/fhir\/Binary\/([A-Za-z0-9.-]{1,64})$/)?.[1];
    if (!id || typeof parent!=="string" || !/^(Composition|Task)\/[A-Za-z0-9.-]{1,64}$/.test(parent))
      throw new Denied(422,"An attachment needs a local Binary and a page or issue.");
    const file=await read("Binary/"+id);
    if (file?.contentType!=="application/octet-stream" || file.securityContext?.reference!==parent ||
        !who || !(await binary.isUploader(id,who,file.meta?.versionId)))
      throw new Denied(403,"Attach your own upload to its original page or issue.");
    const title=String(a.title||"").trim();
    if (!title || title.length>200 || /[\x00-\x1f\x7f/\\]/.test(title)) throw new Denied(422,"Invalid file name.");
    const contentType=/^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/.test(a.contentType)?a.contentType:"application/octet-stream";
    w.resource={resourceType:"DocumentReference",status:"current",date:new Date().toISOString(),
      author:[{reference:"Practitioner/"+who}],context:{related:[{reference:parent}]},
      content:[{attachment:{title,url:a.url,contentType,size:Buffer.from(file.data,"base64").length}}]};
  },
  Subscription(w) {
    throw new Denied(403, `Subscriptions are created, changed and deleted one at a time (POST /fhir/Subscription, PUT or DELETE /fhir/Subscription/<id>), not inside a transaction (${w.method} Subscription${w.id ? `/${w.id}` : ""})`);
  },
  async QuestionnaireResponse(w, who, all, extra) {
    const r = w.resource, cur = w.current;
    if ([r,cur].some(q=>q?.extension?.some((e:any)=>e.url===collectionReferenceUrl))) throw new Denied(403,"Use the collection response action.");
    // A bundle or an amendment cannot detach a response, change its parent
    // or use the public adapter in place of a page-authorized write.
    if (isPageSubmission(r) || isPageSubmission(cur)) {
      if (rehearsal?.service) throw new Denied(403, "Submit page responses individually with their original page.");
      if (!who || !isPageSubmission(r) || (cur && (!isPageSubmission(cur) || cur.subject?.reference !== r.subject?.reference)))
        throw new Denied(403, "The response needs its original page.");
      const parent = r.subject?.reference;
      const page = /^Composition\/[A-Za-z0-9.-]{1,64}$/.test(parent) && await read(parent);
      if (!isPageResource(page) || isDraft(page)) throw new Denied(404, "Page unavailable.");
    }
    if (w.id?.startsWith("visit-") || [cur,r].some(q=>q?.questionnaire?.startsWith(schedulePrefix))) {
      if (!who) throw new Denied(401,"Sign in to record attendance.","login");
      if (w.method!=="PUT" || !w.id?.startsWith("visit-") || !r.questionnaire?.startsWith(schedulePrefix) ||
          (cur && (cur.questionnaire!==r.questionnaire || cur.subject?.reference!==r.subject?.reference)))
        throw new Denied(403,"Use the attendee’s response for this group and event.");
      if (cur && !w.ifMatch) throw new Denied(428,"Supply the attendance version in If-Match.","required");
      const person=refId(r.subject?.reference,"Practitioner");
      // Schedule writes prime this exact cache entry. Every mark can reuse it without a canonical search.
      const scheduleId=scheduleIdOf(r.questionnaire);
      const form=scheduleId && await readCached("Questionnaire/"+scheduleId);
      if (!person || !/^[A-Za-z0-9.-]{1,64}$/.test(person) || r.subject.reference!=="Practitioner/"+person || !form || form.status!=="active" || canonicalOf(form)!==r.questionnaire || r.status!=="in-progress" ||
          !await readCached("Practitioner/"+person)) throw new Denied(422,"Choose a participant and active schedule version.","invalid");
      if (who!==person && ownerOf(form)!==who)
        throw new Denied(403,"Only the attendee or schedule owner can record this attendance.");
      let result;
      try { result=await visitResponse(form,person,visitsOf(form,r)); }
      catch(e:any){ throw new Denied(422,e.message,"invalid"); }
      if(w.id!==result.id)throw new Denied(422,"Use QuestionnaireResponse/"+result.id+" for this attendee and schedule.","invalid");
      w.createOnly=!cur;
      w.resource={...result,author:{reference:"Practitioner/"+who},authored:new Date().toISOString()};
      return;
    }
    if (isAttendanceResponse(cur)||isAttendanceResponse(r)||rollEntry({reference:"QuestionnaireResponse/"+w.id})||r?.questionnaire?.split("|")[0]===attendanceCanonical.split("|")[0]){
      if(!who||!isAttendanceResponse(cur)||!isAttendanceResponse(r)||cur.status!=="in-progress"||r.status!==cur.status||w.method!=="PUT"||cur.subject?.reference!==r.subject?.reference)
        throw new Denied(403,"Only the active attendance response on a shared draft can be edited.");
      if(!w.ifMatch)throw new Denied(428,"Use the attendance response version in If-Match.","required");
      const subject=cur.subject.reference;
      const draft=await read(subject);
      if(!draft||!isDraft(draft)||all.some(x=>x.type==="Composition"&&x.id===draft.id)||extra.some(x=>x.request.url===subject))
        throw new Denied(409,"Edit one attendance response per draft at a time.","conflict");
      let updated;
      try {
        updated=replaceRoll(draft,EXT_PAGE.markdown,r);
        w.resource={...responseFor(attendanceOf(r),w.id!,true),subject:cur.subject,
          author:{reference:"Practitioner/"+who},authored:new Date().toISOString()};
      }catch(e){throw new Denied(422,(e as Error).message,"invalid")}
      const ifMatch='W/"'+draft.meta.versionId+'"';
      const edit:Write={type:"Composition",method:"PUT",current:draft,resource:updated,id:draft.id,ifMatch,fromRoll:"QuestionnaireResponse/"+w.id};
      await RULES.Composition(edit,who,all,extra);
      extra.push({resource:updated,request:{method:"PUT",url:subject,ifMatch},activity:"UPDATE"});
      return;
    }
    // A transition's record is written only by $transition / $create, and never changed (deleting its issue deletes it).
    const isRecord = (x: any) => x?.extension?.some((e: any) => e.url === EXT.transitionRecord);
    if (w.recording) {
      r.author = { reference: `Practitioner/${who}` };
      r.authored = w.time ?? new Date().toISOString();
      return;
    }
    if (isRecord(cur) || isRecord(r)) throw new Denied(403, `A transition's record (QuestionnaireResponse with transition-record) is written by POST Task/<id>/$transition and never changed`);
    const author = refId(cur?.author?.reference, "Practitioner");
    // Connectathon forms (sign-ups): no anonymous writes.
    const form = await resolveForm(cur?.questionnaire ?? r?.questionnaire);
    if (form?.extension?.some((e: any) => e.url === EXT_FORM.workflow))
      throw new Denied(403, "Answer this form through its issue workflow.");
    const role: FormRole | undefined = formRoleOf(form ?? {});
    if (!role && !isPageSubmission(r) &&
        (r?.subject?.type === "Composition" || /(?:^|\/)Composition\//.test(r?.subject?.reference ?? "")))
      throw new Denied(422, "Use a page submission identifier to answer this form on a page.");
    if (role && !who) throw new Denied(401, `Responses to connectathon forms (${role}) need an account`, "login");
    if (w.method === "DELETE") {
      if (author && author === who) return;
      if (form && ownerOf(form) === who) return;
      throw new Denied(403, `Only the author of a response or the form's owner can delete it (QuestionnaireResponse/${w.id} is by ${author ?? cur?.author?.display ?? "nobody"})`);
    }
    if (cur) {
      if (!author || author !== who) throw new Denied(403, `Only the author of a response can change it (QuestionnaireResponse/${w.id} is by ${author ?? cur.author?.display ?? "nobody"})`);
      if (r.questionnaire !== cur.questionnaire) throw new Denied(403, "A response's form (questionnaire) cannot change");
      if (role && (r.subject?.reference ?? "") !== (cur.subject?.reference ?? "")) throw new Denied(403, `A ${role} response's subject cannot change (${cur.subject?.reference ?? "none"})`);
      const next = STATUS_NEXT[cur.status] ?? [];
      if (!next.includes(r.status)) throw new Denied(403, `A ${cur.status} response can become ${next.join(" or ") || "nothing else"}, not ${r.status}`);
      r.author = cur.author;
      // The issue link is the proxy's to write; keep whatever the stored version has.
      r.extension = [...(r.extension || []).filter((e: any) => e.url !== EXT_FORM.responseIssue), ...(cur.extension || []).filter((e: any) => e.url === EXT_FORM.responseIssue)];
    } else {
      if (!form) throw new Denied(422, `The form ${r.questionnaire ?? "(no questionnaire)"} does not exist on this server`, "invalid");
      if (form.status !== "active") throw new Denied(403, `“${form.title ?? form.name ?? form.id}” is ${form.status}, not open for responses`);
      if (!["in-progress", "completed"].includes(r.status)) throw new Denied(403, `A new response is in-progress or completed, not ${r.status}`);
      if (!who) {
        if (!isPublic(form)) throw new Denied(401, `“${form.title ?? form.id}” is not public; choose an account (X-Stoke-Acting-As) to answer it`, "login");
        if (r.status !== "completed") throw new Denied(403, "Without an account a response can only be submitted (completed), not saved as a draft");
        if (r.extension?.some((e: any) => e.url === EXT_FORM.request)) throw new Denied(403, "A response to a form request needs an account");
      }
      r.author = who ? { reference: `Practitioner/${who}` } : { display: "Anonymous" };
      r.extension = (r.extension || []).filter((e: any) => e.url !== EXT_FORM.responseIssue);
    }
    if (role === "participation") {
      const ref = r.subject?.reference ?? "";
      const id = refId(ref,"Composition") || refId(ref,"Group");
      if (!id || participationId(id) !== form.id || !(await readCached(ref)) || trackCancelled(await readCached(ref))) throw new Denied(422,"Sign up on the track this form belongs to","invalid");
    }
    if (!r.extension.length) delete r.extension;
    r.authored = new Date().toISOString();
    const ref = w.method === "POST" ? w.fullUrl! : `QuestionnaireResponse/${w.id}`;
    const requestOf=(x:any)=>x.extension?.find((e:any)=>e.url===EXT_FORM.request)?.valueReference?.reference;
    if(cur && requestOf(r)!==requestOf(cur))throw new Denied(403,"A response cannot switch requests");
    const submitted = r.status === "completed" && (!cur || cur.status === "in-progress");
    if (submitted && form?.status !== "active") throw new Denied(403, "This form is no longer open for responses.");
    if (form) await closeRequests(r, cur, ref, form, who, all, extra);
    if (submitted && !r.extension?.some((e: any) => e.url === EXT_FORM.responseIssue)) await createIssueFrom(r, ref, form, who, extra);
  },
};

/** Apply the rules above to one write (throws Denied), and stamp the acting user onto it. */
async function check(w: Write, who: string | undefined, all: Write[], extra: Extra[], agent: Agent | undefined) {
  const rule = RULES[w.type];
  const seatWrite = w.ballot && w.type === "PractitionerRole";
  if (!rule && !seatWrite) throw new Denied(403, `${w.type} is read-only in Stoke (writable: ${Object.keys(RULES).join(", ")})`);
  if (!who && !(w.type === "QuestionnaireResponse" && w.method === "POST")) throw new Denied(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before making changes", "login");
  if (w.patch || w.restoreFrom) await computeResult(w);
  if (w.method !== "DELETE") {
    if (w.resource?.resourceType !== w.type) throw new Denied(400, `${w.method} ${w.type} needs a ${w.type} resource in the body`, "invalid");
    if (w.method === "PUT" && w.resource.id !== w.id) throw new Denied(400, `Resource id ${w.resource.id ?? "(missing)"} does not match ${w.type}/${w.id}`, "invalid");
  }
  if ((w.type === "Questionnaire" || w.type === "QuestionnaireResponse") &&
      (isArchivedForm(w.current) || isArchivedForm(w.resource)))
    throw new Denied(403, "Imported ConfiForms questionnaires and responses are read-only.");
  if (w.ifNoneExist != null) await checkIfNoneExist(w);
  const cur = w.current;
  // A stale If-Match is a conflict (as HAPI would answer it), whatever the other rules say.
  const v = w.ifMatch?.match(/^W\/"(.*)"$/)?.[1] ?? w.ifMatch;
  if (v && cur && cur.meta?.versionId !== v) throw new Denied(409, `${w.type}/${w.id} has changed: version ${cur.meta?.versionId} is current, not ${v}`, "conflict");
  // Older clients and issue receipts use HAPI's version zero for a first
  // write. Keep the create precondition atomic on the native engine too.
  if (rehearsal && !cur && w.method === "PUT" && w.ifMatch === 'W/"0"') {
    w.createOnly = true;
    delete w.ifMatch;
  }
  // A new shared draft is a create-only write even when two first
  // editors read the same empty search on different workers.
  if (rehearsal && !cur && w.method === "PUT" && !w.ifMatch &&
      w.type === "Composition" && isDraft(w.resource)) w.createOnly = true;
  // Agent tokens: their records are never written through /fhir, and a token write stays inside its scope.
  agents.guard(w);
  // A transition's record goes with its Task, whose write the token's scope is checked on.
  if (agent && !w.recording) await agents.checkScope(w, all, agent);
  // Community placement changes have their own versioned authorization.
  // Legacy writes, including restore and PATCH, cannot mint a home or turn
  // a converted Task back into a space-owned issue.
  if (w.type === "Task" || w.type === "Group" || w.type === "Basic") {
    const locations = (r: any) => Array.isArray(r?.extension)
      ? r.extension.filter((e: any) => e?.url === COMMUNITY.homeUnit ||
          e?.url === COMMUNITY.relatedSpace || e?.url === COMMUNITY.responsibleUnit)
      : [];
    if (!isDeepStrictEqual(locations(cur), locations(w.resource)) ||
        (w.type === "Task" && cur && taskTrackerId(cur) && !taskSpaceId(cur)))
      throw new Denied(403, "Community placement requires an authorized tracker or space operation.");
  }
  if (seatWrite || w.type === "Basic" || w.type === "Questionnaire" || w.type === "QuestionnaireResponse") {
    if (w.ballot) {
      if (!w.ifMatch) w.createOnly=true;
      if (!w.ifMatch && cur) throw new Denied(409, "The ballot record already exists", "conflict");
      return;
    }
    if ((w.type==="Basic" && w.id?.startsWith("ballot-cycle-")) || protectedBallot(cur) || protectedBallot(w.resource))
      throw new Denied(403, "Ballot changes require the ballot operation");
  }
  await rule(w, who, all, extra);
}

/**
 * If-None-Exist (a create that must not duplicate an issue key): only `identifier=<system>|<value>`
 * naming one of the new resource's own identifiers, and only while nothing has it. HAPI answers a
 * create whose condition matches with the existing resource, and the Provenance and live event
 * written for this create would then land on that resource, crediting the caller with it.
 */
async function checkIfNoneExist(w: Write) {
  const m = w.method === "POST" ? /^identifier=([^&]+)$/.exec(w.ifNoneExist ?? "") : null;
  let id = "";
  try { id = m ? decodeURIComponent(m[1]) : ""; } catch {}
  const bar = id.indexOf("|");
  const own = bar > 0 && [w.resource?.identifier].flat().some((i: any) => i?.system === id.slice(0, bar) && i?.value === id.slice(bar + 1));
  if (!own) throw new Denied(403, `If-None-Exist is only identifier=<system>|<value>, naming an identifier of the resource being created (got ${w.ifNoneExist || "nothing"} on ${w.method} ${w.type})`);
  const found = await read(`${w.type}?identifier=${encodeURIComponent(id)}&_summary=count`);
  if (found?.total !== 0) throw new Denied(409, `${w.type} with identifier ${id} already exists`, "duplicate");
  w.ifNoneExist = `identifier=${encodeURIComponent(id)}`;
}

/**
 * A PATCH or a restore: compute the resource to write from the current version (re-read on every
 * attempt), and guard the write with If-Match on that version. The caller's own If-Match, if any,
 * must name the current version (409 otherwise), like any other write.
 */
async function computeResult(w: Write) {
  const cur = w.current;
  if (!cur) throw new Denied(404, `${w.type}/${w.id} does not exist`, "not-found");
  const v = w.ifMatch?.match(/^W\/"(.*)"$/)?.[1] ?? w.ifMatch;
  if (v && cur.meta?.versionId !== v) throw new Denied(409, `${w.type}/${w.id} has changed: version ${cur.meta?.versionId} is current, not ${v}`, "conflict");
  let result: any;
  if (w.restoreFrom) {
    const old = await read(`${w.type}/${w.id}/_history/${w.restoreFrom}`);
    if (!old) throw new Denied(404, `${w.type}/${w.id} has no version ${w.restoreFrom}`, "not-found");
    result = old;
    // An issue's "updated" is Task.lastModified: a restore is a change now.
    if (w.type === "Task") result.lastModified = new Date().toISOString();
  } else {
    try {
      result = applyPatch(cur, w.patch!);
    } catch (e) {
      if (e instanceof PatchConflict) throw new Denied(409, `${w.type}/${w.id} has changed: ${e.message}`, "conflict", e.path);
      if (e instanceof PatchError) throw new Denied(e.status, `${w.type}/${w.id}: the patch could not be applied: ${e.message}`, e.status === 400 ? "invalid" : "processing", e.path);
      throw e;
    }
    if (result.resourceType !== w.type || result.id !== w.id) throw new Denied(422, `A patch cannot change resourceType or id (${w.type}/${w.id})`, "processing");
  }
  // The server keeps meta's version and time; any other meta (profile, tags) is part of the content.
  if (result.meta) {
    const { versionId: _v, lastUpdated: _l, source: _s, ...meta } = result.meta;
    if (Object.keys(meta).length) result.meta = meta; else delete result.meta;
  }
  w.resource = result;
  w.ifMatch = `W/"${cur.meta?.versionId}"`;
}

function provenance(target: string, activity: Operation, p: Principal, w?: Write, also?: string) {
  const extension = [
    ...(w?.patch ? [{ url: EXT.patch, extension: [
      { url: "format", valueCode: w.patch.format },
      { url: "document", valueString: JSON.stringify(w.patch.format === "json-patch" ? w.patch.ops : w.patch.parameters).slice(0, 100_000) },
    ] }] : []),
    // A uri, not a Reference: HAPI strips the version from stored references.
    ...(w?.restoreFrom ? [{ url: EXT.restoredFrom, valueUri: `${w.type}/${w.id}/_history/${w.restoreFrom}` }] : []),
  ];
  return {
    resourceType: "Provenance",
    ...(extension.length ? { extension } : {}),
    // HAPI rewrites target to the exact version this transaction writes, e.g. Task/x/_history/7.
    meta: { extension: [{ url: AUTO_VERSION, valueString: "target" }] },
    target: [{ reference: target }, ...(also ? [{ reference: also }] : [])],
    recorded: w?.transition?.recorded ?? p.time ?? new Date().toISOString(),
    // A transition names itself ("Resolve"), with a summary ("Resolve by Lloyd: Persuasive with Modification"); other writes are create or revise.
    activity: w?.transition ? { coding: [w.transition.coding], text: w.transition.text }
      : { coding: [operationCoding(activity)] },
    ...(w?.transition ? { reason: [{ text: w.transition.text }], entity: [{ role: "source", what: { reference: w.transition.also, display: "the transition's form, as answered" } }] } : {}),
    ...(w?.remap ? { reason: [{ text: `Workflow ${w.remap.workflow} changed: ${w.remap.from} moved to ${w.remap.to}` }] } : {}),
    // The acting user as author ("Anonymous": a public form answered without an account); a
    // token write adds the token's Device as performer, on the user's behalf.
    agent: [
      ...agents.provenanceAgents(p.practitioner, p.method, p.agent),
      // Publishing a page: everyone who contributed to the draft is an author of this version too.
      ...[...(w?.publishing?.contributors ?? []), ...(w?.coauthors ?? [])].filter((c) => c !== p.practitioner).map((c) => ({
        type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/provenance-participant-type", code: "author", display: "Author" }] }, who: { reference: `Practitioner/${c}` },
      })),
    ],
    // The engine preserves versioned source references. HAPI uses display text here.
    ...(w?.publishing ? { entity: [{ role: "source", what: rehearsal ? { reference: w.publishing.draft } : { display: `draft ${w.publishing.draft}` } }] } : {}),
    // A page operation says what it changed ("tick: …", "rename …").
    ...(w?.editing ? { reason: [{ text: w.editing.slice(0, 500) }] } : {}),
    // A restore names the version it brings back.
    ...(w?.restoreFrom ? { entity: [{ role: "source", what: { reference: `${w.type}/${w.id}/_history/${w.restoreFrom}`, display: `version ${w.restoreFrom}` } }] } : {}),
  };
}

/** Agent tokens: bearer verification, scope checks, Provenance agents and /auth/agent-tokens (src/agent/server.ts). */
const agents = agentAuth({
  // The pepper is SESSION_SECRET. In production without it, tokens are refused (a random
  // per-process pepper would silently kill every token on restart).
  upstream: UPSTREAM, pepper: process.env.SESSION_SECRET || (process.env.NODE_ENV === "production" ? undefined : SECRET), read, resolveForm, practitionerName,
  deny: (status, message, code) => new Denied(status, message, code),
});

/** Workflows (src/workflow/server.ts): trackers joined with their workflow and field set, the rules for them, and $transition, $create, $populate, $update-workflow. */
const workflowWrites = workflowCoordination();
const workflows = workflowServer({
  read, readCached, practitionerName, deny: (status, message, code, path) => new Denied(status, message, code, path),
  // $create, $transition and $update-workflow enter the queue before loading the workflow.
  send: (writes, p, single) => sendChecked(writes as Write[], p as Principal, single),
});
/**
 * A comment's sender and the people it mentions take part in its issue (the `involves` index): they
 * are added to the Task's issue-involved, in the same transaction. Into the Task's own write when the
 * transaction writes it (created with its comments, say), else as one more PUT of the Task (one per
 * issue, however many comments), which leaves its lastModified: a comment is not a change to the issue.
 */
async function involveInIssue(c: any, all: Write[], extra: Extra[]) {
  const about = String(c.partOf?.[0]?.reference ?? "");
  const people = commentPeople(c);
  if (!people.length || !(about.startsWith("Task/") || about.startsWith("urn:uuid:"))) return;
  const id = about.startsWith("Task/") ? about.slice(5).split("/")[0] : undefined;
  const written = all.find((x) => x.type === "Task" && x.resource && (id ? x.id === id : x.fullUrl === about));
  if (written) { addInvolved(written.resource, people); return; }
  if (!id) return;
  const queued = extra.find((x) => x.request.method === "PUT" && x.request.url === `Task/${id}` && x.resource);
  if (queued) { addInvolved(queued.resource, people); return; }
  const t = await readCached(`Task/${id}`, true);
  if (!t) return;
  // addInvolved assigns a new extension array. Preserve the previous Task for
  // cache invalidation, including its previous set of participants.
  const { meta, ...rest } = t;
  if (!addInvolved(rest, people)) return;
  extra.push({ resource: rest, request: { method: "PUT", url: `Task/${id}`, ifMatch: `W/"${meta.versionId}"` }, activity: "UPDATE", indexOnly: { type: "Task", method: "PUT", id, current: t } });
}

/** Check the writes and turn them into one transaction Bundle, with a Provenance for each create or update. */
async function buildTransaction(writes: Write[], p: Principal, fresh = false) {
  const who = p.practitioner, agent = p.agent;
  await Promise.all(writes.map(async (w) => {
    // The complete workflow scan already fetched this version, and HAPI
    // will check it at commit. Avoid a second 2,000 concurrent Task reads.
    if (w.remap && w.current?.meta?.versionId && w.ifMatch === `W/"${w.current.meta.versionId}"`) return;
    // Another worker may have committed a ballot revision while we waited
    // for the shared lock. Check the same fresh head as the ballot command.
    w.current = await current(w, fresh || !!w.ballot);
  }));
  // Creates get their urn:uuid up front, so writes the rules add can refer to them.
  for (const w of writes) if (w.method === "POST") w.fullUrl ??= `urn:uuid:${crypto.randomUUID()}`;
  const extra: Extra[] = [];
  for (const w of writes) { w.importer = p.method === "import"; w.time = p.time; }
  for (const w of writes) await check(w, who, writes, extra, agent);
  // "Via agent": Tasks, comments and responses written with a token name its Device; any other write clears it.
  const via = agent && { device: agent.device, label: agent.label };
  for (const r of [...writes.map((w) => w.resource), ...extra.filter((x) => !x.indexOnly).map((x) => x.resource)]) {
    if (r && VIA_TYPES.has(r.resourceType)) setVia(r, via);
    // Issues and forms carry all their text in the narrative, for `_text` (src/narrative.ts); pages get theirs in the Composition rule.
    stampNarrative(r);
  }
  const entry: any[] = writes.map((w) => ({
    ...(w.fullUrl ? { fullUrl: w.fullUrl } : {}),
    ...(w.resource ? { resource: w.resource } : {}),
    request: {
      method: w.method, url: w.id ? `${w.type}/${w.id}` : w.type,
      ...(w.createOnly ? { ifNoneMatch: "*" } : {}), ...(w.ifMatch ? { ifMatch: w.ifMatch } : {}), ...(w.ifNoneExist ? { ifNoneExist: w.ifNoneExist } : {}),
    },
  }));
  for (const [k, w] of writes.entries()) {
    if (w.method === "DELETE") {
      if (rehearsal) {
        // The native adapter pins the prior revision after locking the head.
        entry.push({ resource: provenance(entry[k].request.url, "DELETE", p, w), request: { method: "POST", url: "Provenance" } });
        continue;
      }
      // HAPI won't delete a resource that is still referenced, so its Provenance goes with it.
      const b = await fetch(`${UPSTREAM}/Provenance?target=${w.type}/${w.id}&_elements=id&_count=1000`, { headers: { accept: "application/fhir+json" } }).then((r) => r.json());
      for (const e of b.entry || []) entry.push({ request: { method: "DELETE", url: `Provenance/${e.resource.id}` } });
      continue;
    }
    if (w.method === "POST") entry[k].fullUrl ??= `urn:uuid:${crypto.randomUUID()}`;
    // A transition's record is covered by its Task's Provenance (a second target).
    if (w.recording) continue;
    const target = w.method === "POST" ? entry[k].fullUrl : `${w.type}/${w.id}`;
    entry.push({ resource: provenance(target, w.current ? "UPDATE" : "CREATE", p, w, w.transition?.also), request: { method: "POST", url: "Provenance" } });
  }
  // The proxy's own writes come after the caller's (whose entries are answered in order), each with its Provenance.
  for (const x of extra) {
    entry.splice(writes.length + extra.indexOf(x), 0, { ...(x.fullUrl ? { fullUrl: x.fullUrl } : {}), ...(x.resource ? { resource: x.resource } : {}), request: x.request });
    if (x.activity !== "DELETE" || rehearsal) entry.push({ resource: provenance(x.fullUrl ?? x.request.url, x.activity, p), request: { method: "POST", url: "Provenance" } });
  }
  const checked = writes.concat(extra.flatMap((x) => x.indexOnly ? [x.indexOnly] : []));
  return { tx: { resourceType: "Bundle", type: "transaction", entry }, checked, bumpsCounter: extra.some((x) => x.counter || x.indexOnly) };
}

/**
 * The patch in a PATCH body: a JSON Patch array (application/json-patch+json), or a FHIRPath
 * Patch Parameters (application/fhir+json). In a transaction a JSON Patch travels as a Binary
 * (contentType application/json-patch+json, data = base64 of the array), as FHIR specifies.
 */
function patchOf(body: any, contentType: string | undefined, inBundle = false): Patch {
  if (inBundle && body?.resourceType === "Binary") {
    if (!/json-patch/.test(body.contentType ?? "")) throw new Denied(415, `A PATCH entry's Binary must have contentType ${JSON_PATCH_TYPE}`, "not-supported");
    let ops: any;
    try { ops = JSON.parse(Buffer.from(body.data ?? "", "base64").toString("utf8")); } catch { throw new Denied(400, "The PATCH entry's Binary.data is not base64 of a JSON Patch array", "invalid"); }
    if (!Array.isArray(ops)) throw new Denied(400, "A JSON Patch is an array of operations", "invalid");
    return { format: "json-patch", ops };
  }
  if (Array.isArray(body)) {
    if (contentType && !/json-patch\+json|application\/json/.test(contentType)) throw new Denied(415, `A JSON Patch needs Content-Type: ${JSON_PATCH_TYPE}`, "not-supported");
    return { format: "json-patch", ops: body };
  }
  if (body?.resourceType === "Parameters") return { format: "fhirpath-patch", parameters: body };
  throw new Denied(415, `PATCH takes a JSON Patch (Content-Type: ${JSON_PATCH_TYPE}, an array of operations) or a FHIRPath Patch (a Parameters resource)${inBundle ? "; in a transaction the JSON Patch is a Binary" : ""}`, "not-supported");
}

/** A write from the browser: a single POST/PUT/DELETE/PATCH or a transaction Bundle. */
async function write(req: Request, path: string, json: any, p: Principal): Promise<Response> {
  const single = path !== "";
  let writes: Write[];
  if (!single) {
    if (req.method !== "POST" || json?.resourceType !== "Bundle") throw new Denied(403, `${req.method} to the server base is not allowed`);
    if (json.type !== "transaction") throw new Denied(400, "Only transaction Bundles are accepted", "invalid");
    writes = (json.entry || []).map((e: any) => {
      const method = e.request?.method;
      if (!["POST", "PUT", "DELETE", "PATCH"].includes(method)) throw new Denied(403, `Transaction entries must be POST, PUT, PATCH or DELETE (got ${method ?? "none"})`);
      if (/^Binary([/?]|$)/.test(e.request?.url ?? "")) throw new Denied(403, "Images are uploaded one at a time (POST /fhir/Binary), not inside a transaction");
      if (method === "PATCH") return { method: "PUT", ...parseUrl(method, e.request.url ?? ""), patch: patchOf(e.resource, e.resource?.resourceType === "Binary" ? e.resource.contentType : undefined, true), ifMatch: e.request.ifMatch };
      return { method, ...parseUrl(method, e.request.url ?? ""), resource: e.resource, ifMatch: e.request.ifMatch, ifNoneExist: e.request.ifNoneExist, fullUrl: e.fullUrl };
    });
  } else {
    if (!["POST", "PUT", "DELETE", "PATCH"].includes(req.method)) throw new Denied(405, `${req.method} is not supported`);
    const ifMatch = req.headers.get("if-match") ?? undefined;
    const lineage = req.headers.get("x-stoke-doc-lineage") ?? undefined;
    if (lineage && (req.method !== "PUT" || !LINEAGE_RE.test(lineage))) throw new Denied(400, "X-Stoke-Doc-Lineage: <lineage> goes with PUT Composition/<page id>-draft (8-64 letters, digits, - or _)", "invalid");
    if (req.method === "PATCH") writes = [{ method: "PUT", ...parseUrl("PATCH", path), patch: patchOf(json, req.headers.get("content-type") ?? undefined), ifMatch }];
    else {
      const method = req.method as Write["method"];
      const restoreFrom = req.headers.get("x-stoke-restore-from") ?? undefined;
      if (restoreFrom && (method !== "PUT" || !/^[0-9]{1,9}$/.test(restoreFrom))) throw new Denied(400, "X-Stoke-Restore-From: <versionId> goes with PUT Type/id", "invalid");
      writes = [{ method, ...parseUrl(method, path), resource: restoreFrom ? undefined : json, ifMatch, ifNoneExist: req.headers.get("if-none-exist") ?? undefined, restoreFrom, lineage }];
    }
  }
  const key = req.headers.get("idempotency-key");
  if (rehearsal && single && path === "Communication" && req.method === "POST" && key) {
    if (key.length > 255) throw new Denied(400, "Idempotency-Key is too long", "invalid");
    const digest = (input: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(input)).digest("hex");
    writes[0].commentReceipt = {
      operation: digest([p.practitioner, p.agent?.device, key]),
      digest: digest([json, writes[0].ifNoneExist]),
    };
  }
  const commit=()=>send(writes,p,single,req.headers.get("prefer") ?? undefined);
  return writes.some(w=>w.type==="Composition" && (!w.lineage || !w.ifMatch)) ? inTree(commit) : commit();
}

/** Check the writes, send them to HAPI as one transaction, and answer like the request would be answered. */
function send(writes: Write[], p: Principal, single: boolean, prefer?: string): Promise<Response> {
  const commit = () => sendChecked(writes, p, single, prefer);
  if (writes.some(w => w.type === "Basic" && (!w.resource || ["tracker", "workflow", "field-set"].includes(kindOf(w.resource) ?? ""))))
    return workflowWrites.definition(commit);
  if (writes.some(w => w.type === "Task" || w.type === "Communication")) return workflowWrites.issue(commit);
  return commit();
}

// Avoid a wave of losing transactions when several users need the same
// derived write. Queue locally before native cross-worker admission to keep
// a single popular key from exhausting the pool. If-Match remains authoritative.
const pendingWrites = new Map<string, Promise<void>>();
async function sendChecked(writes: Write[], p: Principal, single: boolean, prefer?: string): Promise<Response> {
  const keys = new Set<string>();
  for (const w of writes) {
    if (w.method !== "POST" || !w.resource) continue;
    if (w.type === "Task") {
      const id = taskTrackerId(w.resource);
      if (id) keys.add("Basic/" + id);
    }
    if (w.type === "Communication") {
      const task = /^Task\/[A-Za-z0-9.-]+/.exec(w.resource.partOf?.[0]?.reference)?.[0];
      if (task) keys.add(task);
    }
  }
  if (!keys.size) return commitChecked(writes, p, single, prefer);
  const previous = Promise.all(Array.from(keys, key => pendingWrites.get(key)));
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  for (const key of keys) pendingWrites.set(key, done);
  try {
    await previous;
    const commit = () => commitChecked(writes, p, single, prefer);
    return await (rehearsal ? rehearsal.coordinate(keys, commit) : commit());
  } finally {
    for (const key of keys) if (pendingWrites.get(key) === done) pendingWrites.delete(key);
    release();
  }
}

async function commitChecked(writes: Write[], p: Principal, single: boolean, prefer?: string): Promise<Response> {
  // HAPI externalizes a new Binary at STORAGE_PRECOMMIT_RESOURCE_CREATED.
  // Requesting its representation inside the transaction can try to read
  // the bytes before that hook runs (HAPI-1330). Keep Provenance atomic.
  const upload = single && writes[0]?.type === "Binary" && writes[0].method === "POST";
  const reply = upload ? "return=minimal" : single ? "return=representation" : prefer ?? "return=minimal";
  let r: Response, res: any, sent: any, checked: Write[] = [];
  for (let tries = 0; ; tries++) {
    const { tx, bumpsCounter, checked: c } = await buildTransaction(structuredClone(writes), p, tries > 0);
    sent = tx; checked = c;
    const receipt = single && writes[0].commentReceipt;
    r = rehearsal?.service && p.agent?.scope.kind === "draft"
      ? await rehearsal.saveAgentDraft(p.agent, tx)
      : await fetch(UPSTREAM, {
      method: "POST",
      headers: { "content-type": "application/fhir+json", accept: "application/fhir+json", prefer: reply,
        ...(rehearsal && writes[0]?.ballot ? rehearsal.ballotHeaders() : {}),
        ...(receipt ? {"x-stoke-comment-operation":receipt.operation, "x-stoke-comment-digest":receipt.digest} : {}) },
      body: JSON.stringify(tx),
    });
    res = await r.json();
    // A generated If-Match (counter, involvement index, unguarded patch or restore)
    // may have raced. Recompute from fresh reads using the ORIGINAL request so a
    // caller's own preconditions are always checked again, never advanced.
    const conflict = r.status === 409 || (rehearsal && r.status === 412);
    if (conflict && (bumpsCounter || writes.some((w) => !w.ifMatch && (w.patch || w.restoreFrom))) && tries < 6) {
      await Bun.sleep(Math.random() * 40 * (tries + 1)); // spread out writers racing for the same resource
      continue;
    }
    break;
  }
  const headers = new Headers({ "content-type": "application/fhir+json" });
  // HAPI's own failed JSON Patch test (HAPI-1272), should a patch ever reach it, is a conflict too.
  if (r.status === 400 && /HAPI-1272/.test(JSON.stringify(res))) return fhirResponse(res, 409, headers);
  if (!r.ok) return fhirResponse(res, r.status, headers);
  // The read cache forgets what this transaction may have changed before anyone hears back (read-your-writes).
  // A replay returns the original result. Its versions can be older than
  // the current heads and its generated transaction entries can differ.
  if (!r.headers.has("x-stoke-replayed")) {
    const changes=cacheWrites(sent,res,checked);
    cache.wroteResources(changes);
    updateViews(changes);
    live.committed(sent, res, p);
    if (single) primeCurrent(res.entry?.[0]?.resource);
  }
  for (const w of writes) if (w.type === "Binary" && w.method === "DELETE") binary.expunge(w.id!); // an undone upload leaves no bytes behind
  if (!single) {
    res.entry = res.entry?.slice(0, writes.length); // the caller's entries, in order; the Provenance stays on the server
    return fhirResponse(res, 200, headers);
  }
  // Answer a single write the way a plain POST/PUT/DELETE would be answered.
  const e = res.entry[0];
  if (upload && !e.resource) {
    const created = /(?:^|\/)Binary\/([A-Za-z0-9.-]+)\/_history\/([^/?]+)/.exec(e.response?.location ?? "");
    if (created) {
      const { contentType, securityContext } = sent.entry[0].resource;
      e.resource = { resourceType: "Binary", id: created[1], contentType, securityContext,
        meta: { versionId: created[2], lastUpdated: e.response.lastModified } };
    }
  }
  if (e.resource?.resourceType === "Binary") delete e.resource.data; // the caller has the bytes; answer with the id
  if (e.response?.location) headers.set("location", `${UPSTREAM}/${e.response.location}`);
  if (e.response?.etag) headers.set("etag", e.response.etag.startsWith("W/") ? e.response.etag : `W/"${e.response.etag}"`);
  if (e.response?.lastModified) headers.set("last-modified", new Date(e.response.lastModified).toUTCString());
  const body = e.resource ?? e.response?.outcome ?? null;
  const status = parseInt(e.response?.status) || 200;
  return fhirResponse(body, status === 204 && body ? 200 : status, headers);
}

/** Page outlines per space (GET Group/<id>/$outline), kept from the pages this proxy writes. */
const sharedReads = rehearsal?.sharedReads;
const outline = rehearsal?.publicOutline
  ? await import("./src/wiki/engineTree").then(({tree})=>({
      json:(id:string)=>tree(rehearsal.sharedReads.db,id),
      committed:(_written:any[],_deleted:string[])=>{} // Native writes replace outline terms atomically.
    }))
  : outlineService({ upstream: UPSTREAM });
/**
 * Everyone's name, login and avatar for the shell (GET Practitioner/$directory): about 2,000 accounts
 * on a mirrored server are two HAPI pages and 2 MB of JSON, so the proxy keeps the short form in
 * memory (dropped when an account is written here; re-read after DIRECTORY_MS for imports around it).
 */
const DIRECTORY_MS = 5 * 60_000;
// Synthetic ballot authority is independent of workspace visibility. These
// commands always use the public-only bridge, even for a private space manager.
const ballotDemo = process.env.STOKE_DEMO === "1";
const communityEnabled = rehearsal && ballotDemo && (await rehearsal.sharedReads.db`select exists
  (select from resource where scope='identity-directory' and not deleted) as installed`)[0].installed;
const accounts = accountResponses({
  ...(communityEnabled ? {"x-stoke-profiles":"1"} : {}),
  ...(ballotDemo ? {"x-stoke-ballots":"demo"} : {}),
  ...(githubEnabled ? {"x-stoke-github":"1"} : {}),
  ...(/^[0-9a-f]{16}$/.test(process.env.STOKE_BUILD_ID ?? "") ? {"x-stoke-build":process.env.STOKE_BUILD_ID!} : {}),
  "x-stoke-engine": rehearsal ? "native-postgres" : "upstream",
  ...(rehearsal?.service?.trackerIntake ? {"x-stoke-tracker-intake":"1"} : {}),
  ...(rehearsal?.service && rehearsal.issueDiscovery ? {"x-stoke-issue-discovery":"1"} : {}),
  ...(rehearsal?.service ? {"x-stoke-profile-roles":"1","x-stoke-scoped":"1","x-stoke-excerpts":"1","x-stoke-cursor-excerpts":"1","x-stoke-typed-elements":"1","x-stoke-payload-text":"1"} : {}),
  ...(rehearsal ? {"x-stoke-task-facets":"1","x-stoke-issue-filter":"1","x-stoke-bounded-search":"3"} : {}),
});
/** The last answer (served while a newer one is read) and the read in flight. */
let directory: { json?: string; at: number; pending?: Promise<string> } | undefined;
function directoryJson(): Promise<string> {
  const fresh = directory?.json !== undefined && Date.now() - directory.at < DIRECTORY_MS;
  if (fresh) return Promise.resolve(directory!.json!);
  if (!directory?.pending) {
    const pending = (async () => {
      let people:any[];
      if(sharedReads) {
        people=[];
        const {scanCurrent}=await import("./src/engine/current");
        await scanCurrent(sharedReads.db,sharedReads.access,"Practitioner",r=>people.push(r));
        people.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
      } else people=await scanAll("Practitioner?_count=1000&_elements=active,meta,name,photo,extension,telecom",read);
      return JSON.stringify(workspaceAccounts(people));
    })();
    const prev = directory?.json;
    directory = { json: prev, at: directory?.at ?? 0, pending };
    pending.then((json) => { if(directory?.pending===pending)directory = { json, at: Date.now() }; }, () => { if(directory?.pending===pending)directory = prev ? { json: prev, at: Date.now() } : undefined; });
  }
  // A stale answer now beats a fresh one later; the first one has to wait.
  return directory.json !== undefined ? Promise.resolve(directory.json) : directory.pending!;
}

/** Both successful local transactions and external writes reach the same
 * derived views. A missing patch body must be refreshed from HAPI. */
function updateViews(changes:CacheWrite[]){
  const written:any[]=[],deleted:string[]=[];
  for(const {type,id,after} of changes){
    if(type==="Practitioner"&&directory){directory=undefined}
    if(type!=="Composition"||!id)continue;
    if(!after)deleted.push(id);
    else if(after.resourceType==="Composition")written.push({...after,id});
    else readCached("Composition/"+id,true).then(r=>{if(r)outline.committed([r],[])},()=>{});
  }
  if(written.length||deleted.length)outline.committed(written,deleted);
}

/**
 * POST Composition/<id>/$publish [If-Match: the draft's version]: the page's next version is a
 * copy of its draft (title, sections, place in the tree). The draft is not touched: it stays the
 * shared working copy, so people editing it carry on undisturbed. The Provenance names the
 * publisher and the contributors to the reviewed draft. Answers with the page.
 */
async function publish(pageId: string, ifMatch: string | undefined, p: Principal, headers: Headers): Promise<Response> {
  if (!p.practitioner) throw new Denied(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before publishing", "login");
  const page = await read(`Composition/${pageId}`);
  if (!page || !isPageResource(page) || isDraft(page)) throw new Denied(404, `Composition/${pageId} is not a wiki page`, "not-found");
  const expected = headers.get("X-Stoke-Page-Version");
  if (expected && expected !== page.meta?.versionId) throw new Denied(409,"The published page changed. Review the latest version before publishing.","conflict");
  let summary: string;
  try { summary = decodeURIComponent(headers.get("X-Stoke-Change-Summary") ?? "").trim(); }
  catch { throw new Denied(400,"Invalid change summary encoding","invalid"); }
  if (summary.length > 240) throw new Denied(422,"Change summary exceeds 240 characters","invalid");
  const draft = await read(`Composition/${draftIdOf(pageId)}`);
  if (!draft) throw new Denied(409, `Composition/${pageId} has no draft to publish (write Composition/${draftIdOf(pageId)} first)`, "conflict");
  const v = ifMatch?.match(/^W\/"(.*)"$/)?.[1] ?? ifMatch;
  if (v && v !== draft.meta?.versionId) throw new Denied(409, `The draft has changed: version ${draft.meta?.versionId} is current, not ${v}`, "conflict");
  // The native adapter derives credit from pinned versions under the draft
  // lock. Only the HAPI bridge needs the older timestamp approximation.
  const since = new Date(page.meta?.lastUpdated ?? 0).toISOString();
  const provs = rehearsal ? [] : await readAll(`Provenance?target=Composition/${draft.id}&recorded=gt${encodeURIComponent(since)}&_elements=agent&_count=1000`);
  const contributors = [...new Set(provs.flatMap((r: any) => (r.agent || []).map((a: any) => refId(a.who?.reference, "Practitioner"))).filter(Boolean))] as string[];
  const res = await send([
    { method: "PUT", type: "Composition", id: pageId, resource: publishedFrom(page, draft, p.practitioner, undefined, summary), ifMatch: `W/"${page.meta.versionId}"`, publishing: { contributors, draft: `Composition/${draft.id}/_history/${draft.meta.versionId}` } },
  ], p, true);
  if (res.ok) {
    live.docs.published(`Composition/${draft.id}`); // co-editors count again from here
    if (!rehearsal && process.env.STOKE_KEEP_DRAFT_HISTORY !== "1") void pruneDraftHistory(draft); // after the answer: thousands of versions take seconds
  }
  return res;
}

/** Every resource a search finds, following HAPI's next links. */
async function readAll(path: string): Promise<any[]> {
  const out: any[] = [];
  let b = await read(path);
  for (let pages = 0; b && pages < 200; pages++) {
    for (const e of b.entry || []) if (e.search?.mode !== "include" && e.resource) out.push(e.resource);
    const next = b.link?.find((l: any) => l.relation === "next")?.url;
    b = next ? await read(next.replace(/^.*?\/fhir\/?/, "")) : undefined;
  }
  return out;
}

/**
 * After a publish: the draft's earlier versions are dropped from HAPI ($expunge with
 * expungePreviousVersions), keeping its current version, which the page now copies. A co-edited page
 * saves its draft every few seconds, so without this each session leaves thousands of versions. The
 * publish's Provenance has already named everyone who wrote the draft since the last publish; the
 * draft's own Provenance records stay. It runs after the publish is answered (340 versions took
 * ~0.5 s on the 2 vCPU clone); a failure is logged, never the publisher's problem.
 */
async function pruneDraftHistory(draft: any) {
  const t0 = performance.now();
  let total = 0;
  try {
    // In batches: HAPI loads the versions it expunges into its heap (8,572 in one call ran its 1 GB heap out).
    for (let round = 0; round < 1000; round++) {
      const r = await fetch(`${UPSTREAM}/Composition/${draft.id}/$expunge`, {
        method: "POST", headers: { "content-type": "application/fhir+json", accept: "application/fhir+json" },
        body: JSON.stringify({ resourceType: "Parameters", parameter: [{ name: "expungePreviousVersions", valueBoolean: true }, { name: "limit", valueInteger: EXPUNGE_BATCH }] }),
      });
      const out: any = await r.json().catch(() => undefined);
      if (!r.ok) { console.error(`publish: expunging the history of Composition/${draft.id} failed after ${total}: HTTP ${r.status} ${JSON.stringify(out?.issue?.[0]?.diagnostics ?? "").slice(0, 200)}`); break; }
      const n = Number(out?.parameter?.find((x: any) => x.name === "count")?.valueInteger ?? 0);
      total += n;
      if (n < EXPUNGE_BATCH) break;
    }
    // Its _history (and anything else about this draft) changes; the current version does not.
    cache.wroteResources([{ type: "Composition", id: draft.id, before: draft, after: draft }]);
    console.log(`publish: expunged ${total} earlier versions of Composition/${draft.id} in ${Math.round(performance.now() - t0)} ms`);
  } catch (e) {
    console.error(`publish: expunging the history of Composition/${draft.id} failed after ${total}: ${(e as Error)?.message}`);
  }
}
/** Versions per $expunge call. */
const EXPUNGE_BATCH = 500;

/** Page blocks: what the proxy derives from a page's Markdown on every write (src/blocks/stamp.ts). */
// Its lookups (the template, linked pages and forms, accounts) come through the read cache: it runs on every
// draft save too ($render?draft=true reads draft properties), so it must not cost HAPI reads each time.
let handleIndex: {source:string; lookup:ReturnType<typeof accountHandles>} | undefined;
const stampPage = pageStamper((path) => readCached(path),async()=>{
  const source = await directoryJson();
  if (handleIndex?.source !== source) handleIndex = {source,lookup:accountHandles(JSON.parse(source))};
  return handleIndex.lookup;
});

/**
 * Reads for $render, as any reader: through the read cache, like a GET from the browser. The
 * accounts and spaces it needs are read the same way (one search each, cached until a write).
 */
const renderIO: IO = {
  async union(branches,sort,count) { return (await orSearch(renderIO,branches,sort,count,0)).bundle; },
  async get(path: string) {
    const deps = cacheOn ? depsOf(path) : undefined;
    const load = async () => { const r = await fetch(`${UPSTREAM}/${path}`, { headers: { accept: "application/fhir+json", "cache-control": "no-cache" } }); return { status: r.status, headers: [] as [string, string][], body: await r.text() }; };
    // The proxy's own key space (browser answers under the same path are kept gzipped).
    const v = deps ? (await cache.get(`internal\n${path}`, deps, load)).value : await load();
    if (v.status >= 400) throw new Error(`${path}: HTTP ${v.status}`);
    return JSON.parse(v.body ?? "null");
  },
};

/**
 * GET or POST Composition/<id>/$render[?draft=true]: the page's live lists and transclusions,
 * resolved by the same code the browser runs (src/blocks/render.ts), as the caller sees them.
 * Answers a Parameters: one `embed` per list (kind, the query as written, each FHIR search run,
 * total, truncated, columns, rows with each cell's text) and one `transclusion` per ![[…]] (the
 * reference, the page it resolved to, the section's Markdown, or why it is missing).
 */
async function renderPage(pageId: string, draft: boolean, p: Principal): Promise<Response> {
  const scoped = rehearsal?.service && rehearsal.pageReads(rehearsal.service,p.practitioner);
  const io = scoped?.io ?? renderIO;
  const catalog = scoped?.all ?? renderIO.get;
  const c = await io.get(`Composition/${draft ? draftIdOf(pageId) : pageId}`).catch(() => undefined);
  if (!c || !isPageResource(c)) throw new Denied(404, `Composition/${pageId}${draft ? " has no draft" : " is not a wiki page"}`, "not-found");
  const [groups, practs, trackers] = await Promise.all([
    catalog(`Group?identifier=${encodeURIComponent(SYS_SPACE_KEY + "|")}&_count=500`),
    catalog(`Practitioner?_elements=id,name,extension&_count=${scoped ? 1000 : 2000}`),
    catalog(TRACKERS_QUERY),
  ]);
  const users = (practs.entry || []).map((e: any) => ({ id: e.resource.id, name: e.resource.name?.[0]?.text ?? e.resource.id, login: (e.resource.extension || []).find((x: any) => x.url === EXT.githubLogin)?.valueString }));
  const page = compositionToPage(c);
  const ctx = { nativeFilter: !!rehearsal, page: { id: page.draftOf ?? page.id, space: page.space, links: pageLinksOf(c) }, spaces: spacesFromGroups((groups.entry || []).map((e: any) => e.resource)), trackers: joinTrackers((trackers.entry || []).map((e: any) => e.resource)).trackers, users, me: p.practitioner };
  const out = await renderBlocks(compositionMarkdown(c), c, ctx, io);
  const str = (name: string, v?: string) => (v == null ? [] : [{ name, valueString: v }]);
  return fhirResponse({
    resourceType: "Parameters",
    parameter: [
      { name: "page", valueReference: { reference: `Composition/${c.id}`, display: c.title } },
      ...out.embeds.map(({ embed, result }) => ({
        name: "embed", part: [
          { name: "kind", valueCode: embed.kind }, ...str("query", embed.body),
          ...(result.followed ? [
            { name: "view", valueReference: { reference: "Basic/" + result.followed.id + "/_history/" + result.followed.version, display: result.followed.title } },
            ...str("effectiveQuery", result.followed.query),
          ] : []),
          ...result.searches.map((s) => ({ name: "search", valueString: `${publicBase()}/fhir/${s}` })),
          { name: "total", valueInteger: result.total }, ...(result.approximate?[{name:"totalIsLowerBound",valueBoolean:true}]:[]), { name: "truncated", valueBoolean: result.truncated }, { name: "pageSize", valueInteger: embed.limit ?? PAGE_SIZE },
          ...str("error", result.error), ...result.notes.map((n) => ({ name: "note", valueString: n })),
          ...result.columns.map((col) => ({ name: "column", valueString: col.label })),
          ...result.rows.map((row) => ({ name: "row", part: [
            { name: "resource", valueReference: { reference: row.ref } }, { name: "link", valueString: `${publicBase()}${row.href}` },
            ...result.columns.map((col) => ({ name: "cell", part: [{ name: "column", valueString: col.label }, { name: "text", valueString: row.cells[col.id]?.text ?? "" }, ...(row.cells[col.id]?.problem ? [{ name: "problem", valueString: row.cells[col.id]!.problem }] : [])] })),
          ] })),
        ],
      })),
      ...out.transclusions.map((t) => ({
        name: "transclusion", part: [
          { name: "ref", valueString: t.ref }, ...(t.target ? [{ name: "target", valueReference: { reference: t.target, display: t.title } }] : []),
          ...(t.markdown != null ? [{ name: "markdown", valueMarkdown: t.markdown }] : []), ...str("missing", t.missing),
        ],
      })),
      ...(out.skipped ? [{ name: "note", valueString: `${out.skipped} more lists were not run (at most 12 per page)` }] : []),
    ],
  }, 200, new Headers({ "content-type": "application/fhir+json", "cache-control":"private, no-store" }));
}
const pageLinksOf = (c: any) => (c?.extension || []).filter((e: any) => e.url === EXT.link).map((e: any) => ({
  type: e.extension?.find((x: any) => x.url === "type")?.valueCode ?? "", target: e.extension?.find((x: any) => x.url === "target")?.valueReference?.reference ?? "", text: e.extension?.find((x: any) => x.url === "text")?.valueString,
}));

/** A section tree with one Markdown edit applied to the first section it changes. */
function editSections(sections: any[], edit: (md: string) => string | undefined): any[] | undefined {
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const md = (s.extension || []).find((e: any) => e.url === EXT_PAGE.markdown)?.valueMarkdown;
    const next = md != null ? edit(md) : undefined;
    if (next != null && next !== md) {
      const copy = structuredClone(sections);
      copy[i].extension = copy[i].extension.map((e: any) => (e.url === EXT_PAGE.markdown ? { ...e, valueMarkdown: next } : e));
      return copy;
    }
    if (s.section) { const sub = editSections(s.section, edit); if (sub) { const copy = structuredClone(sections); copy[i].section = sub; return copy; } }
  }
}
/** Every section's Markdown edited (for renames, which may touch many lines). */
function editAllSections(sections: any[], edit: (md: string) => string): any[] {
  return sections.map((s) => ({
    ...s,
    ...(s.extension ? { extension: s.extension.map((e: any) => (e.url === EXT_PAGE.markdown ? { ...e, valueMarkdown: edit(e.valueMarkdown ?? "") } : e)) } : {}),
    ...(s.section ? { section: editAllSections(s.section, edit) } : {}),
  }));
}
const paramOf = (body: any, name: string) => (body?.parameter || []).find((x: any) => x.name === name);

// Serialize changes to tree edges across the proxy. Version guards alone
// cannot prevent two concurrent requests making A and B each other's parent.
let treeTail = Promise.resolve();
function inTree<T>(fn:()=>Promise<T>):Promise<T>{
  const next=treeTail.then(fn);
  treeTail=next.then(()=>{},()=>{});
  return next;
}

async function archivePage(id:string,restore:boolean,body:any,p:Principal,match:string|null) {
  if(!p.practitioner)throw new Denied(401,"Sign in to organize pages","login");
  if(!match)throw new Denied(428,"Supply If-Match with the version you reviewed","required");
  const current=await read("Composition/"+id);
  if(!current||isDraft(current)||pageTypeOf(current)!=="wiki-page"||!["final","amended"].includes(current.status))
    throw new Denied(404,"Choose a published page","not-found");
  if(match!=='W/"'+current.meta.versionId+'"')throw new Denied(409,"The page changed. Reload to review it.","conflict");
  if(restore ? archiveRoot(current)!==id : !!archiveRoot(current))
    throw new Denied(409,"Choose the root of the branch in its current state.","conflict");
  const subject=current.subject.reference;
  if(body?.resourceType!=="Parameters"||!Array.isArray(body.parameter)||body.parameter.length!==1||
    body.parameter[0]?.name!=="count"||!Number.isSafeInteger(body.parameter[0].valueInteger))
    throw new Denied(422,"Supply the reviewed branch size as count (valueInteger).","invalid");
  const rows=await scanAll("Composition?subject="+subject+"&status=final,amended&"+
    (restore?"category=archived&":"category:not=archived&")+"_elements=id,type,status,title,category,extension,meta&_count=500",read);
  const ids=restore ? new Set<string>(rows.filter(c=>archiveRoot(c)===id).map(c=>c.id)) :
    branchIds(rows.map(outlineRow).filter((r):r is OutlineRow=>!!r),id);
  const count=paramOf(body,"count")?.valueInteger;
  if(!ids.has(id)||count!==ids.size)throw new Denied(409,"Review the branch again. It contains "+ids.size+" published pages.","conflict");
  const versions=new Map(rows.map(r=>[r.id,r.meta?.versionId]));
  const list=[...ids];
  const writes:Write[]=[];
  for(let i=0;i<list.length;i+=25){
    const batch=list.slice(i,i+25);
    const pages=await scanAll("Composition?_id="+batch.join(",")+"&_count=25",read);
    if(pages.length!==batch.length)throw new Denied(409,"A page was removed. Reload the branch.","conflict");
    for(const r of pages){
      const {meta,...data}=r;
      if(r.subject?.reference!==subject || !ids.has(r.id) || archiveRoot(r)!==(restore?id:undefined) ||
         meta.versionId!==(r.id===id?current.meta.versionId:versions.get(r.id)))
        throw new Denied(409,"The branch changed. Review it again.","conflict");
      writes.push({method:"PUT",type:"Composition",id:r.id,resource:archivedAs(data,restore?undefined:id),
        ifMatch:'W/"'+meta.versionId+'"',archiving:true,placing:true,editing:(restore?"Restore":"Archive")+" branch Composition/"+id});
    }
  }
  const res=await send(writes,p,false);
  if(!res.ok)return res;
  return fhirResponse(await read("Composition/"+id),200,new Headers({"content-type":"application/fhir+json"}));
}

async function movePage(id:string,body:any,p:Principal,match:string|null) {
  if(!p.practitioner)throw new Denied(401,"Sign in to move a page","login");
  if(body?.resourceType!=="Parameters"||!Array.isArray(body.parameter)||body.parameter.some((arg:any)=>!arg?.name))throw new Denied(400,"Supply move Parameters","invalid");
  if(!match)throw new Denied(428,"Supply If-Match with the version you reviewed","required");
  const parent=paramOf(body,"parent")?.valueReference?.reference;
  const root=paramOf(body,"root")?.valueBoolean===true;
  const before=paramOf(body,"before")?.valueReference?.reference;
  const last=paramOf(body,"last")?.valueBoolean===true;
  const valid=(s:unknown)=>typeof s==="string" && /^Composition\/[\w.-]{1,64}$/.test(s);
  if((paramOf(body,"before") && !before) || (paramOf(body,"parent") && !parent) ||
    (paramOf(body,"last") && !last) || (paramOf(body,"root") && !root) ||
    root===!!parent || (parent&&!valid(parent)) || (before&&(!valid(before)||last)) ||
    body.parameter.some((v:any)=>!["parent","root","before","last","space","preview","review"].includes(v?.name)) ||
    new Set(body.parameter.map((v:any)=>v.name)).size!==body.parameter.length)
    throw new Denied(422,"Choose a parent or root and optionally a before sibling or last position","invalid");
  const current=await read("Composition/"+id);
  if(!current||!outlineRow(current)||pageTypeOf(current)!=="wiki-page")throw new Denied(404,"Choose a published page","not-found");
  if(match!==`W/"${current.meta.versionId}"`)throw new Denied(409,"The page changed. Review its current location.","conflict");
  const group=refId(current.subject.reference,"Group")!;
  const destination=paramOf(body,"space")?.valueReference?.reference;
  const preview=paramOf(body,"preview")?.valueBoolean===true;
  const review=paramOf(body,"review")?.valueString;
  if(paramOf(body,"space") && !/^Group\/[A-Za-z0-9.-]{1,64}$/.test(destination??""))
    throw new Denied(422,"Choose a destination Group.","invalid");
  const target=destination?refId(destination,"Group")!:group;
  const transfer=target!==group;
  if((paramOf(body,"preview")||paramOf(body,"review")) && !transfer)
    throw new Denied(422,"Supply a different space to review a transfer.","invalid");
  if(transfer){
    const g=await readCached(destination);
    if(!g?.identifier?.some((i:any)=>i.system===SYS_SPACE_KEY))throw new Denied(422,"Choose a space.","invalid");
  }
  const rows:OutlineRow[]=JSON.parse(await outline.json(target));
  const snapshot=new Map(rows.map(r=>[r.id,r]));
  let plan:Placement[];
  try{plan=placements(transfer?[...rows,outlineRow(current)!]:rows,id,refId(parent,"Composition"),last?"":refId(before,"Composition"))}
  catch(e){throw new Denied(422,(e as Error).message,"invalid")}
  const children=transfer?await descendants(id,read):new Map<string,string>();
  for(const [child,parent] of children)plan.push({id:child,parent});
  const writes:Write[]=[];
  for(let i=0;i<plan.length;i+=20){
    const batch=plan.slice(i,i+20);
    const ids=batch.flatMap(r=>[r.id,draftIdOf(r.id)]);
    const result=await read("Composition?_id="+ids.join(",")+"&_count="+ids.length);
    if(!result || result.link?.some((l:any)=>l.relation==="next"))throw new Denied(409,"Could not load every affected page. Try again.","conflict");
    const found=new Map<string,any>((result.entry||[]).map((e:any)=>[e.resource.id,e.resource]));
    for(const loc of batch){
      const page=found.get(loc.id);
      const child=children.has(loc.id);
      const moving=transfer&&(loc.id===id||child);
      const expected=moving?current.subject.reference:"Group/"+target;
      const prior=loc.id===id?outlineRow(current):snapshot.get(loc.id);
      const actual=outlineRow(page);
      if(!page||page.subject?.reference!==expected||isDraft(page)||
        (child?compositionToPage(page).parent!==loc.parent:
          !actual||!prior||actual.parent!==prior.parent||actual.order!==prior.order||actual.title!==prior.title)||
        (loc.id===id && page.meta.versionId!==current.meta.versionId))
        throw new Denied(409,"The tree changed. Reload the page and try again.","conflict");
      if(child)loc.order=compositionToPage(page).order;
      for(const r of [page,found.get(draftIdOf(loc.id))]){
        if(!r)continue;
        if(r!==page && (compositionToPage(r).draftOf!==loc.id||r.subject?.reference!==expected))
          throw new Denied(409,"Draft identity conflict","conflict");
        const {meta,...data}=r;
        const resource=placed(data,loc);
        if(moving)resource.subject={reference:destination};
        writes.push({method:"PUT",type:"Composition",id:r.id,resource,
          ifMatch:`W/"${meta.versionId}"`,placing:true,transferring:moving,
          editing:moving?`Move branch Composition/${id} from Group/${group} to ${destination} under ${parent||"space root"}`:
          loc.id===id?`Move under ${parent||"space root"}${before?" before "+before:last?" at end":""}`:"Keep sibling order while placing Composition/"+id});
      }
    }
  }
  if(transfer){
    const summary=transferSummary(writes.filter(w=>w.transferring).map(w=>w.resource),rows);
    const fingerprint=sign("branch-move:"+JSON.stringify([id,destination,parent,before,last,summary,
      writes.map(w=>[w.id,w.ifMatch,w.resource.extension?.find((e:any)=>e.url===EXT_PAGE.order)?.valueDecimal]).sort()]));
    if(preview){
      // Check every affected resource, including reorder writes in the destination.
      if(p.agent) for(const w of writes){
        w.current=await read("Composition/"+w.id);
        await agents.checkScope(w,writes,p.agent);
      }
      return fhirResponse({resourceType:"Parameters", parameter:[
        {name:"review",valueString:fingerprint},
        ...(["pages","archived","preliminary","drafts"] as const).map(name=>({name,valueInteger:summary[name]})),
        ...summary.warnings.map(valueString=>({name:"warning",valueString}))
      ]},200,new Headers({"content-type":"application/fhir+json"}));
    }
    if(!review || review!==fingerprint)throw new Denied(409,"Review the latest branch and destination before moving.","conflict");
  }
  const res=await send(writes,p,false);
  if(!res.ok)return res;
  return fhirResponse(await read("Composition/"+id),200,new Headers({"content-type":"application/fhir+json"}));
}

/**
 * POST Composition/<id>/$tick { item: <action item id>, done: true|false }: tick (or untick) one
 * action item's box from the reader view. The page's Markdown is the source, so this rewrites that
 * one line's box: in the published page (a new version, under the normal rules; the Provenance says
 * what was ticked) and in the draft's line for the same item, found by its id (stable across text
 * edits), so an editor's rewording is kept and the tick survives the next publish; one transaction.
 * The draft write is an ordinary draft PUT without a co-editing lineage, so open editors merge it as
 * an outside change (3-way). An item deleted from the draft leaves the draft alone; the Provenance
 * says so. The answer is the page; `x-stoke-tick-draft` says what happened to the draft (ticked,
 * unchanged, missing: the draft no longer has the item, none: no draft).
 */
async function tickItem(pageId: string, body: any, p: Principal): Promise<Response> {
  if (!p.practitioner) throw new Denied(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before ticking an item", "login");
  const item = paramOf(body, "item")?.valueString, done = paramOf(body, "done")?.valueBoolean;
  if (!item || typeof done !== "boolean") throw new Denied(400, "$tick takes a Parameters with item (valueString: the action item's id) and done (valueBoolean)", "invalid");
  const page = await read(`Composition/${pageId}`);
  if (!page || !isPageResource(page) || isDraft(page)) throw new Denied(404, `Composition/${pageId} is not a wiki page`, "not-found");
  const it = actionsOf(page).find((x) => x.id === item);
  if (!it) throw new Denied(404, `Composition/${pageId} has no action item ${item}`, "not-found");
  const updateBox = (sections: any[], text: string) => {
    // Never guess between a roster entry and a task, or duplicate labels
    // in adjacent cells. Ask the editor to distinguish them in the source.
    let count = 0;
    editSections(sections, md => {
      count += checklistItems(md, () => undefined).filter(it => it.text === text).length;
      return undefined;
    });
    if (count !== 1) throw new Denied(409, "This checkbox cannot be uniquely identified. Edit it directly on the page.", "conflict");
    return editSections(sections, md => tickInMarkdown(md, text, done));
  };
  const nextPage = updateBox(page.section || [], it.text);
  // The draft's line for this item, by id: the ids are re-derived from the draft's Markdown against
  // the ones stored on it, so a line edited since (even after its last save) still matches.
  const draft = await read(`Composition/${draftIdOf(pageId)}`);
  const di = draft && actionsOf(await stampPage(structuredClone(draft), draft)).find((x) => x.id === item);
  const nextDraft = di && updateBox(draft.section || [], di.text);
  const draftState = !draft ? "none" : !di ? "missing" : nextDraft ? "ticked" : "unchanged";
  const what = `${done ? "tick" : "untick"}: ${it.text}${draftState === "missing" ? " (the draft no longer has this item; left alone)" : ""}`;
  const writes: Write[] = [];
  if (nextPage) { const { meta: _m, ...rest } = page; writes.push({ method: "PUT", type: "Composition", id: pageId, resource: { ...rest, section: nextPage }, ifMatch: `W/"${page.meta.versionId}"`, editing: what }); }
  if (nextDraft) { const { meta: _m, ...rest } = draft; writes.push({ method: "PUT", type: "Composition", id: draft.id, resource: { ...rest, section: nextDraft }, ifMatch: `W/"${draft.meta.versionId}"`, editing: what }); }
  const headers = () => new Headers({ "content-type": "application/fhir+json", "x-stoke-tick-draft": draftState });
  if (!writes.length) return fhirResponse(page, 200, headers());
  const res = await send(writes, p, false);
  if (!res.ok) return res;
  return fhirResponse(await read(`Composition/${pageId}`), 200, headers());
}

/**
 * POST Composition/<id>/$rename, one transaction:
 *   { property: <old key>, to: <new key> }  on a template: renames the declared key there and on
 *       every page made from it (published version and draft);
 *   { title: <old title> }                  on a page: rewrites [[old title…]] and ![[old title…]]
 *       to the page's current title on every page that refers to it (Composition?link-target=).
 * Answers with the number of pages changed.
 */
async function renamePages(id: string, body: any, p: Principal): Promise<Response> {
  if (!p.practitioner) throw new Denied(401, "Choose an account (X-Stoke-Acting-As: <Practitioner id>) before renaming", "login");
  const c = await read(`Composition/${id}`);
  if (!c || !isPageResource(c) || isDraft(c)) throw new Denied(404, `Composition/${id} is not a wiki page`, "not-found");
  const prop = paramOf(body, "property")?.valueString, to = paramOf(body, "to")?.valueString, title = paramOf(body, "title")?.valueString;
  let targets: any[] = [], edit: (md: string) => string, what: string;
  const search = async (q: string) => ((await read(q))?.entry || []).map((e: any) => e.resource);
  if (prop && to) {
    if (pageTypeOf(c) !== "wiki-template") throw new Denied(422, "Renaming a property is done on the template that declares it", "invalid");
    const pages = await search(`Composition?from-template:below=${encodeURIComponent(`Composition/${id}/_history/`)}&_count=500`);
    const drafts = pages.length ? await search(`Composition?_id=${pages.map((x: any) => draftIdOf(x.id)).join(",")}&_count=500`) : [];
    const tplDraft = await read(`Composition/${draftIdOf(id)}`);
    targets = [c, ...(tplDraft ? [tplDraft] : []), ...pages, ...drafts];
    edit = (md) => renamePropLabel(md, prop, to);
    what = `rename property ${prop} to ${to}`;
  } else if (title) {
    const refs = await search(`Composition?link-target=Composition/${id}&_count=500`);
    targets = refs.filter((x: any) => x.id !== id);
    edit = (md) => renameRefs(md, title, c.title);
    what = `rewrite references to “${title}” as “${c.title}”`;
  } else throw new Denied(400, "$rename takes property and to (on a template), or title (the page's old title)", "invalid");
  const writes: Write[] = [];
  // Drafts copy their page's from-template, so the search may find one twice.
  targets = [...new Map(targets.map((t) => [t.id, t])).values()];
  for (const t of targets) {
    const next = editAllSections(t.section || [], edit);
    if (JSON.stringify(next) === JSON.stringify(t.section || [])) continue;
    const { meta: _m, ...rest } = t;
    writes.push({ method: "PUT", type: "Composition", id: t.id, resource: { ...rest, section: next }, ifMatch: `W/"${t.meta.versionId}"`, editing: what });
  }
  if (writes.length) { const res = await send(writes, p, false); if (!res.ok) return res; }
  return fhirResponse({ resourceType: "Parameters", parameter: [{ name: "changed", valueInteger: writes.length }] }, 200, new Headers({ "content-type": "application/fhir+json" }));
}

/** Send a FHIR response to the browser, with server URLs rewritten to point back through this proxy. */
function fhirResponse(body: any, status: number, headers = new Headers()) {
  const out = new Headers();
  headers.forEach((v, k) => out.set(k, v.replace(UPSTREAM, `${publicBase()}/fhir`)));
  out.set("access-control-allow-origin", "*");
  out.set("access-control-expose-headers", "etag, location, content-location, last-modified");
  out.set("x-content-type-options", "nosniff");
  const text = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
  return new Response(text.replaceAll(UPSTREAM, `${publicBase()}/fhir`), { status, headers: out });
}

/** Request bodies in memory at once, all requests together (see bodyBudget). */
const bodies = bodyBudget(Number(process.env.STOKE_BODY_BUDGET ?? 64_000_000));

/** A search too long for a URL. At most this much form body. */
const MAX_SEARCH_BODY = 1_000_000;
const SEARCH_POST = /^\/fhir\/[A-Z][A-Za-z]+\/_search$/;
const SCOPED_SEARCH_POST = /^\/fhir\/(?:[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}\/(?:[A-Z][A-Za-z]+|\*)\/)?_search$/;
/**
 * Route type, system and compartment forms through the identical GET path.
 * The caller's headers alone identify the principal. Form fields are search
 * parameters, even if a field happens to be named like a header.
 */
async function searchByPost(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (req.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") return fhirResponse(outcome("not-supported", "POST _search takes a form body (application/x-www-form-urlencoded)"), 415, new Headers({ "content-type": "application/fhir+json" }));
  if (Number(req.headers.get("content-length") ?? 0) > MAX_SEARCH_BODY) return fhirResponse(outcome("too-costly", `A search body is limited to ${MAX_SEARCH_BODY} bytes`), 413, new Headers({ "content-type": "application/fhir+json" }));
  const text = await req.text();
  if (text.length > MAX_SEARCH_BODY) return fhirResponse(outcome("too-costly", `A search body is limited to ${MAX_SEARCH_BODY} bytes`), 413, new Headers({ "content-type": "application/fhir+json" }));
  const params = new URLSearchParams(url.search);
  for (const [k, v] of new URLSearchParams(text)) params.append(k, v);
  const headers = new Headers();
  for (const h of ["accept", "accept-encoding", "cache-control", "prefer", "authorization", "x-stoke-acting-as", "x-stoke-time", "cookie", "x-forwarded-for"]) { const v = req.headers.get(h); if (v !== null) headers.set(h, v); }
  const path = url.pathname.slice(0, -"/_search".length);
  return proxyRequest(new Request(`${url.origin}${path}?${params}`, { method: "GET", headers, signal: req.signal }));
}

async function proxy(req: Request): Promise<Response> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return proxyRequest(req);
  if (req.method === "POST") {
    const path = new URL(req.url).pathname;
    if (SEARCH_POST.test(path) || (rehearsal?.service && SCOPED_SEARCH_POST.test(path))) return searchByPost(req);
  }
  // A write's body share is held until it has been answered (parsing and sending copy it).
  const lease = bodies.lease();
  try { return await proxyRequest(req, lease); } finally { lease.release(); }
}

async function proxyRequest(req: Request, lease?: BodyLease): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers": "accept, content-type, if-match, if-none-match, if-none-exist, x-stoke-collection-version, prefer, cache-control, x-stoke-acting-as, x-stoke-restore-from, x-stoke-doc-lineage, authorization, last-event-id",
      "access-control-expose-headers": "etag, location, content-location, last-modified",
      "access-control-max-age": "86400",
    } });
  }
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/fhir\/?/, "") + url.search;
  const refuse = (status: number, code: string, text: string, path?: string) => fhirResponse(outcome(code, text, path), status, new Headers({ "content-type": "application/fhir+json" }));
  const pageOp = /^Composition\/([A-Za-z0-9.-]{1,64})\/\$(render|tick|rename|move|archive|restore)(?:\?(.*))?$/.exec(url.pathname.replace(/^\/fhir\/?/, "") + url.search);
  // Tokens travel only in the Authorization header, never in a URL (where logs and Referer keep them).
  if (/jft_|access_token=/i.test(decodeURIComponent(url.search))) return refuse(400, "security", "Send agent tokens only in the Authorization header, never in the URL");
  // The isolated mixed workspace uses authority records for scoped tokens.
  // Never fall through to a public cache or the demo account on a bad grant.
  const scoped = rehearsal?.service;
  // Keep anonymous and demo-account batches on the same native routes as
  // their standalone GETs. Other resource types can have a dedicated proxy.
  const scopedGet = (pathname: string) => rehearsal!.scopedGet(pathname);
  // Steward-only operations appear in private, viewer-specific metadata.
  const operationPath = url.pathname.slice("/fhir/".length);
  if (scoped && ((req.method === "GET" && operationPath === "metadata") ||
      (scoped.contactsEnabled && (contactPath.test(operationPath) || reviewPath.test(operationPath) ||
        unitHomePath.test(operationPath) || membershipPath.test(operationPath))))) {
    const { signed, actor, method } = stewardClaim(req);
    if (req.method === "POST") {
      const payload = await readLimited(req, 16384, lease);
      if ("refused" in payload) return refuse(413, "too-costly", "Request body too large");
      req = new Request(req.url, { method: "POST", headers: req.headers, body: payload.text, signal: req.signal });
    }
    const result = await scoped.handle(req, actor, method, signed?.githubId);
    if (result.ok && req.method === "POST") {
      if (unitHomePath.test(operationPath)) cache.wrote(["Organization", "Group", "Provenance"]);
      if (membershipPath.test(operationPath)) cache.wrote(["PractitionerRole", "Provenance"]);
    }
    return result;
  }
  // Draft credentials are separate from issue delegation. Never resolve
  // a browser claim or inherit the owner's private reads for an embed.
  if (scoped && req.headers.has("authorization") && /^Composition(?:\/|$)/.test(operationPath)) {
    try {
      const editing = operationPath.endsWith("/$edit-draft") && !url.search && (req.method === "GET" || req.method === "POST");
      const input = editing && req.method === "POST" ? await readLimited(req, 512_000, lease) : undefined;
      if (input && "refused" in input) return refuse(413, "too-costly", "Edit a shorter passage");
      const editPage = editing ? /^Composition\/([a-zA-Z0-9.-]{1,64})\/\$edit-draft$/.exec(operationPath)?.[1] : undefined;
      const grant = await scoped.draftAgent(req, editPage);
      if (editing && !grant) return refuse(403, "forbidden", "A draft grant is required");
      if (grant && grant.agent.scope.kind === "draft") {
        const page = "Composition/" + grant.agent.scope.id;
        const draft = "Composition/" + draftIdOf(grant.agent.scope.id);
        if (editing && operationPath === page + "/$edit-draft") {
          const principal = {practitioner:grant.practitioner, method:grant.method, agent:grant.agent, tokenId:grant.agent.token};
          if (input) {
            const why = await mayWriteDoc(principal, draft, true);
            if (why) return refuse(403, "forbidden", why);
          }
          return await editDraft(live.docs, principal, grant.snapshot, input?.text, (body, headers) =>
            write(new Request(req.url, {method:"PUT", headers}), draft, body, principal));
        }
        if (req.method === "GET") {
          if (operationPath === page + "/$render" && (!url.search || url.search === "?draft=true"))
            return await renderPage(grant.agent.scope.id, url.searchParams.get("draft") === "true", {});
          if ((!url.search && (operationPath === page || operationPath === draft)) ||
              (operationPath === "Composition" && url.searchParams.size === 1 &&
                url.searchParams.get("_id") === draftIdOf(grant.agent.scope.id))) {
            const headers = new Headers(req.headers);
            headers.delete("authorization");
            return await scoped.handle(new Request(req.url, {headers, signal:req.signal}));
          }
        }
        if (req.method !== "PUT" || operationPath !== draft || url.search ||
            ["x-stoke-time", "x-stoke-doc-lineage", "x-stoke-restore-from", "if-none-exist"].some(h => req.headers.has(h)))
          return refuse(403, "forbidden", "This token can only save its shared draft");
        const payload = await readLimited(req, MAX_BODY, lease);
        if ("refused" in payload) return refuse(413, "too-costly", "Request body too large");
        let json;
        try { json = JSON.parse(payload.text); }
        catch { return refuse(400, "structure", "Expected a draft Composition"); }
        return await write(req, draft, json, grant);
      }
    } catch (e) {
      if (e instanceof Denied) return refuse(e.status, e.code, e.message);
      if (e instanceof DocError) return refuse(e.status, e.code, e.message);
      if (e instanceof rehearsal!.SearchError) return refuse(e.status, "processing", e.message);
      return refuse(503, "transient", "Check the shared draft before retrying");
    }
  }
  if (scoped && req.headers.has("authorization")) {
    if (req.method === "POST") {
      const payload = await readLimited(req, MAX_BODY, lease);
      if ("refused" in payload) return refuse(413, "too-costly", "Request body too large");
      return scoped.handle(new Request(req.url,{method:"POST",headers:req.headers,body:payload.text,signal:req.signal}));
    }
    return scoped.handle(req);
  }
  // Only routes terminating in the scoped reader may resolve a picker
  // claim there. viewer() checks the live public Practitioner and resolves
  // permissions in the same snapshot as the data. All host operations
  // below (including POST bundles, which may write) need a verified principal.
  const binaryRead = (req.method === "GET" || req.method === "HEAD") && /^\/fhir\/Binary(?:\/|$)/.test(url.pathname);
  let p: Principal;
  try {
    if (scoped && (binaryRead || (req.method === "GET" && (scopedGet(url.pathname)||collectionOperation.test(operationPath))))) {
      if (req.headers.get("x-stoke-time")) return refuse(403, "forbidden", "X-Stoke-Time requires the import credential");
      const claim = browserClaim(req);
      return scoped.handle(req, claim && "Practitioner/" + claim.id);
    }
    p = await principal(req);
  } catch (e) {
    if (e instanceof Denied) return refuse(e.status, e.code, e.message);
    return refuse(503, "transient", "Could not establish who this request acts as; nothing was done");
  }
  const op = req.method === "GET" && stokeOperation(url.pathname, process.env.STOKE_DEMO === "1");
  if (op) return fhirResponse(op, 200, new Headers({ "content-type": "application/fhir+json" }));
  if (/^\/fhir\/(?:\$sql-(?:run|export)$|(?:ViewDefinition|Library)\/analytics-)/.test(url.pathname))
    return analytics(req,publicBase(),analyticsRoot,read);
  // Every type-level filing request on a converted workspace goes through the
  // protected tracker policy. Never fall back to a space on a denied request.
  const participantRequest = (request: Request) => {
    if (!p.practitioner || (p.method !== "picked" && p.method !== "github"))
      return refuse(401, "login", "Choose an account");
    return scoped!.handle(request, "Practitioner/" + p.practitioner, p.method);
  };
  if (scoped && operationPath === "Basic/$tracker-rules") return participantRequest(req);
  // $populate also answers a GET (Task/<id>/$populate?transition=resolve, Task/$populate?tracker=SIA&space=SIA).
  const popOp = req.method === "GET" && /^Task\/(?:([A-Za-z0-9.-]{1,64})\/)?\$populate$/.exec(url.pathname.replace(/^\/fhir\/?/, ""));
  if (popOp) {
    try {
      if (scoped?.trackerIntake && !popOp[1]) return await participantRequest(req);
      if (scoped && popOp[1]) return await rehearsal!.populate(popOp[1],Object.fromEntries(url.searchParams),p.practitioner);
      return await workflows.populate(popOp[1], Object.fromEntries(url.searchParams), p); } catch (e) {
      if (e instanceof Denied) return refuse(e.status, e.code, e.message);
      if (rehearsal && e instanceof rehearsal.SearchError) return refuse(e.status, "invalid", e.message);
      console.error("$populate failed:", (e as Error)?.message);
      return refuse(500, "exception", "The form could not be pre-filled");
    }
  }
  // An OR query's union, paged here (src/orSearch.ts): Task/$or?branch=<search>&branch=…&_sort=&_count=&_offset=.
  if (req.method === "GET" && url.pathname.replace(/^\/fhir\/?/, "") === "Task/$or") {
    if (rehearsal) {
      const result = await fetch(UPSTREAM + "/Task/$or" + url.search, {headers: {accept:"application/fhir+json"}});
      return fhirResponse(await result.text(), result.status, new Headers({
        "content-type":"application/fhir+json", "cache-control":"no-store",
      }));
    }
    const branches = url.searchParams.getAll("branch");
    if (!branches.length || branches.length > MAX_BRANCHES || branches.some((b) => !/^Task\?[^#]*$/.test(b) || /[?&]_(sort|count|elements|include|revinclude)=/.test(b))) return refuse(400, "invalid", "Task/$or takes 1 to 24 branch=Task?… searches (no _sort, _count or _elements of their own)");
    const count = Math.max(1, Math.min(500, Number(url.searchParams.get("_count")) || 50));
    const offset = Math.max(0, Number(url.searchParams.get("_offset")) || 0);
    if (!Number.isSafeInteger(count) || !Number.isSafeInteger(offset)) return refuse(400, "invalid", "Expected integer page size and offset");
    const sort = url.searchParams.get("_sort") || "-_lastUpdated";
    try {
      const useCache = cacheOn && !req.headers.get("cache-control")?.includes("no-store");
      const out = await orSearch({
        async get(path) {
          const r = await readCached(path, !useCache);
          if (!r) throw new Error("A branch of the search could not be read.");
          return r;
        },
        async sortedIds(load) {
          if (!useCache) return load();
          const key = "union\n" + JSON.stringify([branches, sort]);
          const deps = branches.flatMap(branch => depsOf(branch) ?? ["*" as const]);
          const {value} = await cache.get(key, deps, async () => ({
            status: 200, headers: [], body: JSON.stringify(await load()),
          }));
          return JSON.parse(value.body!);
        },
      }, branches, sort, count, offset, url.searchParams.get("_total") === "accurate");
      return fhirResponse(out.bundle, 200, new Headers({ "content-type": "application/fhir+json" }));
    } catch (e) {
      console.error("$or failed:", (e as Error)?.message);
      return refuse(500, "exception", `The search could not be run: ${(e as Error)?.message}`);
    }
  }
  if (req.method === "GET" && url.pathname.replace(/^\/fhir\/?/, "") === "Practitioner/$directory") {
    try {
      const response = accounts(req, (await directoryJson()).replaceAll(UPSTREAM, `${publicBase()}/fhir`));
      // The bytes of the directory are shared. Set the signed identity only
      // on this authenticated browser response, never in the cached file.
      if (p.method === "github" && p.practitioner) {
        response.headers.set("x-stoke-signed-practitioner", p.practitioner);
        response.headers.set("cache-control", "private, no-store");
      }
      return response;
    } catch (e) {
      console.error("$directory failed:", (e as Error)?.message);
      return refuse(503, "transient", "The account list could not be read");
    }
  }
  // A space's page outline (src/wiki/outlineServer.ts): titles and hierarchy under the reader grant.
  const outlineOp = req.method === "GET" && /^Group\/([A-Za-z0-9.-]{1,64})\/\$outline$/.exec(url.pathname.replace(/^\/fhir\/?/, ""));
  if (outlineOp) {
    if (scoped) {
      try {
        // Always reauthorize and read the visible rows before validating. A
        // changed grant can change the tree even if no page was edited.
        const json = await scoped.outlineJson(outlineOp[1], p.practitioner && "Practitioner/" + p.practitioner);
        const etag = 'W/"' + new Bun.CryptoHasher("sha256").update(json).digest("hex") + '"';
        const headers = { "cache-control": "private, no-store", "content-type": "application/json", etag };
        if (req.headers.get("if-none-match") === etag) return new Response(null, {status: 304, headers});
        return new Response(json, {headers});
      } catch (e) {
        if (e instanceof rehearsal!.SearchError) return refuse(e.status,"processing",e.message);
        return refuse(500,"exception","Outline unavailable");
      }
    }
    try { return fhirResponse(await outline.json(outlineOp[1]), 200, new Headers({ "content-type": "application/json", "cache-control": "no-cache" })); } catch (e) {
      console.error("$outline failed:", (e as Error)?.message);
      return refuse(503, "transient", "The page outline could not be read");
    }
  }
  // Page blocks: $render (read-only, GET or POST) answers here; $tick and $rename are writes, below.
  if (pageOp?.[2] === "render" && (req.method === "GET" || req.method === "POST")) {
    try { return await renderPage(pageOp[1], /(^|&)draft=true(&|$)/.test(pageOp[3] ?? ""), p); } catch (e) {
      if (e instanceof Denied) return refuse(e.status, e.code, e.message);
      console.error("$render failed:", (e as Error)?.message);
      return refuse(500, "exception", "The page could not be rendered");
    }
  }
  const ballotUser = !p.agent && p.method !== "import" ? p.practitioner : undefined;
  const ballotIO: BallotIO = {read, coordinate: rehearsal?.coordinateBallot, send: writes => send(writes, p, writes.length === 1)};
  if (ballotDemo && req.method === "GET" && ["Basic/$cycles","Basic/$ballot-roles","Basic/$ballot-roles?context=issue","Basic/$ballot-seats"].includes(path)) {
    if (!ballotUser && path !== "Basic/$cycles") return refuse(403,"forbidden","Choose a demo participant.");
    const user=ballotUser??"";
    try {
      const data=path==="Basic/$cycles" ? await cycleList(user,ballotIO)
        : path==="Basic/$ballot-seats" ? await coordination(user,read,Date.now())
        : await ballotAccess(user,read,path==="Basic/$ballot-roles?context=issue");
      return Response.json(data,{headers:{"cache-control":"private, no-store"}});
    } catch { return refuse(503,"exception","Ballot data could not be read."); }
  }
  // Subscriptions (writes and $status/$events/$binding-token) and SubscriptionTopic reads: src/live/server.
  const liveResponse = await live.route(req, path, p, clientIp(req), lease);
  if (liveResponse) return fhirResponse(await liveResponse.text(), liveResponse.status, liveResponse.headers);
  // Images: an <img> or a browser tab gets the bytes (src/binary/server.ts); HAPI's own binary operations are off-limits.
  if (/\$binary-access/.test(path)) return refuse(403, "forbidden", "$binary-access-read and $binary-access-write are not available; read images as GET /fhir/Binary/<id>");
  const image = await binary.serve(req, path);
  if (image) return image;
  const headers = new Headers();
  for (const h of ["accept", "content-type", "prefer", "cache-control"]) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  let body: string | undefined;
  if (req.method !== "GET" && req.method !== "HEAD") {
    // An image upload (POST Binary) may be larger: up to 5 MB of image, base64 in JSON.
    const upload = req.method === "POST" && path === "Binary";
    if (upload && !/json/.test(req.headers.get("content-type") ?? "")) return refuse(415, "not-supported", "POST Binary takes a FHIR JSON Binary (Content-Type: application/fhir+json) with contentType, securityContext and base64 data");
    // Uploads need an account and are rate-limited (per token, else per account) before the body is read.
    if (upload && !p.practitioner) return refuse(401, "login", "Choose an account (X-Stoke-Acting-As: <Practitioner id>) or send an agent token to upload images");
    // …per token or account, per client address and site-wide (src/binary/server.ts uploadLimits).
    let admitted: UploadAdmission | undefined;
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (upload) {
      admitted = uploads.admit(p.tokenId ?? p.practitioner!, clientIp(req), declared);
      if ("refused" in admitted) { const r = refuse(429, "throttled", admitted.refused.message); r.headers.set("retry-after", String(admitted.refused.retryAfter)); return r; }
    }
    const max = upload ? MAX_IMAGE_BODY : MAX_BODY;
    const payload = await readLimited(req, max, lease);
    // The bytes actually read: none when refused on Content-Length or for the budget, up to `max` when cut off.
    if (admitted && "settle" in admitted) admitted.settle("text" in payload ? Buffer.byteLength(payload.text) : payload.refused === "busy" || declared > max ? 0 : max);
    if ("refused" in payload) {
      if (payload.refused === "busy") { const r = refuse(503, "transient", "The server is busy receiving other large requests; retry in a few seconds"); r.headers.set("retry-after", "2"); return r; }
      return refuse(413, "too-costly", `Request bodies are limited to ${max} bytes`);
    }
    const text = payload.text;
    let json: any;
    try { json = text ? JSON.parse(text) : undefined; } catch {
      return fhirResponse(outcome("structure", "The request body is not valid JSON"), 400, new Headers({ "content-type": "application/fhir+json" }));
    }
    if (scoped && req.method === "POST" && startEventPath.test(operationPath)) {
      const result = await participantRequest(new Request(req.url, {method:req.method,headers:req.headers,body:text,signal:req.signal}));
      if (result.ok) cache.wrote(["Composition","Questionnaire","Basic","Provenance"]);
      return result;
    }
    if(scoped&&isCollection(json)&&req.method==="PUT"&&/^Basic\/fc-[A-Za-z0-9.-]{1,61}$/.test(path))
      return participantRequest(new Request(req.url,{method:req.method,headers:req.headers,body:text,signal:req.signal}));
    if (scoped && isPageSubmission(json) &&
        ((path === "QuestionnaireResponse" && req.method === "POST") ||
          (/^QuestionnaireResponse\/[A-Za-z0-9.-]{1,64}$/.test(path) && req.method === "PUT"))) {
      return participantRequest(new Request(req.url, {method:req.method, headers:req.headers, body:text, signal:req.signal}));
    }
    // The public adapter cannot choose an issue's audience. Use the
    // authenticated scoped writer for both new comments and author edits.
    if (scoped && ((path === "Communication" && req.method === "POST") ||
        (/^Communication\/[A-Za-z0-9.-]{1,64}$/.test(path) && req.method === "PUT")) &&
        json?.partOf?.[0]?.reference?.startsWith?.("Task/")) {
      return participantRequest(new Request(req.url, {method:req.method,headers:req.headers,body:text,signal:req.signal}));
    }
    if (scoped && !path && req.method === "POST" && json?.resourceType === "Bundle" && json.type === "batch") {
      if (Array.isArray(json.entry) && json.entry.some((entry: any) =>
        typeof entry?.request?.url !== "string" || !scopedGet("/fhir/" + entry.request.url.split("?", 1)[0])))
        return refuse(400, "not-supported", "Use standalone requests for routes outside the native reader");
      return scoped.handle(new Request(req.url, {method:"POST", headers:req.headers, body:text, signal:req.signal}),
        p.practitioner ? "Practitioner/" + p.practitioner : undefined);
    }
    // Publishing a page's draft (src/wiki/draft.ts): the proxy writes the page from the draft.
    const pub = req.method === "POST" && /^Composition\/([A-Za-z0-9.-]{1,64})\/\$publish$/.exec(path);
    if (pub) {
      try { return await inTree(()=>publish(pub[1], req.headers.get("if-match") ?? undefined, p, req.headers)); } catch (e) {
        if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
        console.error("publish refused after an error:", (e as Error)?.message);
        if (upstreamDown(e)) { const r = refuse(503, "transient", "The FHIR server did not answer while the publish was checked; nothing was saved; try again in a few seconds"); r.headers.set("retry-after", "2"); return r; }
        return refuse(500, "exception", "The publish could not be checked, so it was refused; nothing was saved");
      }
    }
    // Workflows: transitions, creates, pre-filled forms, workflow changes that move issues (src/workflow/server.ts).
    const ballotOp = /^Questionnaire\/(ballot-[A-Za-z0-9.-]+)\/\$ballot$/.exec(path);
    if (ballotDemo && req.method === "POST" && (ballotOp || path==="Basic/$cycles" || path==="Basic/$ballot-seats")) {
      if(!ballotUser) return refuse(403,"forbidden","Ballot actions require a demo participant session.");
      try {
        if(path==="Basic/$cycles") return await cycleCommand(ballotUser,json,ballotIO);
        if(path==="Basic/$ballot-seats") return await ballotExclusive(async()=>{
          const choice=await designate(ballotUser,json,read,Date.now());
          if(!choice.write) return refuse(409,"conflict",choice.error);
          return ballotIO.send([choice.write]);
        }, ballotIO.coordinate);
        return await ballotCommand(ballotOp![1],ballotUser,json,ballotIO);
      } catch(e) {
        if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
        if (e instanceof BallotError) return refuse(e.status, e.status===409 ? "conflict" : "processing", e.message);
        console.error("ballot command:", (e as Error).message);
        return refuse(503, "exception", "The ballot could not be checked. Reload the current position.");
      }
    }
    const wfOp = /^(?:Task\/([A-Za-z0-9.-]{1,64})\/\$(transition|validate-transition|populate)|Task\/\$(create|populate|request-form)|Basic\/([A-Za-z0-9.-]{1,64})\/\$(update-workflow))(?:\?.*)?$/.exec(path);
    if (req.method === "POST" && wfOp) {
      try {
        if (scoped?.trackerIntake && (wfOp[3] === "populate" || wfOp[3] === "create"))
          return await participantRequest(new Request(req.url, {method:"POST",headers:req.headers,body:text,signal:req.signal}));
        if (wfOp[3] === "request-form") return await requestForm(json,p);
        if (rehearsal && wfOp[2] === "validate-transition") {
          const {res} = await rehearsal.decide(req,wfOp[1],json,p);
          return fhirResponse(res,200,new Headers({"content-type":"application/fhir+json","cache-control":"private, no-store"}));
        }
        if (scoped && wfOp[2] === "populate") return await rehearsal!.populate(wfOp[1],json,p.practitioner);
        if (wfOp[2] === "validate-transition") {
          // Build exactly the transaction that would be sent, including scope checks.
          // A separate operation keeps older servers from interpreting previews as writes.
          return await workflows.transition(wfOp[1], json, p, req.headers.get("if-match") ?? undefined, async (writes, summary) => {
            await buildTransaction(writes, p, true);
            return fhirResponse({ resourceType: "OperationOutcome",
              issue: [{ severity: "information", code: "informational", diagnostics: summary }] }, 200);
          });
        }
        if (wfOp[2] === "transition" && rehearsal) {
          const {res, change} = await rehearsal.decide(req, wfOp[1], json, p);
          if (change) {
            const changes = cacheWrites(change.sent, res, [{type:"Task", id:wfOp[1], current:change.current}]);
            cache.wroteResources(changes);
            updateViews(changes);
            live.committed(change.sent, res, p);
            primeCurrent(res.entry[0].resource);
          }
          const {resource, response} = res.entry[0];
          return fhirResponse(resource, 200, new Headers({
            "content-type": "application/fhir+json", etag: response.etag,
            location: UPSTREAM + "/" + response.location,
            "last-modified": new Date(response.lastModified).toUTCString(),
          }));
        }
        if (wfOp[2] === "transition") return await workflowWrites.issue(() => workflows.transition(wfOp[1], json, p, req.headers.get("if-match") ?? undefined));
        if (wfOp[2] === "populate" || wfOp[3] === "populate") return await workflows.populate(wfOp[1], json ?? Object.fromEntries(url.searchParams), p);
        if (wfOp[3] === "create") return await workflowWrites.issue(() => workflows.create(json, p));
        return await workflowWrites.definition(() => workflows.updateWorkflow(wfOp[4], json, p));
      } catch (e) {
        if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
        if (rehearsal && e instanceof rehearsal.SearchError)
          return refuse(e.status, e.status === 412 ? "conflict" : e.status === 403 ? "forbidden" : "invalid", e.message);
        console.error("workflow operation refused after an error:", (e as Error)?.message);
        if (upstreamDown(e)) { const r = refuse(503, "transient", "Could not confirm the save. Check the issue history or retry creation with the same requestId."); r.headers.set("retry-after", "2"); return r; }
        return refuse(500, "exception", "The operation could not be checked, so it was refused; nothing was saved");
      }
    }
    // Page operations that write: one action item's box, renames across pages.
    if (req.method === "POST" && (pageOp?.[2] === "tick" || pageOp?.[2] === "rename" || pageOp?.[2] === "move" || pageOp?.[2] === "archive" || pageOp?.[2] === "restore")) {
      try {
        if(pageOp[2]==="archive"||pageOp[2]==="restore")return await inTree(()=>archivePage(pageOp[1],pageOp[2]==="restore",json,p,req.headers.get("if-match")));
        if(pageOp[2]==="move") {
          const run=()=>movePage(pageOp[1],json,p,req.headers.get("if-match"));
          const preview=Array.isArray(json?.parameter)&&json.parameter.some((x:any)=>x?.name==="preview"&&x.valueBoolean===true);
          return await (preview ? run() : inTree(run));
        }
        return await (pageOp[2] === "tick" ? tickItem(pageOp[1], json, p) : renamePages(pageOp[1], json, p)); } catch (e) {
        if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
        console.error(`$${pageOp[2]} refused after an error:`, (e as Error)?.message);
        return refuse(500, "exception", `The ${pageOp[2]} could not be checked, so it was refused; nothing was saved`);
      }
    }
    // $validate only reads, so anyone may ask whether a resource conforms (POST Task/$validate?profile=…).
    if (req.method === "POST" && /^[A-Z][A-Za-z]+(\/[A-Za-z0-9.-]{1,64})?\/\$validate(\?|$)/.test(path)) body = text;
    // Creating an account needs no identity; it's how you get one.
    else if (req.method === "POST" && path === "Practitioner") {
      const p = sanitizePractitioner(json);
      if (!p) return Response.json(outcome("invalid", "A new account needs a name"), { status: 400 });
      headers.set("content-type", "application/fhir+json");
      const r = await fetch(`${UPSTREAM}/Practitioner`, { method: "POST", headers, body: JSON.stringify(p) });
      cache.wrote(["Practitioner"]);
      return fhirResponse(await r.text(), r.status, new Headers({ "content-type": "application/fhir+json" }));
    } else {
      // No account: refused per write in check(), apart from answering a public form.
      try {
        return await write(req, path, json, p);
      } catch (e) {
        if (e instanceof Denied) return refuse(e.status, e.code, e.message, e.path);
        // Fail closed: an error while checking a write refuses it (the transaction was not sent, or HAPI rolled it back).
        console.error("write refused after an error:", (e as Error)?.message);
        // HAPI unreachable or not answering (a restart, overload): say so, and when to try again.
        if (upstreamDown(e)) { const r = refuse(503, "transient", "The FHIR server did not answer while the write was checked; nothing was saved; try again in a few seconds"); r.headers.set("retry-after", "2"); return r; }
        return refuse(500, "exception", "The write could not be checked, so it was refused; nothing was saved");
      }
    }
  }
  // Reads: from the read cache when it has a current answer (src/readCache.ts), else from HAPI.
  const deps = req.method === "GET" && cacheOn ? depsOf(path) : undefined;
  if (deps) {
    // Always current from HAPI on a miss: its own time-based search cache must not answer for us.
    headers.set("cache-control", "no-cache");
    const scope = `${publicBase()}\n${headers.get("accept") ?? ""}\n${headers.get("prefer") ?? ""}\n`;
    const key = scope + path;
    const bypass = /no-store/i.test(req.headers.get("cache-control") ?? "");
    const { value, how } = await cache.get(key, deps, async (signal) => {
      const load = (query: string) => taskSearchWithTotal(cache, query, scope, bypass,
        (p) => query === path ? searchFromHapi(p, headers) : fromHapi(p, headers), (p) => fromHapi(p, headers), searchStats);
      // The native engine already pins the complete search and its total.
      // HAPI's no-store probe would run large native lists twice.
      const res = await runSearch(path, () => rehearsal ? fromHapi(path, headers)
        : bypass || headers.has("prefer") || !/json|^\*\/\*$/.test(headers.get("accept") || "*/*")
        ? load(path) : taskSearchWindow(cache, path, scope, load, searchStats), signal);
      if (!res) return {
        status: 503, headers: [["content-type", "application/fhir+json"], ["retry-after", "2"]],
        body: JSON.stringify(outcome("transient", "Search is busy. Try again in a few seconds.")),
      };
      // Raw bytes (see fromHapi) pass through once, never kept.
      if (res.headers.get("content-type") === "application/octet-stream") return { status: res.status, headers: [...res.headers], body: "", raw: await res.arrayBuffer() };
      const text = await res.text();
      // Compressed once here and kept only compressed (FHIR JSON shrinks ~10-20x): a cache hit costs no
      // compression, and the cache holds ~15 times more. The rare client without gzip gets it inflated.
      return text.length >= GZIP_MIN ? { status: res.status, headers: [...res.headers], gz: Bun.gzipSync(text), transient: hasContinuation(text) } : { status: res.status, headers: [...res.headers], body: text };
    }, bypass, queuedSearch(path) ? req.signal : undefined);
    noteCache(how);
    const out = new Headers(value.headers);
    out.set("x-stoke-cache", how);
    out.set("server-timing", serverTiming()!);
    out.set("vary", "accept-encoding");
    if (value.raw) return new Response(value.raw, { status: value.status, headers: value.headers });
    if (value.gz && acceptsGzip(req)) { out.set("content-encoding", "gzip"); return new Response(value.gz as Uint8Array<ArrayBuffer>, { status: value.status, headers: out }); }
    return new Response(value.body ?? (value.gz ? Bun.gunzipSync(value.gz) : ""), { status: value.status, headers: out });
  }
  return fromHapi(path, headers, req.method, body);
}

/**
 * A read on a cache miss. A search that names its page size (`_count`) is first asked unstored
 * (`Cache-Control: no-store, max-results=<_count>`): HAPI answers it at once without writing the
 * search and its result list to Postgres (hfj_search, hfj_search_result), which is much of a small
 * search's cost. That answer has no next link, so it is used only when it holds the whole result
 * (`total` below `_count`); otherwise the search is asked again as usual, with paging links.
 */
async function searchFromHapi(path: string, headers: Headers): Promise<Response> {
  const [pathname, query = ""] = path.split("?");
  const count = Number(new URLSearchParams(query).get("_count"));
  // A short page (`_count` under 100: the newest few, a top-5 site search) usually has more behind it,
  // so the unstored answer would be thrown away; those go to HAPI as usual at once.
  const countOnly = new URLSearchParams(query).get("_summary") === "count"; // no entries: the total is the whole answer
  if (!/^[A-Z][A-Za-z]+$/.test(pathname) || !(count > 0 && count <= 1000) || (count < UNSTORED_MIN_COUNT && !countOnly)) return fromHapi(path, headers);
  const h = new Headers(headers);
  h.set("cache-control", `no-store, max-results=${count}`);
  const res = await fromHapi(path, h);
  if (res.status !== 200) return fromHapi(path, headers);
  const text = await res.text();
  // The Bundle's own total: HAPI writes it before the entries (and after meta, link).
  const head = text.slice(0, 2000), cut = head.indexOf('"entry"');
  const total = /"total"\s*:\s*(\d+)/.exec(cut >= 0 ? head.slice(0, cut) : head)?.[1];
  if (!countOnly && (total === undefined || Number(total) >= count)) { searchStats.retried++; return fromHapi(path, headers); }
  searchStats.unstored++;
  return new Response(text, { status: res.status, headers: res.headers });
}
const searchStats = { unstored: 0, retried: 0, totalsReused: 0, totalsRetried: 0, windowsBuilt: 0, windowsReused: 0, windowsRetried: 0 };
const UNSTORED_MIN_COUNT = 100;

/** Responses at least this long are gzipped for clients that accept it. */
const GZIP_MIN = 1024;
const acceptsGzip = (req: Request) => pickEncoding(req.headers.get("accept-encoding"), false) === "gzip";
/** gzip a /fhir answer (JSON, XML, text) for a client that accepts it; anything else as it is. */
async function gzipped(req: Request, res: Response): Promise<Response> {
  if (!acceptsGzip(req) || res.headers.has("content-encoding") || !res.body || res.status === 204 || res.status === 304) return res;
  const type = res.headers.get("content-type") ?? "";
  if (!/json|xml|text\//.test(type) || /event-stream/.test(type)) return res;
  const text = await res.text();
  const headers = new Headers(res.headers);
  headers.append("vary", "accept-encoding");
  if (text.length < GZIP_MIN) return new Response(text, { status: res.status, headers });
  headers.set("content-encoding", "gzip");
  headers.delete("content-length");
  return new Response(Bun.gzipSync(text), { status: res.status, headers });
}

/** A request answered by HAPI, sent on as fhirResponse makes it (raw bytes as a download only). */
async function fromHapi(path: string, headers: Headers, method = "GET", body?: string): Promise<Response> {
  // A search too long for a URL (HAPI's Tomcat refuses request lines over 8 kB) goes as POST <Type>/_search.
  const long = method === "GET" && path.length > 6000 && /^[A-Z][A-Za-z]+\?/.test(path);
  const r = long
    ? await fetch(`${UPSTREAM}/${path.slice(0, path.indexOf("?"))}/_search`, { method: "POST", headers: (() => { const h = new Headers(headers); h.set("content-type", "application/x-www-form-urlencoded"); return h; })(), body: path.slice(path.indexOf("?") + 1) })
    : await fetch(`${UPSTREAM}/${path}`, { method, headers, body });
  // The CapabilityStatement names Stoke (on the HAPI version underneath) and points agents at the guide.
  if (method === "GET" && /^metadata(\?|$)/.test(path) && r.ok && /json/.test(r.headers.get("content-type") ?? "")) {
    const cs = await r.json();
    describeStoke(cs, process.env.STOKE_DEMO === "1");
    cs.patchFormat = [JSON_PATCH_TYPE, "application/fhir+json"];
    cs.software = { name: "Stoke", ...(cs.software?.name ? { version: `on ${cs.software.name} ${cs.software.version ?? ""}`.trim() } : {}) };
    cs.implementation = { ...(cs.implementation || {}), description: `Stoke (${publicBase()}); guide for agents: ${publicBase()}/llms.txt`, url: `${publicBase()}/fhir` };
    if(analyticsRoot) for(const rest of cs.rest||[]) if(rest.mode==="server")describeAnalytics(rest);
    for (const rest of cs.rest || []) rest.documentation = `Stoke: a workspace that lives in FHIR, on this server. Access depends on the resource and caller. Agents: start at ${publicBase()}/llms.txt (full guide ${publicBase()}/llms-full.txt).`;
    return fhirResponse(cs, 200, new Headers({ "content-type": r.headers.get("content-type")! }));
  }
  // Raw bytes from HAPI (a Binary read that missed binary.serve: /fhir//Binary/x, /fhir/Binary/x/,
  // ?_format=image/png…) leave only as a download that can't be rendered or sniffed.
  if (!/^(application\/(fhir\+)?(json|xml)|text\/html)\b/i.test(r.headers.get("content-type") ?? "application/json")) {
    return new Response(method === "HEAD" ? null : await r.arrayBuffer(), { status: r.status, headers: {
      "content-type": "application/octet-stream", "content-disposition": "attachment", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox", "access-control-allow-origin": "*",
    } });
  }
  const out = new Headers();
  for (const h of ["content-type", "etag", "last-modified", "location", "content-location"]) {
    const v = r.headers.get(h);
    if (v) out.set(h, v);
  }
  // A $publish changes the page URL indirectly. Let the proxy invalidate reads,
  // never let Chromium infer freshness from the age of Last-Modified.
  out.set("cache-control", "private, no-cache");
  return fhirResponse(await r.text(), r.status, out);
}

/** `path` (a JSON Pointer or FHIRPath) names the element a refusal is about, e.g. the failed `test`. */
const outcome = (code: string, text: string, path?: string) => ({ resourceType: "OperationOutcome", issue: [{ severity: "error", code, diagnostics: text, ...(path ? { expression: [path] } : {}) }] });
/** A failure to reach HAPI at all (connection refused or reset, a timeout), as opposed to a bug: answered 503 with Retry-After. */
const upstreamDown = (e: unknown) => /ECONNRESET|ECONNREFUSED|ConnectionRefused|ConnectionClosed|socket connection was closed|Timeout|timed out|EPIPE|FailedToOpenSocket/i.test(`${(e as any)?.code ?? ""} ${(e as any)?.name ?? ""} ${(e as Error)?.message ?? ""}`);

async function githubCallback(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const state = url.searchParams.get("state") ?? "";
  const [nonce, ret] = state.split("|");
  if (!nonce || readCookie(req, "stoke_state") !== nonce) return new Response("Login expired, please try again", { status: 400 });
  const tok = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ client_id: GH_ID, client_secret: GH_SECRET, code: url.searchParams.get("code") }),
  }).then((r) => r.json());
  if (!tok.access_token) return new Response("GitHub login failed", { status: 400 });
  const gh = await fetch("https://api.github.com/user", { headers: { authorization: `Bearer ${tok.access_token}`, "user-agent": "stoke" } }).then((r) => r.json());
  if (!Number.isSafeInteger(gh.id) || gh.id <= 0 || typeof gh.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(gh.login))
    return new Response("GitHub did not return an account. Please try again.", { status: 502 });
  const fallback = practitionerId(gh.login);
  let bound: string | undefined;
  try {
    bound = await rehearsal?.service?.githubAccount(gh.id, fallback);
  } catch (e) {
    if (rehearsal && e instanceof rehearsal.SearchError && e.status === 401)
      return new Response("This GitHub account needs review by a Stoke administrator.", { status: 403 });
    throw e;
  }
  const id = bound ?? fallback;
  if (!bound) {
    // Existing profiles are maintained by Community. A login must not
    // rename, reactivate or replace an imported person's identifiers.
    const current = await fetch(`${UPSTREAM}/Practitioner/${id}`, { headers: { accept: "application/fhir+json" } });
    if (current.status === 404) {
      const profile = {
        resourceType: "Practitioner", id, active: true,
        extension: [{ url: EXT.githubLogin, valueString: gh.login }],
        identifier: [{ system: "https://github.com", value: gh.login }],
        name: [{ text: gh.name || gh.login }],
        photo: [{ contentType: "image/png", url: `https://avatars.githubusercontent.com/${gh.login}?s=96` }],
      };
      const created = await fetch(`${UPSTREAM}/Practitioner/${id}`, {
        method: "PUT", headers: { "content-type": "application/fhir+json", "if-none-match": "*" },
        body: JSON.stringify(profile),
      });
      if (!created.ok) return new Response("Could not create a Stoke account. Please try again.", { status: 503 });
      cache.wrote(["Practitioner"]);
      directory = undefined;
    } else if (!current.ok || (await current.json()).active === false) {
      return new Response("The Stoke account is unavailable.", { status: current.status === 410 || current.ok ? 403 : 503 });
    }
  }
  const s: Session = { githubId: gh.id, login: gh.login, practitioner: id, name: gh.name || gh.login, avatar: gh.avatar_url };
  const headers = new Headers({ location: localPath(ret) });
  headers.append("set-cookie", makeCookie(s));
  headers.append("set-cookie", "stoke_state=; Path=/; Max-Age=0");
  return new Response(null, { status: 302, headers });
}

/**
 * /auth/agent-tokens: minting and managing tokens acts as whoever the identity layer says you
 * are. With GitHub sign-in configured, only a signed-in user may (for themselves); a token may never.
 */
async function tokenRoute(req: Request): Promise<Response> {
  if (Number(req.headers.get("content-length") ?? 0) > 10_000) return Response.json({ error: "Request body too large" }, { status: 413 });
  if (/jft_|access_token=/i.test(decodeURIComponent(new URL(req.url).search))) return Response.json({ error: "Send agent tokens only in the Authorization header" }, { status: 400 });
  let p: Principal;
  try { p = await principal(req); } catch (e) {
    return Response.json({ error: e instanceof Denied ? e.message : "Could not establish who you are" }, { status: e instanceof Denied ? e.status : 503 });
  }
  if (p.method === "token") return Response.json({ error: "Agent tokens cannot create or manage tokens; use the site (/agents) as yourself" }, { status: 403 });
  if (githubEnabled && p.method !== "github") return Response.json({ error: "Sign in with GitHub to create or manage agent tokens" }, { status: 401 });
  if (rehearsal?.service && p.practitioner) return rehearsal.service.manage(req,p.practitioner);
  const res = await agents.route(req, p.practitioner);
  if (req.method !== "GET") cache.wrote(["Basic", "Device"]); // token records are written straight to HAPI
  return res;
}

/** Live events: bus, topics, stored Subscriptions, the $stream SSE channel (src/live/server). */
const live = liveEvents({
  observe: rehearsal?.observe,
  upstream: UPSTREAM, publicUrl: tailnet || PUBLIC_URL, production: process.env.NODE_ENV === "production", pepper: SECRET,
  // The live layer's lookups (a subject's space for presence and events, forms, tokens) come through the read cache.
  read: (path: string) => readCached(path),
  deny: (status, message, code) => new Denied(status, message, code),
  tokenActive: async (id) => { const b = await read(`Basic/${id}`); return Boolean(b && isTokenBasic(b) && tokenState(basicToToken(b)) === "active"); },
  mayWriteDoc: (p, doc, structuredPages) => mayWriteDoc(p as Principal, doc, structuredPages), // the principal route() was given
  externalWrite: (writes) => externalWrites(writes), // the backstop saw writes that bypassed the proxy
});

/** Types whose cached searches the read cache judges by resource (a write elsewhere leaves them be). */
const PRECISE_EXTERNAL = new Set(["Task", "Communication", "Composition", "QuestionnaireResponse"]);
/** More writes of a type than this in one backstop poll (a bulk import): forget the whole type. */
const PRECISE_EXTERNAL_MAX = 300;
/**
 * Writes that bypassed the proxy (a Jira mirror refresh, admin scripts, the server's own token records).
 * Issues, comments, pages and responses are judged by resource, with the version before read by id, so a
 * 200-issue refresh no longer empties every cached issue list, comment thread and board in every space;
 * anything else (and deletes, and bulk writes) forgets its whole type, as before.
 */
async function externalWrites(writes: { type: string; id: string; version: string; method: string; resource?: any }[]) {
  const whole = new Set<string>(), precise: CacheWrite[] = [];
  const per = new Map<string, number>();
  for (const w of writes) per.set(w.type, (per.get(w.type) ?? 0) + 1);
  await Promise.all(writes.map(async (w) => {
    if (!PRECISE_EXTERNAL.has(w.type) || w.method === "DELETE" || !w.resource || (per.get(w.type) ?? 0) > PRECISE_EXTERNAL_MAX) { whole.add(w.type); return; }
    const v = Number(w.version);
    if (w.method === "POST" || v === 1) { precise.push({ type: w.type, id: w.id, after: w.resource }); return; }
    const r = await fetch(`${UPSTREAM}/${w.type}/${w.id}/_history/${v - 1}`, { headers: { accept: "application/fhir+json" } }).catch(() => undefined);
    const before = r?.ok ? await r.json().catch(() => undefined) : undefined;
    if (before) precise.push({ type: w.type, id: w.id, before, after: w.resource }); else whole.add(w.type);
  }));
  if (whole.size) cache.wrote(whole);
  if (precise.length) cache.wroteResources(precise);
  updateViews(writes.map(w=>({type:w.type,id:w.id,after:w.method==="DELETE"?undefined:w.resource??{}})));
}

/**
 * Co-editing (src/live/server/docs.ts): may `p` write this doc (a page's draft)? The same checks as
 * a PUT of the draft as it is now (or, before there is one, a new draft of the page): the write
 * rules and the token scope, without writing anything. Returns why not, or undefined.
 */
async function mayWriteDoc(p: Principal, doc: string, structuredPages: boolean): Promise<string | undefined> {
  const id = doc.replace(/^Composition\//, "");
  const draft = await readCached(`Composition/${id}`);
  let resource: any;
  if (draft) { const { meta: _m, ...rest } = draft; resource = rest; }
  else {
    const page = await readCached(`Composition/${id.replace(/-draft$/, "")}`);
    if (!page || !isPageResource(page) || isDraft(page) || draftIdOf(page.id) !== id) return `${doc} is not the draft of a wiki page`;
    resource = draftComposition(page, contentOf(compositionToPage(page)));
  }
  if (!structuredPages && dataOn(resource)) return "This page now uses structured fields. Copy any unsaved edits, then reload to join.";
  const w: Write = { method: "PUT", type: "Composition", id, resource, current: draft, ifMatch: draft ? `W/"${draft.meta?.versionId}"` : undefined };
  try { await check(w, p.practitioner, [w], [], p.agent); return; } catch (e) {
    if (e instanceof Denied) return e.message;
    throw e;
  }
}
/** The client's address (for anonymous Subscription caps): the socket, or the reverse proxy's X-Forwarded-For. */
function clientIp(req: Request) {
  const sock = server.requestIP(req)?.address;
  const fwd = req.headers.get("x-forwarded-for")?.split(",").pop()?.trim();
  return sock && /^(127\.|::1$|::ffff:127\.)/.test(sock) && fwd ? fwd : sock;
}
/** GET /fhir/$stream: the SSE channel (src/live/server/stream.ts). Streams are not subject to the idle timeout. */
async function streamRoute(req: Request, srv: Bun.Server<unknown>): Promise<Response> {
  if (req.method === "OPTIONS") return proxy(req);
  if (req.method !== "GET") return fhirResponse(outcome("not-supported", "$stream is GET"), 405, new Headers({ "content-type": "application/fhir+json" }));
  if (/jft_|access_token=/i.test(decodeURIComponent(new URL(req.url).search))) return fhirResponse(outcome("security", "Send agent tokens only in the Authorization header, never in the URL"), 400, new Headers({ "content-type": "application/fhir+json" }));
  let p: Principal;
  try { p = await principal(req); } catch (e) {
    return fhirResponse(outcome(e instanceof Denied ? e.code : "transient", e instanceof Denied ? e.message : "Could not establish who this request acts as"), e instanceof Denied ? e.status : 503, new Headers({ "content-type": "application/fhir+json" }));
  }
  // Authentication may have finished after the open streams were closed.
  if (requests.closing) return restarting();
  srv.timeout(req, 0);
  return live.stream(req, p, clientIp(req));
}

/**
 * /fhir is both the FHIR base (transactions, paging links like ?_getpages=…) and the app's FHIR
 * page. A browser opening it as a page (GET asking for HTML, not FHIR) gets the app; everything
 * else goes to the proxy.
 */
async function fhirBaseRoute(req: Request): Promise<Response> {
  const accept = req.headers.get("accept") ?? "";
  const page = req.method === "GET" && (req.headers.get("sec-fetch-dest") === "document" || /text\/html/.test(accept)) && !/fhir/.test(accept);
  if (!page) return proxy(req);
  const r = await fetch(`http://127.0.0.1:${PORT}/`, { headers: { accept: "text/html" } });
  return new Response(await r.text(), { status: r.status, headers: { "content-type": "text/html; charset=utf-8" } });
}

/** Images: the Binary write rule and serving, and the upload limits (src/binary/server.ts). */
const binary = binaryProxy({ upstream: UPSTREAM, read, deny: (status, message, code) => new Denied(status, message, code) });
const uploads = uploadLimits(uploadLimitsFromEnv(process.env));

/** What /llms.txt and /llms-full.txt are generated from (src/agent/llms.ts). */
const llmsContext = (req: Request) => ({ publicUrl: requestBase(req), native: !!rehearsal, mixed: !!rehearsal?.service, trackerIntake: !!rehearsal?.service?.trackerIntake, demo: process.env.STOKE_DEMO === "1", read, writable: Object.keys(RULES), githubEnabled });

/** Production: the app shell bundled once and served precompressed (src/appBundle.ts). Development: Bun's HTML import (hot reload). */
const DEV = !tailnet && process.env.NODE_ENV !== "production";
const shell = DEV ? undefined : await appBundle(`${import.meta.dir}/index.html`);

/** Which class a /fhir request counts under in /ops/stats. */
function fhirClass(req: Request, path: string): ReqClass {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return "read";
  const route = "/fhir/" + path.split("?", 1)[0];
  if (SEARCH_POST.test(route) || SCOPED_SEARCH_POST.test(route)) return "read";
  return /^(Subscription|\$process-message)/.test(path) ? "live" : "write";
}
const fhirPath = (req: Request) => { const u = new URL(req.url); return u.pathname.replace(/^\/fhir\/?/, "") + u.search; };
/** A /fhir route, counted and timed (src/opsMetrics.ts). */
const requests = requestDrain();
const counted = (fn: (req: Request) => Promise<Response>) => requests.admit((req: Request) => {
  const path = fhirPath(req);
  return track(fhirClass(req, path), routeKey(req.method, path), async () => {
    const res = await origins.run(requestBase(req), () => fn(req));
    if (!res.headers.has("server-timing")) { const st = serverTiming(); if (st) try { res.headers.set("server-timing", st); } catch { /* immutable headers */ } }
    return res;
  });
});
const countedStatic = (fn: (req: Request) => Response | Promise<Response>, key: string) => (req: Request) => track("static", key, () => fn(req));
const shellRoutes = shell ? Object.fromEntries(Object.entries(shell.routes).map(([p, fn]) => [p, countedStatic(fn, `GET ${p.replace(/-[a-z0-9]+\./, "-*.")}`)])) : {};

const calendar = calendarService({
  scanAgenda: sharedReads ? async (req, visit, window) => {
    const { scanAgenda } = await import("./src/engine/current");
    return scanAgenda(sharedReads.db, sharedReads.access, await principalClaim(req), visit, window);
  } : undefined,
  scanAppointments: sharedReads ? async (visit, window) => {
    const { scanAppointments } = await import("./src/engine/current");
    await scanAppointments(sharedReads.db, sharedReads.access, visit, window);
  } : undefined,
  upstream: UPSTREAM, secret: SECRET, stable: !!process.env.SESSION_SECRET, demo: process.env.STOKE_DEMO==="1",
  principal, base: requestBase, provenance:(target,activity,p)=>provenance(target,activity,p as Principal),
  wrote: types=>cache.wrote(types),
});
const memberDirectory = communityEnabled && rehearsal
  ? communityReader(rehearsal.sharedReads.db, principal, new URL(tailnet || PUBLIC_URL).origin, !!tailHost)
  : async (_req:Request) => new Response(null, {status:404});
const views = analyticsRoot && process.env.STOKE_COUNT_VIEWS === "1" ? viewEndpoint(analyticsRoot, UPSTREAM) : undefined;
const server = Bun.serve({
  port: PORT,
  ...(process.env.STOKE_DEMO === "1" && { hostname: process.env.STOKE_DEMO_BIND || "127.0.0.1" }),
  development: DEV,
  routes: {
    ...shellRoutes,
    "/analytics/definitions": shell ? countedStatic(shell.index, "GET /analytics/definitions") : index,
    "/analytics/engine-v1/*": browserEngine,
    "/analytics/view": views ? requests.admit(views.handle) : () => new Response(null,{status:204}),
    "/analytics/*": req=>analytics(req,requestBase(req)),
    "/fhir": counted(async (req) => gzipped(req, await fhirBaseRoute(req))),
    "/fhir/$stream": (req, srv) => track("live", "GET $stream", () => streamRoute(req, srv)),
    "/fhir/Practitioner/$profile": counted(async req => gzipped(req, await memberDirectory(req))),
    "/fhir/*": counted(async (req) => gzipped(req, await proxy(req))),
    "/auth/me": async (req) => track("read", "GET /auth/me", async () => {
      const { signed, actor, method } = stewardClaim(req);
      const steward = await rehearsal?.service?.stewardAccess(req, actor, method, signed?.githubId);
      const user = signed ? { ...signed, githubId: undefined } : null;
      return Response.json({ githubEnabled, user, exeUser: req.headers.get("x-exedev-email"), canWrite: true, steward, canCorrectContacts: !!steward?.identity },
        { headers: { "cache-control": "private, no-store" } });
    }),
    "/auth/github": (req) => {
      if (!githubEnabled) return new Response("GitHub sign-in is not configured", { status: 404 });
      const nonce = randomBytes(16).toString("hex");
      const ret = localPath(new URL(req.url).searchParams.get("return"));
      const u = new URL("https://github.com/login/oauth/authorize");
      u.searchParams.set("client_id", GH_ID!);
      u.searchParams.set("redirect_uri", `${PUBLIC_URL}/auth/callback`);
      u.searchParams.set("scope", "read:user");
      u.searchParams.set("state", `${nonce}|${ret}`);
      return new Response(null, { status: 302, headers: { location: u.toString(), "set-cookie": `stoke_state=${nonce}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600` } });
    },
    "/auth/callback": requests.admit(githubCallback),
    "/api/admin/spaces": requests.admit(async (req: Request) => {
      const reject = (status:number) => Response.json({error:"Space administration requires an authorized account."},
        {status, headers:{"cache-control":"private, no-store"}});
      if (!rehearsal) return reject(404);
      if (req.headers.has("authorization") || req.headers.get("sec-fetch-site") === "cross-site") return reject(403);
      let p:Principal;
      try { p = await principal(req); } catch (e) { return reject(e instanceof Denied ? e.status : 503); }
      if (!p.practitioner || !(p.method === "github" || (p.method === "picked" && process.env.STOKE_DEMO==="1"))) return reject(403);
      const res = await rehearsal.administerSpaces(req,p.practitioner);
      if (req.method!=="GET" && res.ok) cache.wrote(["Group","Basic","Provenance"]);
      return res;
    }),
    "/fhir/Practitioner/$community": counted(async req => gzipped(req, await memberDirectory(req))),
    "/api/calendar": requests.admit(async (req: Request) => gzipped(req, await calendar.handle(req))),
    "/api/calendar/*": requests.admit(calendar.handle),
    "/calendar/feed/*": requests.admit(calendar.handle),
    "/auth/agent-tokens": requests.admit(tokenRoute),
    "/auth/agent-tokens/*": requests.admit(tokenRoute),
    "/reference": reference,
    "/reference/*": reference,
    "/llms.txt": async (req) => new Response(await llmsShort(llmsContext(req)), { headers: { "content-type": "text/plain; charset=utf-8" } }),
    "/llms-full.txt": async (req) => new Response(await llmsFull(llmsContext(req), new URL(req.url).searchParams.get("section") ?? undefined), { headers: { "content-type": "text/plain; charset=utf-8" } }),
    // Cheap numbers for ops: the read cache and the live layer.
    "/ops/stats": (req) => Response.json({ readCache: cacheOn ? cache.stats() : "off", live: live.stats(), ...opsMetrics(new URL(req.url).searchParams.has("routes")), searches: searchStats, memoryMB: Object.fromEntries(Object.entries(process.memoryUsage()).map(([k, v]) => [k, Math.round(v / 2 ** 20)])), ...(new URL(req.url).searchParams.has("heap") ? { heap: (() => { const h = require("bun:jsc").heapStats(); return { objects: h.objectCount, top: Object.entries(h.objectTypeCounts).sort((a: any, b: any) => b[1] - a[1]).slice(0, 15) }; })() } : {}) }, { headers: { "cache-control": "no-store" } }),
    "/auth/logout": () => new Response(null, { status: 302, headers: { location: "/", "set-cookie": "stoke_session=; Path=/; Max-Age=0" } }),
    "/*": shell ? countedStatic(shell.index, "GET / (index.html)") : index,
  },
});
console.log(`Stoke on :${PORT} -> ${UPSTREAM} (GitHub sign-in ${githubEnabled ? "on" : "off"})`);
const started = live.start();
if (sharedReads || (!DEV && process.env.STOKE_WARM_GROUPS !== undefined)) {
  void calendar.warm().catch(() => console.warn("Calendar warmup failed. Will retry on demand."));
}
if (rehearsal?.publicOutline) {
  void directoryJson().catch(()=>console.warn("Directory warmup failed"));
}
else if (!DEV && process.env.STOKE_WARM_GROUPS !== undefined) {
  void warmWorkspace(process.env.STOKE_WARM_GROUPS, directoryJson, outline.json,
    kind => console.warn("Workspace warm-up failed (" + kind + "). The next visit will retry."));
}
// Hourly: delete images older than a day that no current resource refers to (src/binary/sweep.ts).
if (!rehearsal && process.env.STOKE_BINARY_SWEEP !== "off") startSweeper({ upstream: UPSTREAM });

export async function stopApplication() {
  const admitted = requests.close();
  const stopped = server.stop(false);
  live.streams.closeAll();
  await started;
  live.subs.stop();
  live.backstop.stop();
  await Promise.all([admitted, stopped]);
  live.docs.stop();
  live.presence.stop();
  await views?.stop();
}

if (import.meta.main) onTermination(stopApplication);
