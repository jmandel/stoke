import { capacityNames, type profileMemberships } from "../src/profileMembership";
import { contactQuery } from "./filterParams";
import type { User } from "../src/model";

export type Listing = {
  profile?: string;
  kind: string;
  affiliate: string;
  name: string;
  org: string;
  email?: string;
  phone?: string;
  id: string;
};
// An omitted field is distinct from one explicitly marked present. Only
// actual contact values contribute to a directory search.
export const redactedContact = "REDACTED";
const searchableListing = (e: Listing) => [
  e.name, e.org, e.affiliate,
  e.email?.trim() === redactedContact ? "" : e.email,
  e.phone?.trim() === redactedContact ? "" : e.phone,
];

export type Role = {
  profile?: string;
  name: string;
  unit: string;
  id: string;
  role: string;
  term: string;
};
export type Data = { entries: Listing[]; roles: Role[]; redirects?: [string, string][] };
export type Participant = {
  key: string;
  name: string;
  profile?: string;
  user?: User;
  listings: Listing[];
  roles: Role[];
  terms?: ReturnType<typeof profileMemberships>;
};
export type Filters = {
  member: boolean;
  leadership: boolean;
  affiliate: string;
  unit: string;
  office: string;
  capacity?: string;
  when?: string;
};
export const emptyFilters: Filters = {
  member: false,
  leadership: false,
  affiliate: "",
  unit: "",
  office: "",
  capacity: "",
  when: "",
};
const fold = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase();
const orgKey = (e: Listing) => JSON.stringify([e.affiliate, e.org || e.name]);
const choices = (items: string[]) => [...new Set(items.filter(Boolean))].sort((a, b) => a.localeCompare(b));

