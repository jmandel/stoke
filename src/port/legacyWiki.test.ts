import { describe, expect, test } from "bun:test";
import { createLegacyWikiResolver, isLegacyWiki } from "./legacyWiki";

const base = "https://wiki.hl7.org/";
const index = base + "index.php?title=";
const page = (id: number, title: string, key: string) => ({ id, title, space: { key } });

describe("retired HL7 wiki", () => {
  test("recognizes the host separately from whether an article was imported", () => {
    for (const url of [base, "//wiki.hl7.org/w/images/abc", "HTTP://WIKI.HL7.ORG/index.php?title=File:X"]) {
      expect(isLegacyWiki(url)).toBe(true);
    }
    for (const url of ["", "/index.php?title=Page", "https://wiki.hl7.org.example/", "https://wiki.hl7.org@other.example/", "https://other.example/?site=" + base]) {
      expect(isLegacyWiki(url)).toBe(false);
    }
  });

  test("query and article URLs select only imported numeric IDs", () => {
    const resolve = createLegacyWikiResolver([
      page(404100373, "FHIR QA Guidelines", "FMG"),
      page(82906471, "Proposed FHIR QA Guidelines", "FMG"),
      { id: "82906478", title: "FMG Liaisons" },
      { id: "cf-123", title: "A local page" },
    ]);
    expect(resolve("http://wiki.hl7.org/index.php?title=FHIR_QA_Guidelines")).toBe("/pages/cf-404100373");
    expect(resolve("//wiki.hl7.org/w/index.php?title=FMG+Liaisons")).toBe("/pages/cf-82906478");
    expect(resolve(base + "FMG_%20liaisons#Section")).toBe("/pages/cf-82906478");
    expect(resolve(base + "A_local_page")).toBeUndefined();
    expect(resolve(base + "QA_Guidelines")).toBeUndefined();
    expect(resolve(base + "FHIR_QA-Guidelines")).toBeUndefined();
  });

  test("case-folded collisions, generic single words and unrelated event lists are not articles", () => {
    const resolve = createLegacyWikiResolver([
      page(49645196, "MedicationKnowledge FHIR Resource Proposal", "FMG"),
      page(66929316, "Medicationknowledge Fhir Resource Proposal", "FHIR"),
      page(42995037, "FHIR Connectathons", "SEC"),
      page(51224220, "Vocabulary", "FM"),
    ]);
    for (const title of ["MedicationKnowledge_FHIR_Resource_Proposal", "FHIR_Connectathons", "Vocabulary"]) {
      expect(resolve(index + title)).toBeUndefined();
    }
  });

  test("skip edit controls, revision links, wiki namespaces and invalid escapes", () => {
    const resolve = createLegacyWikiResolver([
      page(1, "Example Page", "FMG"), page(2, "Category:Example Page", "FMG"),
      page(3, "File:Example Page", "FMG"), page(4, "Template:Example Page", "FMG"),
    ]);
    for (const suffix of ["&action=edit&redlink=1", "&amp;veaction=edit&amp;section=4", "&oldid=10", "&title=Example_Page"]) {
      expect(resolve(index + "Example_Page" + suffix)).toBeUndefined();
    }
    for (const prefix of ["Category:", "File:", "Template:"]) {
      expect(resolve(base + prefix + "Example_Page")).toBeUndefined();
    }
    expect(resolve(base + "Example_Page%")).toBeUndefined();
    expect(resolve("https://elsewhere.invalid/Example_Page")).toBeUndefined();
  });
});
