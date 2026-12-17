import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractForParameters, extractLocated, defaultGeneration18, generation, parametersFor } from "../metadata";
import { generate } from "../metadata/generate";
import inventory from "../metadata/inventory.json";

const dsn = process.env.ENGINE_TEST_DB;
const repoRoot = resolve(import.meta.dir, "../../..");

const r4PackageDir = [
  process.env.R4_PACKAGE_DIR,
  join(homedir(), "hobby/.agent-scratch/neon/r4/package"),
  join(homedir(), ".fhir/packages/hl7.fhir.r4.core#4.0.1/package"),
].find((p): p is string => Boolean(p && existsSync(join(p, "package.json"))));

function stageCandidateTree(extraSupported: Record<string, string>): string {
  if (!r4PackageDir) throw Error("HL7 R4.0.1 package cache not found");
  const pairs = Object.entries(extraSupported).flatMap(([base, codes]) =>
    codes.split(" ").filter(Boolean).map((code) => `${base}.${code}`)
  );
  const r4JsonContent = generate(r4PackageDir, pairs);
  const dir = mkdtempSync(join(tmpdir(), "r4-q2-clinical-"));
  cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true });
  for (const file of ["package.json", "tsconfig.json"]) {
    if (existsSync(join(repoRoot, file))) cpSync(join(repoRoot, file), join(dir, file));
  }
  const nodeModules = join(repoRoot, "node_modules");
  if (existsSync(nodeModules)) symlinkSync(nodeModules, join(dir, "node_modules"));
  writeFileSync(join(dir, "src/engine/metadata/r4.json"), r4JsonContent);
  return dir;
}

