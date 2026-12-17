import { buildCapabilityReport, formatMarkdownReport, type Definition } from "./capability";
// Regenerate offline from the HL7 FHIR package cache. The reviewed projection
// is checked in so indexing and tests do not depend on a developer's HOME.
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  assignments,
  assignmentDisposition,
  additions,
  isVersionedProfile,
  resolveProfile,
  type ResolvedProfile,
} from "./config";
import stoke from "./configs/stoke.json";
import wire from "../wire/r4.json";

const name = "hl7.fhir.r4.core",
  version = "4.0.1";
const pkg = name + "#" + version;
const supported = assignments(stoke);

function definitionsIn(dir: string): Definition[] {
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
  const manifest = read("package.json");
  if (manifest.name !== name || manifest.version !== version) throw Error("Expected " + pkg);
  const definitions: Definition[] = [];
  for (const file of readdirSync(dir).filter(f => /^SearchParameter-.*\.json$/.test(f)).sort()) {
    const sp = read(file);
    if (sp.id === "example" || sp.id === "example-extension" || sp.id === "example-reference") continue;
    // The R4 package publishes _filter with its own business version.
    const expected = sp.url === "http://hl7.org/fhir/SearchParameter/filter" ? "1" : version;
    if (sp.resourceType !== "SearchParameter" || sp.version !== expected ||
        !sp.url?.startsWith("http://hl7.org/fhir/SearchParameter/"))
      throw Error("Unexpected R4 definition in " + file);
    definitions.push(sp);
  }
  return definitions;
}

function registry(
  source: Definition[],
  selected = supported,
  custom?: boolean | readonly string[],
  contained = false
) {
  const pending = new Set(selected);
  const definitions = [];
  const hash = createHash("sha256");
  for (const sp of source) {
    const bases = (sp.base ?? []).filter((base: string) => selected.has(base + "." + sp.code));
    if (!bases.length) continue;
    if (sp.resourceType !== "SearchParameter" || !sp.expression || !sp.url)
      throw Error("Invalid R4 definition in " + sp.url);
    for (const base of bases) {
      if (!pending.delete(base + "." + sp.code)) throw Error("Ambiguous " + base + "." + sp.code);
    }
    hash.update(JSON.stringify(sp)).update("\n");
    definitions.push({
      url: sp.url,
      base: bases,
      code: sp.code,
      type: sp.type,
      expression: sp.expression,
      target: sp.target,
      component: sp.component?.map(({definition,expression}) => ({definition,expression})),
    });
  }
  if (pending.size) throw Error("Missing " + [...pending].join(", "));
  const customLine =
    custom === undefined || custom === true
      ? ""
      : ',\n  "custom": ' + JSON.stringify(custom);
  const containedLine = contained ? ',\n  "contained": true' : "";
  return (
    '{\n  "package": "' +
    pkg +
    '",\n  "sourceHash": "' +
    hash.digest("hex") +
    '"' +
    customLine +
    containedLine +
    ',\n  "definitions": [\n    ' +
    definitions.map((d) => JSON.stringify(d)).join(",\n    ") +
    "\n  ]\n}\n"
  );
}

const defaultDir = join(homedir(), ".fhir/packages", pkg, "package");
// Isolated fixture builds use the same package validation, ordering and digest.
export function generate(dir = defaultDir, fixture: readonly string[] = []) {
  return registry(definitionsIn(dir), new Set([...supported, ...fixture]));
}

export function generateProfile(
  config: unknown,
  dir = defaultDir
): { json: string; resolved: ResolvedProfile } {
  const source = definitionsIn(dir);
  const simpleExtensions = simpleExtensionValueTypesIn(dir);
  const resolved = resolveProfile(config, supported, source, simpleExtensions);
  return {
    json: registry(source, resolved.selected, resolved.custom, resolved.contained),
    resolved,
  };
}

function simpleExtensionValueTypesIn(dir: string): Map<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  for (const file of readdirSync(dir).filter((f) => /^StructureDefinition-.*\.json$/.test(f)).sort()) {
    const sd = JSON.parse(readFileSync(join(dir, file), "utf8"));
    if (sd.type !== "Extension" || typeof sd.url !== "string") continue;
    const elements: Array<{ id?: string; max?: string; type?: Array<{ code: string }> }> =
      sd.snapshot?.element ?? [];
    const hasSubExtensions = elements.some(
      (e) => typeof e.id === "string" && e.id.startsWith("Extension.extension:") && e.max !== "0"
    );
    if (hasSubExtensions) continue;
    const valElem = elements.find((e) => e.id === "Extension.value[x]" && e.max !== "0");
    const codes = valElem?.type?.map((t) => t.code).filter(Boolean) ?? [];
    if (codes.length) map.set(sd.url, codes);
  }
  return map;
}

