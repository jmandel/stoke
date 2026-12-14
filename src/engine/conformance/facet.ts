import { facetUrl } from "../workbench";
import { facetNotes, release } from "./inventory";

export const parts = [
  {
    name: "field",
    min: 1,
    types: ["code"],
    description: "The Task search code.",
  },
  {
    name: "value",
    min: 0,
    types: ["Coding", "Reference", "dateTime"],
    description: "The exact indexed token, visible target or date.",
  },
  {
    name: "missing",
    min: 0,
    types: ["boolean"],
    description: "True when no indexed value is visible.",
  },
  {
    name: "count",
    min: 1,
    types: ["integer"],
    description: "The distinct matching Task count for this bucket.",
  },
];
export const facetDefinition = {
  resourceType: "StructureDefinition",
  id: "task-facet",
  url: facetUrl,
  name: "TaskFacet",
  status: "draft",
  fhirVersion: release,
  description: facetNotes.join("\n\n"),
  kind: "complex-type",
  abstract: false,
  type: "Extension",
  context: [{ type: "fhirpath", expression: "Bundle.meta" }],
  baseDefinition: "http://hl7.org/fhir/StructureDefinition/Extension",
  derivation: "constraint",
  differential: {
    element: [
      { id: "Extension", path: "Extension" },
      {
        id: "Extension.extension",
        path: "Extension.extension",
        slicing: {
          discriminator: [{ type: "value", path: "url" }],
          rules: "closed",
        },
        min: 3,
        max: "3",
      },
      ...parts.flatMap((p) => {
        const id = "Extension.extension:" + p.name;
        return [
          {
            id,
            path: "Extension.extension",
            sliceName: p.name,
            min: p.min,
            max: "1",
            short: p.description,
          },
          {
            id: id + ".extension",
            path: "Extension.extension.extension",
            max: "0",
          },
          {
            id: id + ".url",
            path: "Extension.extension.url",
            fixedUri: p.name,
          },
          {
            id: id + ".value[x]",
            path: "Extension.extension.value[x]",
            min: 1,
            type: p.types.map((code) => ({ code })),
            ...(p.name === "missing" ? { fixedBoolean: true } : {}),
          },
        ];
      }),
      { id: "Extension.url", path: "Extension.url", fixedUri: facetUrl },
      { id: "Extension.value[x]", path: "Extension.value[x]", max: "0" },
    ],
  },
};
