import {applyData,dataOn,type StructuredData} from "./structured";
// Wiki pages on plain FHIR R4 (docs/realtime-design.md, section 6). Pure: shared by the browser,
// the proxy (server.ts) and the scripts.
//
//   Page        Composition, type = wiki|wiki-page, subject = the space Group, status final (amended
//               after its first publish), title, author[] (everyone who published or contributed),
//               attester[0] (mode official) = who published this version and when, date.
//   Template    the same, with type = wiki|wiki-template. "New page" copies one (from-template).
//   Home page   category wiki|home: the landing page of a Connectathon event or track space.
//   Section     Composition.section: title, optional code (wiki|<code>), the Markdown source in the
//               section-markdown extension, and a generated XHTML `text` so the resource stays valid.
//   Tree        extension parent-page -> Composition (the parent page), page-order (a decimal).
//   Draft       a separate Composition with status preliminary, id <page id>-draft, extension
//               draft-of -> the page; its author[] are the draft's contributors. Publishing copies it
//               into the page as a new version and retains the draft (POST Composition/<id>/$publish).
//
// Markdown <-> sections (the editor edits the whole page as one Markdown text):
//   - text before the first `## ` heading is the intro section (code summary, no title);
//   - each `## Heading` starts a section titled Heading; its code comes from the heading text
//     (case-insensitive): Links -> links, Description -> description, Roles -> roles,
//     Scenarios -> scenarios, Key dates -> key-dates, Properties -> properties;
//   - inside Roles and Scenarios, each `### Name` is a sub-section (code role / scenario, title =
//     the name, body = its Markdown); text before the first `###` stays the section's own text.
//     Elsewhere `###` headings are ordinary Markdown inside the section;
//   - headings inside fenced code blocks are text;
//   - hints are Markdown comments (<!-- … -->): kept in the source, never rendered.
// sectionsToMarkdown(markdownToSections(md)) gives md back up to blank lines around headings.

import type { Meeting } from "./minutes";
import { NS } from "../model";
import { narrativeOf, paragraphs, stripHints, type Block } from "../narrative";

export const CS_WIKI = `${NS}/CodeSystem/wiki`;
export const EXT_PAGE = {
  formHistory: `${NS}/StructureDefinition/imported-form-history`,
  formSave: `${NS}/StructureDefinition/imported-form-save`,
  archiveRoot: `${NS}/StructureDefinition/archive-root`,
  /** On minutes only, the time zone of the local day in Composition.event.period. */
  meetingZone: `${NS}/StructureDefinition/meeting-time-zone`,
  /** On a published version only. Cleared at each publish unless supplied explicitly. */
  summary: `${NS}/StructureDefinition/page-change-summary`,
  /** On Composition.section: the section's Markdown source (valueMarkdown). */
  markdown: `${NS}/StructureDefinition/section-markdown`,
  /** On Composition: valueReference -> the parent page (a Composition). */
  parent: `${NS}/StructureDefinition/parent-page`,
  /** On Composition: valueDecimal, the page's place among its siblings. */
  order: `${NS}/StructureDefinition/page-order`,
  /** On a draft Composition: valueReference -> the page it is a draft of. */
  draftOf: `${NS}/StructureDefinition/draft-of`,
  /** On a page made from a template: valueUri Composition/<id>/_history/<version> (a uri: HAPI strips versions from references). */
  fromTemplate: `${NS}/StructureDefinition/from-template`,
  /**
   * On a draft: valueString, the co-editing lineage this version was saved from (src/wiki/coedit.ts).
   * Stamped by the proxy from the X-Stoke-Doc-Lineage header of a PUT, removed from any other
   * write, so editors can tell their own session's saves from outside changes they must merge.
   */
  lineage: `${NS}/StructureDefinition/co-edit-lineage`,
  /**
   * On Composition.section: valueCode `aside`, the section shows in the page's side column (beside
   * the main column on wide screens, after it on phones). In Markdown: `## Title {aside}`; the
   * section's title is the heading without the marker. Clients may ignore it.
   */
  sectionDisplay: `${NS}/StructureDefinition/section-display`,
};

export type PageType = "wiki-page" | "wiki-template";
export type SectionCode = "summary" | "links" | "description" | "roles" | "role" | "scenarios" | "scenario" | "key-dates" | "properties";
export const SECTION_CODES: Record<SectionCode, string> = {
  summary: "Summary (the text before the first heading)",
  links: "Links",
  description: "Description",
  roles: "Roles (each ### is a role)",
  role: "A role",
  scenarios: "Scenarios (each ### is a scenario)",
  scenario: "A scenario",
  "key-dates": "Key dates",
  properties: "Properties (\"- Key: value\" lines, shown in the header)",
};
/** Heading text (lower case) -> section code. */
const HEADING_CODES: Record<string, SectionCode> = {
  links: "links", description: "description", roles: "roles", scenarios: "scenarios", "key dates": "key-dates",
  properties: "properties",
};
const LIST_SECTIONS: Partial<Record<SectionCode, SectionCode>> = { roles: "role", scenarios: "scenario" };

