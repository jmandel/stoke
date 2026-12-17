import { NS, fieldSetToBasic, trackerToBasic, workflowToBasic } from "../model";

// Only the protected steward operations can file or advance these Tasks.
// Do not give a space role, workflow permission or issue token case authority.
export const identityTracker = "Basic/identity-review";
export const actionSystem = NS + "/CodeSystem/account-action";
const actions = ["merge-people", "split-people"];
const reference = (linkId: string, text: string, operation?: string) => ({
  linkId, text, type: "reference", required: true,
  ...(operation && { enableWhen: [{ question: "action", operator: "=", answerCoding: { system: actionSystem, code: operation } }] }),
});
export const reviewForm = {
  resourceType: "Questionnaire", status: "active", version: "1",
  url: NS + "/Questionnaire/identity-review", title: "Request identity review",
  item: [
    { linkId: "action", text: "Proposed action", type: "choice", required: true,
      answerOption: actions.map(code => ({ valueCoding: { system: actionSystem, code } })) },
    reference("retain", "Proposed surviving Practitioner version", actions[0]),
    reference("retire", "Possible duplicate Practitioner version", actions[0]),
    reference("source", "Practitioner version with disputed attribution", actions[1]),
    reference("destination", "Proposed separate Practitioner version", actions[1]),
    reference("evidence", "Versioned public Task or Provenance to investigate"),
    { linkId: "reason", text: "Why is a review needed? Omit secrets and raw personal identifiers.", type: "text", required: true },
  ],
};

export function identityDefinitions() {
  const key = "IDENTITY", name = "Identity review";
  return [
    workflowToBasic({ id: "identity-flow", key: "identity-review", name, transitions: [], resolutions: [], locked: [],
      types: actions.map(code => ({ code, name: code, pickable: false })),
      states: [
        { code: "review", name: "Awaiting review", category: "new", taskStatus: "requested" },
        { code: "needs-evidence", name: "Evidence requested", category: "indeterminate", taskStatus: "on-hold" },
        { code: "source-reviewed", name: "Source authorship decision recorded", category: "done", taskStatus: "completed" },
        { code: "profile-link-reviewed", name: "Profile link decision recorded", category: "done", taskStatus: "completed" },
        { code: "rejected", name: "Rejected", category: "done", taskStatus: "rejected" },
        { code: "withdrawn", name: "Withdrawn", category: "done", taskStatus: "cancelled" },
      ],
    }),
    fieldSetToBasic({ id: "identity-fields", key: "identity-review", name, fields: [],
      description: "Evidence is held on the protected QuestionnaireResponse." }),
    trackerToBasic({ id: identityTracker.slice(6), key, name, workflow: "identity-flow", fieldSet: "identity-fields", counter: 0 }),
  ];
}
