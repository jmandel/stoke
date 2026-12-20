// Pure diff classifier and invariant validator for direct Task edits (PATCH and PUT).
// Runs identically in the native serializable PG engine and the proxy write pipeline.
import { isDeepStrictEqual } from "node:util";
import { EXT_AGENT } from "../agent/model";
import { person } from "../engine/access/policy";
import { SearchError } from "../engine/query";
import { isSubsetted } from "../engine/wire";
import {
  COMMUNITY,
  CS_ISSUE_TYPE,
  CS_LABEL,
  CS_RESOLUTION,
  CS_STATE,
  EXT,
  LINK_INVERSE,
  PRIORITIES,
  SYS_ISSUE_KEY,
  stateOf,
  supportsState,
  taskSpaceId,
  taskStatusOf,
  taskToIssue,
  taskTrackerId,
  type FieldDef,
  type Tracker,
} from "../model";
import { allowedFrom } from "../workflow/engine";
import { changedReview } from "../workflow/review";

const VALID_PRIORITIES = new Set<string>(PRIORITIES.map((p) => p.id));
const UNIT_RE = /^Organization\/[a-zA-Z0-9.-]{1,64}$/;
const GROUP_RE = /^Group\/[a-zA-Z0-9.-]{1,64}$/;
const REF_RE = /^[A-Z][A-Za-z]+\/[a-zA-Z0-9.-]{1,64}$/;

export interface TaskEditPlan {
  /** True when the Task is a canonical space-free Community issue (no EXT.issueSpace). */
  isCommunity: boolean;
  /** True when any editable issue field (or non-server metadata) changed. */
  editedDetails: boolean;
  /** True when COMMUNITY.responsibleUnit changed (assigned, transferred, or cleared). */
  reassignedUnit: boolean;
  /** True when EXT.issueSpace changed on a space-owned issue. */
  movedSpace: boolean;
  prevUnit?: string;
  nextUnit?: string;
  prevSpace?: string;
  nextSpace?: string;
  ownerChanged: boolean;
  nextOwner?: string;
  /** Human-readable list of changed fields for Provenance activity text. */
  changedFields: string[];
}

function keyOf(task: any): string | undefined {
  return Array.isArray(task?.identifier)
    ? task.identifier.find((i: any) => i?.system === SYS_ISSUE_KEY)?.value
    : undefined;
}

function unitExts(task: any): any[] {
  return Array.isArray(task?.extension) ? task.extension.filter((e: any) => e?.url === COMMUNITY.responsibleUnit) : [];
}

function spaceExts(task: any): any[] {
  return Array.isArray(task?.extension) ? task.extension.filter((e: any) => e?.url === EXT.issueSpace) : [];
}

function fieldExts(task: any, key: string): any[] {
  return Array.isArray(task?.extension)
    ? task.extension.filter(
        (e: any) => e?.url === EXT.issueField && e.extension?.some((p: any) => p?.url === "key" && p?.valueCode === key),
      )
    : [];
}

function hasCommunityProfile(task: any): boolean {
  return (
    Array.isArray(task?.meta?.profile) &&
    task.meta.profile.some((u: any) => typeof u === "string" && u.split("|")[0] === COMMUNITY.issue)
  );
}

/** Strip only server-stamped, narrative, and separately-classified placement fields to detect ANY detail/metadata edit. */
function detailSnapshot(task: any) {
  const { meta, text: _t, lastModified: _lm, extension, ...rest } = task ?? {};
  const keptMeta =
    meta && typeof meta === "object"
      ? Object.fromEntries(
          Object.entries(meta).filter(([k]) => k !== "versionId" && k !== "lastUpdated" && k !== "source"),
        )
      : {};
  const keptExt = Array.isArray(extension)
    ? extension.filter(
        (e: any) =>
          e?.url !== EXT.modifiedBy &&
          e?.url !== EXT_AGENT.via &&
          e?.url !== EXT.involved &&
          e?.url !== COMMUNITY.responsibleUnit &&
          e?.url !== EXT.issueSpace,
      )
    : [];
  return {
    ...rest,
    ...(Object.keys(keptMeta).length ? { meta: keptMeta } : {}),
    ...(keptExt.length ? { extension: keptExt } : {}),
  };
}

