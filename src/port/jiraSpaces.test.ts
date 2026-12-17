import { expect, test } from "bun:test";
import { SYS_SPACE_KEY } from "../model";
import { workgroupSpaces, WORK_GROUPS } from "../workgroups";
import { jiraSpaceLookup, workGroupForSpace } from "./jiraSpaces";

const space = (value: string, name: string, id = "cf-" + value.toLowerCase()) =>
  ({ id, name, identifier: [{ system: SYS_SPACE_KEY, value }] });

test("Jira change labels distinguish Cross-Group Projects, Clinical Genomics and Conformance", () => {
  const lookup = jiraSpaceLookup([
    space("CGP", "Cross-Group Projects"), space("CGW", "Clinical Genomics"), space("CONF", "Conformance"),
    space("CBCP", "Community-Based Care and Privacy"), space("PH", "Helios"), space("PHWG", "Public Health"),
  ]);
  expect(lookup("cgp")?.id).toBe("cf-cgp");
  expect(lookup("cg")?.id).toBe("cf-cgw");
  expect(lookup("cgit")?.id).toBe("cf-conf");
  expect(lookup("cbcc")?.id).toBe("cf-cbcp");
  expect(lookup("pher")?.id).toBe("cf-phwg");
  expect(lookup("ph")).toBeUndefined();
});

test("imported names tolerate mixed case, conjunctions, and non-breaking spaces", () => {
  const lookup = jiraSpaceLookup([
    space("MnM", "Modeling and Methodology"), space("BRR", "Biomedical Research and Regulation"),
    space("HAFWG", "HL7 Australia — FHIR\u00a0Work\u00a0Group"), space("FHIRI", "FHIR Infrastructure"),
    space("FMG", "FHIR Management Group"), space("SD", "Structured Documents"), space("CDA", "CDA Management Group"),
  ]);
  for (const [code, id] of Object.entries({ " MnM ": "mnm", brr: "brr", "au-fhir": "hafwg",
    "FHIR-I": "fhiri", fmg: "fmg", sd: "sd", cdamg: "cda" })) {
    expect(lookup(code)?.id).toBe("cf-" + id);
  }
});

test("missing, unrelated, ambiguous and local spaces stay unassigned", () => {
  const lookup = jiraSpaceLookup([
    space("CGP", "Clinical Genomics"), space("CGW", "Clinical Genomics", "local"),
    space("CDS", "Clinical Decision Support"), space("cds", "Another group", "local-cds"),
    space("SOA", "Orchestration, Services, and Architecture"),
  ]);
  for (const code of ["cgp", "cg", "cgit", "cds", "soa", "unknown", undefined]) expect(lookup(code)).toBeUndefined();
});

test("each verified workgroup binding round trips and local lookalikes stay separate", () => {
  const spaces = workgroupSpaces.map(b => space(b.key, b.name));
  const lookup = jiraSpaceLookup(spaces);
  expect(new Set(workgroupSpaces.map(b => b.key)).size).toBe(spaces.length);
  for (const {code, key, name} of workgroupSpaces) {
    const group = { id: "cf-" + key.toLowerCase(), key, name };
    expect(lookup(code)?.id).toBe(group.id);
    expect(workGroupForSpace(group)).toBe(WORK_GROUPS[code]);
    expect(workGroupForSpace({ ...group, id: "local" })).toBeUndefined();
    expect(workGroupForSpace({ ...group, name: "Unrelated" })).toBeUndefined();
  }
});
