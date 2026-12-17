// Profiles remain offline drafts. The native search catalog independently
// indexes the three explicit extension references.
import { COMMUNITY, CS_KIND, EXT, SYS_ISSUE_KEY } from "../model";

const base = "http://hl7.org/fhir/StructureDefinition/";
const reference = (target: string) => [{ code: "Reference", targetProfile: [base + target] }];
export const relations = {
  tracker: { url: EXT.issueTracker, on: "Task", target: "Basic", min: 1 },
  responsibleUnit: { url: COMMUNITY.responsibleUnit, on: "Task", target: "Organization", min: 0 },
  homeUnit: { url: COMMUNITY.homeUnit, on: "Group", target: "Organization", min: 0 },
  relatedSpace: { url: COMMUNITY.relatedSpace, on: "Basic", target: "Group", min: 1 },
} as const;

function draft(url: string, type: string, element: unknown[]) {
  const id = url.split("/").at(-1)!;
  return {
    resourceType: "StructureDefinition",
    id,
    url,
    version: COMMUNITY.version,
    name: id.replace(/(^|-)(\w)/g, (_, prefix, letter) => letter.toUpperCase()),
    kind: type === "Extension" ? "complex-type" : "resource",
    status: "draft",
    experimental: true,
    fhirVersion: "4.0.1",
    type,
    abstract: false,
    baseDefinition: base + type,
    derivation: "constraint",
    differential: { element: [{ id: type, path: type }, ...element] },
  };
}
const slicing = (path: string) => ({ discriminator: [{ type: "value", path }], rules: "open" });
function slices(type: string) {
  const path = type + ".extension";
  return [
    { id: path, path, slicing: slicing("url") },
    ...Object.entries(relations)
      .filter(([, r]) => r.on === type)
      .map(([sliceName, r]) => ({
        id: path + ":" + sliceName,
        path,
        sliceName,
        min: r.min,
        max: "1",
        type: [
          {
            code: "Extension",
            profile: [r.url === EXT.issueTracker ? r.url : r.url + "|" + COMMUNITY.version],
          },
        ],
      })),
  ];
}

// Publish only the reference extensions addressed by the search catalog.
export function communityExtensions() {
  return [
    { ...relations.responsibleUnit, title: "Responsible unit", description: "Unit responsible for the issue." },
    { ...relations.homeUnit, title: "Home unit", description: "Unit whose official home is this space." },
    { ...relations.relatedSpace, title: "Related space", description: "Space linked to the issue in Basic.subject." },
  ].map((r) => ({
    ...draft(r.url, "Extension", [
      { id: "Extension.extension", path: "Extension.extension", max: "0" },
      { id: "Extension.url", path: "Extension.url", fixedUri: r.url },
      { id: "Extension.value[x]", path: "Extension.value[x]", min: 1, max: "1", type: reference(r.target) },
    ]),
    title: r.title,
    description: r.description,
    context: [{ type: "element", expression: r.on }],
  }));
}

// The draft differentials describe placement. The companion checker also
// validates the local reference syntax and normalized legacy custom-field keys.
export function communityDefinitions() {
  return [
    ...communityExtensions(),
    draft(COMMUNITY.issue, "Task", [
      ...slices("Task"),
      {
        id: "Task.extension:space",
        path: "Task.extension",
        sliceName: "space",
        max: "0",
        type: [{ code: "Extension", profile: [EXT.issueSpace] }],
      },
      { id: "Task.identifier", path: "Task.identifier", min: 1, slicing: slicing("system") },
      { id: "Task.identifier:issueKey", path: "Task.identifier", sliceName: "issueKey", min: 1, max: "1" },
      {
        id: "Task.identifier:issueKey.system",
        path: "Task.identifier.system",
        min: 1,
        fixedUri: SYS_ISSUE_KEY,
      },
      { id: "Task.identifier:issueKey.value", path: "Task.identifier.value", min: 1 },
      { id: "Task.groupIdentifier", path: "Task.groupIdentifier", max: "0" },
      ...["businessStatus", "priority", "code", "description"].map((name) => ({
        id: "Task." + name,
        path: "Task." + name,
        min: 1,
      })),
      { id: "Task.owner", path: "Task.owner", max: "1", type: reference("Practitioner") },
    ]),
    draft(COMMUNITY.space, "Group", [
      ...slices("Group"),
      { id: "Group.type", path: "Group.type", fixedCode: "practitioner" },
      { id: "Group.actual", path: "Group.actual", fixedBoolean: true },
    ]),
    draft(COMMUNITY.link, "Basic", [
      ...slices("Basic"),
      {
        id: "Basic.code",
        path: "Basic.code",
        patternCodeableConcept: { coding: [{ system: CS_KIND, code: "related-space" }] },
      },
      { id: "Basic.subject", path: "Basic.subject", min: 1, max: "1", type: reference("Task") },
    ]),
  ];
}
