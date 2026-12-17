import { actingAsId } from "../src/fhir";

// Use the current browser identity. Keep evidence out of URLs and omit server diagnostics.
const accept = "application/fhir+json";
const localId = /^[A-Za-z0-9.-]{1,64}$/;
export const validId = (id: string) => typeof id === "string" && localId.test(id) && id !== "." && id !== "..";
export type Action = "merge-people" | "split-people";
export type Proposal = { action: Action; left: string; right: string; evidence: string; reason: string };
export type Review = {
  id: string;
  version: string;
  status: string;
  submissions: Proposal[];
  notes: string[];
  amended: boolean;
};
export type ReviewForm = { canonical: string; system: string };
export class ReviewError extends Error {
  constructor(readonly status: number) {
    super(
      status === 403 || status === 401
        ? "This review requires an independent identity steward."
        : status === 412
        ? "A reviewed version changed. Reopen the case or review the evidence again."
        : status === 409
        ? "The case changed or this evidence has already been recorded. Reopen the case to check."
        : status === 404
        ? "This record is unavailable. Check the ID and your access."
        : status === 422
        ? "Check both accounts, the public evidence and the reason."
        : "Couldn’t verify the response. Please try again."
    );
  }
}

export function evidenceKey(input: string) {
  const parts = /^(Task|Provenance)\/([^/]+)$/.exec(input.trim());
  return parts && validId(parts[2]) ? parts[0] : "";
}

type Write = { key: string; body: string; path: string; version?: string };
async function get(path: string, opts: { signal?: AbortSignal; write?: Write; version?: string } = {}) {
  const { write, signal, version } = opts;
  const picked = actingAsId();
  const result = await fetch("/fhir/" + path, {
    method: write ? "POST" : "GET",
    signal,
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    headers: {
      ...(picked && { "x-stoke-acting-as": picked }),
      accept,
      ...(write && { "content-type": accept, "Idempotency-Key": write.key }),
      ...(version && { "If-Match": 'W/"' + version + '"' }),
    },
    body: write?.body,
  });
  if (!result.ok) throw new ReviewError(result.status);
  return result.json();
}

type Pending = {
  id: string;
  action: Action;
  status: "requested" | "on-hold";
  current: boolean;
  amended: boolean;
  people: string[];
  updated: Date;
};

export async function readPending(signal: AbortSignal): Promise<Pending[]> {
  const bundle = await get("Task/$identity-reviews", { signal });
  if (bundle.resourceType !== "Parameters" || !Array.isArray(bundle.parameter)) throw new ReviewError(502);
  const [count, ...records] = bundle.parameter;
  if (count?.name !== "count" || count.valueInteger !== records.length) throw new ReviewError(502);
  function ref(item: any, type: string) {
    const reference = item?.valueReference?.reference;
    const id = reference?.split("/")?.[1];
    if (!validId(id) || reference !== type + "/" + id) throw new ReviewError(502);
    return id;
  }
  return records.map((row: any) => {
    if (row.name !== "review" || !Array.isArray(row.part)) throw new ReviewError(502);
    const part = (name: string) => row.part.find((p: any) => p.name === name);
    const id = ref(part("case"), "Task");
    const people = row.part.filter((p: any) => p.name === "person").map((p: any) => ref(p, "Practitioner"));
    const action = part("action")?.valueCode;
    const status = part("status")?.valueCode;
    const updated = new Date(part("updated")?.valueInstant);
    const current = part("current")?.valueBoolean;
    const amended = part("amended")?.valueBoolean;
    if (
      people.length !== 2 ||
      people[0] === people[1] ||
      !Number.isFinite(updated.valueOf()) ||
      !["merge-people", "split-people"].includes(action) ||
      !["requested", "on-hold"].includes(status) ||
      typeof current !== "boolean" ||
      typeof amended !== "boolean"
    )
      throw new ReviewError(502);
    return { id, people, action, status, updated, current, amended };
  });
}

export async function loadReviewForm(signal: AbortSignal): Promise<ReviewForm> {
  const form = await get("Task/$identity-review-form", { signal });
  const actions = form.item?.find((i: any) => i.linkId === "action")?.answerOption;
  const system = actions?.[0]?.valueCoding?.system;
  if (
    form.resourceType !== "Questionnaire" ||
    form.status !== "active" ||
    form.version !== "1" ||
    !form.url ||
    !system ||
    !["merge-people", "split-people"].every((code) =>
      actions.some((o: any) => o.valueCoding?.system === system && o.valueCoding.code === code)
    )
  )
    throw new ReviewError(404);
  return { canonical: form.url + "|" + form.version, system };
}

const versioned = /^(Practitioner|Task|Provenance)\/([A-Za-z0-9.-]{1,64})\/_history\/([1-9]\d{0,8})$/;
function citation(value: string, person: boolean) {
  const match = versioned.exec(value);
  if (!match || !validId(match[2]) || (match[1] === "Practitioner") !== person) throw new ReviewError(422);
  return value;
}

export async function pin(reference: string) {
  const person = reference.startsWith("Practitioner/");
  if (person ? !validId(reference.slice(13)) : !evidenceKey(reference)) throw new ReviewError(422);
  const resource = await get(reference + "?_elements=id");
  if (resource.resourceType + "/" + resource.id !== reference) throw new ReviewError(404);
  return citation(reference + "/_history/" + resource.meta?.versionId, person);
}

