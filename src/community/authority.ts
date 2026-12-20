// Draft community authorization. Only the trusted host supplies actor and
// clock and separately checks read access, delegation and workflow state.
import { isTransitionAction, type DecisionCode } from "./decisions";
import type { TransactionSQL } from "bun";
import { isDeepStrictEqual as same } from "node:util";
import { CS_KIND, NS, groupToSpace, taskSpaceId, taskTrackerId } from "../model";
import { CAT_EXT_GROUP } from "../connectathon/model";
import { protectedIntake } from "./intake";
import { isIdentityScope } from "./account";
import { operator } from "../engine/access/admin";
import { authorityScope, isUserScope, person } from "../engine/access/policy";
import { SearchError } from "../engine/query";
import { checkCommunityIssue } from "../engine/validation/community";
import { isSubsetted, parseResource, validateResource } from "../engine/wire";

const policySystem = NS + "/CodeSystem/engine-policy";
const officeSystem = NS + "/CodeSystem/community-office";
const ext = NS + "/StructureDefinition/";
const modeUrl = ext + "reassignment-mode";
const eligibleUrl = ext + "reassignment-eligible";
const routingEditor = ext + "reassignment-editor";
const triageUrl = ext + "reassignment-triage";
const enabledUrl = ext + "reassignment-active";
const decisionEnabled = ext + "decision-active";
const decisionEligible = ext + "decision-eligible";
const decisionEditor = ext + "decision-editor";
const decisionMode = ext + "decision-mode";
const editEnabled = ext + "edit-active";
const editEligible = ext + "edit-eligible";
const editMode = ext + "edit-mode";
const editorUrl = ext + "issue-editor";
const directEditor = ext + "issue-direct-editor";
const assigneeInput = ext + "allow-assignee-input";
const verifiedUrl = ext + "appointment-verified";
const unit = /^Organization\/[a-zA-Z0-9.-]{1,64}$/;
type Policy = {
  id: string;
  tracker: string;
  mode: "assigned-unit" | "any-eligible-chair";
  eligible: readonly string[];
  triage: boolean;
  editors: readonly string[];
};
type Appointment = {
  id: string;
  practitioner: string;
  unit: string;
  role?: "chair" | "cochair";
  start: string;
  end: string;
};

// Only protected records can establish authority. Generating a policy
// or appointment with the same vocabulary in a public record grants nothing.
export function reassignmentPolicy({ id, tracker, mode, eligible, triage, editors = [], enabled = true }: Omit<Policy, "editors"> & { editors?: readonly string[]; enabled?: boolean }) {
  return {
    resourceType: "Basic",
    id,
    code: { coding: [{ system: policySystem, code: "reassign" }] },
    subject: { reference: tracker },
    extension: [
      { url: enabledUrl, valueBoolean: enabled },
      { url: modeUrl, valueCode: mode },
      { url: triageUrl, valueBoolean: triage },
      ...eligible.map((reference) => ({ url: eligibleUrl, valueReference: { reference } })),
      ...editors.map(reference => ({ url: routingEditor, valueReference: { reference } })),
    ],
  };
}

export function decisionPolicy({
  id, tracker, eligible, action = "resolve-change", allowAssignee, mode, editors = [], enabled = true,
}: Pick<Policy, "id" | "tracker" | "eligible"> & { mode?: Policy["mode"]; editors?: readonly string[]; enabled?: boolean } & (
  { action: "provide-input"; allowAssignee?: boolean } |
  { action?: Exclude<DecisionCode, "provide-input">; allowAssignee?: never }
)) {
  return {
    resourceType: "Basic",
    id,
    code: { coding: [{ system: policySystem, code: action }] },
    subject: { reference: tracker },
    extension: [
      { url: decisionEnabled, valueBoolean: enabled },
      ...(mode === undefined ? [] : [{ url: decisionMode, valueCode: mode }]),
      ...(allowAssignee ? [{ url: assigneeInput, valueBoolean: true }] : []),
      ...eligible.map((reference) => ({ url: decisionEligible, valueReference: { reference } })),
      ...editors.map(reference => ({ url: decisionEditor, valueReference: { reference } })),
    ],
  };
}

export function editPolicy({
  id, tracker, eligible = [], mode, editors = [], directOnly = false, enabled = true,
}: Pick<Policy, "id" | "tracker"> & Partial<Pick<Policy, "mode" | "eligible">> & {
  editors?: readonly string[];
  directOnly?: boolean;
  enabled?: boolean;
}) {
  return {
    resourceType: "Basic",
    id,
    code: { coding: [{ system: policySystem, code: "edit-issue" }] },
    subject: { reference: tracker },
    extension: [
      { url: editEnabled, valueBoolean: enabled },
      ...(mode === undefined ? [] : [{ url: editMode, valueCode: mode }]),
      ...eligible.map(reference => ({ url: editEligible, valueReference: { reference } })),
      ...editors.map(reference => ({ url: directOnly ? directEditor : editorUrl, valueReference: { reference } })),
    ],
  };
}

export function verifiedChair({ id, practitioner, unit, role = "cochair", start, end }: Appointment) {
  return {
    resourceType: "PractitionerRole",
    id,
    active: true,
    practitioner: { reference: practitioner },
    organization: { reference: unit },
    code: [{ coding: [{ system: officeSystem, code: role }] }],
    period: { start, end },
    extension: [{ url: verifiedUrl, valueBoolean: true }],
  };
}

