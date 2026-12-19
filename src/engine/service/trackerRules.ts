// Projection of a single repeatable-read snapshot. No raw authority resources
// leave this operation. A rule alone cannot grant read access to its tracker.
import type { TransactionSQL } from "bun";
import { isTransitionAction, type DecisionCode } from "../../community/decisions";
import {
  active, currentOffices, firstDestinations, policyCandidates, policyFor,
  protectedPolicy, routesUnassigned,
} from "../../community/authority";
import { intakeCandidates, protectedIntake } from "../../community/intake";
import type { TrackerRef, TrackerReview, TrackerRule, TrackerRules } from "../../community/trackerRules";
import { CS_KIND, NS, joinTrackers, practitionerToUser, stateName, type Tracker } from "../../model";
import { standaloneCreate, supportedTransition } from "../../workflow/server";
import { authorityScope } from "../access/policy";
import { SearchError } from "../query";
import { parseRevision } from "../wire";

type Action = "create-issue" | "edit-issue" | "reassign" | DecisionCode;
const policySystem = NS + "/CodeSystem/engine-policy";

function readRule(tr: Tracker, action: Action, policies: any[], endpoint: (key: string) => TrackerRef): TrackerRule {
  const tracker = "Basic/" + tr.id;
  const transition = tr.transitions.find(t => t.code === action);
  let label = transition?.name ?? action;
  if (transition && tr.transitions.some(t => t !== transition && t.name === label)) {
    const sources = transition.from.map(s => stateName(tr, s));
    if (sources.length) label += " · " + sources.join(", ");
  }
  const rule: TrackerRule = {
    action,
    label: action === "create-issue" ? "File an issue" : action === "edit-issue" ? "Edit an issue" :
      action === "reassign" ? "Change responsible group" : label,
    supported: action === "create-issue" ? tr.transitions.some(t => standaloneCreate(tr, t)) :
      action === "edit-issue" || action === "reassign" || !!(transition && supportedTransition(tr, transition)),
    state: "missing", allowAssignee: false, signedIn: false, triage: false, directOnly: false, groups: [], people: [],
  };
  // As on writes, pinned subjects compete on filing and editing only.
  const facts = action === "create-issue" || action === "edit-issue" ? policies :
    policies.filter(p => p.subject.reference === tracker);
  const candidates = action === "create-issue" ? intakeCandidates(facts) : policyCandidates(facts, action);
  if (!candidates.length) return rule;
  if (candidates.length === 1) {
    rule.reference = "Basic/" + candidates[0].id;
    rule.version = candidates[0].meta.versionId;
  }
  try {
    if (action === "create-issue") {
      const p = protectedIntake(facts, tracker, true);
      return { ...rule, state: p.enabled ? "enabled" : "disabled", signedIn: p.signedIn, people: p.eligible.map(endpoint) };
    }
    const p = protectedPolicy(facts, tracker, action, true);
    return {
      ...rule, state: p.enabled ? "enabled" : "disabled", mode: p.mode, allowAssignee: p.allowAssignee,
      triage: action === "reassign" && p.enabled && routesUnassigned(policyFor(facts, tracker)),
      directOnly: p.directOnly && p.editors.length > 0,
      groups: p.eligible.map(endpoint), people: p.editors.map(endpoint),
    };
  } catch (e) {
    if (!(e instanceof SearchError && e.status === 403)) throw e;
    return { ...rule, state: "invalid" };
  }
}