describe("Q2 clinical extractors, reference unions, Address/ContactPoint & alternate branches (unit)", () => {
  test("preserves exact default Stoke generation 18 and keeps preview Practitioner contact search off", () => {
    expect(generation).toBe(defaultGeneration18);
    const pracCodes = parametersFor("Practitioner").map((p) => p.code);
    for (const contact of ["email", "phone", "telecom", "address"]) {
      expect(pracCodes).not.toContain(contact);
    }

    // Inventory unblocks Address, ContactPoint, and resolve() target-type unions
    const blockers = new Set<string>();
    for (const def of inventory.definitions as Array<{ bases: Record<string, string> }>) {
      for (const status of Object.values(def.bases)) {
        if (status.startsWith("blocked:")) blockers.add(status);
      }
    }
    expect(blockers.has("blocked:address-not-extracted")).toBe(false);
    expect(blockers.has("blocked:contactpoint-not-extracted")).toBe(false);
    expect(blockers.has("blocked:requires-target-resolution")).toBe(false);
  });

  test("preserves exact FHIRPath union deduplication in extractLocated for Organization and Device", () => {
    const org = {
      resourceType: "Organization",
      id: "org-dedup",
      name: "ABC",
      alias: ["ABC", "DEF"],
    };
    const orgNames = extractLocated(org).filter((r) => r.code === "name");
    expect(orgNames.map((r) => r.value)).toEqual(["ABC", "DEF"]);
    expect(orgNames.map((r) => r.path)).toEqual(["Organization.name", "Organization.alias[1]"]);

    const dev = {
      resourceType: "Device",
      id: "dev-dedup",
      deviceName: [{ name: "ABC", type: "user-friendly-name" }],
      type: {
        coding: [{ system: "http://snomed.info/sct", code: "1", display: "ABC" }],
      },
    };
    const devNames = extractLocated(dev).filter((r) => r.code === "device-name");
    expect(devNames.map((r) => r.value)).toEqual(["ABC"]);
    expect(devNames.map((r) => r.path)).toEqual(["Device.deviceName[0].name"]);
  });

  test("extracts Address, Bundle.composition/message, Consent.source-reference and RiskAssessment.probability alternate branches cleanly", () => {
    // 1. Address fields + use-only @present
    const addrParam = {
      url: "http://hl7.org/fhir/SearchParameter/individual-address",
      code: "address",
      type: "string",
      expression: "Patient.address",
    };
    const withAddr = extractForParameters(
      {
        resourceType: "Patient",
        address: [{ text: "Full", line: ["L1"], city: "Boston", district: "Suffolk", state: "MA", postalCode: "02108", country: "US" }],
      },
      [addrParam]
    );
    expect(withAddr.terms.map((t) => t.value)).toEqual(["Full", "L1", "Boston", "Suffolk", "MA", "02108", "US"]);
    expect(withAddr.presence).toEqual([]);

    const useOnlyAddr = extractForParameters({ resourceType: "Patient", address: [{ use: "home" }] }, [addrParam]);
    expect(useOnlyAddr.terms).toEqual([]);
    expect(useOnlyAddr.presence).toEqual([{ code: "@present", type: "string", value: "address" }]);

    // 2. Bundle.composition / Bundle.message: matching type vs wrong type (no bogus @present)
    const bComp = {
      url: "http://hl7.org/fhir/SearchParameter/Bundle-composition",
      code: "composition",
      type: "reference",
      expression: "Bundle.entry[0].resource",
      target: ["Composition"],
    };
    const bMsg = {
      url: "http://hl7.org/fhir/SearchParameter/Bundle-message",
      code: "message",
      type: "reference",
      expression: "Bundle.entry[0].resource",
      target: ["MessageHeader"],
    };
    const docBundle = {
      resourceType: "Bundle",
      type: "document",
      entry: [{ fullUrl: "Composition/c1", resource: { resourceType: "Composition", id: "c1" } }],
    };
    const msgBundle = {
      resourceType: "Bundle",
      type: "message",
      entry: [{ fullUrl: "MessageHeader/m1", resource: { resourceType: "MessageHeader", id: "m1" } }],
    };
    expect(extractForParameters(docBundle, [bComp, bMsg])).toMatchObject({
      terms: [{ code: "composition", type: "reference", value: "Composition/c1" }],
      presence: [],
    });
    expect(extractForParameters(msgBundle, [bComp, bMsg])).toMatchObject({
      terms: [{ code: "message", type: "reference", value: "MessageHeader/m1" }],
      presence: [],
    });

    // 3. Consent.source-reference: Attachment alternate branch emits neither term nor @present
    const cSrc = {
      url: "http://hl7.org/fhir/SearchParameter/Consent-source-reference",
      code: "source-reference",
      type: "reference",
      expression: "Consent.source",
      target: ["Consent", "Contract", "QuestionnaireResponse", "DocumentReference"],
    };
    expect(
      extractForParameters({ resourceType: "Consent", sourceAttachment: { contentType: "application/pdf" } }, [cSrc])
    ).toMatchObject({ terms: [], presence: [] });
    expect(
      extractForParameters({ resourceType: "Consent", sourceReference: { display: "Paper" } }, [cSrc])
    ).toMatchObject({ terms: [], presence: [{ code: "@present", type: "string", value: "source-reference" }] });

    // 4. RiskAssessment.probability: decimal & closed/open Range without throwing
    const raProb = {
      url: "http://hl7.org/fhir/SearchParameter/RiskAssessment-probability",
      code: "probability",
      type: "number",
      expression: "RiskAssessment.prediction.probability",
    };
    expect(
      extractForParameters({ resourceType: "RiskAssessment", prediction: [{ probabilityDecimal: 0.75 }] }, [raProb]).terms
    ).toEqual([{ code: "probability", type: "number", value: "0.75" }]);
    expect(
      extractForParameters(
        { resourceType: "RiskAssessment", prediction: [{ probabilityRange: { low: { value: 0.2 }, high: { value: 0.5 } } }] },
        [raProb]
      ).terms
    ).toEqual([{ code: "probability", type: "number", value: "0.2/0.5" }]);
    expect(
      extractForParameters(
        { resourceType: "RiskAssessment", prediction: [{ probabilityRange: { low: { value: 0.85 } } }] },
        [raProb]
      ).terms
    ).toEqual([{ code: "probability", type: "number", value: "0.85/" }]);
  });
});

describe.skipIf(!dsn || !r4PackageDir)(
  "Q2 clinical extractors, reference unions, Address/ContactPoint & alternate branches (candidate r4.json PG16 integration)",
  () => {
    test("end-to-end PG16: Patient, Observation, Condition, Encounter, Organization, Practitioner, Bundle, Consent, RiskAssessment", () => {
      const dir = stageCandidateTree({
        AuditEvent: "patient",
        Bundle: "composition message",
        Condition: "code clinical-status verification-status subject patient encounter onset-date abatement-date",
        Consent: "source-reference",
        Encounter: "status class type subject patient practitioner date",
        Observation: "code category status subject patient encounter date value-concept value-date value-string combo-code combo-value-concept",
        Organization: "address address-city address-postalcode",
        Patient: "active family given name birthdate gender identifier organization address address-city address-state address-postalcode address-country email phone telecom",
        Practitioner: "address email phone telecom",
        RiskAssessment: "probability",
      });
      try {
        const script = "scripts/engine-clinical-fixture.ts";
        cpSync(join(repoRoot, script), join(dir, script));
        const proc = Bun.spawnSync([process.execPath, script, generation], {
          cwd: dir,
          env: process.env,
        });
        if (proc.exitCode !== 0) {
          throw Error(
            `Q2 candidate PG16 verification failed (exit ${proc.exitCode}):\nSTDOUT:\n${proc.stdout.toString("utf8")}\nSTDERR:\n${proc.stderr.toString("utf8")}`
          );
        }
        expect(proc.stdout.toString("utf8").trim()).toBe("Q2_CLINICAL_OK");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
);
