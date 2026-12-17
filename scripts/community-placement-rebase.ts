// Offline review of one already authenticated placement proposal. The caller
// must verify the source packet, destination and references, and obtain a
// separate decision on the receipt. This module performs no reads or writes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { checkBody } from "../src/engine/generations/project";
import { checkCommunityIssue } from "../src/engine/validation/community";
import { parseResource, serializeResource, subsettedTag } from "../src/engine/wire";
import { taskNarrative } from "../src/narrative";
import { COMMUNITY, EXT, addInvolved, fieldExtension, fieldKey } from "../src/model";
import type { PlacementRevision } from "./engine-community-preflight";

const digest = (body: string) => createHash("sha256").update(body).digest("hex");
type Input = { key: string; original: string; proposed: any; edits: readonly PlacementRevision[] };

// Replay precisely the placement operation from communityResources. The
// only removable data is the generated space and original workgroup field.
// Preserve the order and contents of every other extension, including links,
// tracker, import evidence, workflow, annotations and practitioner references.
function placementExtensions(original: any, responsibleUnit?: string) {
  assert(!original.modifierExtension && !original.implicitRules && !original._implicitRules &&
    !original.meta.security && !original.meta.tag?.some((tag: any) => tag.code === subsettedTag.code),
    "Expected a complete public Task");
  let spaces = 0, workgroups = 0;
  const keep = [];
  for (const e of original.extension ?? []) {
    assert(e.url !== COMMUNITY.responsibleUnit, "Task already has a placement");
    if (e.url === EXT.issueSpace) {
      const reference = e.valueReference?.reference;
      assert(/^Group\/[A-Za-z0-9.-]{1,64}$/.test(reference) &&
        same(e, { url: EXT.issueSpace, valueReference: { reference } }), "Unexpected legacy space data");
      spaces++;
    } else if (e.url === EXT.issueField && e.extension?.some((p: any) =>
      p.url === "key" && fieldKey(p.valueCode ?? "") === "workgroup")) {
      const label = e.extension.find((p: any) => p.url === "value")?.valueString;
      assert(typeof label === "string" && same(e, fieldExtension({ key: "workgroup", type: "choice" }, label)),
        "Unexpected legacy workgroup data");
      workgroups++;
    } else keep.push(e);
  }
  assert(spaces === 1 && workgroups <= 1 && (!responsibleUnit || workgroups === 1),
    "Unexpected placement source");
  // A history-only disposition can remove a former group with no replacement.
  if (responsibleUnit)
    keep.push({ url: COMMUNITY.responsibleUnit, valueReference: { reference: responsibleUnit } });
  return keep;
}

function placementOnly(original: any, proposed: any) {
  const { responsibleUnit } = checkCommunityIssue(proposed);
  const extension = placementExtensions(original, responsibleUnit);
  assert(same(proposed, { ...original, extension }), "Expected a placement-only change");
  return responsibleUnit;
}

// The editor rebuilds the narrative, records the writer and adds them to
// involvement on their first edit. A second save can move the involvement
// list ahead of custom fields. Only its position among other fields may
// vary. Every non-stamp extension still has to match in its original order.
function editorDescription(previous: any, task: any, meta: any) {
  const writer = task.extension?.at(-1);
  const ref = writer?.valueReference?.reference;
  if (typeof ref !== "string" || !/^Practitioner\/[A-Za-z0-9.-]{1,64}$/.test(ref) ||
    !same(writer, { url: EXT.modifiedBy, valueReference: { reference: ref } }) ||
    previous.description === task.description ||
    typeof task.lastModified !== "string" || !Number.isFinite(Date.parse(task.lastModified)) ||
    new Date(task.lastModified).toISOString() !== task.lastModified) return false;
  const expected = { ...previous, meta, description: task.description, lastModified: task.lastModified,
    extension: [...previous.extension.filter((e: any) => e.url !== EXT.modifiedBy), writer] };
  expected.text = taskNarrative(expected);
  addInvolved(expected, [ref.slice("Practitioner/".length)]);
  const partition = (r: any) => ({
    task: { ...r, extension: r.extension.filter((e: any) => e.url !== EXT.involved) },
    participants: r.extension.filter((e: any) => e.url === EXT.involved),
  });
  return same(partition(task), partition(expected));
}

// Supply the complete chain starting at v1 or the authenticated source head.
// Earlier history remains subject to the separate snapshot comparison. The
// receipt binds the exact source bytes and every subsequent version, even if
// two edits happened to restore the same description.
export function rebasePlacement({ key, original, proposed, edits }: Input) {
  const base = parseResource(original);
  const originalVersion = Number(base.meta?.versionId);
  const version = edits.at(-1)?.version;
  const start = edits[0]?.version;
  assert(base.resourceType === "Task" && key === "Task/" + base.id &&
    Number.isSafeInteger(originalVersion) && originalVersion >= 1 &&
    (start === 1 || start === originalVersion) && version !== undefined &&
    Number.isSafeInteger(version) && version > originalVersion && version < 999999999 &&
    edits.length === version - start + 1, "Incomplete placement version interval");
  const responsibleUnit = placementOnly(base, proposed);
  const history = createHash("sha256");
  let latest = base;
  let changed = false, stamped = false;
  for (const [i, row] of edits.entries()) {
    assert(row.key === key && row.scope === "public" && row.deleted === false && row.body &&
      row.version === start + i && row.current_version === version, "Unexpected placement history");
    const task = checkBody(row);
    if (row.version < originalVersion) continue;
    if (row.version === originalVersion) assert(row.body === original, "Original placement bytes changed");
    assert(typeof task.meta.lastUpdated === "string" && Number.isFinite(Date.parse(task.meta.lastUpdated)) &&
      typeof task.description === "string" && task.description.trim(), "Missing description or timestamp");
    const meta = { ...base.meta, versionId: String(row.version), lastUpdated: task.meta.lastUpdated };
    if (stamped || !same(task, { ...base, description: task.description, meta })) {
      assert(editorDescription(latest, task, meta), "Intervening changes require independent review");
      stamped = true;
    }
    history.update(JSON.stringify([row.version, digest(row.body)]) + "\n");
    if (task.description !== latest.description) changed = true;
    latest = task;
  }
  assert(changed, "No intervening description edit");
  const candidate = serializeResource({ ...latest, extension: placementExtensions(latest, responsibleUnit) });
  const resource = parseResource(candidate);
  checkCommunityIssue(resource);
  return Object.freeze({
    key, scope: "public" as const, originalVersion, originalSHA256: digest(original),
    version, sha256: digest(edits.at(-1)!.body!), historySHA256: history.digest("hex"),
    candidateSHA256: digest(candidate), resource,
  });
}

export type PlacementRebase = ReturnType<typeof rebasePlacement>;

// The migration must re-read this row under the same fence that protects the
// append. The checked resource still has the latest source metadata. The
// native writer supplies the new timestamp and version + 1 on commit.
export function checkRebaseFence(row: PlacementRevision, proposal: PlacementRebase) {
  assert(row.scope === "public" && proposal.scope === row.scope && row.deleted === false &&
    row.key === proposal.key && row.version === proposal.version && row.current_version === row.version &&
    row.body && digest(row.body) === proposal.sha256, "Stale placement rebase");
  assert(digest(serializeResource(proposal.resource)) === proposal.candidateSHA256,
    "Placement candidate changed after review");
  // Even a fresh digest cannot excuse an unrelated candidate-body change.
  placementOnly(checkBody(row), proposal.resource);
}