export async function trackerRules(tx: TransactionSQL, scopes: string[], intakeEnabled: boolean): Promise<TrackerRules> {
  const [clock] = await tx`select transaction_timestamp() as stamp`;
  const asOf = new Date(clock.stamp).toISOString();
  const day = asOf.slice(0, 10);
  const definitions = await tx`select r.key, r.scope, v.body from resource r
    join revision v on v.key=r.key and v.version=r.current_version
    where not r.deleted and r.kind='Basic' and r.scope in ${tx(scopes)}
    and v.body::jsonb->'code'->'coding' @> jsonb_build_array(jsonb_build_object('system',${CS_KIND}::text))
    order by r.key`;
  const catalog = definitions.map((row: { body:string }) => parseRevision(row.body));
  const { trackers } = joinTrackers(catalog);
  const keys = trackers.map(tr => "Basic/" + tr.id);
  if (!keys.length) return { asOf, intakeEnabled, trackers: [], appointments: [] };
  const facts = await tx`select distinct t.value, v.body from term t join resource r on r.key=t.key
    join revision v on v.key=r.key and v.version=r.current_version
    where r.scope=${authorityScope} and t.scope=${authorityScope} and not r.deleted and
      ((r.kind='Basic' and t.code='subject' and split_part(t.value,'/_history/',1) in ${tx(keys)})
      or (r.kind='PractitionerRole' and t.code='practitioner'))`;
  const policies = new Map<string, any[]>(), offices = new Map<string, any[]>();
  for (const { value, body } of facts) {
    const data = parseRevision(body);
    const policy = data.resourceType === "Basic";
    const target = policy ? policies : offices;
    const key = policy ? value.split("/_history/")[0] : value;
    if (!target.has(key)) target.set(key, []);
    target.get(key)!.push(data);
  }
  const endpoints = new Map<string, TrackerRef>();
  function endpoint(reference: string) {
    if (!endpoints.has(reference)) endpoints.set(reference, { reference, name: reference, active: false });
    return endpoints.get(reference)!;
  }
  const groups = new Set<string>();
  const reviews: TrackerReview[] = trackers.map(tr => {
    const reference = "Basic/" + tr.id;
    const trPolicies = policies.get(reference) ?? [];
    const orphanActions = trPolicies.flatMap((p: any) =>
      (p.code?.coding ?? [])
        .filter((c: any) => c.system === policySystem && isTransitionAction(c.code))
        .map((c: any) => c.code as string)
    );
    const actions: Action[] = [
      ...new Set<Action>([
        "create-issue", "edit-issue", "reassign",
        ...tr.transitions.filter(t => t.from.length > 0).map(t => t.code),
        ...orphanActions,
      ]),
    ];
    const rules = actions.map(action => readRule(tr, action, trPolicies, endpoint))
      .filter(r => r.supported || r.state !== "missing");
    for (const rule of rules) for (const group of rule.groups) groups.add(group.reference);
    return { reference, name: tr.name, key: tr.key, rules, firstAssignment: [], firstChairs: [], firstNamed: [] };
  });

  const appointments: TrackerRules["appointments"] = [];
  for (const [actor, roles] of offices) {
    for (const group of new Set<string>(roles.map(r => r.organization?.reference))) {
      if (!groups.has(group)) continue;
      const matches: any[] = [];
      try {
        currentOffices(roles, actor, day, new Set([group]), matches);
      } catch (e) {
        if (e instanceof SearchError && e.status === 403) continue;
        throw e;
      }
      const [role] = matches;
      appointments.push({
        role: role.code[0].coding[0].code, person: endpoint(actor), group: endpoint(group),
        reference: "PractitionerRole/" + role.id, version: role.meta.versionId, ...role.period,
      });
    }
  }
  if (endpoints.size) {
    const rows = await tx`select r.key,v.body from resource r join revision v
      on v.key=r.key and v.version=r.current_version where not r.deleted and r.scope='public'
      and r.key in ${tx([...endpoints.keys()])}`;
    for (const row of rows) {
      const item = endpoint(row.key), body = parseRevision(row.body);
      item.active = active(body);
      item.name = (body.resourceType === "Practitioner" ? practitionerToUser(body).name : body.name) || item.reference;
    }
  }
  for (const tr of reviews) {
    const routing = tr.rules.find(r => r.action === "reassign" && r.triage);
    const triage = tr.rules.find(r => r.action === "triage" && r.state === "enabled" && r.supported);
    if (!routing || !triage) continue;
    tr.firstAssignment = routing.groups.filter(g => g.active && triage.groups.includes(g));
    const facts = policies.get(tr.reference)!.filter(p => p.subject.reference === tr.reference);
    const route = policyFor(facts, tr.reference);
    const decision = protectedPolicy(facts, tr.reference, "triage");
    const activeGroups = new Set([...routing.groups, ...triage.groups].filter(g => g.active).map(g => g.reference));
    // Check the same two grants as first triage. A named grant can
    // supply either one, with a current appointment supplying the other.
    const named = new Set([...route.editors, ...decision.editors]);
    for (const actor of new Set([...offices.keys(), ...named])) {
      if (!endpoints.get(actor)?.active) continue;
      const roles = offices.get(actor) ?? [];
      try {
        firstDestinations({ day, roles }, actor, route, decision, activeGroups);
        (named.has(actor) ? tr.firstNamed : tr.firstChairs).push(endpoint(actor));
      } catch (e) {
        if (!(e instanceof SearchError && e.status === 403)) throw e;
      }
    }
  }
  return { asOf, intakeEnabled, trackers: reviews, appointments: appointments.filter(a => a.group.active && a.person.active) };
}
