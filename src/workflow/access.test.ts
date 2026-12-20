import { expect, test } from "bun:test";
import {
  adminGroup,
  administrators,
  canEditIssue,
  permitted,
  reassignmentAccess,
  requiredRole,
  restriction,
  type Authority,
} from "./access";
import type { Space, Tracker, Transition } from "../model";

const authority: Authority = {
  terms: [{ person: "c", role: "cochair", start: "2026-01-01", end: "2026-12-31" }],
  administrators: ["admin"],
  verifiedByTracker: {
    FHIR: {
      actions: ["triage", "propose", "resolve-change"],
      assigneeInput: true,
      canEdit: true,
      canReassign: true,
      canClearUnit: true,
    },
  },
};
const space = { id: "a", name: "Group A", authority, lead: "lead", raw: { member: [{ entity: { reference: "Practitioner/member1" } }] } } as unknown as Space;
const plainSpace = { id: "plain", name: "Plain Space", lead: "lead", raw: { member: [{ entity: { reference: "Practitioner/member1" } }] } } as unknown as Space;
const governedTracker: Pick<Tracker, "key" | "authority"> = {
  key: "FHIR",
  authority: {
    governed: true,
    canEditUnassigned: true,
    canTriageUnassigned: true,
    canAssignUnassigned: true,
    reassignUnits: [
      { reference: "Organization/a", display: "Group A" },
      { reference: "Organization/b", display: "Group B" },
    ],
  },
};
const plainTracker: Pick<Tracker, "key" | "authority"> = { key: "DEMO" };
const issue = { status: "waiting-for-input", reporter: "submitter", assignee: "owner", placement: { responsibleUnit: "a" } };
const unassigned = { status: "submitted", reporter: "submitter", assignee: undefined, placement: {} };
const move = (code: string, to: string, who: Transition["who"] = "anyone") => ({ name: code, code, to, who } as Transition);

test("Administrators govern roster term management only", () => {
  expect(permitted(authority, "c", "manage-terms")).toBe(false);
  expect(permitted(authority, "admin", "manage-terms")).toBe(true);
  expect(permitted(undefined, "admin", "manage-terms")).toBe(false);
  expect(
    administrators({
      id: adminGroup,
      active: true,
      type: "practitioner",
      actual: true,
      member: [{ inactive: true, entity: { reference: "Practitioner/former" } }],
    }),
  ).toEqual([]);
});

test("Governed trackers enforce server-verified per-tracker action grants without hardcoded tracker names", () => {
  expect(restriction(move("resolve-change", "resolved-change-required"), space, "c", "FHIR", issue, governedTracker.authority)).toBe("");
  expect(restriction(move("resolve-no-change", "resolved-no-change"), space, "c", "FHIR", issue, governedTracker.authority)).toContain("co-chair of Group A");
  // Assignee exception for provide-input follows server assigneeInput grant.
  expect(restriction(move("provide-input", "triaged"), space, "owner", "FHIR", issue, governedTracker.authority)).toBe("");
  expect(restriction(move("provide-input", "triaged"), space, "guest", "FHIR", issue, governedTracker.authority)).toContain("co-chair of Group A");
  // Unassigned triage follows server canTriageUnassigned grant.
  expect(restriction(move("triage", "triaged"), undefined, "c", "FHIR", unassigned, governedTracker.authority)).toBe("");
  expect(restriction(move("resolve-change", "resolved-change-required"), undefined, "c", "FHIR", unassigned, governedTracker.authority)).toContain("authorized decision-maker");
  expect(requiredRole("FHIR", issue.status, move("resolve-change", "resolved-change-required"), issue.placement)).toBe(
    "Co-chair or authorized decision-maker",
  );
});

test("Unmanaged standalone space trackers evaluate space roles cleanly", () => {
  const plainIssue = { status: "open", reporter: "submitter" };
  expect(restriction(move("start", "in-progress", "anyone"), plainSpace, "guest", "DEMO", plainIssue)).toBe("");
  expect(restriction(move("review", "in-review", "members"), plainSpace, "member1", "DEMO", plainIssue)).toBe("");
  expect(restriction(move("review", "in-review", "members"), plainSpace, "guest", "DEMO", plainIssue)).toContain("member of Plain Space");
  expect(restriction(move("close", "done", "leads"), plainSpace, "lead", "DEMO", plainIssue)).toBe("");
  expect(restriction(move("close", "done", "leads"), plainSpace, "member1", "DEMO", plainIssue)).toContain("lead of Plain Space");
});

test("Unified edit and reassignment access reflect server grants for governed issues and space access for standalone issues", () => {
  expect(canEditIssue(space, governedTracker, "c", issue)).toBe(true);
  expect(canEditIssue(space, governedTracker, "c", unassigned)).toBe(true);
  expect(canEditIssue(space, { key: "CDA", authority: { governed: true } }, "c", issue)).toBe(false);
  expect(canEditIssue(plainSpace, plainTracker, "guest", { placement: undefined })).toBe(true);
  expect(canEditIssue(plainSpace, plainTracker, undefined, { placement: undefined })).toBe(false);

  expect(reassignmentAccess(space, governedTracker, "c", issue)).toEqual({
    canReassign: true,
    canClearUnit: true,
    destinations: [{ reference: "Organization/b", display: "Group B" }],
  });
  expect(reassignmentAccess(undefined, governedTracker, "c", unassigned)).toEqual({
    canReassign: true,
    canClearUnit: false,
    destinations: [
      { reference: "Organization/a", display: "Group A" },
      { reference: "Organization/b", display: "Group B" },
    ],
  });
});
