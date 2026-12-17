// A protected decision for an offline import of historical authorship.
// The source ledger stays private and no runtime identity lookup uses this.
import type { SQL, TransactionSQL } from "bun";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { reviewScope } from "../../community/account";
import { actionSystem, identityTracker } from "../../community/identityReview";
import { profilePin } from "../../community/profileNavigation";
import { sourceDecisionRows, type SourceDecision, type SourceRepair, type SourceRepairs } from "../../community/sourceRepair";
import { NS, taskTrackerId } from "../../model";
import { requireGeneration } from "../generations";
import { SearchError } from "../query";
import { isSubsetted, parseResource } from "../wire";

const system = NS + "/CodeSystem/source-authorship";
const ext = NS + "/StructureDefinition/source-authorship-";
const keyOf = (pin: string) => "Basic/source-" + pin.slice(0, 48);
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const conflict = () => new SearchError("Review the current source mapping and its earlier decisions", 409);
const stale = () => new SearchError("Refresh the source attribution plan", 412);
const ref = (name: string, reference: string) => ({ name, valueReference: { reference } });
type Citation = { key: string; version: number };
type Head = { key: string; body: string; current_version: number };
const versioned = (c: Citation) => c.key + "/_history/" + c.version;
const complete = (r: any) => !r.implicitRules && !r.modifierExtension && !isSubsetted(r);

// The case reader already checks its citations. Also compare the full
// Practitioner pins from the private build, including at offline export.
async function current(tx: TransactionSQL, row: SourceRepair) {
  const from = "Practitioner/" + row.from, to = "Practitioner/" + row.to;
  const [evidence, version] = row.evidence.split("/_history/");
  const results = await tx`select r.key,v.version,v.body from resource r join revision v
    on r.key=v.key and r.current_version=v.version where r.scope='public' and not r.deleted
    and r.key in (${from},${to},${evidence})`;
  if (results.length !== 3) return;
  const refs = new Map<string, string>();
  for (const r of results) {
    const resource = parseResource(r.body);
    if (!complete(resource) || resource._active ||
        (r.key === evidence ? String(r.version) !== version :
          profilePin(r.version, r.body) !== (r.key === from ? row.fromPin : row.toPin))) return;
    refs.set(r.key, r.key + "/_history/" + r.version);
  }
  return { original: refs.get(from)!, replacement: refs.get(to)! };
}

function record(row: SourceRepair, refs: { original: string; replacement: string },
  decision: string, reviewer: string, approvalCase: string) {
  return {
    resourceType: "Basic", id: keyOf(row.pin).slice(6), code: { coding: [{ system, code: decision }] },
    identifier: [{ system, value: row.pin }, { system: system + "/mapping", value: hash(row) }],
    subject: { reference: refs.original }, author: { reference: reviewer },
    extension: [
      { url: ext + "replacement", valueReference: { reference: refs.replacement } },
      { url: ext + "evidence", valueReference: { reference: row.evidence } },
      { url: ext + "case", valueReference: { reference: approvalCase } },
    ],
  };
}

async function verifyHead(tx: TransactionSQL, head: Head, row: SourceRepair,
  refs: { original: string; replacement: string }): Promise<SourceDecision> {
  const { meta, ...body } = parseResource(head.body);
  const version = head.current_version;
  const decision = version % 2 ? "apply" : "reverse";
  const reviewer = body.author?.reference;
  const approvalCase = body.extension?.[2]?.valueReference?.reference;
  if (!complete({ meta }) || meta?.versionId !== String(version) || head.key !== keyOf(row.pin) ||
      !isDeepStrictEqual(body, record(row, refs, decision, reviewer, approvalCase))) throw conflict();
  const result = { ...row, decision, reviewer, approvalCase, version } as SourceDecision;
  sourceDecisionRows([result]);
  const [key, rev] = approvalCase.split("/_history/");
  const [stored] = await tx`select v.body from resource r join revision v on r.key=v.key and r.current_version=v.version
    where r.key=${key} and r.current_version=${Number(rev)} and not r.deleted and r.scope=${reviewScope}`;
  const task = stored && parseResource(stored.body);
  if (!task || !complete(task) || task.status !== "completed" || "Basic/" + taskTrackerId(task) !== identityTracker ||
      task.code?.coding?.[0]?.system !== actionSystem ||
      task.code.coding[0].code !== (decision === "apply" ? "merge-people" : "split-people") ||
      task.output?.[0]?.valueReference?.reference !== head.key + "/_history/" + version ||
      task.output?.[1]?.valueCode !== decision || task.requester?.reference === reviewer ||
      task.note?.at(-1)?.authorReference?.reference !== reviewer) throw conflict();
  return result;
}

