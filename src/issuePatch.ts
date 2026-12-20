// Field intents for issues (docs/realtime-design.md section 4): an edit to one issue field
// becomes a minimal patch of the Task instead of a PUT of the whole resource.
//  - Single-value fields (status, assignee, priority, type, summary, description, parent, due,
//    points) are a JSON Patch that first `test`s the elements as the user saw them,
//    so a change someone else made in between is a 409, never silently overwritten. Different
//    fields touch different elements, so two people editing different fields never conflict.
//  - Set-like fields (labels, links) are a FHIRPath Patch: add an element, or delete the one
//    matching by value. Neither depends on what else is there, so they never conflict.
//  - Bulk edits overwrite the chosen fields on every selected issue (the user did not look at
//    each value), as FHIRPath Patch entries in one transaction.
// Pure apart from the model: used by the store and by the unit tests.
import { CS_LABEL, EXT, fieldExtension, issueToTask, linkRef, stateOf, type Issue, type IssueLink, type Tracker } from "./model";
import { deepEqual, extensionParts, fhirPathPatch, fpOp, fpString, ptr, type JsonPatchOp } from "./patch";

export type IssueField = "status" | "summary" | "description" | "type" | "priority" | "assignee" | "parent" | "due" | "points" | "space";

/** Which intent an Issue property belongs to (labels and links are set operations, handled apart). */
export const FIELD_OF: Partial<Record<keyof Issue, IssueField>> = {
  status: "status", done: "status", resolution: "status", resolved: "status", summary: "summary", description: "description", type: "type",
  priority: "priority", assignee: "assignee", parent: "parent", due: "due", points: "points", space: "space",
};
/** Field -> the top-level Task elements it is stored in. */
const TOP: Partial<Record<IssueField, string[]>> = {
  status: ["status", "businessStatus", "statusReason", "executionPeriod"], summary: ["description"], description: ["note"], type: ["code"],
  priority: ["priority"], assignee: ["owner"], parent: ["partOf"], due: ["restriction"],
};
/** Field -> the single-valued extension it is stored in. */
const EXT_OF: Partial<Record<IssueField, string>> = { points: EXT.points, space: EXT.issueSpace };
/** Display names, matching the History tab's ("Lloyd changed Status to Done"). */
export const FIELD_LABEL: Record<IssueField, string> = {
  status: "Status", summary: "Summary", description: "Description", type: "Type", priority: "Priority", assignee: "Assignee",
  parent: "Parent", due: "Due date", points: "Story points", space: "Space",
};
/** FHIR datatype of each top-level element, for FHIRPath Patch values. */
const TYPE_OF: Record<string, string> = {
  status: "Code", businessStatus: "CodeableConcept", statusReason: "CodeableConcept", executionPeriod: "Period", description: "String",
  note: "Annotation", code: "CodeableConcept", priority: "Code", owner: "Reference", partOf: "Reference", lastModified: "DateTime",
};

/** What the user saw of a field, comparable across versions. */
export function seenValue(f: IssueField, i: Issue): string {
  if (f === "status") return `${i.status}:${i.resolution ?? ""}`;
  const v = (i as any)[f];
  return JSON.stringify(v === "" ? null : v ?? null);
}

/** The fields an edit touches: those whose value differs from the issue as seen. */
export function changedFields(seen: Issue, next: Issue): IssueField[] {
  const all = [...new Set(Object.values(FIELD_OF))] as IssueField[];
  return all.filter((f) => seenValue(f, seen) !== seenValue(f, next));
}

/**
 * Apply an edit to an issue. Moving into a done state of its tracker sets resolved and a
 * resolution (the one given, else the tracker's first); moving out of one clears both.
 */
export function applyEdit(i: Issue, patch: Partial<Issue>, me: string, now: string, tr: Tracker): Issue {
  const next: Issue = { ...i, ...patch, updated: now, modifiedBy: me };
  if (patch.status) {
    const done = stateOf(tr, patch.status)?.category === "done";
    next.done = done;
    if (done) { next.resolved = i.done ? i.resolved ?? now : now; next.resolution = patch.resolution ?? (i.done ? i.resolution : undefined) ?? tr.resolutions[0]?.code; }
    else { next.resolved = undefined; next.resolution = undefined; }
  }
  return next;
}

