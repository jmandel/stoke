// Offline conformance checks and export. The bundled reference never contacts HAPI.
import fhirpath from "fhirpath";
import r4 from "fhirpath/fhir-context/r4";
import type { Catalog } from "../src/conformance/catalog";
import { catalog, validate } from "../src/conformance/catalog";

export function check(c: Catalog) {
  validate(c);
  for (const r of c.byPath.values()) {
    if (r.resourceType === "SearchParameter") fhirpath.compile(r.expression, r4 as any);
  }
}
if (import.meta.main) {
  const c = catalog();
  check(c);
  switch (process.argv[2]) {
    case "--bundle":
      console.log(JSON.stringify(c.bundle));
      break;
    case "--index":
      console.log(JSON.stringify(c.entries, null, 2));
      break;
    case undefined:
      console.log(
        `Checked ${c.entries.length} definitions and compiled ${
          c.entries.filter((e) => e.kind === "SearchParameter").length
        } search expressions`
      );
      break;
    default:
      throw Error("Usage: bun scripts/reference.ts [--bundle | --index]");
  }
}
