// Offline projection of the R4 base structure snapshots, CC0-1.0.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const pkg = "hl7.fhir.r4.core#4.0.1";
export function generate(dir = join(homedir(), ".fhir/packages", pkg, "package")) {
  const read = (filename: string) => JSON.parse(readFileSync(join(dir, filename), "utf8"));
  const manifest = read("package.json");
  if (manifest.name + "#" + manifest.version !== pkg) throw Error("Expected " + pkg);
  const hash = createHash("sha256");
  const primitives: Record<string, string> = {};
  const resources: string[] = [];
  const shapes: Record<string, Record<string, string>> = {};
  for (const file of readdirSync(dir)
    .filter((f) => /^StructureDefinition-.*\.json$/.test(f))
    .sort()) {
    const sd = read(file);
    if (sd.derivation === "constraint" || !["resource", "complex-type", "primitive-type"].includes(sd.kind))
      continue;
    if (
      sd.resourceType !== "StructureDefinition" ||
      sd.version !== "4.0.1" ||
      sd.url !== "http://hl7.org/fhir/StructureDefinition/" + sd.type
    )
      throw Error("Invalid base definition " + file);
    const elements: any[] = sd.snapshot.element;
    hash.update(JSON.stringify(sd)).update("\n");
    if (sd.kind === "primitive-type") {
      const value = elements.find((e) => e.path === sd.type + ".value");
      primitives[sd.type] =
        value?.type[0]?.extension?.find((x: any) => x.url.endsWith("/regex"))?.valueString ?? "";
      continue;
    }
    if (sd.kind === "resource" && !sd.abstract) resources.push(sd.type);
    const parents = new Set(elements.slice(1).map((e) => e.path.slice(0, e.path.lastIndexOf("."))));
    for (const e of elements.slice(1)) {
      const last = e.path.lastIndexOf(".");
      const parent = e.path.slice(0, last),
        name = e.path.slice(last + 1);
      const fields = (shapes[parent] ??= {});
      if (fields[name] || ![0, 1].includes(e.min) || !["1", "*"].includes(e.max))
        throw Error("Unexpected shape " + e.path);
      // Reference local backbones by their full path, including recursive contentReferences.
      const types = e.contentReference
        ? [e.contentReference.slice(1)]
        : parents.has(e.path)
        ? [e.path]
        : e.type.map(
            (t: any) =>
              t.extension?.find((x: any) => x.url.endsWith("/structuredefinition-fhir-type"))?.valueUrl ?? t.code
          );
      if (e.base?.path === "Resource.id") types[0] = "id";
      fields[name] = (e.min ? "!" : "") + (e.max === "*" ? "*" : "") + types.join("|");
    }
  }
  for (const shape of Object.values(shapes))
    for (const value of Object.values(shape))
      for (const type of value.replace(/^!?\*?/, "").split("|"))
        if (!Object.hasOwn(shapes, type) && !Object.hasOwn(primitives, type)) throw Error("Unknown type " + type);
  const header = JSON.stringify({ package: pkg, sourceHash: hash.digest("hex"), primitives, resources }, null, 2);
  return (
    header.slice(0, -2) +
    ',\n  "shapes": {\n    ' +
    Object.entries(shapes)
      .map(([name, fields]) => JSON.stringify(name) + ": " + JSON.stringify(fields))
      .join(",\n    ") +
    "\n  }\n}\n"
  );
}
if (import.meta.main) {
  const file = join(import.meta.dir, "r4.json");
  const text = generate(process.argv.slice(2).find((x) => x !== "--check"));
  if (process.argv.includes("--check")) {
    if (readFileSync(file, "utf8") !== text) throw Error("Stale R4 wire structures");
  } else writeFileSync(file, text);
}
