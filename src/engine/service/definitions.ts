import { NS } from "../../model";
import { collectionProfile, collectionResponseProfile } from "../../forms/collection";
import { collectionOperations, operations } from "../../conformance/operations";
import { capability } from "../capability";
import { unionOperation } from "../conformance/inventory";

const arg = (name: string, type: string, use = "in", min = 1) => ({
  name,
  type,
  use,
  min,
  max: "1",
});
const code = arg("transition", "code");
const answer = arg("questionnaireResponse", "QuestionnaireResponse");
const decision =
  "POST Parameters with If-Match from the Task read and a stable Idempotency-Key. Requires a credential for this issue.";
const tracker = arg("tracker", "string");
const issueType = arg("issueType", "code", "in", 0);
const contracts = {
  create: {
    description:
      "File into an authorized tracker with no space or assigned group. Use a signed-in account and the same Idempotency-Key and Parameters on retry. Return the transaction-response Bundle with the Task first.",
    parameter: [tracker, code, issueType, answer, arg("return", "Bundle", "out")],
  },
  populate: {
    description:
      "GET or POST Parameters. At type level, supply the tracker key and create transition for an authorized filing form. At instance level, supply the workflow transition code.",
    parameter: [
      code,
      { ...tracker, min: 0 },
      issueType,
      arg("questionnaire", "Questionnaire", "out"),
      arg("response", "QuestionnaireResponse", "out"),
      arg("previousResponse", "QuestionnaireResponse", "out", 0),
    ],
  },
  "validate-transition": {
    description: decision + " Validate the entire write and roll it back.",
    parameter: [code, answer, arg("return", "OperationOutcome", "out")],
  },
  transition: {
    description: decision + " Apply the authorized change and return the new Task.",
    parameter: [code, answer, arg("return", "Task", "out")],
  },
};
export const issueOperations = Object.entries(contracts).map(
  ([name, contract]) => {
    const shared = operations.find((o) => o.code === name);
    if (!shared) throw Error("Missing operation " + name);
    return { ...shared, ...contract, type: name === "create" || name === "populate", instance: name !== "create" };
  }
);

const correctContact = {
  resourceType: "OperationDefinition",
  id: "stoke-correct-contact",
  url: NS + "/OperationDefinition/stoke-correct-contact",
  name: "StokeCorrectContact",
  status: "active",
  kind: "operation",
  affectsState: true,
  code: "correct-contact",
  description: "A provisioned identity steward can correct an existing private work email. POST Parameters with contact (system email, use work) and reason, If-Match from the selected employment role and a stable Idempotency-Key. Returns the corrected work contact as a subsetted PractitionerRole. No mailbox verification, login, authority or delivery change.",
  system: false, type: false, instance: true, resource: ["PractitionerRole"],
  parameter: [arg("contact", "ContactPoint"), arg("reason", "string"), arg("return", "PractitionerRole", "out")],
};

const representative = {
  ...correctContact,
  id: "stoke-representative",
  url: NS + "/OperationDefinition/stoke-representative",
  name: "StokeRepresentative",
  code: "representative",
  resource: ["OrganizationAffiliation"],
  description: "POST a reported role on a visible private organizational membership. Send the basis If-Match and a stable Idempotency-Key. All actions need practitioner and reason. For record or correct include capacity (representative, key-contact or voting-representative) and period with start. For correct or end also identify role as PractitionerRole/{id}/_history/{version}. End takes an inclusive end date instead of period and capacity. No access or ballot rights change.",
  parameter: [arg("action", "code"), arg("practitioner", "Reference"), arg("reason", "string"),
    arg("role", "Reference", "in", 0), arg("capacity", "code", "in", 0),
    arg("period", "Period", "in", 0), arg("end", "date", "in", 0),
    arg("return", "PractitionerRole", "out")],
};

const listContacts = {
  ...correctContact,
  id: "stoke-work-contacts",
  url: NS + "/OperationDefinition/stoke-work-contacts",
  name: "StokeWorkContacts",
  affectsState: false,
  code: "work-contacts",
  description: "An identity steward can GET a collection Bundle of private employment roles with version, employer, active state and period. Former, inactive and upcoming roles omit telecom and are read-only. Only current active roles with one eligible work email can be corrected.",
  resource: ["Practitioner"],
  parameter: [arg("return", "Bundle", "out")],
};

