// Regenerate offline from the HL7 FHIR package cache. The reviewed projection
// is checked in so indexing and tests do not depend on a developer's HOME.
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

const name = "hl7.fhir.r4.core",
  version = "4.0.1";
const pkg = name + "#" + version;
const supported: Record<string, string> = {
  Resource: "_id _lastUpdated _profile _security _source _tag",
  Task: "authored-on based-on business-status code focus group-identifier identifier intent modified owner part-of performer priority requester status subject",
  Composition:
    "attester author category confidentiality context date entry identifier section status subject title type",
  Practitioner: "active family given identifier name",
  Basic: "author code created identifier subject",
  Group: "actual code identifier member type",
  Communication: "category identifier part-of received recipient sender sent status subject",
  Questionnaire: "code date identifier name status title url version",
  QuestionnaireResponse: "author authored identifier part-of questionnaire source status subject",
  DocumentReference:
    "author category contenttype date description identifier location related status subject type",
  Provenance: "agent agent-role agent-type entity recorded target",
  List: "code date identifier item source status subject title",
  Appointment: "actor date identifier part-status status",
  MeasureReport: "date identifier measure reporter status subject",
  Device: "identifier status type",
  Library: "date identifier name status title url version",
  Subscription: "criteria status type",
};

export function generate(dir = join(homedir(), ".fhir/packages", pkg, "package")) {
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
  const manifest = read("package.json");
  if (manifest.name !== name || manifest.version !== version) throw Error("Expected " + pkg);
  const pending = new Set(
    Object.entries(supported).flatMap(([base, codes]) => codes.split(" ").map((code) => base + "." + code))
  );
  const definitions = [];
  const hash = createHash("sha256");
  for (const file of readdirSync(dir)
    .filter((f) => /^SearchParameter-.*\.json$/.test(f))
    .sort()) {
    const sp = read(file);
    if (sp.version !== version || !sp.url?.startsWith("http://hl7.org/fhir/SearchParameter/")) continue;
    const bases = (sp.base ?? []).filter((base: string) => supported[base]?.split(" ").includes(sp.code));
    if (!bases.length) continue;
    if (sp.resourceType !== "SearchParameter" || !sp.expression || !sp.url)
      throw Error("Invalid R4 definition in " + file);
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
    });
  }
  if (pending.size) throw Error("Missing " + [...pending].join(", "));
  return (
    '{\n  "package": "' +
    pkg +
    '",\n  "sourceHash": "' +
    hash.digest("hex") +
    '",\n  "definitions": [\n    ' +
    definitions.map((d) => JSON.stringify(d)).join(",\n    ") +
    "\n  ]\n}\n"
  );
}

if (import.meta.main) {
  const path = join(import.meta.dir, "r4.json");
  const json = generate(process.argv.slice(2).find((a) => a !== "--check"));
  if (process.argv.includes("--check")) {
    if (readFileSync(path, "utf8") !== json) throw Error("Stale R4 search registry");
  } else writeFileSync(path, json);
}
