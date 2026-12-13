import { expect, test } from "bun:test";
import { compareArtifact, compareOperations, localReader } from "../../scripts/check-conformance";
import { activeOperations, describeStoke, stokeOperation } from "./operations";
import { reference } from "./reference";
import { fieldSetToBasic, trackerToBasic, workflowToBasic } from "../model";
import { FHIR_FEEDBACK } from "../workflow/hl7";

function fixture(demo: boolean) {
  const resource = ["Task", "Basic", "Practitioner", "Group", "Composition", "Subscription", "Questionnaire"].map(
    (type) => ({
      type,
      operation: [{ name: "validate" }, { name: "expunge" }],
    })
  );
  const cs = {
    resourceType: "CapabilityStatement",
    fhirVersion: "4.0.1",
    software: { name: "Stoke" },
    rest: [{ mode: "server", operation: [{ name: "reindex" }], resource }],
  };
  describeStoke(cs, demo);
  return cs;
}
test("the proxy advertises enabled Stoke operations with resource scope and preserves validation", () => {
  for (const demo of [false, true]) {
    const cs = fixture(demo);
    const enabled = activeOperations(demo);
    const guide = enabled.map((o) => "$" + o.code).join("\n");
    expect(compareOperations(cs, guide, demo, false)).toBe(demo ? 22 : 21);
    expect(JSON.stringify(cs)).not.toContain("expunge");
    expect(JSON.stringify(cs)).not.toContain("reindex");
    for (const op of enabled) expect(stokeOperation("/fhir/OperationDefinition/" + op.id, demo)).toBe(op);
    expect(() => compareOperations(cs, guide.replace("$transition", ""), demo, false)).toThrow("guide");
    cs.rest[0].operation.pop();
    expect(() => compareOperations(cs, guide, demo, false)).toThrow("Missing");
  }
  expect(stokeOperation("/fhir/OperationDefinition/stoke-ballot", false)).toBeUndefined();
});
test("operation pages show both type and instance calls and system paths", async () => {
  const page = async (code: string) =>
    reference(new Request("http://local/reference/OperationDefinition/stoke-" + code)).text();
  const populate = await page("populate");
  expect(populate).toContain("/fhir/Task/$populate");
  expect(populate).toContain("/fhir/Task/&lt;id&gt;/$populate");
  expect(await page("stream")).toContain("/fhir/$stream");
});
test("comparison requires a real snapshot and flags changes to published semantics", () => {
  const r = { resourceType: "StructureDefinition", id: "a", differential: { element: [{ min: 1 }] } };
  const live = { ...r, snapshot: { element: [{}] }, text: {}, meta: {} };
  expect(() => compareArtifact(r, live)).not.toThrow();
  expect(() => compareArtifact(r, r)).toThrow("snapshot");
  expect(() => compareArtifact(r, { ...live, differential: { element: [{ min: 0 }] } })).toThrow("differential");
  expect(() => localReader("https://example.com")).toThrow();
});
test("new tracker, field set and workflow definitions have escaped summaries", () => {
  const { workflow, fieldSet } = FHIR_FEEDBACK;
  const tracker = trackerToBasic({
    id: "test",
    name: "Example <tag>",
    counter: 0,
    key: "T",
    workflow: workflow.id,
    fieldSet: fieldSet.id,
  });
  expect(tracker.text.div).toContain("Example &lt;tag&gt;");
  expect(workflowToBasic(workflow).text.div).toContain("Triaged");
  expect(fieldSetToBasic(fieldSet).text.status).toBe("extensions");
});