const reviewOperations = [
  { code: "identity-reviews", instance: false,
    description: "GET open identity cases visible to this independent steward, most recently changed first. Each pair is ordered like the review form. No notes, evidence or contact information.",
    parameter: [arg("count","integer","out"), { name: "review", use: "out", min: 0, max: "*", part: [
      arg("case", "Reference", "out"), arg("action", "code", "out"), arg("status", "code", "out"),
      arg("updated", "instant", "out"), arg("current", "boolean", "out"), arg("amended", "boolean", "out"),
      { ...arg("person", "Reference", "out"), min: 2, max: "2" },
    ] }] },
  { code: "identity-review-form", instance: false, description: "GET the current identity review Questionnaire.", parameter: [arg("return", "Questionnaire", "out")] },
  { code: "request-identity-review", instance: false, description: "POST the completed form and Idempotency-Key to open a protected review. No identity changes.", parameter: [answer, arg("return", "Task", "out")] },
  { code: "identity-review", instance: true, description: "GET the protected Task and all evidence responses as a collection Bundle.", parameter: [arg("return", "Bundle", "out")] },
  { code: "identity-impact", instance: true,
    description: "GET a read-only comparison for an open merge or split. Check both accounts, eligible work records, direct public links and outstanding reviews. configuredBinding indicates only the host’s protected identity configuration. No approval or transfer.",
    parameter: [
      arg("case", "Reference", "out"), arg("action", "code", "out"), arg("evidence", "Reference", "out"),
      arg("asOf", "instant", "out"),
      { name: "account", use: "out", min: 2, max: "2", part: [
        arg("side", "code", "out"), arg("person", "Reference", "out"), arg("active", "boolean", "out", 0),
        arg("configuredBinding", "boolean", "out"),
        { name: "links", use: "out", min: 1, max: "*", part: [
          arg("relation", "code", "out"), arg("count", "integer", "out"),
          { ...arg("example", "Reference", "out", 0), max: "3" },
        ] },
      ] },
      { ...arg("review", "string", "out"), max: "*" },
      { name: "sourceRepair", use: "out", min: 0, max: "1", part: [
        ...["original", "replacement", "reviewer"].map(n => arg(n, "Reference", "out")),
        arg("previousCase", "Reference", "out", 0), arg("pin", "string", "out"),
        arg("decision", "code", "out"), arg("expires", "instant", "out"),
        arg("effect", "string", "out"), arg("digest", "string", "out"),
      ] },
      { name: "profileLink", use: "out", min: 0, max: "1", part: [
        ...["from", "to", "reviewer"].map(n => arg(n, "Reference", "out")),
        arg("decision", "code", "out"), arg("expires", "instant", "out"),
        arg("effect", "string", "out"), arg("digest", "string", "out"),
      ] },
    ] },
  { code: "confirm-source-repair", instance: true,
    description: "Independent signed steward only. POST the sourceRepair decision (apply or reverse), expires, digest and reason with the case If-Match and Idempotency-Key. Approve one reviewed source for the next private authorship import. No login, authority, owner or account changes.",
    parameter: [arg("decision", "code"), arg("expires", "instant"), arg("digest", "string"), arg("reason", "string"), arg("return", "Task", "out")] },
  { code: "confirm-profile-link", instance: true,
    description: "POST the profileLink decision (publish or retract), expires, digest and a reason. Require the case If-Match and Idempotency-Key. Approve future public byline navigation only. No account or access transfer.",
    parameter: [arg("decision", "code"), arg("expires", "instant"), arg("digest", "string"), arg("reason", "string"), arg("return", "Task", "out")] },
  { code: "attribution-plan", instance: true,
    description: "GET one public imported Jira field change's original, effective and proposed historical attributions for the protected case. Private interpretation only. Changes no account, signature, vote or rights.",
    parameter: ["case", "reviewer", "event", "original", "effective", "proposed"].map(n => arg(n, "Reference", "out"))
      .concat([arg("decision", "code", "out"), arg("expires", "instant", "out"), arg("digest", "string", "out")]) },
  { code: "confirm-attribution", instance: true,
    description: "POST decision (apply or reverse), expires, digest and reason within 15 minutes. Use Task If-Match and Idempotency-Key. Confirms only this historical event. The identity case stays open.",
    parameter: [arg("decision", "code"), arg("expires", "instant"), arg("digest", "string"), arg("reason", "string"), arg("return", "Task", "out")] },
  { code: "request-evidence", instance: true, description: "POST a reason with the reviewed Task If-Match and Idempotency-Key. Place the case on hold without changing either person.", parameter: [arg("reason", "string"), arg("return", "Task", "out")] },
  { code: "supply-evidence", instance: true, description: "POST the form with new versioned evidence for the same proposal, the held Task If-Match and Idempotency-Key. Resume review.", parameter: [answer, arg("return", "Task", "out")] },
  { code: "close-review", instance: true, description: "POST outcome rejected or withdrawn and a reason with Task If-Match and Idempotency-Key. Close without applying any repair.", parameter: [arg("outcome", "code"), arg("reason", "string"), arg("return", "Task", "out")] },
].map(op => ({
  resourceType: "OperationDefinition", id: "stoke-" + op.code,
  url: NS + "/OperationDefinition/stoke-" + op.code,
  name: "Stoke" + op.code.split("-").map(word => word[0].toUpperCase() + word.slice(1)).join(""),
  status: "active", kind: "operation", affectsState: op.parameter.some(p => p.use === "in"),
  system: false, type: !op.instance, resource: ["Task"], ...op,
}));