export interface Section { title?: string; code?: SectionCode | string; markdown: string; sections?: Section[]; display?: "aside" }

/** A page (or template, or draft) as the app sees it. */
export interface Page {
  id: string; versionId?: string; title: string; type: PageType; home: boolean;
  status: "preliminary" | "final" | "amended";
  /** Group id of its space. */
  space?: string;
  sections: Section[];
  parent?: string; order?: number; fromTemplate?: string; meeting?: Meeting;
  /** A draft: the page id it is a draft of. */
  draftOf?: string;
  /** Practitioner ids: everyone who wrote this page (a draft: its contributors). */
  authors: string[];
  /** Who published this version, and when. */
  publishedBy?: string; published?: string; changeSummary?: string;
  date?: string; lastUpdated?: string;
  raw: any;
}

export const draftIdOf = (pageId: string) => `${pageId.slice(0, 58)}-draft`;
export const isDraft = (c: any) => (c?.extension || []).some((e: any) => e.url === EXT_PAGE.draftOf);
const code = (cc: any) => cc?.coding?.find((c: any) => c.system === CS_WIKI)?.code as string | undefined;
export const pageTypeOf = (c: any) => code(c?.type) as PageType | undefined;
export const isPageResource = (c: any) => c?.resourceType === "Composition" && (pageTypeOf(c) === "wiki-page" || pageTypeOf(c) === "wiki-template");
const refId = (ref: string | undefined, type: string) => (ref?.startsWith(`${type}/`) ? ref.slice(type.length + 1) : undefined);

// ---------- Markdown <-> sections ----------
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const H2 = /^\s{0,3}##(?!#)\s+(.*?)(?:\s+#+)?\s*$/;
const H3 = /^\s{0,3}###(?!#)\s+(.*?)(?:\s+#+)?\s*$/;
const trimBlank = (lines: string[]) => lines.join("\n").replace(/^\s*\n/, "").replace(/\s+$/, "");

/** Split lines at headings matching `re`, ignoring headings inside fenced code. */
function splitAt(lines: string[], re: RegExp): { head: string[]; parts: { title: string; lines: string[] }[] } {
  const head: string[] = [], parts: { title: string; lines: string[] }[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const f = FENCE.exec(line);
    if (f) fence = fence ? (line.trim().startsWith(fence) ? undefined : fence) : f[1];
    const m = !fence && !f ? re.exec(line) : null;
    if (m) parts.push({ title: m[1], lines: [] });
    else (parts.length ? parts[parts.length - 1].lines : head).push(line);
  }
  return { head, parts };
}

/** `## Title {aside}`: the marker after a section heading that puts the section in the side column. */
const ASIDE = /\s*\{aside\}\s*$/i;
/** A `##` heading's text as its title and whether it is marked `{aside}`. */
export const asideOf = (heading: string): { title: string; aside: boolean } => (ASIDE.test(heading) ? { title: heading.replace(ASIDE, ""), aside: true } : { title: heading, aside: false });

export const headingCode = (title: string): SectionCode | undefined => HEADING_CODES[title.trim().toLowerCase().replace(/\s+/g, " ")];

export function markdownToSections(md: string): Section[] {
  const { head, parts } = splitAt(md.replace(/\r\n?/g, "\n").split("\n"), H2);
  const out: Section[] = [];
  const intro = trimBlank(head);
  if (intro) out.push({ code: "summary", markdown: intro });
  for (const p of parts) {
    const { title, aside } = asideOf(p.title);
    const shown = aside ? { display: "aside" as const } : {};
    const c = headingCode(title);
    const sub = c && LIST_SECTIONS[c];
    if (sub) {
      const { head: h, parts: items } = splitAt(p.lines, H3);
      out.push({ title, code: c, markdown: trimBlank(h), sections: items.map((i) => ({ title: i.title, code: sub, markdown: trimBlank(i.lines) })), ...shown });
    } else out.push({ title, ...(c ? { code: c } : {}), markdown: trimBlank(p.lines), ...shown });
  }
  return out;
}

