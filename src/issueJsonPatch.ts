// Pure RFC 6902 JSON Patch builders for standard FHIR PATCH Task/<id>.
// Preserves all untouched Task extensions, notes, metadata, and workflow state.
import { COMMUNITY, CS_ISSUE_TYPE, EXT, issueToTask, type Issue, type Tracker } from "./model";
import type { JsonPatchOp } from "./patch";

/** Build a 1-op JSON Patch that sets, changes, or clears COMMUNITY.responsibleUnit on a Task. */
export function buildUnitPatch(rawTask: any, nextUnit: string | undefined): JsonPatchOp[] {
  const exts: any[] = Array.isArray(rawTask?.extension) ? rawTask.extension : [];
  const idx = exts.findIndex((e) => e?.url === COMMUNITY.responsibleUnit);
  if (!nextUnit) {
    return idx >= 0 ? [{ op: "remove", path: `/extension/${idx}` }] : [];
  }
  const value = { url: COMMUNITY.responsibleUnit, valueReference: { reference: nextUnit } };
  if (idx >= 0) return [{ op: "replace", path: `/extension/${idx}`, value }];
  if (!Array.isArray(rawTask?.extension)) return [{ op: "add", path: "/extension", value: [value] }];
  return [{ op: "add", path: "/extension/-", value }];
}

/** True when Task.note[0] can be safely cleared without losing other notes or annotation metadata. */
export function canClearDescription(rawTask: any): boolean {
  const notes = rawTask?.note;
  if (!Array.isArray(notes) || notes.length !== 1) return false;
  const keys = Object.keys(notes[0] ?? {});
  return keys.length === 1 && keys[0] === "text";
}

/** Build a minimal RFC 6902 JSON Patch transforming `before` into `after` while preserving untouched Task data. */
export function buildTaskPatch(before: Issue, after: Issue, tracker: Tracker): JsonPatchOp[] {
  const raw = before.raw ?? {};
  const ops: JsonPatchOp[] = [];

  if (before.summary !== after.summary) {
    ops.push({ op: raw.description !== undefined ? "replace" : "add", path: "/description", value: after.summary });
  }

  if (before.description !== after.description) {
    const notes: any[] = Array.isArray(raw.note) ? raw.note : [];
    if (!after.description) {
      if (canClearDescription(raw)) {
        ops.push({ op: "remove", path: "/note" });
      } else {
        throw Error("This issue has additional notes or metadata, so its description cannot be cleared completely.");
      }
    } else if (notes.length) {
      ops.push({ op: "replace", path: "/note/0/text", value: after.description });
    } else {
      ops.push({ op: "add", path: "/note", value: [{ text: after.description }] });
    }
  }

  if (before.type !== after.type) {
    const typeName = tracker.types.find((t) => t.code === after.type)?.name;
    const otherCodings = (raw.code?.coding ?? []).filter((c: any) => c?.system !== CS_ISSUE_TYPE);
    const coding = [
      { system: CS_ISSUE_TYPE, code: after.type, ...(typeName ? { display: typeName } : {}) },
      ...otherCodings,
    ];
    ops.push({
      op: raw.code !== undefined ? "replace" : "add",
      path: "/code",
      value: { ...(raw.code ?? {}), coding },
    });
  }

  if (before.priority !== after.priority) {
    ops.push({ op: raw.priority !== undefined ? "replace" : "add", path: "/priority", value: after.priority });
  }

  if ((before.assignee ?? "") !== (after.assignee ?? "")) {
    if (after.assignee) {
      ops.push({
        op: raw.owner !== undefined ? "replace" : "add",
        path: "/owner",
        value: { reference: "Practitioner/" + after.assignee },
      });
    } else if (raw.owner !== undefined) {
      ops.push({ op: "remove", path: "/owner" });
    }
  }

  if ((before.due ?? "") !== (after.due ?? "")) {
    if (after.due) {
      const restriction = { ...(raw.restriction ?? {}), period: { ...(raw.restriction?.period ?? {}), end: after.due } };
      ops.push({ op: raw.restriction !== undefined ? "replace" : "add", path: "/restriction", value: restriction });
    } else if (raw.restriction?.period?.end !== undefined) {
      const { end: _e, ...restPeriod } = raw.restriction.period;
      const { period: _p, ...restRestriction } = raw.restriction;
      const nextRestriction = Object.keys(restPeriod).length
        ? { ...restRestriction, period: restPeriod }
        : restRestriction;
      if (Object.keys(nextRestriction).length) {
        ops.push({ op: "replace", path: "/restriction", value: nextRestriction });
      } else {
        ops.push({ op: "remove", path: "/restriction" });
      }
    }
  }

  const labelsChanged = JSON.stringify(before.labels) !== JSON.stringify(after.labels);
  const linksChanged = JSON.stringify(before.links) !== JSON.stringify(after.links);
  const pointsChanged = (before.points ?? null) !== (after.points ?? null);
  const spaceChanged = !before.placement && before.space !== after.space;
  const changedFieldKeys = new Set<string>();
  for (const k of new Set([...Object.keys(before.fields), ...Object.keys(after.fields)])) {
    const aVals = (before.fields[k] ?? []).filter((v) => v.trim());
    const bVals = (after.fields[k] ?? []).filter((v) => v.trim());
    if (JSON.stringify(aVals) !== JSON.stringify(bVals)) changedFieldKeys.add(k);
  }

  if (labelsChanged || linksChanged || pointsChanged || spaceChanged || changedFieldKeys.size > 0) {
    const rebuilt = issueToTask({ ...after, raw: undefined }, tracker);
    const rebuiltExts: any[] = Array.isArray(rebuilt.extension) ? rebuilt.extension : [];
    const currentExts: any[] = Array.isArray(raw.extension) ? raw.extension : [];
    const replaced = (e: any) =>
      (labelsChanged && e?.url === EXT.label) ||
      (linksChanged && e?.url === EXT.link) ||
      (pointsChanged && e?.url === EXT.points) ||
      (spaceChanged && e?.url === EXT.issueSpace) ||
      (changedFieldKeys.size > 0 &&
        e?.url === EXT.issueField &&
        changedFieldKeys.has(e.extension?.find((p: any) => p?.url === "key")?.valueCode));
    const nextExts = [...currentExts.filter((e) => !replaced(e)), ...rebuiltExts.filter(replaced)];
    ops.push({
      op: Array.isArray(raw.extension) ? "replace" : "add",
      path: "/extension",
      value: nextExts,
    });
  }

  return ops;
}
