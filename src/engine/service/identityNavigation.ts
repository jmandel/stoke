// This is a protected approval for the existing Community build. Runtime
// identity, permissions and source attribution do not consult this record.
import { createHash } from "node:crypto";
import type { TransactionSQL } from "bun";
import { reviewScope } from "../../community/account";
import { profilePin, type Approval, type Navigation } from "../../community/profileNavigation";
import { EXT, NS } from "../../model";
import { SearchError } from "../query";
import { isSubsetted, parseResource } from "../wire";

const system = NS + "/CodeSystem/profile-navigation";
const ext = NS + "/StructureDefinition/profile-navigation-";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const linkKey = (from: string) => "Basic/navigation-" + hash(from).slice(0, 48);
const conflict = () => new SearchError("Profile navigation requires a fresh independent review", 409);
const stale = () => new SearchError("Refresh the profile navigation plan", 412);
const ref = (name: string, reference: string) => ({ name, valueReference: { reference } });
type Citation = { key: string; version: number };
const versioned = (ref: Citation) => ref.key + "/_history/" + ref.version;

export function navigationDecision(body: string, key: string) {
  const record = parseResource(body);
  const code = record.code?.coding?.[0];
  const person = (reference: string) => /^Practitioner\/([A-Za-z0-9.-]{1,64})\/_history\/[1-9]\d*$/.exec(reference)?.[1];
  const from = person(record.subject?.reference);
  const to = person(record.extension?.[0]?.valueReference?.reference);
  const approvalCase = record.extension?.[1]?.valueReference?.reference;
  const stamp = record.identifier?.[0]?.value;
  const reviewer = record.author?.reference;
  if (!from || !to || from === to || !from.startsWith("cf-") || linkKey(from) !== key ||
      record.resourceType !== "Basic" || "Basic/" + record.id !== key || record.implicitRules ||
      record.modifierExtension || isSubsetted(record) || record.code?.coding?.length !== 1 ||
      code?.system !== system || !["publish","retract"].includes(code.code) ||
      record.identifier?.length !== 1 || record.identifier[0].system !== system || !/^[a-f0-9]{64}$/.test(stamp) ||
      record.extension?.length !== 2 || record.extension[0].url !== ext + "target" ||
      record.extension[1].url !== ext + "case" || !/^Task\/[A-Za-z0-9.-]{1,64}\/_history\/[1-9]\d*$/.test(approvalCase) ||
      !/^Practitioner\/[A-Za-z0-9.-]{1,64}$/.test(reviewer)) throw conflict();
  const approval: Approval = {
    from, to, stamp, action: "publish", reviewer, reason: "Approved profile navigation in " + approvalCase,
  };
  return { approval, publish: code.code === "publish", approvalCase };
}

// Identical replay is harmless. A decision never replaces a different
// operator-approved binding or silently overrides changed upstream evidence.
export function reconcileNavigation(navigation: Navigation, head: ReturnType<typeof navigationDecision>) {
  const { approval, publish } = head;
  const previous = navigation.approved.get(approval.from);
  if (previous && (previous.to !== approval.to || previous.stamp !== approval.stamp)) throw conflict();
  if (!publish) return;
  return previous ?? approval;
}

// The protected build candidate already requires an exact reviewed source
// key. Also verify the public rows in THIS workspace and reject a bound
// source even if its Practitioner still looks like an inactive import.
export async function currentCandidate(
  tx: TransactionSQL, navigation: Navigation, from: string, to: string, bindings: ReadonlyMap<string, number>
) {
  const candidate = navigation.eligible.get(from);
  const source = "Practitioner/" + from, target = "Practitioner/" + to;
  if (!candidate || candidate.to !== to || bindings.has(source)) return;
  const rows = await tx`select r.key,v.body,v.version from resource r join revision v
    on v.key=r.key and v.version=r.current_version where r.key in (${source},${target})
    and r.scope='public' and not r.deleted`;
  if (rows.length !== 2) return;
  for (const row of rows) {
    const p = parseResource(row.body);
    if (profilePin(row.version, row.body) !== (row.key === source ? candidate.fromPin : candidate.toPin) ||
        p.modifierExtension || p.implicitRules || p._active || isSubsetted(p)) return;
    if (row.key === source && (p.active !== false || p.extension?.some((e: any) => e.url === EXT.githubLogin))) return;
  }
  return candidate;
}

