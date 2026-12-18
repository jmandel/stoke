import { profileRedirects, type Profile } from "./demoProfiles";

type Row = Record<string, unknown>;
export type DirectoryContact = { email?: string; phone?: string };
// The directory projection only needs a join key within this snapshot.
// Allowlist display columns and replace source IDs before returning it.
export function displayData(
  data: { entries: Row[]; roles: Row[] },
  contacts?: Map<number, DirectoryContact>,
  profiles: Profile[] = [],
  stableIds = false,
) {
  const ids = new Map<string, number>();
  const redirects = profileRedirects(profiles);
  const people = new Map(profiles.map((p) => [p.contact, p.id]));
  const roles = data.roles.slice();
  for (const p of profiles) if (p.board) roles.unshift({ ...p.board, id: p.contact, name: p.name });
  function ref(id: unknown) {
    if (typeof id !== "number" && typeof id !== "string") return "";
    const key = String(id);
    if (stableIds) return key;
    if (!ids.has(key)) ids.set(key, ids.size + 1);
    return String(ids.get(key));
  }
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    ...(redirects.size && { redirects: [...redirects] }),
    entries: data.entries.map((e) => ({
      kind: text(e.kind),
      affiliate: text(e.affiliate),
      org: text(e.org),
      name: text(e.name),
      id: ref(e.id),
      profile: e.kind === "Person" ? people.get(String(e.id)) : undefined,
      ...contacts?.get(e.position as number),
    })),
    roles: roles.map((r) => ({
      name: text(r.name),
      unit: text(r.unit),
      role: text(r.role),
      term: text(r.term),
      id: ref(r.id),
      profile: people.get(String(r.id)),
    })),
  };
}
