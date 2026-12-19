import { expect, test } from "bun:test";
import { previousNote } from "./context";
import { FHIR_FEEDBACK } from "./hl7";
import { EXT } from "../model";
const wf = FHIR_FEEDBACK.workflow;
function record(code: string, note?: string) {
  return {
    status: "completed",
    extension: [{
      url: EXT.transitionRecord,
      extension: [
        { url: "workflow", valueReference: { reference: "Basic/" + wf.id } },
        { url: "code", valueCode: code },
      ],
    }],
    item: note ? [{ linkId: "note", answer: [{ valueString: note }] }] : [],
  };
}
test("an earlier proposal is context, never a vote", () => {
  const proposal = record("propose", "prior");
  expect(previousNote([record("provide-input"), proposal], wf, "resolve-change")).toBe(proposal);
  expect(previousNote([record("reopen"), proposal], wf, "resolve-change")).toBeUndefined();
  expect(previousNote([record("propose"), proposal], wf, "resolve-change")).toBeUndefined();
  expect(previousNote([proposal], { ...wf, id: "other" }, "resolve-change")).toBeUndefined();
});