function inventoryData(
  source: Definition[],
  r4Json: string,
  simpleExtensions: ReadonlyMap<string, readonly string[]>
) {
  const types = new Set(["Resource", "DomainResource", ...wire.resources]);
  const byUrl = new Map(source.map((sp) => [sp.url, sp]));
  const seen = new Set<string>();
  const dispositions = new Map<string, string>();
  const rows = source.map(sp => {
    const bases: Record<string, string> = {};
    for (const base of sp.base ?? []) {
      const key = base + "." + sp.code;
      if (!types.has(base) || seen.has(key)) throw Error("Unexpected or duplicate " + key);
      seen.add(key);
      const state = assignmentDisposition(sp, base, byUrl, supported, simpleExtensions);
      bases[base] = state;
      dispositions.set(key, state);
    }
    // Keep the ordered relative paths as well as the referenced parameters.
    // The two can disagree. Never infer one from the other on promotion.
    const component = sp.component?.map(({definition, expression}) => ({definition, expression}));
    return JSON.stringify({code: sp.code, type: sp.type, url: sp.url, expression: sp.expression, component, bases, ...(sp.base?.length ? {} : {reason: "missing-base"})});
  });
  const installed = new Set([...supported].map(key => key.split(".")[0]));
  const catalogOnly = wire.resources.filter(t => !installed.has(t)).sort();
  const r4SourceHash = (JSON.parse(r4Json) as { sourceHash: string }).sourceHash;
  const r4Sha256 = createHash("sha256").update(r4Json).digest("hex");
  const report = buildCapabilityReport({
    source,
    supported,
    dispositions,
    r4SourceHash,
    r4Sha256,
  });
  const json =
    '{\n  "schemaVersion": 2,\n  "package": "' + pkg +
    '",\n  "serving": ' + JSON.stringify(report.serving, null, 2).replace(/\n/g, "\n  ") +
    ',\n  "summary": ' + JSON.stringify(report.summary, null, 2).replace(/\n/g, "\n  ") +
    ',\n  "catalogOnly": ' + JSON.stringify(catalogOnly) +
    ',\n  "unbound": [\n    ' + report.unbound.map((u) => JSON.stringify(u)).join(",\n    ") +
    '\n  ],\n  "assignments": [\n    ' + report.assignments.map((a) => JSON.stringify(a)).join(",\n    ") +
    '\n  ],\n  "definitions": [\n    ' + rows.join(",\n    ") + "\n  ]\n}\n";
  return { json, report };
}

function main(args: string[]) {
  const check = args.includes("--check");
  const reportMode = args.includes("--report");
  const explain = args.indexOf("--explain");
  if (explain !== -1) {
    const path = args[explain + 1];
    if (check || reportMode || explain !== 0 || !path || args.length > 3)
      throw Error("Usage: generate.ts --explain profile.json [package]");
    const cfg = JSON.parse(readFileSync(path, "utf8"));
    const pkgDir = args[2] ?? defaultDir;
    const source = definitionsIn(pkgDir);
    const simpleExtensions = simpleExtensionValueTypesIn(pkgDir);
    const resolved = isVersionedProfile(cfg)
      ? resolveProfile(cfg, supported, source, simpleExtensions)
      : resolveProfile(
          { version: 1, name: "legacy-additions", base: "stoke", include: [...assignments(cfg)] },
          supported,
          source,
          simpleExtensions
        );
    process.stdout.write(
      JSON.stringify(
        {
          name: resolved.name,
          base: resolved.base,
          selectedCount: resolved.selected.size,
          custom: resolved.custom,
          ...(resolved.contained ? { contained: true } : {}),
          ...(resolved.resources ? { resources: resolved.resources } : {}),
          omissionCount: resolved.omissions.length,
          omissionCounts: resolved.omissionCounts,
        },
        null,
        2
      ) + "\n"
    );
    return;
  }
  const config = args.indexOf("--config");
  if (config !== -1) {
    const path = args[config + 1];
    const dir = args[config + 2];
    if (check || reportMode || config !== 0 || !path || !dir || args.length > 4)
      throw Error("Usage: generate.ts --config config.json NEW_DIRECTORY [package]");
    const pkgDir = args[3] ?? defaultDir;
    const source = definitionsIn(pkgDir);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    let json: string;
    if (isVersionedProfile(parsed)) {
      const simpleExtensions = simpleExtensionValueTypesIn(pkgDir);
      const resolved = resolveProfile(parsed, supported, source, simpleExtensions);
      json = registry(source, resolved.selected, resolved.custom, resolved.contained);
    } else {
      const selected = additions(parsed, supported, source);
      json = registry(source, selected);
    }
    // An experiment must never replace the checked-in projection.
    mkdirSync(dir);
    writeFileSync(join(dir, "r4.json"), json, {flag: "wx"});
    return;
  }
  const paths = args.filter(a => a !== "--check" && a !== "--report");
  if ((check && reportMode) || paths.length > 1 || paths[0]?.startsWith("-"))
    throw Error("Usage: generate.ts [--check | --report] [package]");
  const pkgDir = paths[0] ?? defaultDir;
  const source = definitionsIn(pkgDir);
  const simpleExtensions = simpleExtensionValueTypesIn(pkgDir);
  const r4Json = registry(source);
  const { json: inventoryJson, report } = inventoryData(source, r4Json, simpleExtensions);
  if (reportMode) {
    process.stdout.write(formatMarkdownReport(pkg, report));
    return;
  }
  const outputs = { "r4.json": r4Json, "inventory.json": inventoryJson };
  for (const [file, json] of Object.entries(outputs)) {
    const path = join(import.meta.dir, file);
    if (check) {
      if (readFileSync(path, "utf8") !== json) throw Error("Stale R4 metadata " + file);
    } else writeFileSync(path, json);
  }
}

if (import.meta.main) main(process.argv.slice(2));