function refuse(status: number, message: string): never {
  throw new SearchError(message, status);
}

const FHIR_DATE_RE = /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/;
const FHIR_DATETIME_RE =
  /^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01])(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?)?)?$/;

function checkFieldPart(def: FieldDef, ext: any, edited: boolean) {
  const parts: any[] = Array.isArray(ext?.extension) ? ext.extension : [];
  const keyParts = parts.filter((p: any) => p?.url === "key");
  if (keyParts.length !== 1) refuse(422, `Field ${def.name} must have exactly one key part.`);
  const valParts = parts.filter((p: any) => p?.url === "value");
  if (valParts.length !== 1) refuse(422, `Field ${def.name} must have exactly one value part.`);
  const valPart = valParts[0];
  const valueKeys = Object.keys(valPart).filter((k) => k.startsWith("value"));
  if (valueKeys.length !== 1) refuse(422, `Field ${def.name} must have a single typed value.`);
  const valueKey = valueKeys[0];
  const val = valPart[valueKey];
  switch (def.type) {
    case "number": {
      if (valueKey !== "valueDecimal" && valueKey !== "valueInteger") {
        refuse(422, `Field ${def.name} must be a number.`);
      }
      if ((typeof val !== "number" && !(val instanceof Number)) || !Number.isFinite(Number(val))) {
        refuse(422, `Field ${def.name} must be a finite number.`);
      }
      if (valueKey === "valueInteger" && !Number.isSafeInteger(Number(val))) {
        refuse(422, `Field ${def.name} must be an integer.`);
      }
      break;
    }
    case "date": {
      if (valueKey === "valueDate") {
        if (typeof val !== "string" || !FHIR_DATE_RE.test(val)) {
          refuse(422, `Field ${def.name} must be a valid FHIR date.`);
        }
      } else if (valueKey === "valueDateTime") {
        if (typeof val !== "string" || !FHIR_DATETIME_RE.test(val)) {
          refuse(422, `Field ${def.name} must be a valid FHIR dateTime.`);
        }
      } else {
        refuse(422, `Field ${def.name} must be a date.`);
      }
      break;
    }
    case "markdown": {
      if ((valueKey !== "valueMarkdown" && valueKey !== "valueString") || typeof val !== "string") {
        refuse(422, `Field ${def.name} must be text or markdown.`);
      }
      break;
    }
    case "link": {
      if ((valueKey !== "valueUri" && valueKey !== "valueUrl" && valueKey !== "valueString") || typeof val !== "string") {
        refuse(422, `Field ${def.name} must be a URL or string.`);
      }
      break;
    }
    case "issue": {
      if (valueKey !== "valueString" || typeof val !== "string") {
        refuse(422, `Field ${def.name} must be an issue key string.`);
      }
      break;
    }
    case "text":
    case "choice":
    default: {
      if (valueKey !== "valueString" || typeof val !== "string") {
        refuse(422, `Field ${def.name} must be a string.`);
      }
      break;
    }
  }
  if (edited && def.options?.length) {
    const str = typeof val === "string" ? val : String(val);
    if (!def.options.includes(str)) {
      refuse(422, `Field ${def.name} value "${str}" is not one of the allowed options.`);
    }
  }
}

/**
 * Validate invariants and classify what kind of change `(cur -> next)` performs on an existing Task.
 * Throws `SearchError` with the appropriate HTTP status (`403`, `409`, `422`) on any invariant violation.
 */
