import { expect, test } from "bun:test";
import {
  COMMUNITY,
  CS_STATE,
  EXT,
  groupToSpace,
  issueToTask,
  joinTrackers,
  spaceToGroup,
  statusLabel,
  taskToIssue,
} from "../model";
import { decisionFixtures } from "../engine/decisions";
import { checkCommunityIssue, checkCommunitySpace } from "../engine/validation/community";

test("responsibility round trips separately from legacy space, assignee and triage", async () => {
  const { seed } = await decisionFixtures();
  const tracker = joinTrackers(seed.filter((r) => r.resourceType === "Basic")).trackers[0];
  const task = seed.find((r) => r.resourceType === "Task");
  expect(taskToIssue(task).placement).toBeUndefined();
  const legacy = issueToTask(taskToIssue(task), tracker);
  expect(taskToIssue(legacy).space).toBe("community");
  task.extension = task.extension.filter((e: any) => e.url !== EXT.issueSpace && e.url !== EXT.issueField);
  task.owner = { reference: "Practitioner/sam" };
  const waiting = taskToIssue(task);
  expect(waiting.placement).toEqual({});
  expect(checkCommunityIssue(issueToTask(waiting, tracker)).responsibleUnit).toBeUndefined();
  const routed = issueToTask({ ...waiting, placement: { responsibleUnit: "oo" } }, tracker);
  expect(checkCommunityIssue(routed)).toEqual({
    responsibleUnit: "Organization/oo",
    assignee: "Practitioner/sam",
    tracker: "Basic/tracker-fhir",
  });
  const read = taskToIssue(routed);
  expect(read.placement).toEqual({ responsibleUnit: "oo" });
  expect(checkCommunityIssue(issueToTask(read, tracker)).responsibleUnit).toBe("Organization/oo");
  expect(() => issueToTask({ ...read, space: "community" }, tracker)).toThrow();
  expect(() => issueToTask({ ...read, fields: { workgroup: ["Old"] } }, tracker)).toThrow();
  expect(taskToIssue({ ...routed, meta: { tag: [{ code: "SUBSETTED" }] } }).placement).toBeUndefined();
});

test("editing a space keeps its official home reference independently of tracker shortcuts", async () => {
  const { seed } = await decisionFixtures();
  const group = seed.find((r) => r.resourceType === "Group" && r.id === "community");
  group.extension.push({ url: COMMUNITY.homeUnit, valueReference: { reference: "Organization/oo" } });
  const space = groupToSpace(group);
  expect(space.homeUnit).toBe("oo");
  expect(checkCommunitySpace(spaceToGroup({ ...space, trackers: [], name: "Renamed" })).homeUnit).toBe(
    "Organization/oo"
  );
});

test("a Community issue uses its exact recorded status display only when the workflow lacks a label", () => {
  const coding = [
    { system: "urn:other", code: "under-review", display: "Other system" },
    { system: CS_STATE, code: "under-review", display: "Under review" },
  ];
  const i = { placement: {}, status: "under-review", done: false, raw: { businessStatus: { coding } } };
  const missing = { states: [], resolutions: [] };
  expect(statusLabel(missing, i)).toBe("Under review");
  expect(statusLabel(undefined, i, { stateOnly: true })).toBe("Under review");
  expect(statusLabel(missing, { ...i, status: "other" })).toBe("other");
  expect(statusLabel(missing, { ...i, placement: undefined })).toBe("under-review");
  const projected = taskToIssue({
    ...i.raw,
    extension: [{ url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/reporting" } }],
    meta: { tag: [{ code: "SUBSETTED" }] },
  });
  expect(projected.placement).toBeUndefined();
  expect(statusLabel(missing, projected)).toBe("Under review");
  const configured = {
    ...missing,
    states: [{ code: i.status, name: "In review", category: "indeterminate" as const, taskStatus: "in-progress" }],
  };
  expect(statusLabel(configured, i)).toBe("In review");
  expect(statusLabel(configured, i, { stateOnly: true })).toBe("In review");
  coding[1].display = " ";
  expect(statusLabel(missing, i)).toBe(i.status);
});

test("the detail shows the configured state even when the queue prefers a resolution", () => {
  const issue = { status: "closed", done: true, resolution: "duplicate" };
  const workflow = {
    states: [{ code: issue.status, name: "Closed", category: "done" as const, taskStatus: "completed" }],
    resolutions: [
      { code: "done", name: "Done", taskStatus: "completed" as const },
      { code: "duplicate", name: "Duplicate", taskStatus: "cancelled" as const },
    ],
  };
  expect(statusLabel(workflow, issue)).toBe("Duplicate");
  expect(statusLabel(workflow, issue, { stateOnly: true })).toBe("Closed");
});
