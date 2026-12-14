import { parametersFor } from "./metadata";
import r4 from "./wire/r4.json";

// Advertise only the reader. Writes are an embedded, explicitly trusted
// service. The public HTTP façade describes its own operations separately.
export function capability() {
  return {
    resourceType: "CapabilityStatement",
    status: "draft",
    date: "2026-12-14",
    kind: "instance",
    fhirVersion: "4.0.1",
    format: ["json"],
    software: { name: "Stoke FHIR engine" },
    implementation: { description: "Isolated Stoke reader" },
    rest: [
      {
        mode: "server",
        interaction: [{ code: "history-system" }],
        resource: r4.resources.map((type) => {
          const params = parametersFor(type);
          const refs = params
            .filter((p) => p.type === "reference")
            .map((p) => type + ":" + p.code);
          return {
            type,
            interaction: [
              "read",
              "vread",
              "history-instance",
              "history-type",
              "search-type",
            ].map((code) => ({ code })),
            versioning: "versioned",
            readHistory: true,
            ...(refs.length ? { searchInclude: refs } : {}),
            searchParam: params.map((p) => ({
              name: p.code,
              definition: p.url,
              type: p.type,
            })),
          };
        }),
      },
    ],
  };
}
