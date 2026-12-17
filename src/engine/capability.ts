import { practitionerCompartmentUrl } from "./search/compartment";
import { filterBoundaryUrl, filterExtensions, filterPreference } from "./search/filter-profile";
import {
  childNote,
  controls,
  facetNotes,
  interactions,
  limitations,
  readerNotes,
  release,
  resources,
  systemInteractions,
  unionOperation,
} from "./conformance/inventory";

type Operation = { name: string; definition: string; documentation?: string };

// Only the authenticated host can add its own Task operations. Never copy
// the proxy's entire operation catalog onto the embedded reader.
export function capability(extraTaskOperations: Operation[] = []) {
  const shared = controls
    .filter((c) => c.name !== "_facet")
    .map((c) => c.name + " — " + c.documentation);
  return {
    resourceType: "CapabilityStatement",
    status: "draft",
    date: "2026-12-15",
    kind: "instance",
    fhirVersion: release,
    format: ["json"],
    software: { name: "Stoke FHIR engine" },
    implementation: { description: "Isolated Stoke reader" },
    rest: [
      {
        mode: "server",
        extension: [{
          url: filterBoundaryUrl,
          extension: [
            { url: "negotiation", valueString: "Prefer: " + filterPreference },
            ...Object.keys(filterExtensions).map(valueCode => ({ url: "feature", valueCode })),
          ],
        }],
        documentation: [...readerNotes, ...shared, ...limitations].join("\n\n"),
        interaction: systemInteractions.map((code) => ({ code })),
        compartment: [practitionerCompartmentUrl],
        resource: resources.map(({ type, searches, includes, revIncludes }) => ({
          type,
          interaction: interactions.map((code) => ({ code })),
          versioning: "versioned",
          readHistory: true,
          ...(includes.length ? { searchInclude: [...includes] } : {}),
          ...(revIncludes.length ? { searchRevInclude: [...revIncludes] } : {}),
          searchParam: searches.map((p) => ({ ...p })),
          ...(type === "Task"
            ? {
                documentation: [childNote, ...facetNotes].join("\n\n"),
                operation: [
                  ...extraTaskOperations,
                  {
                    name: unionOperation.code,
                    definition: unionOperation.url,
                    documentation:
                      unionOperation.description + " " + unionOperation.comment,
                  },
                ],
              }
            : {}),
        })),
      },
    ],
  };
}