const createWithHome = {
  resourceType: "OperationDefinition", id: "stoke-create-with-home",
  url: NS + "/OperationDefinition/stoke-create-with-home", name: "StokeCreateWithHome",
  status: "active", kind: "operation", affectsState: true, code: "create-with-home",
  system: false, type: true, instance: false, resource: ["Organization"],
  description: "Unit stewards only. POST Parameters to create a workgroup or accelerator and its public home. Supply kind, name, spaceKey (2–24 uppercase letters, digits or hyphens, starting with a letter), audience public and a reason. Retry with the identical body and Idempotency-Key. Returns versioned references to both creations. No agent delegation, appointments or access grants.",
  parameter: [arg("kind", "code"), arg("name", "string"), arg("spaceKey", "string"),
    arg("audience", "code"), arg("reason", "string"), arg("unit", "Reference", "out"), arg("home", "Reference", "out")],
};

const trackerRules = {
  resourceType: "OperationDefinition", id: "stoke-tracker-rules",
  url: NS + "/OperationDefinition/stoke-tracker-rules", status: "active", kind: "operation",
  name: "StokeTrackerRules", code: "tracker-rules", affectsState: false,
  system: false, type: true, instance: false, resource: ["Basic"],
  description: "GET Basic/$tracker-rules as a workspace administrator. Read current rules for visible trackers and verified chair appointments. Issue access and workflow state are checked separately.",
  parameter: [arg("return", "Parameters", "out")],
};

export function scopedCapability(trackerIntake = true, contacts = false, cases = false, links = false, units = false, memberships = false, repairs = false) {
  const available = trackerIntake ? issueOperations : issueOperations
    .filter(op => op.code !== "create")
    .map(op => op.code !== "populate" ? op : {
      ...op, type: false,
      description: "Load the current form for a workflow transition.",
      parameter: op.parameter.filter(p => p.name !== "tracker" && p.name !== "issueType"),
    });
  // The operation contracts travel with metadata. Resolving the canonical
  // requires no separate read grant or network request to another server.
  const cs = capability(
    available.map((op) => ({
      name: op.code,
      definition: op.url,
      documentation: op.description,
    }))
  );
  const definitions = [...available, unionOperation];
  const basic = cs.rest[0].resource.find((r) => r.type === "Basic")!;
  Object.assign(basic, {
    supportedProfile: [collectionProfile],
    interaction: [...basic.interaction, {code: "update"}],
    updateCreate: true,
    documentation: "PUT a page form collection with an fc- id, using If-None-Match: * on creation or the current If-Match ETag on update. The published home page governs access.",
  });
  const response = cs.rest[0].resource.find((r) => r.type === "QuestionnaireResponse")!;
  Object.assign(response, {
    supportedProfile: [collectionResponseProfile],
    interaction: [...response.interaction, {code: "create"}, {code: "update"}],
    conditionalCreate: true,
    documentation: "POST an in-progress shared document or a completed formal response with If-None-Exist matching its identifier. For an explicit collection include X-Stoke-Collection-Version from Basic.meta.versionId. A stale version returns HTTP 412. PUT with the current If-Match ETag. Original page editors can save in-progress shared documents. Authors can amend formal responses where allowed.",
  });
  const communication = cs.rest[0].resource.find((r) => r.type === "Communication")!;
  Object.assign(communication, {
    interaction: [...communication.interaction, {code: "create"}, {code: "update"}],
    documentation: "Signed-in participants can post a completed text comment on one visible issue. Only its author can edit it, using the current If-Match ETag. Use the same Idempotency-Key and body when retrying a lost response.",
  });
  const task = cs.rest[0].resource.find((r) => r.type === "Task")!;
  Object.assign(task, {
    interaction: [...task.interaction, { code: "patch" }, { code: "update" }],
    documentation:
      "Edit issue details or responsible-unit with standard FHIR PATCH Task/<id> (JSON Patch or FHIRPath Patch, with If-Match or test ops) or PUT Task/<id> (with If-Match). Workflow state transitions and resolutions use $populate and $transition.",
  });
  for (const op of task.operation!) {
    const def = definitions.find((d) => d.url === op.definition)!;
    op.definition = "#" + def.id;
  }
  const privateOps = [
    trackerRules, ...collectionOperations,
    ...(memberships ? [representative] : []), ...(units ? [createWithHome] : []),
    ...(contacts ? [listContacts, correctContact] : []),
    ...(cases ? reviewOperations.filter(op =>
      (links || op.code !== "confirm-profile-link") && (repairs || op.code !== "confirm-source-repair")) : []),
  ];
  for (const definition of privateOps) {
    const target = cs.rest[0].resource.find(r => r.type === definition.resource![0])!;
    Object.assign(target, { operation: [
      ...(target.operation ?? []),
      { name: definition.code, definition: "#" + definition.id, documentation: definition.description },
    ] });
  }
  return {
    ...cs,
    implementation: { description: "Stoke scoped issue rehearsal" },
    contained: [...definitions, ...privateOps],
  };
}
