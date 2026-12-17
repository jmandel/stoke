import assert from "node:assert/strict";
import { NS } from "../../src/model";
import { documentCollectionSystem } from "../../src/forms/collection";
import { applyData, startDocument } from "../../src/wiki/structured";
import { EXT_PAGE, compositionToPage, fhirSections, sectionsToMarkdown, withNarrative } from "../../src/wiki/model";
import { fencedBlocks } from "../../src/wiki/fences";
import { parsePageFormBlock } from "../../src/wiki/pageForm";
import type { ApprovedForms } from "./package";

const family = NS + "/Questionnaire/cfm-project-scope-statement";
type History = { collection: string; q: any; saves: any[] };
const get = (r: any, id: string) => r.item?.find((i: any) => i.linkId === id)?.answer?.[0];
const when = (r: any) => get(r, "modifydate")?.valueDateTime;

// Join by the reviewed form instance and its storage page. Project names,
// numbers, and even the set of answers can change between consecutive saves.
export function histories(pkg: ApprovedForms, expected: Map<string, ApprovedForms["resources"][number]>) {
  const result = new Map<string, History>();
  if (!pkg.site) return result;
  const rows = new Map<string, any[]>();
  for (const { resource: r } of pkg.resources) {
    if (r.resourceType !== "QuestionnaireResponse") continue;
    const system = r.identifier.system;
    if (!rows.has(system)) rows.set(system, []);
    rows.get(system)!.push(r);
  }
  for (const g of pkg.collections) {
    const source = expected.get("Questionnaire/" + g.form)!.resource;
    if (source.url !== family + "-history") continue;
    const docs = pkg.collections.filter(d => d.storage === g.storage && d.document && d.scope === g.scope &&
      expected.get("Questionnaire/" + d.form)?.resource.url === family);
    const key = "Composition/cf-" + g.storage;
    assert(docs.length === 1 && !result.has(key) && g.pages.length === 1, "Review history owner on " + key);
    const q = expected.get("Questionnaire/" + docs[0].form)!.resource;
    const saves = rows.get(g.system) ?? [];
    for (const save of saves) {
      assert(Number.isFinite(Date.parse(when(save))), "Missing save timestamp on " + key);
      for (const field of save.item ?? []) {
        if (["modifier","modifydate"].includes(field.linkId)) continue;
        const a = source.item.find((x: any) => x.linkId === field.linkId);
        const b = q.item.find((x: any) => x.linkId === field.linkId);
        assert(a && b && a.type === b.type && !!a.repeats === !!b.repeats, "Review field " + field.linkId + " on " + key);
      }
    }
    saves.sort((a,b) => Date.parse(when(a)) - Date.parse(when(b)) || a.id.localeCompare(b.id));
    result.set(key, { collection: "Basic/" + g.collection, q, saves });
  }
  return result;
}

export function historyArchive(basic: any, key: string) {
  return { ...basic, identifier: [{system: documentCollectionSystem, value: "project-scope-statement-history"}],
    subject: { reference: key } };
}

export function hasHistory(c: any, history: History) {
  const marker = c.extension?.find((e: any) => e.url === EXT_PAGE.formHistory);
  if (!marker) return false;
  assert(marker.valueReference?.reference === history.collection, "History source changed on " + c.id);
  return true;
}

// One version of the same Composition per source save. No fabricated
// publication, account, membership, or workflow action. Keep the timestamp
// on Composition.date and keep the untouched source QR addressable.
export function historicalPage(c: any, q: any, save: any) {
  const response = { item: save.item.filter((i: any) => !["modifier", "modifydate"].includes(i.linkId)) };
  const { sections, structured } = startDocument(q, false, response);
  const author = get(save, "modifier")?.valueString?.trim();
  const base = {
    resourceType: "Composition", id: c.id, title: c.title, status: "final", type: c.type, subject: c.subject,
    date: when(save), author: [{ display: author || "Author unavailable" }],
    extension: [
      ...(c.extension ?? []).filter((e: any) => e.url === EXT_PAGE.parent),
      { url: EXT_PAGE.formSave, valueReference: { reference: "QuestionnaireResponse/" + save.id } },
    ],
    section: fhirSections(sections),
  };
  return withNarrative(applyData(base, structured));
}

export function finishHistory(c: any, history: History) {
  const next = structuredClone(c);
  delete next.meta;
  let removed = 0;
  function visit(sections: any[]) {
    for (const s of sections) {
      visit(s.section ?? []);
      const md = s.extension?.find((e:any) => e.url === EXT_PAGE.markdown);
      if (!md) continue;
      for (const b of fencedBlocks(md.valueMarkdown, "page-form", parsePageFormBlock).reverse()) {
        if (b.value.collection !== history.collection) continue;
        assert(["history","unavailable"].includes(b.value.view), "Unexpected history placement");
        md.valueMarkdown = (md.valueMarkdown.slice(0,b.from) + md.valueMarkdown.slice(b.to)).trim();
        removed++;
      }
      if (!md.valueMarkdown) {
        s.extension = s.extension.filter((e:any) => e !== md);
        if (!s.extension.length) delete s.extension;
      }
    }
  }
  visit(next.section ?? []);
  assert(removed === 1 && !sectionsToMarkdown(compositionToPage(next).sections).includes(history.collection),
    "Check history placement on " + c.id);
  (next.extension ??= []).push({ url: EXT_PAGE.formHistory, valueReference: {reference:history.collection} });
  return withNarrative(next);
}
