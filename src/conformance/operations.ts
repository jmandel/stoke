import { NS, PROFILE_ISSUE, PROFILE_FIELD_SET, PROFILE_TRACKER, PROFILE_WORKFLOW } from "../model";

// One identity for the publisher, reference, CapabilityStatement and checks.
// These declarations describe scope and side effects. The agent guide carries
// complete examples, including endpoints returning plain JSON or event streams.
function op(
  resource: string,
  level: "system" | "type" | "instance" | "both",
  code: string,
  title: string,
  description: string,
  affectsState = true
) {
  const id = "stoke-" + code;
  return {
    resourceType: "OperationDefinition",
    id,
    url: NS + "/OperationDefinition/" + id,
    name: id
      .split("-")
      .map((x) => x[0].toUpperCase() + x.slice(1))
      .join(""),
    title,
    status: "active",
    kind: "operation",
    affectsState,
    code,
    description,
    system: level === "system",
    type: level === "type" || level === "both",
    instance: level === "instance" || level === "both",
    ...(resource ? { resource: [resource] } : {}),
  };
}
// Only the native service implements these. Keep them out of the HAPI proxy's list.
const out = (name: string, type: string, min = 1) => ({ name, use: "out", min, max: "1", type });
export const collectionOperations = [
  {
    ...op("Composition", "instance", "start-connectathon", "Start a Connectathon",
      "POST to a published parent page as a signed-in editor. Creates a public event, a track template and an open session schedule together. The number must be unique in the space. Use an IANA time zone. Returns the event page."),
    parameter: [
      {name:"number", use:"in", min:1, max:"1", type:"integer"},
      {name:"title", use:"in", min:1, max:"1", type:"string"},
      {name:"zone", use:"in", min:1, max:"1", type:"string"},
      out("return","Composition"),
    ],
  },
  {
    ...op("Basic", "instance", "allowed-actions", "Form collection actions",
      "GET the caller's management, submission and amendment permissions and the effective status (scheduled, open, closed or archived). For anonymous readers, submitAfterSignIn indicates whether signing in can enable submissions. Formal amendments require authorship. Shared documents require edit rights on the original page.", false),
    parameter: [out("manage", "boolean"), out("status", "code"), out("reason", "string", 0), out("submit", "boolean"), out("submitAfterSignIn", "boolean"), out("amend", "boolean")],
  },
  {
    ...op("Basic", "instance", "where-used", "Pages using a form collection",
      "GET a searchset Bundle of readable published wiki pages displaying this collection or one of its visible responses.", false),
    parameter: [out("return", "Bundle")],
  },
  {
    ...op("Composition", "instance", "collection-actions", "Page collection actions",
      "GET whether the caller can create a collection, edit shared documents here and whether the page is public.", false),
    parameter: [out("manage", "boolean"), out("editDocument", "boolean"), out("public", "boolean")],
  },
];

export const operations = [
  op(
    "Task",
    "type",
    "create",
    "Create an issue",
    "POST the tracker, space and completed creation QuestionnaireResponse. Reuse the request ID when retrying."
  ),
  op(
    "Task",
    "both",
    "populate",
    "Prepare a workflow form",
    "GET or POST the tracker and space for creation or the transition for an existing issue. Returns the form and its initial answers.",
    false
  ),
  op(
    "Task",
    "instance",
    "transition",
    "Apply a workflow transition",
    "POST the transition and completed form with the current issue version."
  ),
  op(
    "Task",
    "instance",
    "validate-transition",
    "Check a workflow transition",
    "POST the same input as $transition to check eligibility and validate the transaction without saving it.",
    false
  ),
  op("Task", "type", "request-form", "Request a form response", "POST a request to assign a form to a practitioner."),
  op(
    "Task",
    "type",
    "or",
    "Combine issue searches",
    "GET a sorted, deduplicated searchset using repeated branch parameters.",
    false
  ),
  op(
    "Basic",
    "instance",
    "update-workflow",
    "Revise a workflow",
    "POST the workflow definition and migration instructions for affected issues."
  ),
  op(
    "Composition",
    "instance",
    "render",
    "Render page blocks",
    "GET or POST to resolve live page blocks. Use draft=true to render a draft.",
    false
  ),
  op(
    "Composition",
    "instance",
    "publish",
    "Publish a page",
    "POST with the draft version in If-Match to publish the shared draft."
  ),
  op("Composition", "instance", "tick", "Update an action item", "POST the action item ID and its new done flag."),
  op("Composition", "instance", "rename", "Rename a page", "POST a title change and update referring pages."),
  op(
    "Composition",
    "instance",
    "move",
    "Move a branch",
    "POST a new parent or root and optional sibling position. Use preview=true to inspect changes first."
  ),
  op("Composition", "instance", "archive", "Archive a page", "POST to archive a published page."),
  op(
    "Composition",
    "instance",
    "restore",
    "Restore an archived page",
    "POST to return an archived page to the active tree."
  ),
  op(
    "Group",
    "instance",
    "outline",
    "Read the page tree",
    "GET a compact JSON outline of the pages in a space.",
    false
  ),
  op(
    "Practitioner",
    "type",
    "directory",
    "Read the directory",
    "GET a compact JSON account index for people lookups.",
    false
  ),
  op(
    "Subscription",
    "both",
    "status",
    "Read subscription status",
    "GET owned subscription statuses at type level or GET or POST for one subscription.",
    false
  ),
  op(
    "Subscription",
    "instance",
    "events",
    "Read buffered events",
    "GET or POST to replay notifications still available for an owned subscription.",
    false
  ),
  op(
    "Subscription",
    "instance",
    "binding-token",
    "Bind a stream",
    "GET or POST to mint a short-lived binding token for an owned subscription."
  ),
  op("", "system", "stream", "Stream live events", "GET server-sent events for one or more subscriptions.", false),
  op("", "system", "process-message", "Send a live message", "POST a message Bundle for presence or shared editing."),
  op(
    "Questionnaire",
    "instance",
    "ballot",
    "Record a ballot action",
    "POST a ballot command against a ballot Questionnaire in the simulation."
  ),
];

export function activeOperations(demo: boolean) {
  return operations.filter((o) => demo || o.code !== "ballot");
}
export function stokeOperation(path: string, demo: boolean) {
  if (!path.startsWith("/fhir/OperationDefinition/stoke-")) return;
  return activeOperations(demo).find((o) => path === "/fhir/OperationDefinition/" + o.id);
}
export function describeStoke(cs: any, demo: boolean) {
  for (const rest of cs.rest ?? []) {
    if (rest.mode !== "server") continue;
    // Upstream metadata includes administrative operations that the proxy
    // does not offer. Advertise the proxy surface and its $validate passthrough.
    delete rest.operation;
    for (const resource of rest.resource ?? []) {
      const validate = resource.operation?.filter((o: any) => o.name === "validate");
      if (validate?.length) resource.operation = validate;
      else delete resource.operation;
      const profiles =
        resource.type === "Basic"
          ? [PROFILE_TRACKER, PROFILE_WORKFLOW, PROFILE_FIELD_SET]
          : resource.type === "Task"
          ? [PROFILE_ISSUE]
          : [];
      if (profiles.length)
        resource.supportedProfile = [...new Set([...(resource.supportedProfile ?? []), ...profiles])];
    }
    for (const op of activeOperations(demo)) {
      const target = op.system ? rest : rest.resource?.find((r: any) => r.type === op.resource?.[0]);
      if (target) (target.operation ??= []).push({ name: op.code, definition: op.url, documentation: op.description });
    }
  }
}
