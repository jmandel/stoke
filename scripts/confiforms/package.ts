// This is an offline build input. Never serve the package or bundle it in the site.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { collectionResource, documentCollectionSystem } from "../../src/forms/collection";
import config from "../../deploy/ingestion.json";
import { NS } from "../../src/model";
import { sha } from "../../src/port/confluenceAuthors";
import type { ArchivedFormPage } from "../../src/port/confluenceForms";
import { fencedBlocks } from "../../src/wiki/fences";
import { pageFormBlock, parsePageFormBlock } from "../../src/wiki/pageForm";

export type Grant = {
  collection: string;
  scope: string;
  access: "definition" | "all-records-and-fields";
  pages: number[];
  reviewer: string;
};
export type Review = { snapshot: string; grants: Grant[] };
export type ApprovedForms = {
  format: 2;
  site?: "woodear" | "stoke";
  snapshot: string;
  pages: (ArchivedFormPage & { replacement?: { before: string; after: string } })[];
  // Keep the approval ledger keyed by the original form instance. Many
  // approved document instances may contribute to one Basic.
  collections: (Grant & {
    storage: number;
    system: string;
    form: string;
    count: number;
    document?: { title: string; preferred?: string };
  })[];
  resources: { scope: string; resource: any }[];
};

export function archiveCollection(id: string, page: number, q: any) {
  return collectionResource({
    id,
    title: q.title,
    home: "cf-" + page,
    questionnaire: q.url + "|" + q.version,
    status: "closed",
    submit: "disabled",
    amend: "disabled",
    visibility: "readers",
  });
}

// Only reviewed page-local document families share a response pool. The
// target is stable across page edits, additions and source order changes.
export function documentCollection(q: any) {
  const prefix = NS + "/Questionnaire/cfm-";
  if (!q.url.startsWith(prefix)) return;
  const family = q.url.slice(prefix.length);
  const homes: Record<string, number> = config.content.forms.documentHomes;
  if (!Object.hasOwn(homes, family)) return;
  const home = homes[family];
  const id = "cf-form-" + sha("document|" + q.url + "|" + q.version).slice(0, 32);
  return {
    ...archiveCollection(id, home, q),
    identifier: [{ system: documentCollectionSystem, value: family }],
  };
}

export function readApproved(path: string, pin?: string): ApprovedForms {
  const bytes = readFileSync(path);
  assert(pin && sha(bytes) === pin, "Expected a SHA-256 pin for this approved ConfiForms package");
  const pkg = JSON.parse(new TextDecoder().decode(Bun.zstdDecompressSync(bytes)));
  assert(pkg.format === 2 && /^[a-f0-9]{64}$/.test(pkg.snapshot), "Wrong ConfiForms package");
  return pkg;
}

// Confirm the serialized Composition retained each fence on its own lines,
// including duplicates and both datasets at one PSS wrapper.
export function checkBlocks(markdown: string, page: ArchivedFormPage) {
  const expected = page.anchors.map((a) => pageFormBlock(a.block)).sort();
  const actual = fencedBlocks(markdown, "page-form", parsePageFormBlock).map((b) => pageFormBlock(b.value));
  assert(
    JSON.stringify(actual.sort()) === JSON.stringify(expected),
    "Missing or unexpected ConfiForms blocks on page " + page.page,
  );
}
