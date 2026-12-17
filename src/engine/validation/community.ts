// Pinned to the draft placement profiles. This validates a resource in
// isolation. Target existence, uniqueness across resources, permissions,
// tracker eligibility and business workflow remain separate graph checks.
import { relations } from "../../community/contract";
import { COMMUNITY, CS_KIND, EXT, PROFILE_ISSUE, SYS_ISSUE_KEY, fieldKey, fieldSystem } from "../../model";
import { validateResource } from "../wire";

export class InvalidPlacement extends Error {}
function assert(condition: unknown, field: string): asserts condition {
  if (!condition) throw new InvalidPlacement("Community contract violation at " + field);
}

function checkBase(resource: any, type: string, profile: string) {
  validateResource(resource);
  assert(resource.resourceType === type && !resource.modifierExtension, type);
  for (const claim of resource.meta?.profile ?? []) {
    if (!claim) continue;
    const [url] = claim.split("|");
    if (url === PROFILE_ISSUE || url === COMMUNITY.issue || url === COMMUNITY.space || url === COMMUNITY.link)
      assert(claim === profile || claim === profile + "|" + COMMUNITY.version, type + ".meta.profile");
  }
  for (const ext of resource.extension ?? []) {
    const definition = Object.values(relations).find((r) => r.url === ext.url);
    assert(ext.url !== EXT.issueSpace && (!definition || definition.on === type), type + ".extension");
  }
}

function local(ref: any, target: string, path: string): string {
  const value = ref?.reference;
  assert(
    typeof value === "string" &&
      value.startsWith(target + "/") &&
      /^[a-zA-Z0-9.-]{1,64}$/.test(value.slice(target.length + 1)) &&
      (!ref.type || ref.type === target),
    path
  );
  return value;
}

function relation(resource: any, name: keyof typeof relations) {
  const { url, min, target, on } = relations[name];
  const selected = (resource.extension ?? []).filter((e: any) => e.url === url);
  const path = on + ".extension:" + name;
  assert(selected.length >= min && selected.length <= 1, path);
  return selected.length ? local(selected[0].valueReference, target, path) : undefined;
}

const assignmentKeys = new Set(["workgroup", "responsibleunit"]);

export function checkCommunityIssue(task: any) {
  checkBase(task, "Task", COMMUNITY.issue);
  const keys = task.identifier?.filter((id: any) => id.system === SYS_ISSUE_KEY);
  assert(keys?.length === 1 && keys[0].value, "Task.identifier:issueKey");
  assert(!task.groupIdentifier, "Task.groupIdentifier");
  for (const field of ["businessStatus", "priority", "code", "description"])
    assert(task[field], "Task." + field);
  for (const ext of task.extension ?? []) {
    if (ext.url !== EXT.issueField) continue;
    const keys = ext.extension?.filter((p: any) => p.url === "key");
    assert(
      keys?.length === 1 &&
        keys[0].valueCode &&
        !assignmentKeys.has(fieldKey(keys[0].valueCode)) &&
        !ext.extension.some((p: any) => {
          const system = p.valueCoding?.system;
          const prefix = fieldSystem("");
          return (
            p.url === "index" &&
            system?.startsWith(prefix) &&
            assignmentKeys.has(fieldKey(system.slice(prefix.length)))
          );
        }),
      "Task.extension:field"
    );
  }
  return {
    tracker: relation(task, "tracker")!,
    responsibleUnit: relation(task, "responsibleUnit"),
    assignee: task.owner ? local(task.owner, "Practitioner", "Task.owner") : undefined,
  };
}

export function checkCommunitySpace(group: any) {
  checkBase(group, "Group", COMMUNITY.space);
  assert(group.type === "practitioner" && group.actual === true, "Group.type or actual");
  return { homeUnit: relation(group, "homeUnit") };
}

export function checkCommunityLink(basic: any) {
  checkBase(basic, "Basic", COMMUNITY.link);
  const kinds = basic.code.coding?.filter((c: any) => c.system === CS_KIND);
  assert(kinds?.length === 1 && kinds[0].code === "related-space", "Basic.code");
  return {
    issue: local(basic.subject, "Task", "Basic.subject"),
    relatedSpace: relation(basic, "relatedSpace")!,
  };
}