export function sectionsToMarkdown(sections: Section[]): string {
  const blocks: string[] = [];
  for (const s of sections) {
    if (!s.title) { if (s.markdown.trim()) blocks.push(s.markdown.trim()); continue; }
    blocks.push(`## ${s.title}${s.display === "aside" ? " {aside}" : ""}`);
    if (s.markdown.trim()) blocks.push(s.markdown.trim());
    for (const x of s.sections || []) {
      blocks.push(`### ${x.title ?? ""}`.trimEnd());
      if (x.markdown.trim()) blocks.push(x.markdown.trim());
    }
  }
  return blocks.join("\n\n") + (blocks.length ? "\n" : "");
}

export { stripHints };

// ---------- FHIR ----------
/**
 * A minimal generated narrative: the Markdown source (without hints) as plain paragraphs. It keeps
 * the Composition valid (cmp-1, txt-2) and readable by other FHIR clients; the app renders the
 * Markdown extension.
 */
export const narrative = (markdown: string, fallback: string) => narrativeOf(paragraphs(markdown), fallback || "(empty)");

function toFhirSection(s: Section): any {
  return {
    ...(s.title ? { title: s.title } : {}),
    ...(s.code ? { code: { coding: [{ system: CS_WIKI, code: s.code }] } } : {}),
    ...(s.markdown.trim() || s.display ? { extension: [...(s.markdown.trim() ? [{ url: EXT_PAGE.markdown, valueMarkdown: s.markdown.trim() }] : []), ...(s.display ? [{ url: EXT_PAGE.sectionDisplay, valueCode: s.display }] : [])] } : {}),
    text: narrative(s.markdown, s.title ?? ""),
    ...(s.sections?.length ? { section: s.sections.map(toFhirSection) } : {}),
  };
}
function fromFhirSection(x: any): Section {
  const c = code(x.code);
  return {
    ...(x.title ? { title: x.title } : {}),
    ...(c ? { code: c } : {}),
    markdown: (x.extension || []).find((e: any) => e.url === EXT_PAGE.markdown)?.valueMarkdown ?? "",
    ...((x.extension || []).some((e: any) => e.url === EXT_PAGE.sectionDisplay && e.valueCode === "aside") ? { display: "aside" as const } : {}),
    ...(x.section?.length ? { sections: x.section.map(fromFhirSection) } : {}),
  };
}
export const fhirSections = (sections: Section[]) => sections.filter((s) => s.title || s.markdown.trim() || s.sections?.length).map(toFhirSection);

const markdownOf = (x: any): string => (x.extension || []).find((e: any) => e.url === EXT_PAGE.markdown)?.valueMarkdown ?? "";
/**
 * (Re)generate the narratives of a Composition from its Markdown (the proxy stamps this on every
 * write): each section's own text, and the Composition's text = the whole page (title, then every
 * section's heading and paragraphs), so `Composition?_text=<word>` finds a word anywhere in the page
 * (a draft: one line, see below).
 */
export function withNarrative(c: any): any {
  const fix = (x: any): any => ({
    ...x,
    text: narrative(markdownOf(x), x.title ?? ""),
    ...(x.section ? { section: x.section.map(fix) } : {}),
  });
  const blocks = (xs: any[], level: number): Block[] =>
    (xs || []).flatMap((x) => [[Math.min(level, 6), x.title ?? ""] as Block, ...paragraphs(markdownOf(x)), ...blocks(x.section, level + 1)]);
  // A page's shared draft (saved about once a second while people type) gets a one-line narrative, not
  // the whole page: that text exists for full-text search, which shows only published pages, and HAPI
  // parses, serialises and indexes a narrative on every save and read. Publishing writes the page with
  // its whole-page narrative. Each section keeps its own narrative either way.
  const text = isDraft(c) ? narrativeOf([[1, c.title ?? ""], [0, "Unpublished draft of this page; the text is in its sections."]]) : narrativeOf([[1, c.title ?? ""], ...blocks(c.section, 2)], "(empty)");
  return { ...c, text, ...(c.section ? { section: c.section.map(fix) } : {}) };
}

export function meetingOf(c: any): Meeting | undefined {
  const zone = c.extension?.find((e: any) => e.url === EXT_PAGE.meetingZone)?.valueString;
  const series = c.event?.[0]?.code?.[0]?.text;
  const day = c.event?.[0]?.period?.start;
  return typeof zone === "string" && typeof series === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day) ? { zone, series, day } : undefined;
}