function allow(condition: unknown): asserts condition {
  if (!condition) throw new SearchError("Reassignment unavailable", 403);
}

// Do not use partial representations, unknown interpretation rules or
// mismatched bodies as authority. Treat malformed evidence as a denial and
// keep its contents out of errors returned to the requester.
function head(row: { key: string; current_version: number; body: string }) {
  try {
    const r = parseResource(row.body);
    validateResource(r);
    allow(r.resourceType + "/" + r.id === row.key && r.meta?.versionId === String(row.current_version));
    return r;
  } catch {
    allow(false);
  }
}

function understood(r: any) {
  return !r.modifierExtension && !r.implicitRules && !r._implicitRules && !isSubsetted(r);
}

type Action = "reassign" | "edit-issue" | DecisionCode;
function policyFields(action: Action) {
  const decision = isTransitionAction(action);
  const edit = action === "edit-issue";
  return edit ? [editEnabled, editEligible, editMode, editorUrl, directEditor]
    : decision ? [decisionEnabled, decisionEligible, decisionMode, decisionEditor]
    : [enabledUrl, eligibleUrl, modeUrl, triageUrl, routingEditor];
}

export function policyCandidates(basics: any[], action: Action) {
  const fields = policyFields(action);
  const decision = isTransitionAction(action);
  return basics.filter((b) => {
    // Decision policies use the same eligibility extensions. Ignore
    // only a distinctly coded sibling. Ambiguous policies still fail closed.
    const code = b.code?.coding?.[0]?.code;
    if (decision && isTransitionAction(code) && code !== action &&
        same(b.code, { coding: [{ system: policySystem, code }] })) return false;
    return b.code?.coding?.some((c: any) => c.system === policySystem && c.code === action) ||
      b.extension?.some((x: any) => fields.includes(x.url));
  });
}

export function protectedPolicy(basics: any[], tracker: string, action: Action, provisioning = false) {
  const decision = isTransitionAction(action);
  const edit = action === "edit-issue";
  const [enabled, units, modeField] = policyFields(action);
  const candidates = policyCandidates(basics, action);
  allow(candidates.length === 1);
  const b = candidates[0];
  allow(
    understood(b) &&
      same(b.subject, { reference: tracker }) &&
      same(b.code, { coding: [{ system: policySystem, code: action }] })
  );
  const parts = (url: string): any[] => b.extension?.filter((x: any) => x.url === url) ?? [];
  const on = parts(enabled)[0]?.valueBoolean;
  allow((on === true || (provisioning && on === false)) && same(parts(enabled), [{ url: enabled, valueBoolean: on }]));
  const references = (url: string, pattern: RegExp) => {
    const refs = parts(url).map(x => {
      const reference = x.valueReference?.reference;
      allow(typeof reference === "string" && pattern.test(reference) && same(x, { url, valueReference: { reference } }));
      return reference as string;
    });
    allow(new Set(refs).size === refs.length);
    return refs;
  };
  const eligible = references(units, unit);
  // Named routing and decision grants are personal. Existing issue-editor
  // grants remain delegable. Mixing editor types fails the exact shape check.
  const directOnly = !edit || parts(directEditor).length > 0;
  const editors = references(edit ? (directOnly ? directEditor : editorUrl)
    : decision ? decisionEditor : routingEditor, person);
  const assignee = parts(assigneeInput);
  if (assignee.length)
    allow(action === "provide-input" && same(assignee, [{ url: assigneeInput, valueBoolean: true }]));
  // Original decision policies only authorize the responsible unit.
  // Routing has always required its own explicit mode.
  const modes = parts(modeField);
  const mode = (decision || edit) && !modes.length ? "assigned-unit" : modes[0]?.valueCode;
  allow(mode === "assigned-unit" || mode === "any-eligible-chair");
  if (modes.length) allow(same(modes, [{ url: modeField, valueCode: mode }]));
  allow(
    (eligible.length || (edit && editors.length)) &&
      b.extension.length === eligible.length + editors.length + 1 + modes.length + assignee.length + (action === "reassign" ? 1 : 0)
  );
  if (action === "reassign") {
    const triage = parts(triageUrl)[0]?.valueBoolean;
    allow(typeof triage === "boolean" && same(parts(triageUrl), [{ url: triageUrl, valueBoolean: triage }]));
  }
  return { id: b.id, eligible, editors, directOnly, mode, parts, enabled: on as boolean, activeUrl: enabled, allowAssignee: assignee.length === 1 };
}

export function policyFor(basics: any[], tracker: string): Policy {
  const { id, eligible, editors, mode, parts } = protectedPolicy(basics, tracker, "reassign");
  const triage = parts(triageUrl)[0].valueBoolean;
  return { id, tracker, mode, eligible, editors, triage };
}

function validDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith("0000"))
    return false;
  const d = new Date(value + "T00:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function currentOffices(roles: any[], actor: string, day: string, possible: Set<string>, appointments?: any[]) {
  const held = new Set<string>();
  for (const role of roles) {
    const org = role.organization?.reference;
    if (!possible.has(org)) continue;
    if (
      !role.code?.some((c: any) => c.coding?.some((k: any) => k.system === officeSystem)) &&
      !role.extension?.some((x: any) => x.url === verifiedUrl)
    )
      continue;
    const { start, end } = role.period ?? {};
    allow(validDay(start) && validDay(end) && start <= end && same(role.period, { start, end }));
    if (day < start || day > end || role.active === false) continue;
    const code = role.code?.[0]?.coding?.[0]?.code;
    allow(
      (code === "chair" || code === "cochair") &&
        same(role.code, [{ coding: [{ system: officeSystem, code }] }]) &&
        same(role.practitioner, { reference: actor }) &&
        same(role.organization, { reference: org }) &&
        active(role) &&
        same(role.extension, [{ url: verifiedUrl, valueBoolean: true }]) &&
        !held.has(org)
    );
    held.add(org);
    appointments?.push(role);
  }
  allow(held.size);
  return held;
}

export function active(r: any) {
  return r?.active === true && !r._active && understood(r);
}
type Options = { units: string[]; triage: boolean };

async function factsFor(tx: TransactionSQL, actor: string, task: any, at: Date, write: boolean, includePinned = false) {
  allow(
    typeof actor === "string" &&
      person.test(actor) &&
      typeof task?.id === "string" &&
      /^[a-zA-Z0-9.-]{1,64}$/.test(task.id)
  );
  allow(at instanceof Date && Number.isFinite(at.getTime()));
  const day = at.toISOString().slice(0, 10);
  allow(validDay(day));
  // The guard advances on every authority head change, including newly
  // inserted competitors. A changed snapshot must abort and retry the command.
  if (write) {
    const [guard] = await tx`select generation from decision_guard for share`;
    allow(guard);
  }
  const [stored] = await tx.unsafe(
    `select r.key,r.current_version,r.scope,v.body,current_setting('transaction_isolation') as isolation
   from resource r join revision v on v.key=r.key and v.version=r.current_version
   where r.key=$1 and not r.deleted and r.scope<>'authority' ${write ? "for update of r" : ""}`,
    ["Task/" + task.id]
  );
  allow(
    stored && (stored.isolation === "serializable" || (!write && stored.isolation === "repeatable read"))
  );
  const current = head(stored);
  allow(understood(current) && same(task, current));
  const spaceId = taskSpaceId(current) || undefined;
  let tracker: string;
  let source: string | undefined;
  let assignee: string | undefined;
  let isCommunity = true;
  if (spaceId) {
    const trackerId = taskTrackerId(current);
    allow(trackerId && /^[a-zA-Z0-9.-]{1,64}$/.test(trackerId));
    tracker = "Basic/" + trackerId;
    source = undefined;
    assignee = typeof current.owner?.reference === "string" ? current.owner.reference : undefined;
    isCommunity = false;
  } else {
    let placement: ReturnType<typeof checkCommunityIssue>;
    try {
      placement = checkCommunityIssue(current);
    } catch {
      allow(false);
    }
    tracker = placement.tracker;
    source = placement.responsibleUnit;
    assignee = placement.assignee;
  }

  // Use the active reference postings only to locate current protected heads.
  // Public directory listings, nominal offices, space groups and assignees
  // never establish chair authority.
  const facts = await tx`with candidates as (
    select key from term where scope=${authorityScope} and key like 'Basic/%' and code='subject'
      ${includePinned ? tx`and split_part(value,'/_history/',1)=${tracker}`
        : tx`and folded_digest=md5(lower(${tracker}))::uuid and value=${tracker}`}
    union
    select key from term where scope=${authorityScope} and key like 'PractitionerRole/%' and code='practitioner'
      and folded_digest=md5(lower(${actor}))::uuid and value=${actor}
   )
   select r.kind,r.key,r.current_version,v.body from candidates c join resource r using(key)
   join revision v on v.key=r.key and v.version=r.current_version
   where r.scope=${authorityScope} and not r.deleted`;
  const bodies = (kind: string) => facts.filter((f: any) => f.kind === kind).map(head);
  return {
    tracker,
    source,
    assignee,
    spaceId,
    isCommunity,
    scope: stored.scope,
    day,
    policies: bodies("Basic"),
    roles: bodies("PractitionerRole"),
  };
}

/**
 * Fallback authorization for unmanaged space-owned trackers (those with NO protected
 * `authority`-scope policies and an explicit `issue-space` Group). Governed trackers
 * and space-free Community issues NEVER enter this path.
 */
async function authorizeSpaceRole(
  tx: TransactionSQL,
  actor: string,
  context: Awaited<ReturnType<typeof factsFor>>,
  role: "anyone" | "members" | "leads",
  write: boolean,
) {
  allow(!context.isCommunity && context.spaceId && context.policies.length === 0);
  const groupKey = "Group/" + context.spaceId;
  const rows = await tx.unsafe(
    `select r.key, r.current_version, r.scope, v.body from resource r
     join revision v on v.key=r.key and v.version=r.current_version
     where r.key in (select jsonb_array_elements_text($1::text::jsonb)) and not r.deleted
       and (r.scope='public' or r.scope=$2)
     order by r.key ${write ? "for share of r" : ""}`,
    [JSON.stringify([actor, context.tracker, groupKey]), context.scope],
  );
  const records = new Map<string, any>();
  for (const row of rows) {
    if (row.key === context.tracker) allow(row.scope === context.scope || row.scope === "public");
    records.set(row.key, head(row));
  }
  const actorRec = records.get(actor);
  allow(actorRec && actorRec.active !== false && !actorRec._active && understood(actorRec));
  const board = records.get(context.tracker);
  allow(
    board &&
      understood(board) &&
      same(
        board.code?.coding?.filter((c: any) => c.system === CS_KIND).map((c: any) => c.code),
        ["tracker"],
      ),
  );
  const group = records.get(groupKey);
  allow(group);
  if (role === "anyone") return;
  const who = actor.slice("Practitioner/".length);
  const space = groupToSpace(group);
  const member = group.member?.find((m: any) => m.entity?.reference === actor);
  const isLead =
    space.lead === who ||
    Boolean(member?.extension?.some((x: any) => x.url === CAT_EXT_GROUP.memberRole && x.valueCode === "lead"));
  if (isLead || (role === "members" && Boolean(member))) return;
  if (role === "leads" && (await operator(tx, who))) return;
  allow(false);
}

