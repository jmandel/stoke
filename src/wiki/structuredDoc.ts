// Native Yjs Y.Map("fields") + nested Y.Text helpers for structured wiki pages.
// Separated from src/wiki/structured.ts so pure structured-page helpers (used by
// src/wiki/model.ts and the cold client shell) never pull yjs (~70 kB) into index.html.
import * as Y from "yjs";
import { applyEdits, mergeAnswers, threeWay, type Edit } from "./merge";
import { markdownToSections, type Section } from "./model";
import {
  makeStructuredItem,
  readingMarkdown,
  richFieldUrl,
  showStructured,
  structuredContent,
  type StructuredData,
  type StructuredField,
} from "./structured";

/** A field as the Y.Doc describes it. `repeats` is the form's, when the seeder could read the form. */
export type FieldSpec = StructuredField & { repeats?: boolean };
/** A structured page's content at one version: its answers and the Markdown around the form. */
export interface StructuredSnapshot { data: StructuredData; before: string; after: string }

/** Populate a Y.Doc with native Y.Map("fields") + nested Y.Text entries for a structured page. */
export function seedStructuredDoc(
  ydoc: Y.Doc,
  data: StructuredData,
  surrounding: { before?: string; after?: string } = {},
  repeats: Record<string, boolean> = {},
): void {
  ydoc.transact(() => {
    const meta = ydoc.getMap("structured");
    const fieldsMap = ydoc.getMap("fields");
    const fieldSpecs: FieldSpec[] = [];
    for (const i of data.qr.item ?? []) {
      const f: FieldSpec = {
        linkId: i.linkId,
        text: i.text ?? i.linkId,
        prose: Boolean(i.extension?.some((e: any) => e.url === richFieldUrl)),
        ...(typeof repeats[i.linkId] === "boolean" ? { repeats: repeats[i.linkId] } : {}),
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

/** Apply threeWay's edits to a Y.Text (call inside a transaction). */
export function applyToText(t: Y.Text, edits: Edit[]) {
  for (const e of edits) {
    if (e.to > e.from) t.delete(e.from, e.to - e.from);
    if (e.insert) t.insert(e.from, e.insert);
  }
}

/** Whether each field repeats, where the seeder knew. */
export function fieldRepeats(ydoc: Y.Doc): Map<string, boolean | undefined> {
  const specs = ydoc.getMap("structured").get("fieldSpecs");
  return new Map((Array.isArray(specs) ? (specs as FieldSpec[]) : []).map((f) => [f?.linkId, f?.repeats]));
}

/**
 * Merge what `theirs` changed relative to `base` into a live structured doc: prose, typed answers
 * and the Markdown before and after the form. The doc's own value wins a scalar conflict.
 */
export function mergeIntoStructuredDoc(ydoc: Y.Doc, base: StructuredSnapshot, theirs: StructuredSnapshot, origin: string): void {
  const answers = (d: StructuredData) => new Map<string, any[]>((d.qr.item ?? []).map((i: any) => [i.linkId, i.answer ?? []]));
  const was = answers(base.data), next = answers(theirs.data);
  const repeats = fieldRepeats(ydoc);
  const fieldsMap = ydoc.getMap("fields");
  const meta = ydoc.getMap("structured");
  ydoc.transact(() => {
    for (const side of ["before", "after"] as const) {
      const cur = typeof meta.get(side) === "string" ? (meta.get(side) as string) : "";
      const merged = applyEdits(cur, threeWay(base[side], cur, theirs[side]));
      if (merged !== cur) meta.set(side, merged);
    }
    for (const [linkId, answer] of next) {
      const raw = fieldsMap.get(linkId);
      const prior = was.get(linkId) ?? [];
      if (raw instanceof Y.Text) {
        applyToText(raw, threeWay(prior[0]?.valueString ?? "", raw.toString(), answer[0]?.valueString ?? ""));
      } else if (Array.isArray(raw)) {
        const merged = mergeAnswers(prior, answer, raw, repeats.get(linkId));
        if (JSON.stringify(merged) !== JSON.stringify(raw)) fieldsMap.set(linkId, merged);
      }
    }
  }, origin);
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
  const items = (fieldSpecs as unknown[])
    .filter((f): f is StructuredField => Boolean(f && typeof f === "object" && typeof (f as any).linkId === "string" && (f as any).linkId.length > 0))
    .map((f) => {
      const raw = fieldsMap.get(f.linkId);
      if (f.prose) {
        const str = raw instanceof Y.Text ? raw.toString() : typeof raw === "string" ? raw : "";
        return makeStructuredItem(f, str ? [{ valueString: str }] : []);
      }
      let ans: any[] = [];
      if (Array.isArray(raw)) {
        try { ans = structuredClone(raw); } catch { ans = []; }
      }
      return makeStructuredItem(f, ans);
    });
  const schema = meta.get("schema");
  let clonedSchema: any;
  if (schema !== undefined) {
    try { clonedSchema = structuredClone(schema); } catch { clonedSchema = undefined; }
  }
  const data: StructuredData = {
    form,
    ...(clonedSchema ? { schema: clonedSchema } : {}),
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
      sections: markdownToSections(native.before + showStructured(native.data) + native.after),
      structured: native.data,
    };
  }
  return structuredContent(ydoc.getText("markdown").toString());
}

/** Render readable preview/diff markdown directly from native Y.Map("fields") without touching markerText. */
export function readableStructuredDoc(ydoc: Y.Doc): string | undefined {
  const native = readStructuredDoc(ydoc);
  if (!native) return undefined;
  return native.before + readingMarkdown(native.data) + native.after;
}
