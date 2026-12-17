import { expect, test } from "bun:test";
import { issueDetail } from "./engine-capacity-detail";

const directory = {spaces: [], trackers: [], users: new Map(), me: "reader"};
const origin = "http://localhost";
const task = "Task/jira-fhir-42";
const lookup = "Task?identifier=FHIR-42&_count=2";
const record = {
  resourceType: "Task", id: "jira-fhir-42", identifier: [{value: "FHIR-42"}],
  intent: "order", status: "requested",
};
const bundle = {entry: [{resource: record}]};

test("issue opens validate the target first and complete all panel reads including continuations", async () => {
  const calls: string[] = [];
  const next = "Communication?_cursor=two";
  const result = await issueDetail(task, directory, origin, async path => {
    calls.push(path);
    if (path === lookup) return bundle;
    if (path === "Basic/$ballot-roles?context=issue") return {rows: []};
    if (path.startsWith("Communication?part-of="))
      return {link: [{relation: "next", url: origin + "/fhir/" + next}]};
    return {entry: []};
  });
  expect(calls[0]).toBe(lookup);
  expect(calls).toContain("Basic/$ballot-roles?context=issue");
  expect(calls.filter(path => path.startsWith("Questionnaire"))).toHaveLength(0);
  expect(calls).toContain(next);
  expect(calls.some(path => decodeURIComponent(path).includes("part-of:Task.identifier=FHIR-42"))).toBe(true);
  expect(calls.some(path => path.startsWith("Task?link-target="))).toBe(true);
  expect(Object.keys(result.panels).sort()).toEqual([
    "ballots", "comments", "evidence", "files", "mentions", "references", "subtasks",
  ]);
});

test("missing target or failed panel cannot count as a successful issue open", async () => {
  const calls: string[] = [];
  await expect(issueDetail(task, directory, origin, async path => {
    calls.push(path);
    return {entry: []};
  })).rejects.toThrow("Issue lookup");
  expect(calls).toEqual([lookup]);
  await expect(issueDetail(task, directory, origin, async path => {
    if (path === "Basic/$ballot-roles?context=issue") throw Error("Role read failed");
    return path === lookup ? bundle : {entry: []};
  })).rejects.toThrow("Role read failed");
});
