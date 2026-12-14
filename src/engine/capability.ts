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
    date: "2026-12-14",
    kind: "instance",
    fhirVersion: release,
    format: ["json"],
    software: { name: "Stoke FHIR engine" },
    implementation: { description: "Isolated Stoke reader" },
    rest: [
      {
        mode: "server",
        documentation: [...readerNotes, ...shared, ...limitations].join("\n\n"),
        interaction: systemInteractions.map((code) => ({ code })),
        resource: resources.map(({ type, searches, includes }) => ({
          type,
          interaction: interactions.map((code) => ({ code })),
          versioning: "versioned",
          readHistory: true,
          ...(includes.length ? { searchInclude: [...includes] } : {}),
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