/**
 * JSON Patch for single-value fields, against `raw` (the Task version it will be applied to):
 * `test` every element of those fields as it is in `raw`, then set them as in `next`. Extension
 * fields are addressed by index, guarded by a test of the whole element. lastModified is set
 * without a test (every write changes it).
 */
export function fieldPatch(raw: any, next: Issue, fields: IssueField[], now: string, tr: Tracker): JsonPatchOp[] {
  const t = issueToTask({ ...next, raw }, tr);
  const tests: JsonPatchOp[] = [], sets: JsonPatchOp[] = [], removes: number[] = [], appends: any[] = [];
  const exts: any[] = raw.extension || [];
  for (const f of fields) {
    for (const k of TOP[f] ?? []) {
      const old = raw[k], neu = t[k];
      if (deepEqual(old, neu)) continue;
      if (old !== undefined) tests.push({ op: "test", path: ptr(k), value: old });
      if (neu === undefined) sets.push({ op: "remove", path: ptr(k) });
      else sets.push({ op: old === undefined ? "add" : "replace", path: ptr(k), value: neu });
    }
    const url = EXT_OF[f];
    if (url) {
      const ix = exts.findIndex((e) => e.url === url);
      const old = exts[ix], neu = (t.extension || []).find((e: any) => e.url === url);
      if (deepEqual(old, neu)) continue;
      if (old) {
        tests.push({ op: "test", path: ptr("extension", ix), value: old });
        if (neu) sets.push({ op: "replace", path: ptr("extension", ix), value: neu });
        else removes.push(ix);
      } else appends.push(neu);
    }
  }
  if (!tests.length && !sets.length && !removes.length && !appends.length) return [];
  const ops = [...tests, ...sets, ...removes.sort((a, b) => b - a).map((ix): JsonPatchOp => ({ op: "remove", path: ptr("extension", ix) }))];
  if (appends.length) {
    if (exts.length - removes.length > 0) ops.push(...appends.map((v): JsonPatchOp => ({ op: "add", path: "/extension/-", value: v })));
    else ops.push({ op: "add", path: "/extension", value: appends });
  }
  ops.push({ op: "add", path: "/lastModified", value: now });
  return ops;
}

const labelExt = (code: string) => ({ url: EXT.label, valueCoding: { system: CS_LABEL, code } });
const linkExt = (l: IssueLink) => ({ url: EXT.link, extension: [{ url: "type", valueCode: l.type }, { url: "target", valueReference: { reference: linkRef(l.target) } }] });
const labelPath = (code: string) => `Task.extension.where(url = ${fpString(EXT.label)} and valueCoding.code = ${fpString(code)})`;
const linkPath = (l: IssueLink) => `Task.extension.where(url = ${fpString(EXT.link)} and extension.where(url = 'type').value = ${fpString(l.type)} and extension.where(url = 'target').value.reference = ${fpString(linkRef(l.target))})`;
const sameLink = (a: IssueLink, b: IssueLink) => a.type === b.type && linkRef(a.target) === linkRef(b.target);

/** `fields`: the custom fields whose values changed, with their new values (a field is replaced whole). */
export interface SetChange {
  addLabels: string[];
  removeLabels: string[];
  addLinks: IssueLink[];
  removeLinks: IssueLink[];
  fields?: Record<string, string[]>;
  /** Existing values per changed custom field (so multi-valued fields are deleted one-by-one without multi-match error). */
  removeFields?: Record<string, string[]>;
}
export function setChanges(seen: Issue, next: Issue): SetChange {
  const fields: Record<string, string[]> = {};
  const removeFields: Record<string, string[]> = {};
  for (const k of new Set([...Object.keys(seen.fields ?? {}), ...Object.keys(next.fields ?? {})])) {
    const prev = seen.fields?.[k] ?? [];
    const cur = next.fields?.[k] ?? [];
    if (JSON.stringify(prev) !== JSON.stringify(cur)) {
      fields[k] = cur;
      removeFields[k] = prev;
    }
  }
  return {
    fields,
    removeFields,
    addLabels: next.labels.filter((l) => !seen.labels.includes(l)),
    removeLabels: seen.labels.filter((l) => !next.labels.includes(l)),
    addLinks: next.links.filter((l) => !seen.links.some((x) => sameLink(x, l))),
    removeLinks: seen.links.filter((l) => !next.links.some((x) => sameLink(x, l))),
  };
}
const fieldPath = (key: string) => `Task.extension.where(url = ${fpString(EXT.issueField)} and extension.where(url = 'key').value = ${fpString(key)})`;