async function activeEndpoints(
  tx: TransactionSQL,
  actor: string,
  { tracker, scope }: { tracker: string; scope: string },
  endpoints: readonly string[],
  write: boolean
) {
  // One ordered read for all endpoints. Their current states are outside
  // decision_guard, so a write holds them through transaction completion.
  const rows = await tx.unsafe(
    `select r.key,r.current_version,r.scope,v.body from resource r
  join revision v on v.key=r.key and v.version=r.current_version
  where r.key in (select jsonb_array_elements_text($1::text::jsonb)) and not r.deleted
  and (r.scope='public' or (r.key=$2 and r.scope=$3))
  order by r.key ${write ? "for share of r" : ""}`,
    [JSON.stringify([actor, tracker, ...endpoints]), tracker, scope]
  );
  const records = new Map<string, any>();
  for (const row of rows) {
    if (row.key === tracker) allow(row.scope === scope);
    records.set(row.key, head(row));
  }
  const board = records.get(tracker);
  allow(
    board &&
      understood(board) &&
      same(
        board.code?.coding?.filter((c: any) => c.system === CS_KIND).map((c: any) => c.code),
        ["tracker"]
      )
  );
  allow(active(records.get(actor)));
  return endpoints.filter((k) => active(records.get(k)));
}

async function authorizeChair(
  tx: TransactionSQL,
  actor: string,
  context: Awaited<ReturnType<typeof factsFor>>,
  policy: ReturnType<typeof protectedPolicy>,
  write: boolean
) {
  const { source, roles, day } = context;
  allow(source ? policy.eligible.includes(source) : policy.mode === "any-eligible-chair");
  const offices = currentOffices(roles, actor, day,
    new Set(policy.mode === "assigned-unit" ? [source!] : policy.eligible));
  const endpoints = source ? new Set([source, ...offices]) : offices;
  const active = await activeEndpoints(tx, actor, context, [...endpoints], write);
  allow((!source || active.includes(source)) && active.some(unit => offices.has(unit)));
}

// The host checks read access and permitted fields separately. A named editor
// has tracker-wide editing rights. Only the chair path depends on assignment.
// Unmanaged space-owned trackers (no protected policies) fall back to space access.
export async function authorizeEdit(
  tx: TransactionSQL, actor: string, task: any, now: Date, write: boolean, delegated = false
): Promise<void> {
  try {
    allow(typeof write === "boolean");
    const context = await factsFor(tx, actor, task, now, write, true);
    if (!context.isCommunity && context.policies.length === 0) {
      await authorizeSpaceRole(tx, actor, context, "anyone", write);
      return;
    }
    const policy = protectedPolicy(context.policies, context.tracker, "edit-issue");
    if ((!delegated || !policy.directOnly) && policy.editors.includes(actor)) {
      await activeEndpoints(tx, actor, context, [], write);
      return;
    }
    await authorizeChair(tx, actor, context, policy, write);
  } catch (error) {
    if (error instanceof SearchError && error.status === 403)
      throw new SearchError("Edit unavailable", 403);
    throw error;
  }
}

export async function hasProtectedPolicies(
  db: Pick<TransactionSQL, "unsafe"> & ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>),
  trackerId: string,
): Promise<boolean> {
  if (!trackerId || !/^[a-zA-Z0-9.-]{1,64}$/.test(trackerId)) return false;
  const trackerRef = "Basic/" + trackerId;
  const [row] = await db`
    select exists(
      select 1 from term t join resource r on r.key = t.key
      where r.scope = ${authorityScope} and t.scope = ${authorityScope}
        and r.kind = 'Basic' and not r.deleted
        and t.code = 'subject' and split_part(t.value, '/_history/', 1) = ${trackerRef}
    ) as found`;
  return Boolean(row?.found);
}

