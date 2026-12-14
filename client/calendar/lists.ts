import type { Owner } from "../../src/calendar/types";

// Shared list names cannot identify the calendar that should display a call.
export function inviteOptions(owners: Owner[], host: string) {
  const byName = new Map<string, { owner: string; list: string } | null>();
  for (const group of owners)
    for (const list of group.lists || []) {
      const key = list.trim().toLowerCase();
      if (!key) continue;
      if (!byName.has(key)) byName.set(key, { owner: group.id, list });
      else if (byName.get(key)?.owner !== group.id) byName.set(key, null);
    }
  return [...byName.values()]
    .filter((x): x is { owner: string; list: string } => !!x && x.owner !== host)
    .sort((a, b) => a.list.localeCompare(b.list));
}
