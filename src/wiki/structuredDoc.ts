// Native Yjs Y.Map("fields") + nested Y.Text helpers for structured wiki pages.
// Separated from src/wiki/structured.ts so pure structured-page helpers (used by
// src/wiki/model.ts and the cold client shell) never pull yjs (~70 kB) into index.html.
import * as Y from "yjs";
import { keptEntries, merge3, mergeAnswers, threeWay, type Edit } from "./merge";
import { markdownToSections, type Section } from "./model";
import type { SerializedFields } from "./recovery";
import {
  answersById,
  isProse,
  makeStructuredItem,
  readingMarkdown,
  showStructured,
  structuredContent,
  type StructuredData,
  type StructuredField,
  type StructuredSnapshot,
} from "./structured";

/** A field as the Y.Doc describes it. `repeats` is the form's, when the seeder could read the form. */
export type FieldSpec = StructuredField & { repeats?: boolean };
/** The fields of a structured page at one moment, by linkId. */
export type FieldSnapshot = Map<string, SerializedFields[string]>;

/**
 * A typed field's answers, whichever way the doc holds them. A field that can repeat is a Y.Array,
 * one element per answer, so answers that two people add at the same moment are both kept. A field
 * with one answer is a plain array replaced whole, so two people's choices never end up side by side.
 * Every stored answer is returned: how many belong there is settled when answers are set (setAnswers).
 */
export function answersOf(raw: unknown): any[] {
  const list = raw instanceof Y.Array ? raw.toArray() : Array.isArray(raw) ? raw : [];
  try {
    return structuredClone(list);
  } catch {
    return [];
  }
}

/** A live typed field's answers, by linkId. */
export const fieldAnswers = (ydoc: Y.Doc, linkId: string): any[] =>
  answersOf(ydoc.getMap("fields").get(linkId));

/**
 * Stable row keys for a repeating field's inputs: an answer keeps its key when others are added or
 * removed around it, so a person goes on typing in the same one.
 */
export function rowKeys(was: { key: number; json: string }[], now: string[], fresh: () => number): { key: number; json: string }[] {
  const kept = new Map(keptEntries(was.map((r) => r.json), now).map(([a, b]) => [b, was[a].key]));
  return now.map((json, i) => ({ json, key: kept.get(i) ?? fresh() }));
}

/**
 * Set a live typed field's answers. Only the answers that differ are removed or inserted, so this
 * merges with what someone else adds or removes at the same time.
 */