export function compositionToPage(c: any): Page {
  const ext = (url: string) => (c.extension || []).find((e: any) => e.url === url);
  const attester = (c.attester || []).find((a: any) => a.mode === "official");
  return {
    id: c.id, versionId: c.meta?.versionId, title: c.title ?? "", type: pageTypeOf(c) ?? "wiki-page",
    home: (c.category || []).some((cc: any) => code(cc) === "home"),
    status: c.status, space: refId(c.subject?.reference, "Group"),
    sections: (c.section || []).map(fromFhirSection), meeting: meetingOf(c),
    parent: refId(ext(EXT_PAGE.parent)?.valueReference?.reference, "Composition"),
    order: ext(EXT_PAGE.order)?.valueDecimal,
    fromTemplate: ext(EXT_PAGE.fromTemplate)?.valueUri,
    draftOf: refId(ext(EXT_PAGE.draftOf)?.valueReference?.reference, "Composition"),
    authors: (c.author || []).map((a: any) => refId(a.reference, "Practitioner")).filter(Boolean),
    publishedBy: refId(attester?.party?.reference, "Practitioner"), published: attester?.time,
    changeSummary: ext(EXT_PAGE.summary)?.valueString,
    date: c.date, lastUpdated: c.meta?.lastUpdated, raw: c,
  };
}

export interface NewPage {
  structured?: StructuredData | null;
  id?: string; title: string; space: string; type?: PageType; home?: boolean; sections: Section[];
  parent?: string; order?: number; fromTemplate?: string; meeting?: Meeting; author?: string; date?: string;
}
/** A new page (status final). The proxy stamps author, attester, date and the narrative. */
export function pageComposition(p: NewPage): any {
  const extension = [
    ...(p.parent ? [{ url: EXT_PAGE.parent, valueReference: { reference: `Composition/${p.parent}` } }] : []),
    ...(p.order != null ? [{ url: EXT_PAGE.order, valueDecimal: p.order }] : []),
    ...(p.meeting ? [{ url: EXT_PAGE.meetingZone, valueString: p.meeting.zone }] : []),
    ...(p.fromTemplate ? [{ url: EXT_PAGE.fromTemplate, valueUri: p.fromTemplate }] : []),
  ];
  const date = p.date ?? new Date().toISOString();
  const section = fhirSections(p.sections);
  return withNarrative({
    resourceType: "Composition", ...(p.id ? { id: p.id } : {}),
    ...(extension.length ? { extension } : {}),
    ...(p.meeting ? { event: [{ code: [{ text: p.meeting.series }], period: { start: p.meeting.day } }] } : {}),
    status: "final",
    type: { coding: [{ system: CS_WIKI, code: p.type ?? "wiki-page", display: p.type === "wiki-template" ? "Wiki page template" : "Wiki page" }] },
    ...(p.home ? { category: [{ coding: [{ system: CS_WIKI, code: "home", display: "Space home page" }] }] } : {}),
    subject: { reference: `Group/${p.space}` },
    date,
    author: [{ reference: `Practitioner/${p.author ?? "unknown"}` }],
    title: p.title,
    ...(p.author ? { attester: [{ mode: "official", time: date, party: { reference: `Practitioner/${p.author}` } }] } : {}),
    ...(section.length ? { section } : {}),
  });
}

/** What a draft holds that publishing copies into the page: title, sections, place in the tree. */
export interface PageContent { structured?: StructuredData | null; title: string; sections: Section[]; parent?: string; order?: number }
const TREE_EXTS = [EXT_PAGE.parent, EXT_PAGE.order];
/** Preserve non-editor fields (anchors, imported extensions, codings) on
 * sections when rebuilding the Markdown projection. Reuse whole subtrees for
 * unchanged sections. A custom subtree that cannot be identified is protected
 * rather than silently detached from its content by the next autosave. */
