import assert from "node:assert/strict";
import config from "../deploy/preview-trackers.json";
import { decisionPolicy, editPolicy, reassignmentPolicy } from "../src/community/authority";
import { FHIR_FEEDBACK_ACTIONS as decisions } from "../src/workflow/hl7";

const mode = (value: string) => {
  assert(value === "any-eligible-chair" || value === "assigned-unit");
  return value;
};

export function feedbackPolicies(key: string, eligible: readonly string[], editors: string[] = []) {
  const board = { tracker: "Basic/tracker-" + key.toLowerCase(), eligible, editors };
  const prefix = "preview-" + key.toLowerCase() + "-";
  return [
    reassignmentPolicy({ ...board, id: prefix + "route", mode: mode(config.routeAndTriage), triage: true }),
    editPolicy({ ...board, id: prefix + "edit", directOnly: true, mode: mode(config.editAndDecide) }),
    ...decisions.map(action => decisionPolicy({ ...board, id: prefix + action, action,
      mode: mode(action === "triage" ? config.routeAndTriage : config.editAndDecide) })),
  ];
}
