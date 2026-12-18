import type { SQL } from "bun";
import { agentAuth } from "../../agent/server";
import { transaction } from "../commit";
import { SearchError } from "../query";
import { parseResource, serializeResource } from "../wire";
import type { Agent } from "../../agent/server";
import { responseFrom } from "../../forms/model";
import {
  fieldSetToBasic,
  issueToTask,
  joinTracker,
  spaceToGroup,
  trackerToBasic,
  workflowToBasic,
} from "../../model";
import { rosterFor } from "../../wiki/membership";
import { FHIR_FEEDBACK } from "../../workflow/hl7";
import { workflowServer } from "../../workflow/server";
import answers from "./expected.json";

const task = "Task/feedback";
const actors = { drew: "Drew Vale", sam: "Sam Park" };
const device = "scribe";
const { workflow, fieldSet, forms } = FHIR_FEEDBACK;
const tracker = {
  id: "tracker-fhir",
  key: "FHIR",
  name: "FHIR",
  counter: 1,
  workflow: workflow.id,
  fieldSet: fieldSet.id,
};
const created = "2026-11-01T09:00:00Z";

function seedResources(): any[] {
  const issue = issueToTask(
    {
      id: "feedback",
      key: "FHIR-1",
      tracker: tracker.id,
      space: "community",
      summary: "Clarify the example's date precision",
      description: "Should the example include a time zone?",
      type: "change-request",
      status: "triaged",
      done: false,
      priority: "routine",
      labels: [],
      links: [],
      created,
      updated: created,
      fields: { workgroup: ["FHIR Infrastructure"], specification: ["FHIR-core"] },
    },
    joinTracker(tracker, workflow, fieldSet)
  );
  return [
    { ...issue, meta: { versionId: "1", lastUpdated: created } },
    ...Object.entries(actors).map(([id, text]) => ({ resourceType: "Practitioner", id, name: [{ text }] })),
    {
      resourceType: "Device",
      id: device,
      status: "active",
      deviceName: [{ name: "Scribe", type: "user-friendly-name" }],
    },
    spaceToGroup({
      id: "community",
      key: "FHIRI",
      name: "FHIR Infrastructure",
      members: Object.keys(actors),
      trackers: [tracker.id],
      description: "",
      color: "#143f85",
    }),
    rosterFor(
      "community",
      Object.keys(actors).map((person) => ({ person, role: "cochair", start: "2000-01-01" }))
    ),
    trackerToBasic(tracker),
    workflowToBasic(workflow),
    fieldSetToBasic(fieldSet),
    ...structuredClone(forms),
  ];
}

function vote(day: string, yes: number, no: number, abstain: number) {
  return {
    votedate: day,
    votemover: actors.sam,
    voteseconder: actors.drew,
    votefor: yes,
    voteagainst: no,
    voteabstain: abstain,
  };
}

