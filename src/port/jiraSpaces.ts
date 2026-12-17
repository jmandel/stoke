import { SYS_SPACE_KEY } from "../model";
import { workgroupName, workgroupSpaces } from "../workgroups";

type Space = { id: string; name?: string; identifier?: { system?: string; value?: string }[] };
function matches(binding: typeof workgroupSpaces[number], group: Pick<Space, "id" | "name">) {
  return group.id === "cf-" + binding.key.toLowerCase() &&
    workgroupName(group.name ?? "") === workgroupName(binding.name);
}

/** Discovery uses the workgroup even if a legacy Task has a catch-all owner. */
export function workGroupForSpace(group: {key: string; id: string; name: string}) {
  return workgroupSpaces.find(b => b.key === group.key.toUpperCase() && matches(b, group))?.label;
}

/** Only a unique, imported space with both the expected key and name may own an issue. */
export function jiraSpaceLookup<T extends Space>(groups: T[]) {
  const candidates = new Map<string, T[]>();
  for (const g of groups) {
    const key = g.identifier?.find(i => i.system === SYS_SPACE_KEY)?.value?.toUpperCase();
    if (key) candidates.set(key, [...(candidates.get(key) ?? []), g]);
  }
  const matched = new Map<string, T>();
  for (const binding of workgroupSpaces) {
    const { code, key } = binding;
    const spaces = candidates.get(key);
    if (spaces?.length !== 1) continue;
    const [g] = spaces;
    if (matches(binding, g)) {
      matched.set(code, g);
    }
  }
  return (code?: string) => matched.get(code?.trim().toLowerCase() ?? "");
}
