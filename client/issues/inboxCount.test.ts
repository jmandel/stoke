import { expect, test } from "bun:test";
import { SYS_ISSUE_KEY } from "../../src/model";
import { issueCount } from "./inboxCount";

test("inbox counts only resolved follows and counts overlapping assignments once", async () => {
  const task = (value: string) => ({ identifier: [{ system: SYS_ISSUE_KEY, value }] });
  const signal = new AbortController().signal;
  const pins = ["FHIR-2", "FHIR-3", "GONE-1"];
  expect(await issueCount("me", pins, signal, async path => {
    if (path.startsWith("Task?owner=")) return [task("FHIR-1"), task("FHIR-2")];
    expect(new URLSearchParams(path.split("?")[1]).get("identifier")).toBe(pins.join(","));
    return [task("FHIR-2"), task("FHIR-3")];
  })).toBe(3);
  await expect(issueCount("me", pins, signal, async path => {
    if (path.includes("identifier=")) throw Error("offline");
    return [];
  })).rejects.toThrow("offline");
});