function write(path: string, parameter: object[], review?: Review): Write {
  if (review && !validId(review.id)) throw new ReviewError(404);
  return {
    key: crypto.randomUUID(),
    path: "Task/" + (review ? review.id + "/" : "") + "$" + path,
    body: JSON.stringify({ resourceType: "Parameters", parameter }),
    version: review?.version,
  };
}

export function submission(form: ReviewForm, p: Proposal, review?: Review) {
  const merge = p.action === "merge-people";
  if (
    (!merge && p.action !== "split-people") ||
    !p.reason.trim() ||
    p.left.split("/")[1] === p.right.split("/")[1]
  )
    throw new ReviewError(422);
  const reference = (linkId: string, reference: string) => ({
    linkId,
    answer: [{ valueReference: { reference: citation(reference, linkId !== "evidence") } }],
  });
  return write(
    review ? "supply-evidence" : "request-identity-review",
    [
      {
        name: "questionnaireResponse",
        resource: {
          resourceType: "QuestionnaireResponse",
          status: "completed",
          questionnaire: form.canonical,
          item: [
            { linkId: "action", answer: [{ valueCoding: { system: form.system, code: p.action } }] },
            reference(merge ? "retain" : "source", p.left),
            reference(merge ? "retire" : "destination", p.right),
            reference("evidence", p.evidence),
            { linkId: "reason", answer: [{ valueString: p.reason.trim() }] },
          ],
        },
      },
    ],
    review
  );
}

export function advance(review: Review, reason: string, outcome?: "rejected" | "withdrawn") {
  if (!reason.trim()) throw new ReviewError(422);
  return write(
    outcome ? "close-review" : "request-evidence",
    [
      { name: "reason", valueString: reason.trim() },
      ...(outcome ? [{ name: "outcome", valueCode: outcome }] : []),
    ],
    review
  );
}

export async function submit(command: Write) {
  const task = await get(command.path, { write: command, version: command.version });
  if (task.resourceType !== "Task" || typeof task.id !== "string" || !validId(task.id)) throw new ReviewError(502);
  return task.id as string;
}

function proposal(response: any): Proposal {
  if (response?.resourceType !== "QuestionnaireResponse") throw new ReviewError(404);
  const item = (id: string) => response.item?.find((i: any) => i.linkId === id)?.answer?.[0];
  const action = item("action")?.valueCoding?.code;
  if (action !== "merge-people" && action !== "split-people") throw new ReviewError(404);
  const ref = (id: string) => citation(item(id)?.valueReference?.reference, id !== "evidence");
  return {
    action,
    left: ref(action === "merge-people" ? "retain" : "source"),
    right: ref(action === "merge-people" ? "retire" : "destination"),
    evidence: ref("evidence"),
    reason: item("reason")?.valueString,
  };
}

export async function readReview(id: string, signal: AbortSignal): Promise<Review> {
  if (!validId(id)) throw new ReviewError(404);
  const bundle = await get("Task/" + id + "/$identity-review", { signal });
  const [task, ...responses] = (bundle.entry ?? []).map((e: any) => e.resource);
  if (
    bundle.type !== "collection" ||
    task?.resourceType !== "Task" ||
    task.id !== id ||
    !/^[1-9]\d*$/.test(task.meta?.versionId) ||
    !responses.length
  )
    throw new ReviewError(404);
  return {
    id,
    status: task.status,
    version: task.meta.versionId,
    amended: !!task.output,
    submissions: responses.map(proposal),
    notes: (task.note ?? []).map((n: any) => n.text),
  };
}

const metrics = {
  "work-contacts": "Work contacts",
  "PractitionerRole.practitioner": "Public roles",
  "List.item": "Lists",
  "Group.member": "Groups",
  "Task.owner": "Assigned issues",
  "Task.requester": "Reported issues",
  "Communication.sender": "Comments",
  "Composition.author": "Authored pages",
  "Provenance.agent": "Provenance records",
};

export async function readImpact(review: Review, signal: AbortSignal) {
  if (!validId(review.id)) throw new ReviewError(404);
  const impact = await get("Task/" + review.id + "/$identity-impact", { signal, version: review.version });
  const parts: any[] = impact.parameter ?? [];
  const accounts = parts.filter((p) => p.name === "account");
  const proposal = review.submissions.at(-1)!;
  const field = (items: any[], name: string) => items.find((p) => p.name === name);
  if (
    accounts.length !== 2 ||
    field(parts, "case")?.valueReference?.reference !== "Task/" + review.id + "/_history/" + review.version ||
    field(parts, "evidence")?.valueReference?.reference !== proposal.evidence ||
    field(parts, "action")?.valueCode !== proposal.action
  )
    throw new ReviewError(409);
  const rows = [proposal.left, proposal.right].map((ref) => {
    const account = accounts.find((p) => field(p.part, "person")?.valueReference?.reference === ref);
    if (!account) throw new ReviewError(409);
    const value = field(account.part, "active")?.valueBoolean;
    return {
      active: value === undefined ? "Unspecified" : value ? "Active" : "Inactive",
      configured: field(account.part, "configuredBinding")?.valueBoolean ? "Yes" : "No",
      counts: Object.entries(metrics).map(([code, label]) => {
        const item = account.part.find(
          (part: any) => part.name === "links" && field(part.part, "relation")?.valueCode === code
        );
        return { label, count: item ? field(item.part, "count")?.valueInteger : undefined };
      }),
    };
  });
  return { rows, warnings: parts.filter((p) => p.name === "review").map((p) => p.valueString as string) };
}