/**
 * FHIRPath Patch operations for label and link changes (by value, so they never conflict) and for
 * custom fields (each changed field replaced whole: the last writer wins).
 */
export function setOps(c: SetChange, tr?: Tracker): any[] {
  const fieldOps = Object.entries(c.fields ?? {}).flatMap(([k, vs]) => {
    const def = tr?.fields.find((f) => f.key === k) ?? { key: k, type: "text" as const };
    if (!c.removeFields || !(k in c.removeFields)) {
      throw new Error(`setOps requires removeFields["${k}"] (use setChanges(seen, next)) so multi-valued fields are replaced losslessly`);
    }
    const existingCount = c.removeFields[k].length;
    const deletes = Array.from({ length: existingCount }, () => fpOp("delete", `${fieldPath(k)}.first()`));
    return [...deletes, ...vs.filter((v) => v.trim()).map((v) => fpOp("add", "Task", { name: "extension", parts: extensionParts(fieldExtension(def, v)) }))];
  });
  return [
    ...fieldOps,
    ...c.removeLabels.map((l) => fpOp("delete", labelPath(l))),
    ...c.removeLinks.map((l) => fpOp("delete", linkPath(l))),
    ...c.addLabels.map((l) => fpOp("add", "Task", { name: "extension", parts: extensionParts(labelExt(l)) })),
    ...c.addLinks.map((l) => fpOp("add", "Task", { name: "extension", parts: extensionParts(linkExt(l)) })),
  ];
}

/** FHIRPath Patch operations that overwrite single-value fields with their values in `next` (no preconditions). */
export function overwriteOps(next: Issue, fields: IssueField[], tr: Tracker): any[] {
  const t = issueToTask(next, tr);
  const ops: any[] = [];
  for (const f of fields) {
    for (const k of TOP[f] ?? []) {
      ops.push(fpOp("delete", `Task.${k}`));
      const v = t[k];
      if (v === undefined) continue;
      if (k === "restriction") ops.push(fpOp("add", "Task", { name: k, parts: [{ name: "period", valuePeriod: v.period }] }));
      else for (const x of Array.isArray(v) ? v : [v]) ops.push(fpOp("add", "Task", { name: k, value: [TYPE_OF[k], x] }));
    }
    const url = EXT_OF[f];
    if (url) {
      ops.push(fpOp("delete", `Task.extension.where(url = ${fpString(url)})`));
      const e = (t.extension || []).find((x: any) => x.url === url);
      if (e) ops.push(fpOp("add", "Task", { name: "extension", parts: extensionParts(e) }));
    }
  }
  return ops;
}

/** Every patch from the app also sets Task.lastModified (the issue's "Updated"). */
export const touchOps = (now: string) => [fpOp("delete", "Task.lastModified"), fpOp("add", "Task", { name: "lastModified", value: ["DateTime", now] })];

/** A FHIRPath Patch for one issue: overwrite `fields`, apply label/link changes, touch lastModified. */
export function bulkPatch(seen: Issue, next: Issue, fields: IssueField[], now: string, tr: Tracker) {
  return fhirPathPatch([...overwriteOps(next, fields, tr), ...setOps(setChanges(seen, next), tr), ...touchOps(now)]);
}

/** Remove every link that points at `target` (a deleted issue), by value. */
export function unlinkPatch(src: Issue, target: string, now: string) {
  return fhirPathPatch([...setOps({ addLabels: [], removeLabels: [], addLinks: [], removeLinks: src.links.filter((l) => linkRef(l.target) === linkRef(target)) }), ...touchOps(now)]);
}
