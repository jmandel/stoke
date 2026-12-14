import type { Owner } from "../../src/calendar/types";

type Invite = { owner: string; list: string };

// Different groups can each have a “Primary List”.
export const inviteKey = (i: Invite) => JSON.stringify([i.owner, i.list]);
export function inviteOptions(owners: Owner[], host: string) {
  return owners
    .filter((o) => o.id !== host)
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((o) =>
      [...new Set(o.lists)].filter((list) => list.trim()).map((list) => ({ owner: o.id, list }))
    );
}
export function inviteLabel(i: Invite, owners: Owner[]) {
  const group = owners.find((o) => o.id === i.owner);
  if (!group) return i.list;
  return (group.lists?.length || 0) > 1 && group.name !== i.list ? group.name + " · " + i.list : group.name;
}