function preserveSections(before: any[], after: any[]): any[] {
  // Attendance entries are generated by the proxy from the current roll.
  before=before.map(s=>{
    if(!s.entry?.some((e:any)=>e.reference?.startsWith("QuestionnaireResponse/roll-")))return s;
    const {entry,...rest}=s;
    const keep=entry.filter((e:any)=>!e.reference?.startsWith("QuestionnaireResponse/roll-"));
    return keep.length?{...rest,entry:keep}:rest;
  });
  const remaining = new Set(before);
  const sameTitle = (x: any, y: any) => x.title === y.title;
  const unknown = (x: any): boolean => Boolean(
    Object.keys(x).some((k) => !["title", "text", "extension", "code", "section"].includes(k)) ||
    x.extension?.some((e: any) => e.url !== EXT_PAGE.markdown && e.url !== EXT_PAGE.sectionDisplay) ||
    x.code?.coding?.some((c: any) => c.system !== CS_WIKI) || x.section?.some(unknown)
  );
  if (!before.some(unknown)) return after;
  const result = after.map((next, i) => {
    const match = [...remaining].find((v) => sameTitle(v, next) && markdownOf(v) === markdownOf(next))
      ?? [...remaining].find((v) => sameTitle(v, next))
      ?? (before.length === after.length && remaining.has(before[i]) && markdownOf(before[i]) === markdownOf(next) ? before[i] : undefined);
    if (!match) return next;
    remaining.delete(match);
    const extra = (match.extension || []).filter((e: any) => e.url !== EXT_PAGE.markdown && e.url !== EXT_PAGE.sectionDisplay);
    const { extension, title, text, code, section, ...other } = match;
    const children = preserveSections(section || [], next.section || []);
    const out = { ...other, ...next };
    if (extra.length) out.extension = [...(next.extension || []), ...extra];
    if (code && sameTitle(match, next)) out.code = code;
    if (children.length) out.section = children;
    return out;
  });
  if ([...remaining].some(unknown)) {
    throw new Error("This edit removes a section with extra FHIR metadata. Restore that heading or copy your text before closing.");
  }
  return result;
}
function setContent(c: any, x: PageContent, original = c.section) {
  const extension = [
    ...(c.extension || []).filter((e: any) => !TREE_EXTS.includes(e.url)),
    ...(x.parent ? [{ url: EXT_PAGE.parent, valueReference: { reference: `Composition/${x.parent}` } }] : []),
    ...(x.order != null ? [{ url: EXT_PAGE.order, valueDecimal: x.order }] : []),
  ];
  const { extension: _e, section: _s, ...rest } = c;
  const section = preserveSections(original || [], fhirSections(x.sections));
  const out = withNarrative({ ...rest, ...(extension.length ? { extension } : {}), title: x.title, ...(section.length ? { section } : {}) });
  return x.structured === undefined ? out : applyData(out,x.structured);
}
export const contentOf = (p: Page): PageContent => ({ structured:dataOn(p.raw)??null, title: p.title, sections: p.sections, parent: p.parent, order: p.order });

/** A draft of `page` holding `content` (a new draft, or `current` with new content). */
export function draftComposition(page: any, content: PageContent, current?: any): any {
  const base = current ?? {
    ...page, id: draftIdOf(page.id), status: "preliminary",
    extension: [...(page.extension || []).filter((e: any) => e.url !== EXT_PAGE.draftOf), { url: EXT_PAGE.draftOf, valueReference: { reference: `Composition/${page.id}` } }],
  };
  const { meta: _m, attester: _a, ...rest } = base;
  return setContent(rest, content);
}

/**
 * The page's next version from its draft (the proxy's $publish): the draft's title, sections and
 * place in the tree; status amended; author = the page's authors plus the draft's contributors;
 * attester = the publisher, now.
 */
export function publishedFrom(page: any, draft: any, publisher: string, now = new Date().toISOString(), summary?: string): any {
  const d = compositionToPage(draft);
  const authors = [...new Set([...(page.author || []), ...(draft.author || [])].map((a: any) => a.reference).filter(Boolean).concat(`Practitioner/${publisher}`))];
  const { meta: _m, ...rest } = page;
  return setContent({
    ...rest, status: page.status === "preliminary" ? "final" : "amended", date: now, author: authors.map((reference) => ({ reference })),
    extension: [
      ...(page.extension || []).filter((e: any) => e.url !== EXT_PAGE.summary),
      ...(summary?.trim() ? [{ url: EXT_PAGE.summary, valueString: summary.trim().slice(0, 240) }] : []),
    ],
    attester: [{ mode: "official", time: now, party: { reference: `Practitioner/${publisher}` } }],
  }, contentOf(d), draft.section || []);
}

// ---------- reading coded sections ----------
export const sectionOf = (p: { sections: Section[] }, c: SectionCode) => p.sections.find((s) => s.code === c);
/** The named entries of a list section (roles, scenarios): their titles, without empty ones. */
export const entryNames = (s?: Section) => (s?.sections || []).map((x) => (x.title ?? "").trim()).filter(Boolean);

/** The top-level items of a Markdown list: the first line of each, and the indented lines under it. */
export function listItems(md?: string): { text: string; more: string }[] {
  const out: { text: string; more: string[] }[] = [];
  for (const line of stripHints(md ?? "").split("\n")) {
    const m = /^[-*+]\s+(.*)$/.exec(line);
    if (m) out.push({ text: m[1].trim(), more: [] });
    else if (out.length && line.trim()) out[out.length - 1].more.push(line.replace(/^\s{2,4}/, ""));
  }
  return out.map((x) => ({ text: x.text, more: x.more.join("\n") }));
}