// A profile reference is the only bridge from directory records to accounts.
// Snapshot-local IDs join roles and listings only within this authorized response.
export function directoryIndex(users: Map<string, User>, data?: Data,
  representation?: ReadonlyMap<string, ReturnType<typeof profileMemberships>>) {
  const people = new Map<string, Participant>();
  const contacts = new Map<string, string>();
  const entries = data?.entries ?? [];
  const offices = data?.roles ?? [];
  for (const e of [...entries.filter((e) => e.kind === "Person"), ...offices]) {
    if (!e.profile || !e.id) continue;
    const before = contacts.get(e.id);
    contacts.set(e.id, before === undefined || before === e.profile ? e.profile : "");
  }
  // An approved link joins only the directory view. The account picker
  // and the authors on historical records still use their recorded IDs.
  const redirects = new Map(data?.redirects);
  const previous = new Map<string, string[]>();
  for (const user of users.values()) {
    const target = redirects.get(user.id);
    if (target && users.has(target) && !redirects.has(target)) {
      previous.set(target, [...(previous.get(target) ?? []), user.id, user.name]);
      continue;
    }
    const key = "profile/" + user.id;
    people.set(key, { key, user, profile: user.id, name: user.name || user.id, listings: [], roles: [],
      terms: representation?.get(user.id) });
  }
  function person(e: Listing | Role, fallback: string) {
    const profile = e.profile || (e.id && contacts.get(e.id)) || undefined;
    const key = profile ? "profile/" + profile : e.id ? "contact/" + e.id : fallback;
    let p = people.get(key);
    if (!p)
      people.set(key, (p = { key, profile, name: e.name || "Name unavailable", listings: [], roles: [] }));
    return p;
  }
  entries.forEach((e, i) => {
    if (e.kind !== "Person") return;
    const p = person(e, "listing/" + i);
    // Prefer explicit spacing from the linked directory only where the spelling agrees.
    if (e.name && fold(p.name).replace(/\s/g, "") === fold(e.name).replace(/\s/g, "") && e.name.includes(" "))
      p.name = e.name;
    p.listings.push(e);
  });
  offices.forEach((o, i) => person(o, "role/" + i).roles.push(o));
  // Some exports retain enclosing CSV quotes. Never normalize the account key.
  for (const p of people.values()) {
    p.name =
      p.name
        .trim()
        .replace(/^"(.+)"$/, "$1")
        .trim() || "Name unavailable";
  }
  const all = [...people.values()].sort((a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
  const organizations = entries
    .filter((e) => e.kind === "Organization")
    .sort((a, b) => (a.org || a.name).localeCompare(b.org || b.name));
  const orgEntries = organizations.map((e) => ({
    e,
    key: orgKey(e),
    searchable: fold(searchableListing(e).join(" ")),
  }));
  const searchable = new Map(
    all.map((p) => [
      p,
      fold(
        [
          p.name,
          p.user?.login,
          p.profile,
          ...(previous.get(p.profile ?? "") ?? []),
          ...p.listings.flatMap(searchableListing),
          ...p.roles.flatMap((r) => [r.name, r.unit, r.role]),
        ].join(" "),
      ),
    ]),
  );
  const names = new Set(orgEntries.map((o) => o.key));
  function search(q: string, filters: Filters) {
    const { member, leadership, affiliate, unit, office, capacity, when } = filters;
    const terms = fold(q).trim().split(/\s+/);
    const matches = (s: string) => terms.every((t) => s.includes(t));
    const grouped = new Map<string, Map<string, Participant>>();
    const visible: Participant[] = [];
    for (const p of all) {
      const listings = affiliate ? p.listings.filter((l) => l.affiliate === affiliate) : p.listings;
      if ((member || affiliate) && !listings.length) continue;
      // The selected unit and title must hold on a single appointment.
      if (
        (leadership || unit || office) &&
        !p.roles.some((r) => (!unit || r.unit === unit) && (!office || r.role === office))
      )
        continue;
      if (capacity) {
        // Select and search one term at a time. A past role at one company
        // cannot satisfy a current-role filter at another company.
        const terms = p.terms?.filter(t => t.via &&
          (capacity === "any" || t.title === capacityNames[capacity as keyof typeof capacityNames]) &&
          (when === "all" || (when === "past" ? t.state === "past" || t.state === "inactive" :
            t.state === (when || "reported"))) &&
          matches(fold([p.name, p.user?.login, t.via, t.issuer, t.title].join(" "))));
        if (terms?.length) visible.push({ ...p, terms });
        continue;
      }
      if (matches(searchable.get(p)!)) visible.push(p);
      for (const l of listings) {
        if (!l.org) continue;
        const id = orgKey(l);
        if (!grouped.has(id)) grouped.set(id, new Map());
        grouped.get(id)!.set(p.key, p);
      }
    }
    const groups = orgEntries.flatMap(({ e, key, searchable: orgSearch }) => {
      if (affiliate && e.affiliate !== affiliate) return [];
      const own = matches(orgSearch);
      const members = [...(grouped.get(key)?.values() ?? [])].filter(
        (p) => own || matches(searchable.get(p)!),
      );
      return members.length || (own && !(member || leadership || unit || office)) ? [{ e, members }] : [];
    });
    return { visible, groups };
  }
  return {
    search,
    hasOrganization: (e: Listing) => names.has(orgKey(e)),
    affiliates: choices(entries.map((e) => e.affiliate)),
    units: choices(offices.map((r) => r.unit)),
    titles: choices(offices.map((r) => r.role)),
  };
}

export function communityPath(organizations: boolean, filters: Filters, text: string) {
  const params = new URLSearchParams();
  if (organizations) params.set("view", "organizations");
  if (text && !contactQuery(text)) params.set("q", text);
  for (const [name, value] of Object.entries(filters)) {
    if ((organizations || !filters.capacity) && (name === "capacity" || name === "when")) continue;
    if (value) params.set(name, value === true ? "1" : value);
  }
  return "/community" + (params.size ? "?" + params : "");
}