export async function navigationPlan(
  tx: TransactionSQL, actor: string, task: any, proposal: { action: string; refs: Citation[] },
  navigation: Navigation, bindings: ReadonlyMap<string, number>, expiresAt?: string
) {
  if (task.status !== "requested" || task.output || task.requester?.reference === actor) return;
  // A split returns the detached bylines to the existing old Practitioner.
  const [target, source, evidence] = proposal.refs;
  const from = source.key.slice(13), to = target.key.slice(13);
  if (!from.startsWith("cf-")) return;
  const key = linkKey(from);
  const [head] = await tx`select r.current_version,v.body from resource r join revision v
    on r.key=v.key and r.current_version=v.version
    where r.key=${key} and r.scope=${reviewScope} and not r.deleted
    ${expiresAt ? tx`for update of r` : tx``}`;
  const installed = navigation.approved.get(from);
  const previous = head ? navigationDecision(head.body, key) : undefined;
  // Show the comparison even if an operator has changed the installed
  // decision. A stale candidate may still be withdrawn, never published.
  if (previous && installed &&
      (previous.approval.to !== installed.to || previous.approval.stamp !== installed.stamp)) return;
  const existing = previous ? reconcileNavigation(navigation, previous) : installed;
  const publish = proposal.action === "merge-people";
  if (publish ? !!existing : existing?.to !== to) return;
  const binding = publish ? await currentCandidate(tx, navigation, from, to, bindings) : existing;
  if (!binding || (installed && binding.stamp !== installed.stamp)) return;
  const [{ now }] = await tx`select clock_timestamp() as now`;
  const limit = now.getTime() + 15 * 60_000;
  const expires = expiresAt ?? new Date(limit).toISOString();
  if (!(Date.parse(expires) > now.getTime() && Date.parse(expires) <= limit)) throw stale();
  const decision = publish ? "publish" : "retract";
  const part = [
    ref("from", versioned(source)), ref("to", versioned(target)), ref("reviewer", actor),
    { name: "decision", valueCode: decision }, { name: "expires", valueInstant: expires },
    { name: "effect", valueString: publish
      ? "Approve a public link from the former byline to this profile on both sites in a future build."
      : "Remove this public link from both sites in a future build. Keep the original byline." },
  ];
  const caseRef = "Task/" + task.id + "/_history/";
  const digest = hash(["profile-navigation-case-v1", part, caseRef + task.meta.versionId,
    versioned(evidence), task.input, binding.stamp, installed ?? null, head?.current_version ?? 0]);
  return {
    parameter: { name: "profileLink", part: [...part, { name: "digest", valueString: digest }] },
    confirm(choice: string, expected: string) {
      if (choice !== decision || expected !== digest) throw stale();
      const version = (head?.current_version ?? 0) + 1;
      task.status = "completed";
      task.output = [
        { type: { text: "Profile navigation decision" }, valueReference: { reference: key + "/_history/" + version } },
        { type: { text: "Approved action for the next public profile build" }, valueCode: decision },
      ];
      return {
        resource: {
          resourceType: "Basic", id: key.slice(6), code: { coding: [{ system, code: decision }] },
          identifier: [{ system, value: binding.stamp }],
          subject: { reference: versioned(source) }, author: { reference: actor },
          created: now.toISOString().slice(0,10),
          extension: [
            { url: ext + "target", valueReference: { reference: versioned(target) } },
            { url: ext + "case", valueReference: { reference: caseRef + (Number(task.meta.versionId) + 1) } },
          ],
        },
        request: { method: "PUT", url: key,
          ...(head ? { ifMatch: 'W/"' + head.current_version + '"' } : { ifNoneMatch: "*" }) },
      };
    },
  };
}