export async function sourcePlan(tx: TransactionSQL, actor: string, task: any, responses: any[],
  proposal: { action: string; refs: Citation[] }, repairs: SourceRepairs, expiresAt?: string) {
  if (task.status !== "requested" || task.output || task.requester?.reference === actor ||
      responses.some(r => r.author?.reference === actor)) return;
  // A split returns credit to the original account. The baseline stays pinned.
  const [replacement, original, evidence] = proposal.refs;
  const row = Array.from(repairs.values()).find(r => "Practitioner/" + r.from === original.key &&
    "Practitioner/" + r.to === replacement.key && r.evidence === versioned(evidence));
  if (!row) return;
  const refs = await current(tx, row);
  if (!refs || refs.original !== versioned(original) || refs.replacement !== versioned(replacement)) return;
  const key = keyOf(row.pin);
  const [head] = await tx`select r.key,r.current_version,v.body from resource r join revision v
    on r.key=v.key and r.current_version=v.version where r.key=${key} and r.scope=${reviewScope}
    ${expiresAt ? tx`for update of r` : tx``}`;
  const previous = head && await verifyHead(tx, head, row, refs);
  const decision = proposal.action === "merge-people" ? "apply" : "reverse";
  if ((previous?.decision === "apply") !== (decision === "reverse")) return;
  const [{ now }] = await tx`select clock_timestamp() as now`;
  const limit = now.getTime() + 15 * 60_000;
  const expires = expiresAt ?? new Date(limit).toISOString();
  if (!(Date.parse(expires) > now.getTime() && Date.parse(expires) <= limit)) throw stale();
  const part = [
    ref("original", refs.original), ref("replacement", refs.replacement), ref("reviewer", actor),
    ...(previous ? [ref("previousCase", previous.approvalCase)] : []),
    { name: "pin", valueString: row.pin }, { name: "decision", valueCode: decision },
    { name: "expires", valueInstant: expires },
    { name: "effect", valueString: (decision === "apply" ? "Use the replacement" : "Restore the original") +
      " for imported authorship from this one source. No account or permission changes." },
  ];
  const caseRef = "Task/" + task.id + "/_history/";
  const digest = hash(["source-repair-v1", part, caseRef + task.meta.versionId, task.input, row, previous ?? null]);
  return {
    parameter: { name: "sourceRepair", part: [...part, { name: "digest", valueString: digest }] },
    confirm(choice: string, expected: string) {
      if (choice !== decision || expected !== digest) throw stale();
      const version = (previous?.version ?? 0) + 1;
      if (previous) task.basedOn = [{ reference: previous.approvalCase }];
      task.status = "completed";
      task.output = [
        { type: { text: "Source authorship decision" }, valueReference: { reference: key + "/_history/" + version } },
        { type: { text: "Decision for the private import" }, valueCode: decision },
      ];
      return {
        resource: record(row, refs, decision, actor, caseRef + (Number(task.meta.versionId) + 1)),
        request: { method: "PUT", url: key, ...(previous ? { ifMatch: 'W/"' + previous.version + '"' } : { ifNoneMatch: "*" }) },
      };
    },
  };
}

// An export must account for every recorded decision, including reversals.
// Missing or changed inputs cannot silently remove a previously approved credit.
export function sourceDecisions(db: SQL, repairs: SourceRepairs): Promise<SourceDecision[]> {
  return db.begin("isolation level repeatable read read only", async tx => {
    await requireGeneration(tx);
    const heads = await tx`select r.key,r.current_version,v.body from resource r join revision v
      on r.key=v.key and r.current_version=v.version where r.scope=${reviewScope}
      and r.key like 'Basic/source-%' order by r.key`;
    const result: SourceDecision[] = [];
    for (const head of heads) {
      const row = head.body && repairs.get(parseResource(head.body).identifier?.[0]?.value);
      const refs = row && await current(tx, row);
      if (!refs) throw conflict();
      result.push(await verifyHead(tx, head, row, refs));
    }
    return sourceDecisionRows(result);
  });
}