export async function authorizeSpaceMove(
  tx: TransactionSQL,
  actor: string,
  task: any,
  nextSpaceId: string,
  now: Date,
  write: boolean,
): Promise<void> {
  try {
    allow(typeof write === "boolean" && /^[a-zA-Z0-9.-]{1,64}$/.test(nextSpaceId));
    const context = await factsFor(tx, actor, task, now, write);
    await authorizeSpaceRole(tx, actor, context, "leads", write);
    const [dest] = await tx.unsafe(
      `select r.key, r.current_version, r.scope, v.body from resource r
       join revision v on v.key=r.key and v.version=r.current_version
       where r.key=$1 and r.scope in ('public', $2) and not r.deleted ${write ? "for share of r" : ""}`,
      ["Group/" + nextSpaceId, context.scope],
    );
    allow(dest);
    const destGroup = head(dest);
    const destSpace = groupToSpace(destGroup);
    allow(destGroup?.resourceType === "Group" && Boolean(destSpace.key));
    // If the destination space is restricted (non-public scope), require actor membership/lead or operator.
    if (dest.scope !== "public") {
      const who = actor.slice("Practitioner/".length);
      const isMember =
        destSpace.lead === who ||
        Boolean(destGroup.member?.some((m: any) => m.entity?.reference === actor));
      if (!isMember && !(await operator(tx, who))) allow(false);
    }
  } catch (error) {
    if (error instanceof SearchError && error.status === 403)
      throw new SearchError("Only a lead of the current space or an administrator can move this issue to another space.", 403);
    throw error;
  }
}

// Used both by the decision check and by the administrator's snapshot.
// A chair may hold the two required offices in different groups.
export function firstDestinations(
  context: Pick<Awaited<ReturnType<typeof factsFor>>, "roles"|"day">, actor: string,
  routing: Policy, policy: ReturnType<typeof protectedPolicy>, active: Set<string>, delegated = false
) {
  const options = routingOptions({ ...context, source: undefined }, actor, routing, active, delegated);
  const offices = !delegated && policy.editors.includes(actor) ? undefined
    : currentOffices(context.roles, actor, context.day, new Set(policy.eligible));
  if (offices) allow([...offices].some(key => active.has(key)));
  const eligible = new Set(policy.eligible);
  const permitted = options.units.filter(key => eligible.has(key) &&
    (!offices || policy.mode === "any-eligible-chair" || offices.has(key)));
  allow(permitted.length);
  return permitted;
}

export async function authorizeDecision(
  tx: TransactionSQL,
  actor: string,
  task: any,
  transition: string,
  now: Date,
  write: boolean,
  delegated = false,
  spaceRole?: "anyone" | "members" | "leads",
): Promise<void | UnitChoice[]> {
  try {
    allow(typeof write === "boolean");
    const context = await factsFor(tx, actor, task, now, write);
    if (!context.isCommunity && context.policies.length === 0) {
      await authorizeSpaceRole(tx, actor, context, spaceRole ?? "leads", write);
      return;
    }
    allow(isTransitionAction(transition));
    const { source, tracker, policies } = context;
    const policy = protectedPolicy(policies, tracker, transition);
    if (!source && transition === "triage") {
      // First assignment and acceptance are separate powers. Check both
      // against the same snapshot before offering or accepting a destination.
      const routing = policyFor(policies, tracker);
      const units = [...new Set([...routing.eligible, ...policy.eligible])];
      const active = new Set(await activeEndpoints(tx, actor, context, units, write));
      const permitted = firstDestinations(context, actor, routing, policy, active, delegated);
      return await unitChoices(tx, permitted);
    }
    allow(source && policy.eligible.includes(source));
    // This one exception uses the locked Task, never a supplied answer or a
    // stale copy of the issue. Active endpoint checks still apply.
    if ((!delegated && policy.editors.includes(actor)) || (policy.allowAssignee && actor === context.assignee)) {
      allow((await activeEndpoints(tx, actor, context, [source], write)).length);
      return;
    }
    await authorizeChair(tx, actor, context, policy, write);
  } catch (error) {
    // Leave serialization errors intact for the transaction retry loop.
    if (error instanceof SearchError && error.status === 403)
      throw new SearchError("Decision unavailable", 403);
    throw error;
  }
}

async function evaluate(
  tx: TransactionSQL,
  actor: string,
  task: any,
  at: Date,
  write: boolean,
  delegated: boolean
): Promise<Options> {
  const context = await factsFor(tx, actor, task, at, write);
  const policy = policyFor(context.policies, context.tracker);
  const active = await activeEndpoints(tx, actor, context, policy.eligible, write);
  return routingOptions(context, actor, policy, new Set(active), delegated);
}

export function routesUnassigned(policy: Policy) {
  return policy.triage && (policy.mode === "any-eligible-chair" || policy.editors.length > 0);
}

function routingOptions(
  context: Pick<Awaited<ReturnType<typeof factsFor>>, "roles"|"source"|"day">, actor: string, policy: Policy, active: Set<string>, delegated: boolean
): Options {
  const { source } = context;
  const named = !delegated && policy.editors.includes(actor);
  // Only participants who could route an unassigned issue may clear it.
  const triage = policy.triage && (named || policy.mode === "any-eligible-chair");
  const eligible = policy.eligible.filter(key => active.has(key));
  allow(source ? eligible.includes(source) : triage);
  if (!named) {
    const offices = currentOffices(context.roles, actor, context.day,
      new Set(policy.mode === "assigned-unit" ? [source!] : policy.eligible));
    allow(eligible.some(k => offices.has(k)));
  }
  return { units: eligible.filter((k) => k !== source), triage: !!source && triage };
}

type UnitChoice = { reference: string; display: string };

