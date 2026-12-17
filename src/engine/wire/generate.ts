// Offline projection of the R4 base structure snapshots, CC0-1.0.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const pkg = "hl7.fhir.r4.core#4.0.1";
export function generate(dir = join(homedir(), ".fhir/packages", pkg, "package"),
  modifiers: Record<string, string[]> = {}, summaries: Record<string, string[]> = {}) {
  const read = (filename: string) => JSON.parse(readFileSync(join(dir, filename), "utf8"));
  const manifest = read("package.json");
  if (manifest.name + "#" + manifest.version !== pkg) throw Error("Expected " + pkg);
  const hash = createHash("sha256");
  const codes: Record<string, string[]> = {};
  const bindings: Record<string, string> = {};
  const deferred: Record<string, string> = {};
  const valueSets = new Map<string, any>();
  const systems = new Map<string, any>();
  const files = readdirSync(dir).sort();
  for (const filename of files.filter((f) => /^(ValueSet|CodeSystem)-.*\.json$/.test(f))) {
    const r = read(filename);
    const map = r.resourceType === "CodeSystem" ? systems : valueSets;
    if (map.has(r.url)) throw Error("Duplicate terminology URL " + r.url);
    map.set(r.url, r);
  }
  function bind(path: string, url: string) {
    // A terminology service is needed for these externally maintained systems.
    if (["mimetypes", "currencies"].some((id) => url === "http://hl7.org/fhir/ValueSet/" + id + "|4.0.1")) {
      deferred[path] = url;
      return;
    }
    bindings[path] = url;
    if (codes[url]) return;
    const [canonical, version] = url.split("|");
    const vs = valueSets.get(canonical);
    if (!vs || vs.version !== version || !vs.compose?.include?.length || vs.compose.exclude?.length)
      throw Error("Unsupported required code binding " + url);
    hash.update(JSON.stringify(vs)).update("\n");
    const selected = new Set<string>();
    function collect(concepts: any[]) {
      for (const c of concepts) {
        if (typeof c.code !== "string") throw Error("Missing concept code in " + url);
        selected.add(c.code);
        if (c.concept) collect(c.concept);
      }
    }
    for (const include of vs.compose.include) {
      if (include.filter || include.valueSet) throw Error("Unsupported expansion " + url);
      if (include.concept?.length) {
        collect(include.concept);
        continue;
      }
      const cs = systems.get(include.system);
      if (
        !cs ||
        cs.content !== "complete" ||
        !cs.caseSensitive ||
        !cs.concept?.length ||
        (include.version && include.version !== cs.version)
      )
        throw Error("Incomplete local code system for " + url);
      hash.update(JSON.stringify(cs)).update("\n");
      collect(cs.concept);
    }
    codes[url] = [...selected].sort();
  }
  const primitives: Record<string, string> = {};
  const resources: string[] = [];
  const shapes: Record<string, Record<string, string>> = {};
  for (const file of files.filter((f) => /^StructureDefinition-.*\.json$/.test(f))) {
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
      // Keep the projection policy separate from the wire grammar used by
      // backup manifests. Mandatory fields are already marked in the shape.
      if (e.isModifier && !e.min && sd.kind === "resource" && !sd.abstract && parent === sd.type &&
          name !== "modifierExtension" && name !== "implicitRules")
        (modifiers[parent] ??= []).push(name);
      if (sd.kind === "resource" && !sd.abstract && (e.isSummary || e.isModifier))
        (summaries[parent] ??= []).push(name);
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
      if (types.length === 1 && types[0] === "code" && e.binding?.strength === "required")
        bind(e.path, e.binding.valueSet);
      fields[name] = (e.min ? "!" : "") + (e.max === "*" ? "*" : "") + types.join("|");
    }
  }
  for (const shape of Object.values(shapes))
    for (const value of Object.values(shape))
      for (const type of value.replace(/^!?\*?/, "").split("|"))
        if (!Object.hasOwn(shapes, type) && !Object.hasOwn(primitives, type)) throw Error("Unknown type " + type);
  const header = JSON.stringify(
    { package: pkg, sourceHash: hash.digest("hex"), primitives, resources, bindings, deferred },
    null,
    2
  );
  return (
    header.slice(0, -2) +
    ',\n  "codes": {\n    ' +
    Object.entries(codes)
      .map(([name, values]) => JSON.stringify(name) + ": " + JSON.stringify(values))
      .join(",\n    ") +
    '\n  },\n  "shapes": {\n    ' +
    Object.entries(shapes)
      .map(([name, fields]) => JSON.stringify(name) + ": " + JSON.stringify(fields))
      .join(",\n    ") +
    "\n  }\n}\n"
  );
}
if (import.meta.main) {
  const file = join(import.meta.dir, "r4.json");
  const modifiers: Record<string, string[]> = {};
  const summaries: Record<string, string[]> = {};
  const text = generate(process.argv.slice(2).find((x) => x !== "--check"), modifiers, summaries);
  const summaryFile = join(import.meta.dir, "summaries.json");
  const summaryTable = JSON.stringify(summaries, null, 2) + "\n";
  const modifierFile = join(import.meta.dir, "modifiers.json");
  const table = JSON.stringify(modifiers, null, 2) + "\n";
  if (process.argv.includes("--check")) {
    if (readFileSync(summaryFile, "utf8") !== summaryTable) throw Error("Stale R4 summary fields");
    if (readFileSync(file, "utf8") !== text) throw Error("Stale R4 wire structures");
    if (readFileSync(modifierFile, "utf8") !== table) throw Error("Stale R4 projection modifiers");
  } else {
    writeFileSync(summaryFile, summaryTable);
    writeFileSync(file, text);
    writeFileSync(modifierFile, table);
  }
}
