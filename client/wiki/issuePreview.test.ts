import { test, expect } from "bun:test";
import { SYS_ISSUE_KEY } from "../../src/model";
import { localIssue, previewContent } from "./issuePreview";

test("only local issue routes identify issue mentions", () => {
  const origin = "https://workspace.test";
  const key = (path: string) => localIssue(new URL(path, origin), origin);
  expect(key("/browse/FHIR-53950?tab=comments#one")).toBe("FHIR-53950");
  expect(key("https://other.test/browse/FHIR-53950")).toBeUndefined();
  expect(key("/browse/FHIR-53950/edit")).toBeUndefined();
  expect(key("/browse/FHIR-53950abc")).toBeUndefined();
  expect(key("/p/FHIR-53950/14")).toBeUndefined();
});
test("show only a unique issue with the expected identifier and system", () => {
  const issue = {
    resource: {
      resourceType: "Task",
      identifier: [{ system: SYS_ISSUE_KEY, value: "FHIR-53950" }],
      description: "Example <tag>",
      businessStatus: { text: "Applied" },
    },
  };
  const check = (...entry: unknown[]) => previewContent({ entry }, "FHIR-53950");
  expect(check(issue)).toEqual({ title: "Example <tag>", status: "Applied" });
  expect(check()).toBeUndefined();
  expect(check(issue, issue)).toBeUndefined();
  expect(previewContent({ entry: [issue] }, "FHIR-53951")).toBeUndefined();
  issue.resource.identifier[0].system = "other";
  expect(check(issue)).toBeUndefined();
});