export async function unitChoices(tx: TransactionSQL, units: string[]): Promise<UnitChoice[]> {
  // The policy supplies keys. Only public organization names can appear here.
  const rows = units.length
    ? await tx`select r.key,v.body::jsonb->>'name' as name
    from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key in ${tx(units)} and r.scope='public' and not r.deleted order by name, r.key`
    : [];
  if (rows.length !== units.length) throw new SearchError("Destination list unavailable", 403);
  return rows.map((row: any) => ({ reference: row.key, display: row.name || row.key }));
}

export function reassignmentOptions(
  tx: TransactionSQL,
  actor: string,
  task: any,
  at: Date,
  delegated = false
): Promise<Options> {
  return evaluate(tx, actor, task, at, false, delegated);
}

export async function authorizeReassignment(
  tx: TransactionSQL,
  actor: string,
  task: any,
  destination: string | undefined,
  at: Date,
  delegated = false
): Promise<void> {
  const options = await evaluate(tx, actor, task, at, true, delegated);
  allow(destination === undefined ? options.triage : options.units.includes(destination));
}

// Trusted offline installation only. Validate the complete replacement using
// the same policy parser and public endpoints as a decision. Never repurpose
// another authority Basic or change the tracker or action under an existing ID.
export async function checkTrackerPolicyReplacement(tx: TransactionSQL, actor: string, body: any, prior: number) {
  const tracker = body?.subject?.reference;
  const action = body?.code?.coding?.[0]?.code;
  allow(person.test(actor) && typeof tracker === "string" && /^Basic\/[A-Za-z0-9.-]{1,64}$/.test(tracker));
  allow(body?.resourceType === "Basic" && typeof body.id === "string" && /^[A-Za-z0-9.-]{1,64}$/.test(body.id));
  allow(action === "create-issue" || action === "edit-issue" || action === "reassign" || isTransitionAction(action));
  allow(Object.keys(body).every(k => ["resourceType", "id", "code", "subject", "extension"].includes(k)));
  validateResource(body);
  const [root] = await tx`select scope from resource where key=${tracker} and not deleted for share`;
  allow(root && root.scope !== authorityScope && !isIdentityScope(root.scope) && !isUserScope(root.scope));
  const key = "Basic/" + body.id;
  const [existing] = await tx`select key,scope,current_version,deleted from resource where key=${key} for update`;
  if (existing ? existing.deleted || existing.scope !== authorityScope || existing.current_version !== prior : prior !== 0)
    throw new SearchError("Tracker policy changed", 412);
  const parse = (basics: any[]) => action === "create-issue"
    ? protectedIntake(basics, tracker, true)
    : protectedPolicy(basics, tracker, action, true);
  const candidates = await tx`select r.key,r.current_version,v.body from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where r.scope=${authorityScope} and r.kind='Basic' and not r.deleted and
    (r.key=${key} or v.body::jsonb->'subject'->>'reference'=${tracker}
      or split_part(v.body::jsonb->'subject'->>'reference','/_history/',1)=${tracker})`;
  const others = [];
  let previous;
  for (const row of candidates) {
    const current = head(row);
    if (row.key === key) {
      parse([current]);
      previous = current;
    }
    else others.push(current);
  }
  const policy = parse([...others, body]);
  // A retired unit or inactive filer must not prevent turning a policy off.
  if (!policy.enabled) {
    allow(previous && same(body.extension, previous.extension.map((e: any) =>
      e.url === policy.activeUrl ? { ...e, valueBoolean: false } : e)));
  }
  const endpoints = policy.enabled ? [...policy.eligible, ...("editors" in policy ? policy.editors : [])] : [];
  allow((await activeEndpoints(tx, actor, { tracker, scope: root.scope }, endpoints, true)).length === endpoints.length);
}

// Only the offline operator can turn a reviewed appointment into authority.
// A directory role and its dates alone are never a grant. A correction may
// change dates or revoke authority, but cannot silently move it to a new person.
export async function checkAppointmentReplacement(tx: TransactionSQL, actor: string, body: any, prior: number) {
  const practitioner = body?.practitioner?.reference;
  const org = body?.organization?.reference;
  const role = body?.code?.[0]?.coding?.[0]?.code;
  const { start, end } = body?.period ?? {};
  allow(person.test(actor) && typeof practitioner === "string" && person.test(practitioner));
  allow(typeof org === "string" && unit.test(org) && (role === "chair" || role === "cochair"));
  allow(typeof body.id === "string" && /^[A-Za-z0-9.-]{1,64}$/.test(body.id));
  allow(validDay(start) && validDay(end) && start <= end && typeof body.active === "boolean");
  const spec = { id: body.id, practitioner, unit: org, role };
  allow(same(body, { ...verifiedChair({ ...spec, start, end }), active: body.active }));
  validateResource(body);
  const key = "PractitionerRole/" + body.id;
  const [existing] = await tx`select r.key,r.current_version,r.deleted,r.scope,v.body
    from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key=${key} for update of r`;
  if (existing ? existing.deleted || existing.scope !== authorityScope || existing.current_version !== prior : prior !== 0)
    throw new SearchError("Appointment changed", 412);
  if (existing) {
    const { meta, ...old } = head(existing);
    allow(Object.keys(meta).every(k => k === "versionId" || k === "lastUpdated"));
    allow(typeof old.active === "boolean" && validDay(old.period?.start) && validDay(old.period?.end));
    allow(same(old, { ...verifiedChair({ ...spec, start: old.period.start, end: old.period.end }), active: old.active }));
    if (!body.active) allow(old.active && same(body.period, old.period));
  } else allow(body.active);

  const refs = new Set(body.active ? [actor, practitioner, org] : [actor]);
  const endpoints = await tx`select r.key,r.current_version,v.body from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where r.key in ${tx([...refs])} and not r.deleted and r.scope='public' order by r.key for share of r`;
  allow(endpoints.length === refs.size && endpoints.every((row: any) => active(head(row))));
  if (!body.active) return;
  // Date intervals are inclusive. The same person may chair several units
  // and hold successive terms in the same unit.
  const other = await tx`select 1 from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.scope=${authorityScope} and r.kind='PractitionerRole' and not r.deleted and r.key<>${key}
      and v.body::jsonb->'practitioner'->>'reference'=${practitioner}
      and v.body::jsonb->'organization'->>'reference'=${org}
      and v.body::jsonb->>'active'='true'
      and v.body::jsonb->'extension' @> ${JSON.stringify([{ url: verifiedUrl, valueBoolean: true }])}::text::jsonb
      and v.body::jsonb->'period'->>'start'<=${end} and v.body::jsonb->'period'->>'end'>=${start} limit 1`;
  allow(!other.length);
}

