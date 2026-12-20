import { expect, test } from "bun:test";
import { issueRoute } from "./issueRoute";

test("issue aliases redirect to browse even when the issue may not exist", () => {
  for (const key of ["FHIR-60151", "NOPE-1"]) expect(issueRoute("/issues/" + key)).toBe("/browse/" + key);
  expect(issueRoute("/issues/unknown")).toBe("missing");
  for (const path of ["/issues", "/issues/new", "/issues/workflows/wf", "/t/FHIR", "/browse/FHIR-1"])
    expect(issueRoute(path)).toBeUndefined();
});
