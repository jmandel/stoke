import * as Y from "yjs";
import { hashText } from "../live/doc";
import { igTemplate, proposalDraft } from "./igProposal";
// Structured pages use one existing wiki session, one conditional checkpoint and one
// revision. The field delimiters are a wire format for Y.Text only. Each stored
// Composition owns a QuestionnaireResponse and its deterministic reading projection.
import { NS } from "../model";
import { answerText, canonicalOf, optionAnswer } from "../forms/model";
import {
  compositionToPage,
  fhirSections,
  markdownToSections,
  sectionsToMarkdown,
  withNarrative,
  type Page,
  type Section,
} from "./model";
import { fencedBlocks } from "./fences";
import { parsePageFormBlock } from "./pageForm";

const url = (s: string) => NS + "/StructureDefinition/" + s;
const responseUrl = url("structured-response"),
  formUrl = url("structured-questionnaire"),
  sourceUrl = url("structured-source"),
  richUrl = url("structured-prose");
const extension = (c: any, url: string) => c?.extension?.find((e: any) => e.url === url)?.valueReference?.reference;
// Also works on a projected Composition without fetching its answers.
export const pageQuestionnaire = (c: any): string | undefined => extension(c, formUrl)?.replace(/^Questionnaire\//, "");
export const sourceDocument = (c: any): string | undefined => extension(c, sourceUrl);
export const proseField = (f: any) => !f.repeats && (f.type === "text" || f.type === "string");
const start = "<!-- stoke-document -->",
  end = "<!-- /stoke-document -->";
const fieldLine = /^<!-- stoke-field (.+) -->\n/gm;
const intro = /^<!-- stoke-document (.+) -->\n/m;
type Field = { linkId: string; text: string; prose: boolean };
type Head = { form: string; canonical: string; schema?: any };
export type StructuredData = { form: string; qr: any; schema?: any };
export function dataOn(c: any): StructuredData | undefined {
  if (!extension(c, responseUrl)) return;
  const qr = c.contained?.find((x: any) => x.id === "page-answers" && x.resourceType === "QuestionnaireResponse");
  const schema = c.contained?.find((x: any) => x.id === "page-schema" && x.resourceType === "Questionnaire");
  const form = pageQuestionnaire(c);
  if (!qr || !form) throw Error("Missing structured page data");
  return { qr, form, schema };
}
const answerable = (q: any): any[] => q.item.filter((f: any) => f.type !== "display");
export const supportsDocument = (q: any) =>
  q.item?.some((f: any) => f.type !== "display") &&
  q.item.every(
    (f: any) =>
      !f.readOnly &&
      !f.enableWhen?.length &&
      (!f.item || f.item.every((x: any) => x.type === "display")) &&
      [
        "display",
        "text",
        "string",
        "boolean",
        "integer",
        "decimal",
        "date",
        "choice",
        "open-choice",
        "url",
        "reference",
      ].includes(f.type),
  );
function makeItem(f: Field, answer: any[]) {
  return {
    linkId: f.linkId,
    text: f.text,
    ...(f.prose ? { extension: [{ url: richUrl, valueBoolean: true }] } : {}),
    ...(answer.length ? { answer } : {}),
  };
}
const info = (f: any): Field => ({ linkId: f.linkId, text: f.text || f.linkId, prose: proseField(f) });
function dataFor(q: any, qr?: any, local = false): StructuredData {
  const fields = answerable(q);
  const items = fields.map((f) => {
    const prev = qr?.item?.find((x: any) => x.linkId === f.linkId);
    if (
      proseField(f) &&
      prev?.answer &&
      (prev.answer.length > 1 ||
        prev.answer.some((a: any) => typeof a.valueString !== "string" || Object.keys(a).length !== 1))
    )
      throw Error("Unsupported prose answer");
    const fallback = qr
      ? []
      : (f.initial ?? f.answerOption?.filter((o: any) => o.initialSelected).map(optionAnswer) ?? []);
    return makeItem(info(f), structuredClone(prev?.answer ?? fallback));
  });
  if (qr?.item?.some((x: any) => !items.some((i) => i.linkId === x.linkId) || x.item))
    throw Error("Unsupported response structure");
  return {
    form: local ? "#page-schema" : q.id,
    ...(local ? { schema: q } : {}),
    qr: {
      resourceType: "QuestionnaireResponse",
      id: "page-answers",
      questionnaire: canonicalOf(q),
      status: "in-progress",
      item: items,
    },
  };
}
export function applyData(c: any, data: StructuredData | null) {
  if (!data && !extension(c, responseUrl)) return c;
  const ext = (c.extension || []).filter((e: any) => ![responseUrl, formUrl].includes(e.url));
  const contained = (c.contained || []).filter((x: any) => !["page-answers", "page-schema"].includes(x.id));
  if (data) {
    ext.push(
      { url: responseUrl, valueReference: { reference: "#page-answers" } },
      { url: formUrl, valueReference: { reference: data.schema ? "#page-schema" : "Questionnaire/" + data.form } },
    );
    contained.push({ ...data.qr, status: c.status === "preliminary" ? "in-progress" : "completed" });
    if (data.schema) contained.push(data.schema);
  }
  const out = { ...c };
  if (ext.length) out.extension = ext;
  else delete out.extension;
  if (contained.length) out.contained = contained;
  else delete out.contained;
  return out;
}
const meta = (x: any) => JSON.stringify(x).replace(/-->/g, "--\\u003e");
function markerText(d: StructuredData) {
  const head: Head = { form: d.form, canonical: d.qr.questionnaire, ...(d.schema ? { schema: d.schema } : {}) };
  const rows = d.qr.item.map((i: any) => {
    const f: Field = { linkId: i.linkId, text: i.text, prose: !!i.extension?.some((e: any) => e.url === richUrl) };
    const value = f.prose ? (i.answer?.[0]?.valueString ?? "") : JSON.stringify(i.answer ?? []);
    if (/^<!-- (?:stoke-field |stoke-document |\/stoke-document -->)/m.test(value))
      throw Error("Reserved field marker inside answer");
    return "<!-- stoke-field " + meta(f) + " -->\n" + value;
  });
  return "<!-- stoke-document " + meta(head) + " -->\n" + rows.join("\n") + "\n" + end;
}
export function fieldRanges(markdown: string) {
  const ranges = new Map<string, { from: number; to: number }>();
  const h = intro.exec(markdown);
  if (!h) return ranges;
  const last = markdown.indexOf("\n" + end, h.index + h[0].length);
  const lines = [...markdown.matchAll(fieldLine)];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i],
      key = JSON.parse(line[1]).linkId;
    const from = line.index + line[0].length,
      to = lines[i + 1] ? lines[i + 1].index - 1 : last;
    if (from > to || ranges.has(key) || line.index < h.index || to > last)
      throw Error("Conflicting field boundaries. Keep this draft open.");
    ranges.set(key, { from, to });
  }
  return ranges;
}
export function parseStructured(markdown: string) {
  const h = intro.exec(markdown);
  if (!h) return;
  const header: Head = JSON.parse(h[1]);
  const fields = new Map<string, string>();
  for (const [k, range] of fieldRanges(markdown)) fields.set(k, markdown.slice(range.from, range.to));
  const before = markdown.slice(0, h.index),
    after = markdown.slice(markdown.indexOf("\n" + end, h.index) + 1 + end.length);
  return { ...header, fields, before, after };
}
function parseData(markdown: string) {
  const parsed = parseStructured(markdown);
  if (!parsed) return;
  const { form, canonical, schema, fields, before, after } = parsed;
  const item = [...markdown.matchAll(fieldLine)].map((line) => {
    const f: Field = JSON.parse(line[1]),
      raw = fields.get(f.linkId)!;
    let answer;
    try {
      answer = f.prose ? (raw ? [{ valueString: raw }] : []) : JSON.parse(raw);
    } catch {
      throw Error("Review conflicting answers for " + f.text + " before saving.");
    }
    if (!Array.isArray(answer)) throw Error("Invalid answer for " + f.text);
    return makeItem(f, answer);
  });
  const data: StructuredData = {
    form,
    schema,
    qr: {
      resourceType: "QuestionnaireResponse",
      id: "page-answers",
      status: "in-progress",
      questionnaire: canonical,
      item,
    },
  };
  if (before + markerText(data) + after !== markdown) throw Error("A field boundary changed. Review the shared draft.");
  return { data, before, after };
}
function formatAnswer(a: any) {
  if (a.valueAttachment?.url && /^https?:\/\//.test(a.valueAttachment.url))
    return "[" + (a.valueAttachment.title || "Attachment") + "](" + a.valueAttachment.url + ")";
  return answerText(a) || a.valueReference?.reference || a.valueCoding?.code || "";
}
function reading(d: StructuredData) {
  const parts: string[] = [];
  for (const i of d.qr.item) {
    const value = i.answer?.map(formatAnswer).join("\n\n") ?? "";
    if (!value.trim() && !d.schema) continue;
    const title = i.text.replace(/\s+/g, " ").trim();
    if (!(d.schema && i.linkId === "summary")) parts.push("## " + title);
    if (value.trim()) parts.push(value);
  }
  return parts.join("\n\n");
}
const show = (d: StructuredData) => [start, reading(d), end].join("\n\n");
function boundaries(text: string) {
  const a = text.indexOf(start),
    b = text.lastIndexOf(end);
  if (a < 0 || b < a || text.indexOf(start, a + start.length) >= 0 || text.indexOf(end) !== b)
    throw Error("Invalid structured page boundaries.");
  return { before: text.slice(0, a), after: text.slice(b + end.length) };
}
export function editorMarkdown(p: Pick<Page, "sections"> & { raw?: any }) {
  const text = sectionsToMarkdown(p.sections),
    d = dataOn(p.raw);
  if (!d) return text;
  const { before, after } = boundaries(text);
  return before + markerText(d) + after;
}
export function readableDocument(markdown: string) {
  const x = parseData(markdown);
  return x ? x.before + reading(x.data) + x.after : markdown;
}
export function structuredContent(markdown: string) {
  const x = parseData(markdown);
  return {
    sections: markdownToSections(x ? x.before + show(x.data) + x.after : markdown),
    structured: x?.data ?? null,
  };
}
export function startDocument(q: any, local = false, response?: any) {
  const data = dataFor(q, response, local);
  return { sections: markdownToSections(show(data)), structured: data };
}
export function promoteDocument(c: any, q: any, qr: any) {
  const ref = "QuestionnaireResponse/" + qr.id;
  if (sourceDocument(c) === ref) return c;
  if (canonicalOf(q) !== qr.questionnaire) throw Error("Questionnaire version mismatch");
  const text = sectionsToMarkdown(compositionToPage(c).sections);
  const blocks = fencedBlocks(text, "page-form", parsePageFormBlock).filter((b) => b.value.response === ref);
  if (blocks.length !== 1) throw Error("Expected one local answer");
  const { from, to } = blocks[0];
  const data = dataFor(q, qr);
  const content = markdownToSections(text.slice(0, from) + show(data) + text.slice(to));
  const next = applyData({ ...c, section: fhirSections(content) }, data);
  next.extension.push({ url: sourceUrl, valueReference: { reference: ref } });
  delete next.meta;
  return withNarrative(next);
}

// Promote only wiki templates whose headings already define a document contract.
// Preserve nested role/scenario headings in Markdown, so track indexes continue to work.
export function wikiSchema(page: Page) {
  if (!page.versionId || page.type !== "wiki-template" || page.status === "preliminary") return;
  const proposal = page.id === igTemplate;
  if (!proposal && !/^template-.+-track$/.test(page.id)) return;
  const sections = proposal ? proposalDraft(page.sections, "") : page.sections;
  if (!sections.length) return;
  const item = sections.map((s, i) => {
    const raw = s.title ? sectionsToMarkdown([s]).split("\n").slice(1).join("\n").trim() : s.markdown;
    const hint = /^<!-- ([^\n]+?) -->\s*/.exec(raw);
    const body = hint ? raw.slice(hint[0].length) : raw;
    const value = !proposal && s.code === "properties" && !/^- Track status:/im.test(body)
      ? ["- Track status: Active", body].filter(Boolean).join("\n") : body;
    return {
      linkId: s.title ? "section-" + (i + 1) : "summary",
      type: "text",
      text: s.title || "Summary",
      ...(hint ? { item: [{ linkId: "help-" + i, type: "display", text: hint[1] }] } : {}),
      ...(value ? { initial: [{ valueString: value }] } : {}),
    };
  });
  return {
    resourceType: "Questionnaire",
    id: "page-schema",
    url: NS + "/Questionnaire/" + page.id,
    version: page.versionId,
    status: "active",
    title: page.title,
    item,
  };
}
export function structuredTemplate(page: Page, title: string) {
  const schema = wikiSchema(page);
  if (!schema) return;
  const data = dataFor(schema, undefined, true);
  if (page.id === igTemplate) {
    const name = data.qr.item.find((i: any) => /^proposed ig title:?$/i.test(i.text));
    if (name && !name.answer && title.trim()) name.answer = [{ valueString: title.trim() }];
  }
  return { sections: markdownToSections(show(data)), structured: data };
}

// Historical form exports contain answers only. Restoring one must leave
// today's page title and all surrounding wiki content in the shared draft.
export function restoreAnswers(prior: Page, draft: { title: string; markdown: string }): Page {
  const current = parseStructured(draft.markdown);
  const data = dataOn(prior.raw);
  if (!current || !data || current.form !== data.form || current.canonical !== data.qr.questionnaire)
    throw Error("This save can only be restored to a draft using the same form.");
  const markdown = current.before + markerText(data) + current.after;
  return { ...prior, title: draft.title, sections: structuredContent(markdown).sections };
}

// ---------- Native Yjs Y.Map("fields") + nested Y.Text structured document ----------
// Replaces HTML-comment smuggling (<!-- stoke-field {...} -->) for live Yjs co-editing:
//   - ydoc.getMap("structured"): { form, canonical, schema?, before, after, fields: Field[] }
//   - ydoc.getMap("fields"): linkId -> Y.Text (for prose fields) | JSON answer[] (for typed fields)
// Arbitrary prose (including literal "<!-- stoke-field ... -->" strings) round-trips losslessly
// without regex parsing or delimiter collisions.

export function structuredSurrounding(p: Pick<Page, "sections"> & { raw?: any }): { before: string; after: string } {
  const text = sectionsToMarkdown(p.sections);
  const d = dataOn(p.raw);
  if (!d) return { before: "", after: "" };
  return boundaries(text);
}

/** Populate a Y.Doc with native Y.Map("fields") + nested Y.Text entries for a structured page. */
export function seedStructuredDoc(
  ydoc: Y.Doc,
  data: StructuredData,
  surrounding: { before?: string; after?: string } = {},
): void {
  ydoc.transact(() => {
    const meta = ydoc.getMap("structured");
    const fieldsMap = ydoc.getMap("fields");
    const fieldSpecs: Field[] = [];
    for (const i of data.qr.item ?? []) {
      const f: Field = {
        linkId: i.linkId,
        text: i.text ?? i.linkId,
        prose: Boolean(i.extension?.some((e: any) => e.url === richUrl)),
      };
      fieldSpecs.push(f);
      if (f.prose) {
        const ytext = new Y.Text();
        const initial = i.answer?.[0]?.valueString ?? "";
        if (initial) ytext.insert(0, initial);
        fieldsMap.set(f.linkId, ytext);
      } else {
        fieldsMap.set(f.linkId, structuredClone(i.answer ?? []));
      }
    }
    meta.set("form", data.form);
    meta.set("canonical", data.qr.questionnaire);
    if (data.schema) meta.set("schema", structuredClone(data.schema));
    else meta.delete("schema");
    meta.set("before", surrounding.before ?? "");
    meta.set("after", surrounding.after ?? "");
    meta.set("fieldSpecs", fieldSpecs);
  });
}

export function hasStructuredDoc(ydoc: Y.Doc): boolean {
  const meta = ydoc.getMap("structured");
  return typeof meta.get("form") === "string" && Array.isArray(meta.get("fieldSpecs"));
}

/** Update a single field inside Y.Map("fields") (preserving nested Y.Text for prose fields). */
export function setStructuredField(ydoc: Y.Doc, linkId: string, value: string | any[]): void {
  const fieldsMap = ydoc.getMap("fields");
  ydoc.transact(() => {
    const existing = fieldsMap.get(linkId);
    if (existing instanceof Y.Text && typeof value === "string") {
      if (existing.length) existing.delete(0, existing.length);
      if (value) existing.insert(0, value);
    } else if (typeof value === "string") {
      const ytext = new Y.Text();
      if (value) ytext.insert(0, value);
      fieldsMap.set(linkId, ytext);
    } else {
      fieldsMap.set(linkId, structuredClone(value));
    }
  });
}

/** Read StructuredData directly from Y.Map("structured") + Y.Map("fields") without regex/HTML markers. */
export function readStructuredDoc(
  ydoc: Y.Doc,
): { data: StructuredData; before: string; after: string } | undefined {
  const meta = ydoc.getMap("structured");
  const form = meta.get("form");
  const canonical = meta.get("canonical");
  const fieldSpecs = meta.get("fieldSpecs");
  if (typeof form !== "string" || typeof canonical !== "string" || !Array.isArray(fieldSpecs)) {
    return undefined;
  }
  const fieldsMap = ydoc.getMap("fields");
  const items = (fieldSpecs as Field[]).map((f) => {
    const raw = fieldsMap.get(f.linkId);
    if (f.prose) {
      const str = raw instanceof Y.Text ? raw.toString() : typeof raw === "string" ? raw : "";
      return makeItem(f, str ? [{ valueString: str }] : []);
    }
    const ans = Array.isArray(raw) ? structuredClone(raw) : [];
    return makeItem(f, ans);
  });
  const schema = meta.get("schema");
  const data: StructuredData = {
    form,
    ...(schema ? { schema: structuredClone(schema) } : {}),
    qr: {
      resourceType: "QuestionnaireResponse",
      id: "page-answers",
      status: "in-progress",
      questionnaire: canonical,
      item: items,
    },
  };
  return {
    data,
    before: typeof meta.get("before") === "string" ? (meta.get("before") as string) : "",
    after: typeof meta.get("after") === "string" ? (meta.get("after") as string) : "",
  };
}

/** Project a Y.Doc (either native Y.Map("fields") structured or freeform markdown) into Composition sections + StructuredData. */
export function structuredDocToContent(ydoc: Y.Doc): { sections: Section[]; structured: StructuredData | null } {
  const native = readStructuredDoc(ydoc);
  if (native) {
    return {
      sections: markdownToSections(native.before + show(native.data) + native.after),
      structured: native.data,
    };
  }
  return structuredContent(ydoc.getText("markdown").toString());
}

/** Build Composition sections for a StructuredData snapshot without HTML-comment field smuggling. */
export function structuredToSections(data: StructuredData, before = "", after = ""): Section[] {
  return markdownToSections(before + show(data) + after);
}

/** Render readable preview/diff markdown directly from native Y.Map("fields") without touching markerText. */
export function readableStructuredDoc(ydoc: Y.Doc): string | undefined {
  const native = readStructuredDoc(ydoc);
  if (!native) return undefined;
  return native.before + reading(native.data) + native.after;
}

/** Deterministic content hash shared across client (coedit.ts), WS room (docs.ts), and server persistence (wikiOps.ts). */
export function docHash(
  title: string,
  text: string,
  structured?: { data: StructuredData; before: string; after: string } | null,
): string {
  if (structured) {
    return hashText(title, JSON.stringify([structured.before, structured.data.qr.item, structured.after]));
  }
  return hashText(title, text);
}
