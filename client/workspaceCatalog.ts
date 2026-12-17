import { adminGroup, administrators, grantSystem } from "../src/workflow/access";
import { rosterSystem, rosterId, termsOf } from "../src/wiki/membership";
import { restrictedResult } from "../src/spaceAdmin";
import { SYS_SPACE_KEY, TRACKERS_QUERY, groupToSpace, joinTrackers, type User } from "../src/model";
import { collectPages } from "./api";

const groupsQuery = "Group?identifier=" +
  encodeURIComponent([SYS_SPACE_KEY, rosterSystem, grantSystem].map(system => system + "|").join(",")) + "&_count=200";

// All requests use the caller's identity. Role terms and the restricted flag
// are specific to this response, even when two accounts share public spaces.
export async function workspaceCatalog(get: (path: string) => Promise<any>, origin: string) {
  const restricted = new Set<string>();
  const [groups, definitions, people] = await Promise.all([
    collectPages(groupsQuery, get, origin, entry => {
      if (entry.search?.extension?.some((e: any) => e.url === restrictedResult && e.valueBoolean === true))
        restricted.add(entry.resource.id);
    }),
    collectPages(TRACKERS_QUERY, get, origin),
    get("Practitioner/$directory") as Promise<User[]>,
  ]);
  const users = new Map(people.map(u => [u.id, u]));
  const byId = new Map(groups.map(g => [g.id, g]));
  const admins = administrators(byId.get(adminGroup));
  const spaces = groups.filter(g => g.identifier?.some((x: any) => x.system === SYS_SPACE_KEY)).map(groupToSpace);
  for (const space of spaces) {
    space.restricted = restricted.has(space.id);
    const roster = byId.get(rosterId(space.id));
    space.authority = { terms: roster ? termsOf(roster) : [], administrators: admins };
  }
  return { ...joinTrackers(definitions), users, spaces: spaces.sort((a, b) => a.name.localeCompare(b.name)) };
}
