import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { NS } from "../../src/model";
import { fencedBlocks } from "../../src/wiki/fences";
import { merge3 } from "../../src/wiki/merge";
import {
  compositionToPage,
  EXT_PAGE,
  markdownToSections,
  sectionsToMarkdown,
  withNarrative,
  type Section,
} from "../../src/wiki/model";
import { pageFormBlock, parsePageFormBlock } from "../../src/wiki/pageForm";
import { checkBlocks, type ApprovedForms } from "./package";

type Page = ApprovedForms["pages"][number];

const blocks = (s: string) => fencedBlocks(s, "page-form", parsePageFormBlock);
function withoutBlocks(text: string) {
  for (const b of blocks(text).reverse()) text = text.slice(0, b.from) + text.slice(b.to);
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

// Include a summary even on pages that start with a heading or an invisible
// macro. The importer stores the source comment in that first section.
function sections(markdown: string) {
  const result = markdownToSections("source\n\n" + markdown);
  result[0].markdown = result[0].markdown.slice("source".length).trim();
  return result;
}

function replaySection(existing: string, before: string, after: string) {
  // A prior partial replay (e.g. the current statement without its history)
  // may already have added some blocks. Reconcile the complete set once.
  const current = withoutBlocks(existing);
  const missing = /^\*\(Form ".*?" was not ported: it needs a Stoke form\.\)\*$/gm;
  const prose = (s: string) =>
    withoutBlocks(
      s
        .replace(missing, "")
        .replace(/^\*\*List \d+\*\*$/gm, "")
        .replace(/See list \d+ below/g, " "),
    );
  assert(prose(before) === prose(after), "Page content changed since import");
  // The full wiki pass resolves users, links, and attachments with context
  // the isolated XML replay lacks. Keep those edits, including inside tables.
  const result = current === before ? after : merge3(before, current, after);
  assert(prose(result) === prose(current), "The form replacement would change surrounding content");
  return result;
}

// Offline-only R155 upgrade. A legacy block is recognized by its exact
// reviewed system, template, presentation and page. Do not guess at a mapping
// for authored forms, or fall through to adding a second set of fences.
function upgradeBlocks(
  c: any,
  page: Page,
  templates: ReadonlyMap<string, { form: string; canonical: string }>,
  replacements?: ReadonlyMap<string, string>,
) {
  const next = structuredClone(c);
  let changed = false;
  function visit(sections: any[]) {
    for (const section of sections) {
      visit(section.section ?? []);
      const md = section.extension?.find((e: any) => e.url === EXT_PAGE.markdown);
      if (!md?.valueMarkdown) continue;
      const old = fencedBlocks(md.valueMarkdown, "page-form", (raw) => {
        const block = parsePageFormBlock(raw);
        if (block) return replacements?.get(pageFormBlock(block));
        if (!raw.trim().startsWith("```page-form")) return;
        const line = /^```page-form\r?\n([^\r\n]+)\r?\n```$/.exec(raw.trim());
        assert(line, "Unexpected existing page form on " + page.page);
        const b = JSON.parse(line[1]);
        const prefix = NS + "/identifier/";
        assert(typeof b.collection === "string" && b.collection.startsWith(prefix), "Unknown archive placement");
        const collection = "Basic/" + b.collection.slice(prefix.length);
        const template = templates.get(collection);
        const match = page.anchors.find(({ block }) => {
          if (block.collection !== collection || (!template && block.view !== "unavailable")) return false;
          const { collection: _, preferred, ...display } = block;
          return isDeepStrictEqual(b, {
            ...(template ?? { form: b.form, canonical: b.canonical }),
            collection: b.collection,
            ...display,
            ...(preferred && { preferred: preferred.slice("QuestionnaireResponse/".length) }),
          });
        });
        assert(match, "Conflicting archive placement on " + page.page);
        return pageFormBlock(match.block);
      });
      for (const { from, to, value } of old.reverse()) {
        md.valueMarkdown = md.valueMarkdown.slice(0, from) + value + md.valueMarkdown.slice(to);
        changed = true;
      }
    }
  }
  visit(next.section ?? []);
  if (!changed) return;
  checkBlocks(sectionsToMarkdown(compositionToPage(next).sections), page);
  delete next.meta;
  return withNarrative(next);
}

export function restoreForms(
  c: any,
  page: Page,
  templates?: ReadonlyMap<string, { form: string; canonical: string }>,
  replacements?: ReadonlyMap<string, string>,
) {
  if (!page.replacement) return;
  const { before, after } = page.replacement;
  checkBlocks(after, page);
  if (templates) {
    const upgrade = upgradeBlocks(c, page, templates, replacements);
    if (upgrade) return upgrade;
  }
  const markdown = sectionsToMarkdown(compositionToPage(c).sections);
  const present = blocks(markdown);
  if (present.length === page.anchors.length) {
    checkBlocks(markdown, page);
    return;
  }
  assert(
    present.every(({ value }) =>
      page.anchors.some((a) => a.block.collection === value.collection && a.block.view === value.view),
    ),
    "Unexpected existing page form",
  );
  const hint = markdown.match(/^<!-- Ported from Confluence .*? -->/u)?.[0];
  assert(hint && !c.section[0].title, "Missing imported lead section");

  const macros = new Set(page.anchors.map((a) => "macro:" + a.macro + " (dropped)"));
  const [prefix, notes = ""] = hint.slice(0, -4).split(". Port: ");
  const remaining = notes
    .replace(/^[a-z]+: /, "")
    .split("; ")
    .filter((s) => s && !macros.has(s) && s !== "Restored form from Confluence");
  const comment = prefix + ". Port: " + ["Restored form from Confluence", ...remaining].join("; ") + " -->";
  const next = structuredClone(c);
  // The full importer appends label properties after the XML body. Keep
  // that section, the existing titles, and any metadata on each section.
  function apply(src: Section[], dst: Section[], stored: any[]) {
    assert(
      src.length === dst.length &&
        (stored?.length === src.length || (stored?.length === src.length + 1 && stored.at(-1).title === "Properties")),
      "Section layout changed since import",
    );
    for (const [i, section] of src.entries()) {
      const updated = dst[i],
        target = stored[i];
      if (section.sections?.length) apply(section.sections, updated.sections ?? [], target.section);
      const lead = target === next.section[0];
      if (!lead && section.markdown === updated.markdown) continue;
      let md = target.extension?.find((e: any) => e.url === EXT_PAGE.markdown);
      let content = md?.valueMarkdown ?? "";
      if (lead) content = content.slice(hint!.length).trim();
      if (section.markdown !== updated.markdown) content = replaySection(content, section.markdown, updated.markdown);
      if (lead) {
        content = [comment, content].filter(Boolean).join("\n\n");
      }
      if (!md) {
        md = { url: EXT_PAGE.markdown };
        (target.extension ??= []).push(md);
      }
      md.valueMarkdown = content;
    }
  }
  apply(sections(before), sections(after), next.section);
  checkBlocks(sectionsToMarkdown(compositionToPage(next).sections), page);
  delete next.meta;
  return withNarrative(next);
}
