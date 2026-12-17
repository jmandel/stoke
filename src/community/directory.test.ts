import { expect, test } from "bun:test";
import { directoryIndex, emptyFilters, type Data } from "../../client/communityDirectory";
import { personDetails } from "../../client/profileDetails";
import { validateResource } from "../engine/wire";
import { profileDestination } from "../personLinks";
import { directoryResources } from "./directory";
import { directoryContacts, directoryData } from "./directoryRead";

const person = { resourceType: "Practitioner", id: "known", name: [{ text: "Pat Lee" }] };
const ids = new Set([person.id]);
const known = { id: "source-X", kind: "Person", name: "Pat Lee", affiliate: "HL7 International", org: "North" };
const office = { name: "Pat Lee", unit: "Council", role: "Co-Chair", term: "Dec 2028" };
const data: Data = {
  entries: [
    { ...known, kind: "Organization", name: "", phone: "REDACTED" },
    { ...known, profile: person.id, email: "REDACTED" },
    { ...known, org: "South", phone: "555-0123" },
    { ...known, id: "source-Y", email: "other@example.org" },
    { ...known, id: "source-Y", phone: "555-0124" },
  ],
  roles: [
    { ...office, id: known.id },
    { ...office, id: "source-Y", term: "" },
    { ...office, id: "source-Z", role: "Director", term: "Dec 2027 (Non-Voting Member)" },
  ],
};

test("only reviewed identity links reuse a Practitioner and every directory fact has a real FHIR subject", () => {
  const rows = directoryResources(data, ids);
  for (const r of rows) validateResource(r);
  expect(new Set(rows.map(r => r.resourceType + "/" + r.id)).size).toBe(rows.length);
  expect(JSON.stringify(rows)).not.toContain("source-");
  const people = rows.filter(r => r.resourceType === "Practitioner");
  expect(people).toHaveLength(2);
  expect(people.every(p => p.active === false && !p.identifier && !p.telecom)).toBe(true);
  const all = [...rows, person];
  const view = directoryData(all);
  expect(view.entries).toHaveLength(5);
  expect(view.roles.map(r => r.term)).toEqual(data.roles.map(r => r.term));
  expect(view.entries[1].profile).toBe(person.id);
  expect(view.entries[2].profile).toBe(person.id);
  expect(view.roles[0].profile).toBe(person.id);
  expect(view.entries[3].profile).toBe(view.roles[1].profile);
  expect(view.entries[4].profile).toBe(view.roles[1].profile);
  expect(new Set(view.roles.map(r => r.profile)).size).toBe(3);
  const index = directoryIndex(new Map(), view);
  expect(index.search("", emptyFilters).visible).toHaveLength(3);
  expect(index.search("", { ...emptyFilters, member: true }).visible).toHaveLength(2);
  expect(index.search("REDACTED", emptyFilters).visible).toHaveLength(0);
  expect(index.search("other@example.org", emptyFilters).visible).toHaveLength(1);
  const profile = personDetails({ resourceType: "Bundle", type: "collection", entry: all.map(resource => ({
    fullUrl: resource.resourceType + "/" + resource.id, resource,
  })) }, person.id, "2026-12-16");
  expect(profile?.listings.map(r => r.label)).toEqual(["North", "South"]);
  expect(profile?.roles).toMatchObject([{ unit: "Council", title: "Co-Chair", endMonth: "2028-12" }]);
});

test("contact corrections, redaction and input order do not change directory people or move contacts across listings", () => {
  const rows = directoryResources(data, ids);
  const lists = rows.filter(r => r.resourceType === "List");
  expect(lists.map(directoryContacts)).toEqual([
    { phone: "REDACTED" }, { email: "REDACTED" }, { phone: "555-0123" },
    { email: "other@example.org" }, { phone: "555-0124" },
  ]);
  const other = directoryResources({
    entries: data.entries.toReversed().map(({ email, phone, ...row }) => ({
      ...row, ...(email && { email: "REDACTED" }), ...(phone && { phone: "REDACTED" }),
    })), roles: data.roles.toReversed(),
  }, ids);
  expect(new Set(other.map(r => r.id))).toEqual(new Set(rows.map(r => r.id)));
  expect(JSON.stringify(other)).not.toMatch(/other@example.org|555-012/);
  const renamed = { ...person, name: [{ text: "New Name" }] };
  expect(directoryData([...rows, renamed]).roles[0].name).toBe("New Name");
});

test("no fallback to a reference display for missing subjects, deleted entries or retired lists", () => {
  const rows = directoryResources(data, ids);
  const missing = directoryData(rows);
  expect(missing.entries.some(e => e.profile === person.id)).toBe(false);
  expect(missing.roles.some(r => r.profile === person.id)).toBe(false);
  const lists = rows.filter(r => r.resourceType === "List");
  lists[0].status = "retired";
  lists[1].entry[0].deleted = true;
  lists[2].entry[0].modifierExtension = [{}];
  const view = directoryData([...rows, person]);
  expect(view.entries).toHaveLength(2);
  expect(view.entries.every(e => e.profile === view.roles[1].profile)).toBe(true);
  const alias = { resourceType: "Practitioner", id: "cf-old", extension: [
    { url: profileDestination, valueReference: { reference: "Practitioner/known" } },
  ] };
  expect(directoryData([alias]).redirects).toBeUndefined();
  expect(directoryData([alias, person]).redirects).toEqual([["cf-old", "known"]]);
});

test("ambiguous, missing and malformed directory links stop offline import", () => {
  expect(() => directoryResources(data, new Set())).toThrow("Practitioner");
  const roles = [{ ...data.roles[0], profile: "second" }];
  expect(() => directoryResources({ ...data, roles }, new Set(["known", "second"]))).toThrow("conflicting");
  expect(() => directoryResources({ ...data, roles: [{ ...office, id: "", term: "" }] }, ids)).toThrow("person");
  expect(() => directoryResources({ ...data, roles: [{ ...office, id: known.id, term: "Apr" }] }, ids)).toThrow("term");
});
