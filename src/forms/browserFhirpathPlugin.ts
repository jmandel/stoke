// Bun.build plugin for slimming the browser Forms/FHIRPath chunk without losing
// any FHIRPath or SDC functionality:
// 1. Replaces eager @lhncbc/ucum-lhc inside fhirpath/src/types.js with ucumProxy.ts
//    (full UCUM loads dynamically on demand when a form uses Quantity unit conversions).
// 2. Replaces fhirpath/package.json inside fhirpath/src/fhirpath.js with a minimal version object.
// 3. Replaces src/forms/r4BrowserContext.ts with a compact pruned R4 model (all datatypes
//    + Stoke workspace resources), cutting ~480 KB raw from the default browser chunk.

import type { BunPlugin } from "bun";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { buildCompactR4 } from "./r4Slim";

const require = createRequire(import.meta.url);

export function browserFhirpathPlugin(): BunPlugin {
  const ucumProxyPath = resolve(import.meta.dir, "ucumProxy.ts");
  const r4SlimHelpersPath = resolve(import.meta.dir, "r4Slim.ts");

  let compactJson: string | undefined;
  const getCompactJson = () => {
    if (!compactJson) {
      const fullR4 = require("fhirpath/fhir-context/r4");
      compactJson = JSON.stringify(buildCompactR4(fullR4));
    }
    return compactJson;
  };

  return {
    name: "stoke-browser-fhirpath-slim",
    setup(build) {
      // Redirect `@lhncbc/ucum-lhc` ONLY when imported from inside fhirpath/src/
      // (dynamic import("@lhncbc/ucum-lhc") inside ucumProxy.ts resolves to the real package!)
      build.onResolve({ filter: /^@lhncbc\/ucum-lhc$/ }, (args) => {
        if (args.importer.includes("fhirpath")) {
          return { path: ucumProxyPath };
        }
        return undefined;
      });

      // Avoid bundling all of fhirpath/package.json just for its version string
      build.onResolve({ filter: /^\.\.\/package\.json$/ }, (args) => {
        if (args.importer.includes("fhirpath")) {
          return { path: "fhirpath-pkg-version", namespace: "stoke-virtual" };
        }
        return undefined;
      });
      build.onLoad({ filter: /^fhirpath-pkg-version$/, namespace: "stoke-virtual" }, () => ({
        contents: `export default { version: "6.0.0" };`,
        loader: "js",
      }));

      // Replace r4BrowserContext.ts with compact pruned R4 model
      build.onLoad({ filter: /src\/forms\/r4BrowserContext\.ts$/ }, () => ({
        contents: `import { expandCompactR4 } from ${JSON.stringify(r4SlimHelpersPath)};\nexport default expandCompactR4(${getCompactJson()});\n`,
        loader: "ts",
      }));
    },
  };
}
