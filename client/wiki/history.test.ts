import { expect, test } from "bun:test";
import { importSourceExt } from "../../src/connectathon/model";
import { ScanCountMismatch } from "../../src/scan";
import { sourcePageId, sourceRevisions } from "./history";

test("only the recorded import identifies a source page", () => {
  const ext = (pageId?: string) => importSourceExt({ imported: "2025-02-01", pageId });
  expect(sourcePageId({ id: "cf-42" })).toBeUndefined();
  expect(sourcePageId({ extension: [ext()] })).toBeUndefined();
  expect(sourcePageId({ id: "local", extension: [ext("42")] })).toBe("42");
});

function search(rows: any[], total = rows.length) {
  return async (path: string) => {
    const params = new URL(path, "https://example.org/").searchParams;
    expect(params.get("related")).toBe("Composition/local");
    expect(params.get("status")).toBe("superseded");
    if (params.get("_summary") === "count") return { total };
    expect(params.get("_elements")?.split(",")).toContain("identifier");
    return { resourceType: "Bundle", entry: rows.map(resource => ({ resource })) };
  };
}

const revision = (value: string, author: object) => ({
  resourceType: "DocumentReference",
  id: "record-" + value.replace("/", "-"),
  identifier: [{ system: "https://confluence.hl7.org/content/version", value }],
  author: [author],
});

test("keep original credits and gaps, linking only a supplied local Practitioner reference", async () => {
  const rows = await sourceRevisions("local", "42", search([
    revision("42/1", { display: "Original spelling" }),
    revision("42/4", { display: "Original spelling", reference: "Practitioner/verified" }),
    revision("42/7", { reference: "Practitioner/another" }),
    revision("42/2", { reference: "Organization/other", display: "Organization" }),
    revision("43/3", { display: "Wrong page" }),
  ]));
  expect(rows.map(r => [r.n, r.author, r.display])).toEqual([
    [7, "another", undefined],
    [4, "verified", "Original spelling"],
    [2, undefined, "Organization"],
    [1, undefined, "Original spelling"],
  ]);
});

test("an empty search is distinct from a failed or incomplete FHIR read", async () => {
  expect(await sourceRevisions("local", "42", search([]))).toEqual([]);
  await expect(sourceRevisions("local", "42", async () => { throw Error("Access denied"); }))
    .rejects.toThrow("Access denied");
  await expect(sourceRevisions("local", "42", search([revision("42/2", {})], 2)))
    .rejects.toBeInstanceOf(ScanCountMismatch);
});