export type UnitDecisionGrant = Record<
  string,
  {
    actions: string[];
    assigneeInput: boolean;
    canEdit: boolean;
    canReassign: boolean;
    canClearUnit: boolean;
  }
>;

export type TrackerViewerGrant = {
  governed: boolean;
  canEditAll: boolean;
  canEditUnassigned: boolean;
  canTriageUnassigned: boolean;
  canAssignUnassigned: boolean;
  reassignUnits: UnitChoice[];
};

export type ViewerAuthority = {
  byUnit: Map<string, UnitDecisionGrant>;
  byTracker: Map<string, TrackerViewerGrant>;
};

/**
 * Per-unit (`Organization/<id>`) and per-tracker (`Basic/<trackerId>`) action, edit, and
 * reassignment grants for `practitionerId`, evaluated from the exact same `authority`-scope
 * `PractitionerRole` and `Basic` policies (via `protectedPolicy`) as `authorizeDecision`,
 * `authorizeEdit`, and `authorizeReassignment`.
 */
export async function viewerAuthority(
  db: Pick<TransactionSQL, "unsafe"> & ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>),
  practitionerId: string,
  now = new Date(),
): Promise<ViewerAuthority> {
  const empty: ViewerAuthority = { byUnit: new Map(), byTracker: new Map() };
  const actor = "Practitioner/" + practitionerId;
  if (!person.test(actor) || !Number.isFinite(now.getTime())) return empty;
  const day = now.toISOString().slice(0, 10);
  if (!validDay(day)) return empty;
  const rows = await db`
    select r.kind, r.key, r.current_version, v.body
    from resource r join revision v on v.key = r.key and v.version = r.current_version
    where r.scope = ${authorityScope} and not r.deleted
      and (
        (r.kind = 'PractitionerRole' and v.body::jsonb->'practitioner'->>'reference' = ${actor})
        or r.kind = 'Basic'
      )`;
  const roles: any[] = [];
  const basicsByTracker = new Map<string, any[]>();
  for (const row of rows) {
    let body: any;
    try { body = head(row); } catch { continue; }
    if (row.kind === "PractitionerRole") roles.push(body);
    else if (row.kind === "Basic" && typeof body.subject?.reference === "string") {
      const ref = body.subject.reference.split("/_history/")[0];
      const list = basicsByTracker.get(ref) ?? [];
      list.push(body);
      basicsByTracker.set(ref, list);
    }
  }
  const heldUnits = new Set<string>();
  for (const role of roles) {
    const org = role.organization?.reference;
    if (typeof org !== "string" || !unit.test(org) || !active(role)) continue;
    const { start, end } = role.period ?? {};
    if (!validDay(start) || !validDay(end) || day < start || day > end || !same(role.period, { start, end })) continue;
    const code = role.code?.[0]?.coding?.[0]?.code;
    if (
      (code === "chair" || code === "cochair") &&
      same(role.code, [{ coding: [{ system: officeSystem, code }] }]) &&
      same(role.practitioner, { reference: actor }) &&
      same(role.organization, { reference: org }) &&
      same(role.extension, [{ url: verifiedUrl, valueBoolean: true }])
    ) {
      heldUnits.add(org);
    }
  }
  // Resolve active public organizations referenced by any routing/triage policy in one query.
  const candidateOrgs = new Set<string>();
  for (const basics of basicsByTracker.values()) {
    for (const b of basics) {
      for (const e of b.extension ?? []) {
        const ref = e?.valueReference?.reference;
        if (typeof ref === "string" && unit.test(ref)) candidateOrgs.add(ref);
      }
    }
  }
  const activeOrgs = new Map<string, string>();
  if (candidateOrgs.size) {
    const orgRows = await db`
      select r.key, r.current_version, v.body
      from resource r join revision v on v.key = r.key and v.version = r.current_version
      where r.key in (select jsonb_array_elements_text(${JSON.stringify([...candidateOrgs])}::text::jsonb))
        and r.scope = 'public' and not r.deleted`;
    for (const row of orgRows) {
      try {
        const body = head(row);
        if (active(body)) activeOrgs.set(row.key, (typeof body.name === "string" && body.name) || row.key);
      } catch {
        // skip malformed
      }
    }
  }

  const grants = new Map<
    string,
    Map<string, { actions: Set<string>; assigneeInput: boolean; canEdit: boolean; canReassign: boolean; canClearUnit: boolean }>
  >();
  const touch = (org: string, trackerRef: string) => {
    let byTracker = grants.get(org);
    if (!byTracker) grants.set(org, (byTracker = new Map()));
    let g = byTracker.get(trackerRef);
    if (!g) byTracker.set(trackerRef, (g = { actions: new Set(), assigneeInput: false, canEdit: false, canReassign: false, canClearUnit: false }));
    return g;
  };
  const byTracker = new Map<string, TrackerViewerGrant>();

  for (const [tracker, basics] of basicsByTracker) {
    const exactBasics = basics.filter((b) => b.subject?.reference === tracker);
    const trackerGrant: TrackerViewerGrant = {
      governed: true,
      canEditAll: false,
      canEditUnassigned: false,
      canTriageUnassigned: false,
      canAssignUnassigned: false,
      reassignUnits: [],
    };
    const actions = new Set<string>();
    for (const b of exactBasics) {
      const code = b.code?.coding?.[0]?.code;
      if (isTransitionAction(code)) actions.add(code);
    }
    for (const action of actions) {
      let policy: ReturnType<typeof protectedPolicy>;
      try { policy = protectedPolicy(exactBasics, tracker, action); } catch { continue; }
      const isEditor = policy.editors.includes(actor);
      const anyChair = policy.mode === "any-eligible-chair" && policy.eligible.some((u) => heldUnits.has(u) && activeOrgs.has(u));
      for (const org of policy.eligible) {
        if (!activeOrgs.has(org)) continue;
        const g = touch(org, tracker);
        if (isEditor || anyChair || heldUnits.has(org)) g.actions.add(action);
        if (policy.allowAssignee && action === "provide-input") g.assigneeInput = true;
      }
    }
    // Edit policy (pinned subjects compete, matching authorizeEdit).
    try {
      const editPol = protectedPolicy(basics, tracker, "edit-issue");
      const isEditor = editPol.editors.includes(actor);
      const anyChair = editPol.mode === "any-eligible-chair" && editPol.eligible.some((u) => heldUnits.has(u) && activeOrgs.has(u));
      if (isEditor) trackerGrant.canEditAll = true;
      if (isEditor || anyChair) trackerGrant.canEditUnassigned = true;
      for (const org of editPol.eligible) {
        if (!activeOrgs.has(org)) continue;
        if (isEditor || anyChair || heldUnits.has(org)) touch(org, tracker).canEdit = true;
      }
    } catch {
      // edit policy unavailable or disabled
    }
    // Reassignment policy.
    let routing: Policy | undefined;
    try { routing = policyFor(exactBasics, tracker); } catch {}
    if (routing) {
      const activeEligible = routing.eligible.filter((u) => activeOrgs.has(u));
      const isRouter = routing.editors.includes(actor);
      const anyChair = routing.mode === "any-eligible-chair" && activeEligible.some((u) => heldUnits.has(u));
      const canTriageClear = routing.triage && (isRouter || routing.mode === "any-eligible-chair");
      let viewerCanRouteAny = false;
      if (canTriageClear && (isRouter || anyChair)) {
        trackerGrant.canAssignUnassigned = activeEligible.length > 0;
        viewerCanRouteAny = true;
      }
      for (const org of activeEligible) {
        if (isRouter || anyChair || heldUnits.has(org)) {
          const g = touch(org, tracker);
          g.canReassign = activeEligible.length > 1 || canTriageClear;
          g.canClearUnit = canTriageClear;
          viewerCanRouteAny = true;
        }
      }
      if (viewerCanRouteAny) {
        trackerGrant.reassignUnits = activeEligible
          .map((reference) => ({ reference, display: activeOrgs.get(reference) || reference }))
          .sort((a, b) => a.display.localeCompare(b.display) || a.reference.localeCompare(b.reference));
      }
      // First triage (requires both routing + triage decision policy).
      try {
        const triagePol = protectedPolicy(exactBasics, tracker, "triage");
        const activeSet = new Set([...activeEligible, ...triagePol.eligible.filter((u) => activeOrgs.has(u))]);
        firstDestinations({ roles, day }, actor, routing, triagePol, activeSet, false);
        trackerGrant.canTriageUnassigned = true;
      } catch {
        // cannot first-triage unassigned
      }
    }
    byTracker.set(tracker, trackerGrant);
  }

  const byUnit = new Map<string, UnitDecisionGrant>();
  for (const [org, trackerMap] of grants) {
    const rec: UnitDecisionGrant = {};
    for (const [trackerRef, g] of trackerMap) {
      rec[trackerRef] = {
        actions: [...g.actions],
        assigneeInput: g.assigneeInput,
        canEdit: g.canEdit,
        canReassign: g.canReassign,
        canClearUnit: g.canClearUnit,
      };
    }
    byUnit.set(org, rec);
  }
  return { byUnit, byTracker };
}

export async function viewerDecisionUnits(
  db: Pick<TransactionSQL, "unsafe"> & ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>),
  practitionerId: string,
  now = new Date(),
): Promise<Map<string, UnitDecisionGrant>> {
  return (await viewerAuthority(db, practitionerId, now)).byUnit;
}
