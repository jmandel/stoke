import { expect, test } from "bun:test";
import { permitted, restriction, requiredRole, administrators, adminGroup } from "./access";
import type { Authority } from "./access";
import type { Space, Transition } from "../model";

const authority: Authority = {
  terms: [{ person: "c", role: "cochair", start: "2026-01-01", end: "2026-12-31" }],
  administrators: ["admin"],
};
const space = { id: "a", name: "Group A", authority, lead: "lead" } as Space;
const issue = { status: "waiting-for-input", reporter: "submitter", assignee: "owner" };
const move = (code: string, to: string) => ({ name: code, code, to, who: "anyone" } as Transition);

test("Term boundaries are inclusive and independent of meeting participation", () => {
  for (const [day, allowed] of [
    ["2025-12-31", false],
    ["2026-01-01", true],
    ["2026-12-31", true],
    ["2027-01-01", false],
  ] as const)
    expect(permitted(authority, "c", "edit-text", day)).toBe(allowed);
  expect(permitted(authority, "c", "manage-terms", "2026-10-10")).toBe(false);
  expect(permitted(authority, "admin", "manage-terms")).toBe(true);
  expect(permitted(undefined, "admin", "transition")).toBe(false);
  expect(
    administrators({
      id: adminGroup,
      active: true,
      type: "practitioner",
      actual: true,
      member: [{ inactive: true, entity: { reference: "Practitioner/former" } }],
    })
  ).toEqual([]);
});

test("A proposal can stay in place without granting triage or resolution", () => {
  expect(restriction(move("propose-waiting", issue.status), space, "guest", "FHIR", issue)).toBe("");
  expect(restriction(move("propose", "triaged"), space, "guest", "FHIR", issue)).toContain("co-chair");
  expect(restriction(move("resolve-change", "resolved-change-required"), space, "lead", "FHIR", issue)).toContain(
    "co-chair"
  );
  expect(restriction(move("propose", "triaged"), space, "guest", "HTA", issue)).toBe("");
});

test("Submitter and assignee exceptions cannot be repurposed to record decisions", () => {
  for (const [code, who, to] of [
    ["withdraw", "submitter", "resolved-no-change"],
    ["provide-input", "owner", "triaged"],
  ]) {
    const action = move(code, to);
    expect(restriction(action, space, who, "FHIR", issue)).toBe("");
    expect(restriction(action, space, "guest", "FHIR", issue)).toBeTruthy();
    expect(restriction(move(code, "applied"), space, who, "FHIR", issue)).toBeTruthy();
    expect(requiredRole("FHIR", issue.status, action)).toContain(who === "owner" ? "Assignee" : "Submitter");
  }
});

test("community proposal and resolution labels reflect decision authority even for same-state moves", () => {
  const placed = { ...issue, placement: { responsibleUnit: "a" } };
  for (const action of [move("propose-waiting", issue.status), move("resolve-change", "resolved-change-required")]) {
    expect(requiredRole("FHIR", issue.status, action, placed.placement)).toBe("Co-chair or authorized decision-maker");
    const reason = restriction(action, space, "admin", "FHIR", placed);
    expect(reason).toContain("co-chair of Group A");
    expect(reason).not.toContain("administrator");
    expect(restriction(action, space, "admin", "FHIR", issue)).toBe("");
  }
});
