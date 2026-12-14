import { operations } from "../../conformance/operations";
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
const contracts = {
  populate: {
    description:
      "GET with transition or POST Parameters to load the current issue form, initial answers and optional earlier note.",
    parameter: [
      code,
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
    description: decision + " Apply the decision and return the new Task.",
    parameter: [code, answer, arg("return", "Task", "out")],
  },
};
export const issueOperations = Object.entries(contracts).map(
  ([name, contract]) => {
    const shared = operations.find((o) => o.code === name);
    if (!shared) throw Error("Missing operation " + name);
    return { ...shared, ...contract, type: false, instance: true };
  }
);

export function scopedCapability() {
  // The operation contracts travel with metadata. Resolving the canonical
  // requires no separate read grant or network request to another server.
  const cs = capability(
    issueOperations.map((op) => ({
      name: op.code,
      definition: op.url,
      documentation: op.description,
    }))
  );
  const definitions = [...issueOperations, unionOperation];
  const task = cs.rest[0].resource.find((r) => r.type === "Task")!;
  for (const op of task.operation!) {
    const def = definitions.find((d) => d.url === op.definition)!;
    op.definition = "#" + def.id;
  }
  return {
    ...cs,
    implementation: { description: "Stoke scoped issue rehearsal" },
    contained: definitions,
  };
}
