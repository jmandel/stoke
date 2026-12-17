import { expect, test } from "bun:test";
import { communityDefinitions } from "../../community/contract";
import { definitions } from "../../conformance/definitions";
import {
  COMMUNITY,
  CS_KIND,
  EXT,
  PROFILE_ISSUE,
  SYS_ISSUE_KEY,
  fieldExtension,
  fieldSystem,
} from "../../model";
import { validateResource } from "../wire";
import { checkCommunityIssue, checkCommunityLink, checkCommunitySpace } from "./community";
import { checkIssue } from "./issue";

const ref = (url: string, reference: string) => ({ url, valueReference: { reference } });
const tracker = ref(EXT.issueTracker, "Basic/board");
const responsible = ref(COMMUNITY.responsibleUnit, "Organization/pc");
const home = ref(COMMUNITY.homeUnit, "Organization/pc");
const related = ref(COMMUNITY.relatedSpace, "Group/project");
const issue = {
  resourceType: "Task",
  id: "one",
  intent: "order",
  status: "requested",
  priority: "routine",
  description: "A test issue",
  businessStatus: { text: "Submitted" },
  code: { text: "Feedback" },
  identifier: [{ system: SYS_ISSUE_KEY, value: "TEST-1" }],
  extension: [tracker, responsible],
  owner: { reference: "Practitioner/person", display: "Example" },
};
const group = { resourceType: "Group", type: "practitioner", actual: true, id: "team" };
const link = {
  resourceType: "Basic",
  id: "link",
  code: { coding: [{ system: CS_KIND, code: "related-space" }] },
  subject: { reference: "Task/one" },
  extension: [related],
};

test("only draft reference extensions join the registry, resource profiles stay offline", () => {
  const draft = communityDefinitions();
  expect(draft).toHaveLength(6);
  const live = new Set(definitions([]).map((d: any) => d.url));
  expect(live.has(PROFILE_ISSUE)).toBe(true);
  for (const profile of draft) {
    validateResource(profile);
    expect(profile).toMatchObject({
      version: COMMUNITY.version,
      status: "draft",
      experimental: true,
      fhirVersion: "4.0.1",
    });
    expect(live.has(profile.url)).toBe(profile.type === "Extension");
    for (const e of profile.differential.element as any[]) {
      for (const t of e.type ?? [])
        for (const p of t.profile ?? [])
          expect(live.has(p) || draft.some((d) => d.url + "|" + d.version === p)).toBe(true);
    }
  }
});

test("the legacy profile stays available after ownership moves off the space", () => {
  const old = { ...issue, extension: [tracker, ref(EXT.issueSpace, "Group/pc")] };
  checkIssue(old);
  expect(() => checkCommunityIssue(old)).toThrow();
  expect(() => checkIssue(issue)).toThrow("Task.extension:space");
  expect(checkCommunityIssue(issue)).toEqual({
    assignee: "Practitioner/person",
    tracker: "Basic/board",
    responsibleUnit: "Organization/pc",
  });
  const { owner, ...triage } = issue;
  expect(checkCommunityIssue({ ...triage, extension: [tracker] })).toEqual({
    tracker: "Basic/board",
    responsibleUnit: undefined,
    assignee: undefined,
  });
  checkCommunityIssue({ ...issue, meta: { profile: [COMMUNITY.issue + "|" + COMMUNITY.version] } });
  for (const profile of [
    PROFILE_ISSUE,
    PROFILE_ISSUE + "|1.0.0",
    COMMUNITY.issue + "|other",
    COMMUNITY.space,
  ])
    expect(() => checkCommunityIssue({ ...issue, meta: { profile: [profile] } })).toThrow();
});

test("issue references must be singular, local, unversioned and correctly typed", () => {
  for (const extension of [
    [responsible],
    [tracker, tracker],
    [tracker, responsible, responsible],
    [ref(EXT.issueTracker, "Group/test")],
    [tracker, ref(COMMUNITY.responsibleUnit, "Practitioner/person")],
    [tracker, { url: COMMUNITY.responsibleUnit, valueString: "Organization/pc" }],
    [tracker, { url: COMMUNITY.responsibleUnit, valueReference: { display: "Patient Care" } }],
    [
      tracker,
      { url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc", type: "Group" } },
    ],
    [tracker, home],
    [tracker, related],
  ])
    expect(() => checkCommunityIssue({ ...issue, extension })).toThrow();
  for (const owner of [
    { reference: "Organization/pc" },
    { reference: "Practitioner/person/_history/1" },
    { reference: "https://example.org/Practitioner/person" },
    { reference: "Practitioner/" + "p".repeat(65) },
    { display: "User" },
    [{ reference: "Practitioner/person" }],
  ])
    expect(() => checkCommunityIssue({ ...issue, owner })).toThrow();
});

test("legacy workgroup labels and search tokens cannot coexist with the new assignment", () => {
  const field = fieldExtension({ key: "other", type: "text" }, "Example");
  checkCommunityIssue({ ...issue, extension: [tracker, field] });
  for (const invalid of [
    fieldExtension({ key: "workgroup", type: "choice" }, "Patient Care"),
    fieldExtension({ key: "Work-Group", type: "text" }, "Patient Care"),
    fieldExtension({ key: "responsible-unit", type: "text" }, "Patient Care"),
    { ...field, extension: [...field.extension, { url: "key", valueCode: "workgroup" }] },
    {
      ...field,
      extension: [
        ...field.extension,
        { url: "index", valueCoding: { system: fieldSystem("workgroup"), code: "pc" } },
      ],
    },
  ]) {
    expect(() => checkCommunityIssue({ ...issue, extension: [tracker, responsible, invalid] })).toThrow();
  }
  expect(() => checkCommunityIssue({ ...issue, groupIdentifier: { value: "PC" } })).toThrow();
});

test("standalone and official spaces allow at most one organizational home", () => {
  expect(checkCommunitySpace(group).homeUnit).toBeUndefined();
  expect(checkCommunitySpace({ ...group, extension: [home] }).homeUnit).toBe("Organization/pc");
  for (const extension of [[home, home], [responsible], [ref(COMMUNITY.homeUnit, "Group/pc")]])
    expect(() => checkCommunitySpace({ ...group, extension })).toThrow();
  expect(() => checkCommunitySpace({ ...group, actual: false })).toThrow();
});

test("a separate link binds exactly one Task subject to a Group", () => {
  expect(checkCommunityLink(link)).toEqual({ issue: "Task/one", relatedSpace: "Group/project" });
  const { extension, ...empty } = link;
  expect(() => checkCommunityLink(empty)).toThrow();
  expect(() => checkCommunityLink({ ...link, code: { text: "related-space" } })).toThrow();
  expect(() => checkCommunityLink({ ...link, subject: { reference: "Basic/board" } })).toThrow();
  for (const extension of [[home], [related, related], [ref(COMMUNITY.relatedSpace, "Organization/pc")]])
    expect(() => checkCommunityLink({ ...link, extension })).toThrow();
});
