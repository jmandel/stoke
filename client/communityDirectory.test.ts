import { expect, test } from "bun:test";
import { communityPath, directoryIndex, emptyFilters, type Data } from "./communityDirectory";
const users = new Map([
  ["alex", { id: "alex", name: "Alex Núñez" }],
  ["peer", { id: "peer", name: "Alex Núñez" }],
]);
const member = {
  kind: "Person",
  profile: "alex",
  name: "A. Núñez",
  id: "1",
  affiliate: "HL7 International",
  org: "Example Labs",
};
const role = { name: member.name, id: "1", role: "Co-Chair", unit: "Clinical", term: "2026" };
const data: Data = {
  entries: [
    member,
    { ...member, profile: undefined, kind: "Organization", id: "lab", name: "Example Labs" },
    { ...member, profile: undefined, kind: "Organization", id: "other", name: "Other", org: "Other" },
  ],
  roles: [role, { ...role, role: "Treasurer", unit: "Council" }],
};
test("Community links authorized facts by ID only and includes nonmembers", () => {
  const index = directoryIndex(users, data);
  expect(index.search("Nunez", emptyFilters).visible).toHaveLength(2);
  const chair = index.search("Example", { ...emptyFilters, leadership: true, member: true });
  expect(chair.visible.map((p) => p.profile)).toEqual(["alex"]);
  expect(chair.groups.map((g) => g.e.org)).toEqual(["Example Labs"]);
  expect(index.search("Treasurer", emptyFilters).groups[0].members.map((p) => p.profile)).toEqual(["alex"]);
  expect(index.search("", emptyFilters).groups).toHaveLength(2);
  const denied = directoryIndex(users);
  expect(denied.search("", emptyFilters).visible).toHaveLength(2);
  expect(denied.search("Example", emptyFilters).visible).toHaveLength(0);
  expect(denied.units).toEqual([]);
  expect(denied.search("", emptyFilters).groups).toHaveLength(0);
});
test("group and office must match the same appointment, with identical filters for organizations", () => {
  const index = directoryIndex(users, data);
  for (const [unit, n] of [
    ["Clinical", 1],
    ["Council", 0],
  ] as const) {
    const subset = index.search("", { ...emptyFilters, unit, office: "Co-Chair" });
    expect(subset.groups.length).toBe(n);
    expect(subset.visible.length).toBe(n);
  }
});
test("unlinked same-name listings stay separate, missing ids never link unrelated evidence", () => {
  const index = directoryIndex(users, {
    entries: [{ ...member, profile: undefined, name: "Alex Núñez", id: "" }],
    roles: [{ ...role, id: "" }],
  });
  expect(index.search("", emptyFilters).visible).toHaveLength(4);
  expect(index.search("", { ...emptyFilters, member: true, leadership: true }).visible).toHaveLength(0);
});

test("community links preserve shareable text and every facet, excluding contact searches", () => {
  const facets = {
    member: true,
    leadership: true,
    unit: "Orders & Observations",
    office: "Co-Chair",
    affiliate: "HL7 International",
  };
  const query = "Núñez + O&O";
  const path = communityPath(true, facets, query);
  expect(Object.fromEntries(new URL(path, "https://local").searchParams)).toEqual({
    ...facets,
    view: "organizations",
    q: query,
    member: "1",
    leadership: "1",
  });
  for (const text of ["alex@example.org", "Alex +1 (202) 555-0101"]) {
    expect(communityPath(true, facets, text)).toBe(communityPath(true, facets, ""));
  }
  expect(communityPath(false, emptyFilters, "")).toBe("/community");
});

test("contact markers never contribute to people, organizations or linked member search", () => {
  const entries = data.entries.map(e => ({ ...e, email: "REDACTED", phone: " REDACTED " }));
  const index = directoryIndex(users, { entries, roles: [] });
  for (const text of ["REDACTED", "redact", "Example redac", "Nunez redacted"]) {
    expect(index.search(text, emptyFilters)).toEqual({ visible: [], groups: [] });
  }
  const real = directoryIndex(users, {
    entries: [
      { ...entries[0], email: "redacted+desk@example.org" },
      { ...entries[1], phone: "+1 202 555 0101" },
    ],
    roles: [],
  });
  expect(real.search("redacted+desk@example.org", emptyFilters).visible[0].profile).toBe("alex");
  expect(real.search("555", emptyFilters).groups[0].e.org).toBe("Example Labs");
});

test("the representation facet keeps the dates and organization on one visible term", () => {
  const active = { issuer: "Issuer", title: "Key contact", via: "Labs", state: "reported" as const,
    start: "2020-01-01", end: undefined };
  const former = { ...active, via: "Old Clinic", state: "past" as const, end: "2022-01-01" };
  const vote = { ...active, title: "Voting representative", via: "Council" };
  const claims = new Map([["alex", [active, former, vote]], ["unseen", [active]]]);
  const index = directoryIndex(users, undefined, claims);
  const keys = { ...emptyFilters, capacity: "key-contact" };
  expect(index.search("", keys).visible.map(v => [v.profile, v.terms])).toEqual([["alex", [active]]]);
  expect(index.search("Labs", { ...keys, when: "past" }).visible).toEqual([]);
  expect(index.search("Clinic", keys).visible).toEqual([]);
  expect(index.search("Clinic", { ...keys, when: "past" }).visible[0].terms).toEqual([former]);
  expect(index.search("Council", keys).visible).toEqual([]);
  expect(index.search("Council", { ...keys, capacity: "any" }).visible[0].terms).toEqual([vote]);
  expect(index.search("", { ...keys, member: true }).visible).toEqual([]);
  expect(index.search("", { ...keys, leadership: true }).visible).toEqual([]);
  expect(communityPath(false, { ...keys, when: "past" }, "")).toBe("/community?capacity=key-contact&when=past");
  expect(communityPath(true, { ...keys, when: "past" }, "")).toBe("/community?view=organizations");
});
