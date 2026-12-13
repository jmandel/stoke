import { expect, test } from "bun:test";
import { dispositionHeading } from "./preferred";

test("the group can settle a FHIR disposition before the implementation work is done", () => {
  const tracker = { key: "FHIR" };
  const issue = { resolution: "persuasive-with-modification", done: false };
  for (const status of ["resolved-change-required", "resolved-no-change", "applied", "published", "duplicate", "deferred"]) {
    expect(dispositionHeading(tracker, { ...issue, status })).toBe("Disposition");
  }
  for (const status of ["submitted", "triaged", "waiting-for-input"]) {
    expect(dispositionHeading(tracker, { ...issue, status })).toBe("Proposed disposition");
  }
  expect(dispositionHeading(tracker, { status: "triaged", resolution: undefined })).toBeUndefined();
  expect(dispositionHeading({ key: "PSS" }, { ...issue, status: "triaged" })).toBeUndefined();
});