// Exercise the real authorization, form validation, extraction and transition record
// logic against immutable in-memory reads. Never open a connection or commit data.
export async function decisionFixtures() {
  const seed = seedResources();
  const shared = new Map(seed.map((r) => [r.resourceType + "/" + r.id, r]));
  const practitionerName = async (id: string) => actors[id as keyof typeof actors];
  const deny = (status: number, message: string) => new Error(status + " " + message);
  const unused = async (): Promise<never> => {
    throw Error("Unexpected external dependency");
  };
  const { provenanceAgents } = agentAuth({
    read: unused,
    resolveForm: unused,
    upstream: "",
    pepper: undefined,
    practitionerName,
    deny,
  });
  async function prepare(
    key: keyof typeof answers,
    current: any,
    code: string,
    person: keyof typeof actors,
    time: string,
    data: Parameters<typeof responseFrom>[1],
    number: number,
    delegated = false
  ) {
    const q = forms.find((q) => q.id === "wf-fhir-feedback-" + code)!;
    const input = { transition: code, questionnaireResponse: responseFrom(q, data) };
    const read = async (path: string) => {
      if (path === task) return structuredClone(current);
      if (path.startsWith("Questionnaire?url=")) {
        const url = new URLSearchParams(path.split("?")[1]).get("url");
        return {
          resourceType: "Bundle",
          type: "searchset",
          entry: forms.filter((f) => f.url === url).map((resource) => ({ resource })),
        };
      }
      if (!shared.has(path) && path !== "Group/stoke-issue-admins") throw Error("Missing fixture: " + path);
      return structuredClone(shared.get(path));
    };
    const wf = workflowServer({ read, readCached: read, practitionerName, deny, send: unused });
    const agent: Agent | undefined = delegated
      ? {
          device,
          label: "Scribe",
          owner: person,
          scope: { kind: "issue", id: "feedback" },
          token: "synthetic",
        }
      : undefined;
    const method = delegated ? "token" : "picked";
    const match = 'W/"' + current.meta.versionId + '"';
    const response = await wf.transition(
      "feedback",
      input,
      { practitioner: person, method, time, agent },
      match,
      async ([update, record]) => {
        // Normalize the transaction-local aliases so repeated exports compare byte for byte.
        const fullUrl = "urn:uuid:10000000-0000-4000-8000-00000000000" + number;
        const activity = { coding: [update.transition.coding], text: update.transition.text };
        const provenance = {
          resourceType: "Provenance",
          recorded: time,
          activity,
          agent: provenanceAgents(person, method, agent),
          target: [{ reference: task }, { reference: fullUrl }],
          entity: [{ role: "source", what: { reference: fullUrl } }],
        };
        return Response.json({
          resourceType: "Bundle",
          type: "transaction",
          entry: [
            {
              request: { method: update.method, url: task, ifMatch: update.ifMatch },
              resource: update.resource,
            },
            { fullUrl, request: { method: record.method, url: record.type }, resource: record.resource },
            {
              fullUrl: fullUrl.replace("uuid:1", "uuid:2"),
              request: { method: "POST", url: "Provenance" },
              resource: provenance,
            },
          ],
        });
      }
    );
    if (!response.ok) throw Error(key + " failed: " + (await response.text()));
    const bundle: any = await response.json();
    return {
      key,
      actor: "Practitioner/" + person,
      ...(agent ? { device: "Device/" + device } : {}),
      bundle,
      expected: answers[key],
    };
  }
  const first = seed[0];
  const change = await prepare(
    "change",
    first,
    "resolve-change",
    "drew",
    "2026-11-02T14:00:00Z",
    {
      resolution: "persuasive",
      resolutiondescription: "Include a time zone.",
      changecategory: "Correction",
      changeimpact: "Non-substantive",
      vote: vote("2026-11-02", 7, 1, 0),
    },
    1
  );
  const competing = await prepare(
    "competing",
    first,
    "resolve-no-change",
    "sam",
    "2026-11-02T14:00:01Z",
    {
      resolution: "not-persuasive",
      "resolutiondescription-required": "The example is a date only.",
      vote: vote("2026-11-02", 6, 2, 0),
    },
    2
  );
  const next = (submission: typeof change, versionId: string) => ({
    ...submission.bundle.entry[0].resource,
    meta: { versionId },
  });
  const reopen = await prepare(
    "reopen",
    next(change, "2"),
    "reopen",
    "sam",
    "2026-11-09T14:00:00Z",
    {
      note: "Reconsider the precision of the date.",
      vote: vote("2026-11-09", 8, 0, 1),
    },
    3
  );
  const revote = await prepare(
    "revote",
    next(reopen, "3"),
    "resolve-no-change",
    "drew",
    "2026-11-09T14:15:00Z",
    {
      resolution: "not-persuasive",
      "resolutiondescription-required": "A date without time has no offset.",
      vote: vote("2026-11-09", 8, 1, 0),
    },
    4,
    true
  );
  return { seed, task, submissions: { change, competing, reopen, revote } };
}

type Decision = { actor: string; device?: string; key: string; bundle: any };
export async function commitDecision(db: SQL, scope: string, input: Decision) {
  const { actor, device, key } = input;
  const raw = serializeResource(input.bundle);
  const bundle = parseResource(raw);
  const [update, answer, proof] = bundle.entry ?? [];
  if (
    bundle.type !== "transaction" ||
    bundle.resourceType !== "Bundle" ||
    bundle.entry?.length !== 3 ||
    update?.request?.method !== "PUT" ||
    update.resource?.resourceType !== "Task" ||
    !/^Task\/[A-Za-z0-9.-]{1,64}$/.test(update.request.url) ||
    update.request.url !== "Task/" + update.resource.id ||
    ![answer, proof].every(
      (e, i) =>
        e?.request?.method === "POST" &&
        e.request.url === ["QuestionnaireResponse", "Provenance"][i] &&
        e.resource?.resourceType === e.request.url &&
        /^urn:uuid:[\da-f-]+$/i.test(e.fullUrl)
    ) ||
    answer.fullUrl === proof.fullUrl
  )
    throw new SearchError("Expected one versioned decision");
  if (
    answer.resource.subject?.reference !== update.request.url ||
    ![update.request.url, answer.fullUrl].every((k) =>
      proof.resource.target?.some((ref: any) => ref.reference === k)
    )
  )
    throw new SearchError("Inconsistent decision graph");
  return transaction(db, { actor, device, key, scope }, bundle);
}
if (import.meta.main) console.log(JSON.stringify(await decisionFixtures(), null, 2));
