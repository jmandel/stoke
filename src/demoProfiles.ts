// Display only. The approved snapshot supplies the same facts for both the
// directory and the FHIR collection. Never open a private profile on the demo.

export type Profile = {
  contact: string;
  id: string;
  name: string;
  redirectFrom?: string[];
  board?: { unit: string; role: string; term: string };
};

export function reviewedProfiles(
  input: Profile[],
  accounts: string[],
  redirects: ReadonlyMap<string, string> = new Map()
) {
  const existing = new Set(accounts);
  const people = new Set<string>(),
    sources = new Set<string>();
  const text = (s: string) => {
    if (typeof s !== "string" || /@|https?:|tel:|[\r\n]/i.test(s)) throw Error("Invalid public profile field");
    return s;
  };
  const profiles: Profile[] = input.map(({ contact, id, name, board }) => {
    if (
      !contact ||
      typeof contact !== "string" ||
      !name ||
      !/^[a-zA-Z0-9.-]{1,64}$/.test(id) ||
      people.has(id) ||
      sources.has(contact) ||
      existing.has(id) === id.startsWith("leader-")
    )
      throw Error("Review missing or conflicting profile binding");
    people.add(id);
    sources.add(contact);
    return {
      contact,
      id,
      name: text(name),
      ...(board && {
        board: {
          unit: text(board.unit),
          role: text(board.role),
          term: text(board.term),
        },
      }),
    };
  });
  for (const [from, to] of redirects) {
    const target = profiles.find((p) => p.id === to);
    if (
      !target ||
      !existing.has(from) ||
      !existing.has(to) ||
      people.has(from) ||
      !/^cf-[a-zA-Z0-9.-]{1,61}$/.test(from)
    )
      throw Error("Invalid public profile navigation");
    (target.redirectFrom ??= []).push(from);
  }
  return profiles;
}

// Navigation never changes a Practitioner, picker identity or permission.
// Reject ambiguous or chained links instead of choosing a destination.
export function profileRedirects(profiles: Pick<Profile, "id" | "redirectFrom">[]) {
  const links = new Map<string, string>();
  const ids = new Set(profiles.map((p) => p.id));
  for (const profile of profiles)
    for (const from of profile.redirectFrom ?? []) {
      if (
        ids.has(from) ||
        links.has(from) ||
        !/^cf-[a-zA-Z0-9.-]{1,61}$/.test(from) ||
        !/^[a-zA-Z0-9.-]{1,64}$/.test(profile.id) ||
        ["..", "."].includes(profile.id)
      )
        throw Error("Conflicting public profile navigation");
      links.set(from, profile.id);
    }
  return links;
}