export function setAnswers(ydoc: Y.Doc, linkId: string, next: any[]): void {
  const fieldsMap = ydoc.getMap("fields");
  ydoc.transact(() => {
    const raw = fieldsMap.get(linkId);
    const repeats = fieldRepeats(ydoc).get(linkId);
    // Without the form, a yes/no question that holds at most one answer is taken to have one.
    const either = [...answersOf(raw), ...next];
    const yesNo = next.length <= 1 && either.length - next.length <= 1 && either.length > 0 &&
      either.every((a) => typeof a?.valueBoolean === "boolean");
    const one = repeats === undefined ? yesNo : !repeats;
    if (one || !(raw instanceof Y.Array)) {
      fieldsMap.set(linkId, one ? structuredClone(next) : Y.Array.from(structuredClone(next)));
      return;
    }
    const was = raw.toArray().map((a) => JSON.stringify(a));
    const now = next.map((a) => JSON.stringify(a));
    // From the end, so that earlier positions stay valid.
    let i = was.length, j = now.length;
    for (const [a, b] of [...keptEntries(was, now).reverse(), [-1, -1]]) {
      if (i > a + 1) raw.delete(a + 1, i - a - 1);
      if (j > b + 1) raw.insert(a + 1, structuredClone(next.slice(b + 1, j)));
      i = a;
      j = b;
    }
  });
}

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
    const form = new Map<string, boolean>((data.schema?.item ?? []).map((f: any) => [f.linkId, f.repeats === true]));
    for (const i of data.qr.item ?? []) {
      const many = repeats[i.linkId] ?? form.get(i.linkId);
      const f: FieldSpec = {
        linkId: i.linkId,
        text: i.text ?? i.linkId,
        prose: isProse(i),
        ...(typeof many === "boolean" ? { repeats: many } : {}),
      };
      fieldSpecs.push(f);
      if (f.prose) {
        const ytext = new Y.Text();
        const initial = i.answer?.[0]?.valueString ?? "";
        if (initial) ytext.insert(0, initial);
        fieldsMap.set(f.linkId, ytext);
      } else {
        const initial = structuredClone(i.answer ?? []);
        fieldsMap.set(f.linkId, many === false ? initial : Y.Array.from(initial));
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
 * Merge what `theirs` changed relative to `base` into a live doc's fields. Returns whether any changed.
 * Where both changed a field with one answer, `theirs` wins, unless `keepLive`.
 */
export function mergeFields(ydoc: Y.Doc, base: FieldSnapshot | undefined, theirs: FieldSnapshot, keepLive = false): boolean {
  const live = snapshotFields(ydoc);
  const repeats = fieldRepeats(ydoc);
  let changed = false;
  ydoc.transact(() => {
    for (const [linkId, { prose, value }] of theirs) {
      const field = live?.get(linkId);
      if (field?.prose !== prose) continue;
      const was = base?.get(linkId)?.value;
      if (prose) {
        const text = ydoc.getMap("fields").get(linkId);
        const edits = threeWay(typeof was === "string" ? was : "", field.value as string, value as string);
        if (!edits.length || !(text instanceof Y.Text)) continue;
        applyToText(text, edits);
      } else {
        const prior = Array.isArray(was) ? was : [], ours = field.value as any[], next = value as any[];
        const merged = keepLive
          ? mergeAnswers(prior, next, ours, repeats.get(linkId))
          : mergeAnswers(prior, ours, next, repeats.get(linkId));
        if (JSON.stringify(merged) === JSON.stringify(ours)) continue;
        setAnswers(ydoc, linkId, merged);
      }
      changed = true;
    }
  });
  return changed;
}

/**
 * Merge what `theirs` changed relative to `base` into a live structured doc: prose, typed answers
 * and the Markdown before and after the form. The doc's own value wins a scalar conflict.
 */
export function mergeIntoStructuredDoc(ydoc: Y.Doc, base: StructuredSnapshot, theirs: StructuredSnapshot, origin: string): void {
  const meta = ydoc.getMap("structured");
  ydoc.transact(() => {
    for (const side of ["before", "after"] as const) {
      const cur = typeof meta.get(side) === "string" ? (meta.get(side) as string) : "";
      const merged = merge3(base[side], cur, theirs[side]);
      if (merged !== cur) meta.set(side, merged);
    }
    mergeFields(ydoc, fieldsOf(base.data), fieldsOf(theirs.data), true);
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
      setAnswers(ydoc, linkId, value);
    }
  });
}

const fieldsOf = (data: StructuredData): FieldSnapshot => {
  const answers = answersById(data);
  return new Map((data.qr.item ?? []).map((i: any) => {
    const prose = isProse(i), answer = answers.get(i.linkId)!;
    return [i.linkId, { prose, value: prose ? answer[0]?.valueString ?? "" : answer }];
  }));
};
/** A structured doc's fields, to compare or merge with later (undefined: it isn't structured). */
export function snapshotFields(ydoc: Y.Doc): FieldSnapshot | undefined {
  const read = readStructuredDoc(ydoc);
  return read && fieldsOf(read.data);
}

/** Read StructuredData directly from Y.Map("structured") + Y.Map("fields") without regex/HTML markers. */
export function readStructuredDoc(
  ydoc: Y.Doc,
): StructuredSnapshot | undefined {
  const meta = ydoc.getMap("structured");
  const form = meta.get("form");
  const canonical = meta.get("canonical");
  const fieldSpecs = meta.get("fieldSpecs");
  if (typeof form !== "string" || typeof canonical !== "string" || !Array.isArray(fieldSpecs)) {
    return undefined;
  }
  const fieldsMap = ydoc.getMap("fields");
  const items = (fieldSpecs as unknown[])
    .filter((f): f is FieldSpec => Boolean(f && typeof f === "object" && typeof (f as any).linkId === "string" && (f as any).linkId.length > 0))
    .map((f) => {
      const raw = fieldsMap.get(f.linkId);
      if (f.prose) {
        const str = raw instanceof Y.Text ? raw.toString() : typeof raw === "string" ? raw : "";
        return makeStructuredItem(f, str ? [{ valueString: str }] : []);
      }
      return makeStructuredItem(f, answersOf(raw));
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