export function classifyTaskEdit(
  cur: any,
  next: any,
  tr: Tracker,
  opts: { importer?: boolean } = {},
): TaskEditPlan {
  const importer = Boolean(opts.importer);
  if (!next || next.resourceType !== "Task" || next.id !== cur?.id) {
    refuse(422, "A Task edit cannot change resourceType or id");
  }
  if (next.implicitRules || next._implicitRules || next.modifierExtension || isSubsetted(next)) {
    refuse(422, "Unsupported Task representation");
  }
  if (next.extension !== undefined && !Array.isArray(next.extension)) {
    refuse(422, "Task.extension must be an array");
  }
  if (next.identifier !== undefined && !Array.isArray(next.identifier)) {
    refuse(422, "Task.identifier must be an array");
  }

  // Reject misplaced space-level Community extensions on Tasks.
  const forbiddenPlacement = (r: any) =>
    Array.isArray(r?.extension)
      ? r.extension.filter((e: any) => e?.url === COMMUNITY.homeUnit || e?.url === COMMUNITY.relatedSpace)
      : [];
  if (!isDeepStrictEqual(forbiddenPlacement(cur), forbiddenPlacement(next))) {
    refuse(403, "Community space placement extensions are not valid on a Task.");
  }

  // Immutable identity & provenance fields.
  const curKey = keyOf(cur);
  if (keyOf(next) !== curKey) {
    refuse(403, `An issue's key never changes (${curKey ?? "unknown"})`);
  }
  const curTrackers = Array.isArray(cur.extension) ? cur.extension.filter((e: any) => e?.url === EXT.issueTracker) : [];
  const nextTrackers = Array.isArray(next.extension) ? next.extension.filter((e: any) => e?.url === EXT.issueTracker) : [];
  if (nextTrackers.length !== 1 || taskTrackerId(next) !== tr.id || !isDeepStrictEqual(curTrackers, nextTrackers)) {
    refuse(403, `An issue's tracker never changes (${curKey ?? cur.id} is in ${tr.key})`);
  }
  if (!importer) {
    if (!isDeepStrictEqual(cur.requester, next.requester)) {
      refuse(403, "The original submitter cannot change.");
    }
    if ((cur.authoredOn ?? null) !== (next.authoredOn ?? null)) {
      refuse(403, "The authored time cannot change.");
    }
    if ((cur.intent ?? "order") !== (next.intent ?? "order")) {
      refuse(403, "Task.intent cannot change.");
    }
  }
  if (changedReview(cur, next)) {
    refuse(409, "The reviewed version, group, question and roster belong to the original request. Start a new review round to change them.");
  }

  // Placement invariants: Community (space-free) vs space-owned.
  const prevSpace = taskSpaceId(cur) || undefined;
  const nextSpaceRaw = spaceExts(next);
  if (nextSpaceRaw.length > 1) refuse(422, "An issue may have at most one space extension.");
  const nextSpaceRef = nextSpaceRaw[0]?.valueReference?.reference;
  if (nextSpaceRaw.length === 1 && (typeof nextSpaceRef !== "string" || !GROUP_RE.test(nextSpaceRef))) {
    refuse(422, "issue-space must reference a Group/<id>.");
  }
  const nextSpace = taskSpaceId(next) || undefined;

  const prevUnits = unitExts(cur);
  const nextUnits = unitExts(next);
  if (nextUnits.length > 1) refuse(422, "An issue may have at most one responsible-unit extension.");
  const prevUnit = prevUnits[0]?.valueReference?.reference as string | undefined;
  let nextUnit: string | undefined;
  if (nextUnits.length === 1) {
    const ref = nextUnits[0]?.valueReference?.reference;
    if (
      typeof ref !== "string" ||
      !UNIT_RE.test(ref) ||
      !isDeepStrictEqual(nextUnits[0], { url: COMMUNITY.responsibleUnit, valueReference: { reference: ref } })
    ) {
      refuse(422, "responsible-unit must be a single Organization/<id> reference.");
    }
    nextUnit = ref;
  }

  const isCommunity = !prevSpace;
  if (isCommunity) {
    if (nextSpace) refuse(403, "Cannot add an issue-space to a Community issue.");
    if (hasCommunityProfile(cur) && !hasCommunityProfile(next)) {
      refuse(403, "Cannot remove the Community issue profile.");
    }
    if (!importer) {
      for (const field of [
        "partOf",
        "focus",
        "input",
        "output",
        "for",
        "encounter",
        "basedOn",
        "groupIdentifier",
        "instantiatesCanonical",
        "instantiatesUri",
        "reasonCode",
        "reasonReference",
        "insurance",
        "relevantHistory",
        "location",
      ]) {
        if (!isDeepStrictEqual(cur[field], next[field])) {
          refuse(403, `Task.${field} cannot be changed by a direct edit.`);
        }
      }
    }
  } else {
    if (!nextSpace) refuse(403, "Cannot remove issue-space from a space-owned issue.");
    if (nextUnit) refuse(403, "Cannot add responsible-unit to a space-owned issue.");
  }

  // Workflow state, resolution, completion time, and locked fields must go through $transition.
  const a = taskToIssue(cur);
  const b = taskToIssue(next);
  const here = tr.transitions
    .filter((t) => t.from.length && allowedFrom(t, a.status, a.type))
    .map((t) => `${t.code} (${t.name})`)
    .join(", ");
  const via = `change it with a transition: POST Task/${cur.id}/$transition (from ${stateOf(tr, a.status)?.name ?? a.status}: ${here || "none"})`;

  const stateCodings = Array.isArray(next.businessStatus?.coding)
    ? next.businessStatus.coding.filter((c: any) => c?.system === CS_STATE)
    : [];
  if (stateCodings.length !== 1 || !tr.states.some((s) => s.code === stateCodings[0].code)) {
    refuse(422, `Status ${b.status || "(none)"} is not a state of ${tr.key}'s workflow ${tr.workflowName}`);
  }
  const resCodings = Array.isArray(next.statusReason?.coding)
    ? next.statusReason.coding.filter((c: any) => c?.system === CS_RESOLUTION)
    : [];
  if (next.statusReason && (resCodings.length !== 1 || !tr.resolutions.some((x) => x.code === resCodings[0].code))) {
    refuse(422, `Resolution ${b.resolution || "(none)"} is not one of workflow ${tr.workflowName}'s`);
  }
  if (a.status !== b.status || next.status !== cur.status) {
    refuse(403, `An issue's status changes only through its workflow; ${via}`);
  }
  if (a.resolution !== b.resolution) {
    refuse(403, `An issue's resolution changes only through its workflow; ${via}`);
  }
  if ((cur.executionPeriod?.end ?? null) !== (next.executionPeriod?.end ?? null)) {
    refuse(403, `When an issue was resolved is set by its transitions; ${via}`);
  }
  const wantStatus = taskStatusOf({ status: b.status, resolution: b.resolution }, tr);
  if (next.status !== wantStatus) {
    refuse(422, `Task.status must be ${wantStatus} for ${tr.key} state ${b.status} (got ${next.status})`);
  }
  // Compare full raw extensions for workflow-locked fields (not lossy display projections).
  if (!importer) {
    for (const k of tr.locked) {
      if (!isDeepStrictEqual(fieldExts(cur, k), fieldExts(next, k))) {
        refuse(
          403,
          `${tr.fields.find((f) => f.key === k)?.name ?? k} is set by ${tr.workflowName}'s transitions, not edited directly; ${via}`,
        );
      }
    }
  }

  // Editable field invariants.
  if (typeof next.description !== "string" || !next.description.trim()) {
    refuse(422, "An issue requires a non-empty summary (Task.description).");
  }
  const typeCodings = Array.isArray(next.code?.coding)
    ? next.code.coding.filter((c: any) => c?.system === CS_ISSUE_TYPE)
    : [];
  if (typeCodings.length !== 1 || !tr.types.some((x) => x.code === typeCodings[0].code)) {
    refuse(422, `Type ${b.type || "(none)"} is not one of workflow ${tr.workflowName}'s (and at most one issue-type coding is allowed).`);
  }
  if (a.type !== b.type) {
    if (tr.requiresPage) refuse(409, "Submit a separate request for a different decision on this page.");
    if (!importer) {
      const def = tr.types.find((x) => x.code === b.type);
      if (!def?.pickable) refuse(422, `Type ${b.type} cannot be selected directly.`);
      if (!supportsState(tr, b.status, b.type)) refuse(409, `Type ${b.type} does not support state ${b.status}`);
    }
  }
  if (next.priority !== undefined && !VALID_PRIORITIES.has(next.priority)) {
    refuse(422, `Invalid priority ${String(next.priority)}`);
  }

  const nextOwner = next.owner?.reference as string | undefined;
  const ownerChanged = !isDeepStrictEqual(cur.owner, next.owner);
  if (ownerChanged && next.owner !== undefined) {
    if (typeof nextOwner !== "string" || !person.test(nextOwner)) {
      refuse(422, "Task.owner must reference Practitioner/<id>.");
    }
  }

  // Labels, links, and custom fields against FieldDef.
  const seenLabels = new Set<string>();
  const fieldCounts = new Map<string, number>();
  const fieldByKey = new Map(tr.fields.map((f) => [f.key, f]));
  for (const e of next.extension ?? []) {
    if (e?.url === EXT.label) {
      const code = e.valueCoding?.code;
      if (e.valueCoding?.system !== CS_LABEL || typeof code !== "string" || !code.trim() || code !== code.trim()) {
        refuse(422, "Each label must be a trimmed non-empty issue-label coding.");
      }
      if (seenLabels.has(code)) refuse(422, `Duplicate label "${code}"`);
      seenLabels.add(code);
    } else if (e?.url === EXT.link) {
      const linkType = e.extension?.find((x: any) => x?.url === "type")?.valueCode;
      const targetRef = e.extension?.find((x: any) => x?.url === "target")?.valueReference?.reference;
      if (typeof linkType !== "string" || !(linkType in LINK_INVERSE) || typeof targetRef !== "string" || !REF_RE.test(targetRef)) {
        refuse(422, "Each issue link requires a valid relationship type and local resource reference.");
      }
    } else if (e?.url === EXT.issueField) {
      const k = e.extension?.find((x: any) => x?.url === "key")?.valueCode;
      const def = typeof k === "string" ? fieldByKey.get(k) : undefined;
      if (!def) refuse(422, `${tr.key} has no field ${k ?? "(no key)"}`);
      const count = (fieldCounts.get(def.key) ?? 0) + 1;
      fieldCounts.set(def.key, count);
      const edited = !isDeepStrictEqual(fieldExts(cur, def.key), fieldExts(next, def.key));
      if (!importer && edited) {
        if (!def.multiple && count > 1) {
          refuse(422, `Field ${def.name} accepts only a single value.`);
        }
        checkFieldPart(def, e, true);
      }
    }
  }

  const reassignedUnit = prevUnit !== nextUnit;
  const movedSpace = prevSpace !== nextSpace;
  const editedDetails = !isDeepStrictEqual(detailSnapshot(cur), detailSnapshot(next));

  // Build concise changed-field labels for Provenance activity text.
  const changedFields: string[] = [];
  if (a.summary !== b.summary) changedFields.push("summary");
  if (a.description !== b.description || !isDeepStrictEqual(cur.note, next.note)) changedFields.push("description");
  if (a.type !== b.type) changedFields.push("type");
  if (a.priority !== b.priority) changedFields.push("priority");
  if (ownerChanged) changedFields.push("assignee");
  if (!isDeepStrictEqual(a.labels, b.labels)) changedFields.push("labels");
  if (!isDeepStrictEqual(a.links, b.links)) changedFields.push("links");
  if ((a.due ?? null) !== (b.due ?? null)) changedFields.push("due date");
  if ((a.points ?? null) !== (b.points ?? null)) changedFields.push("points");
  for (const f of tr.fields) {
    if (!isDeepStrictEqual(fieldExts(cur, f.key), fieldExts(next, f.key))) {
      changedFields.push(f.name.toLowerCase());
    }
  }
  if (reassignedUnit) changedFields.push("responsible group");
  if (movedSpace) changedFields.push("space");
  if (editedDetails && !changedFields.length) changedFields.push("details");

  return {
    isCommunity,
    editedDetails,
    reassignedUnit,
    movedSpace,
    prevUnit,
    nextUnit,
    prevSpace,
    nextSpace,
    ownerChanged,
    nextOwner,
    changedFields,
  };
}
