import { expect, test } from "bun:test";
import { employmentRole } from "../src/community/account";
import { ContactError, employmentList } from "./workContact";

function job(id: string, organization: string, versionId: string) {
  const role = employmentRole({
    id, person: "person", organization, start: "2021-03-01", email: id + "@example.invalid",
  });
  return {
    ...role, telecom: role.telecom!, meta: { versionId }, organization: { ...role.organization, display: "Community Health" },
  };
}

const read = (...roles: unknown[]) => employmentList("person", {
  resourceType: "Bundle", type: "collection", timestamp: "2026-11-30T00:00:00Z", entry: roles.map(resource => ({ resource })),
});

test("matching names and dates still yield independently versioned employment contacts", () => {
  const east = job("job-east", "east", "3");
  const west = job("job-west", "west", "4");
  expect(read(west, east)).toMatchObject([
    { id: "job-west", organization: "Organization/west", version: "4", email: "job-west@example.invalid" },
    { id: "job-east", organization: "Organization/east", version: "3", email: "job-east@example.invalid" },
  ]);
  expect(read(east, west)).toEqual(read(west, east).reverse());
  expect(employmentList("person", { resourceType: "Bundle", type: "collection" })).toEqual([]);
});

test("reject ambiguous, unrelated or unversioned work contacts before selecting an employer", () => {
  const role = job("job", "clinic", "3");
  expect(() => read(role, { ...role, meta: { versionId: "4" } })).toThrow(ContactError);
  for (const invalid of [
    { id: ".." }, { meta: {} }, { active: false },
    { practitioner: { reference: "Practitioner/other" } },
    { organization: { display: "Community Health" } },
    { code: [{ text: "Employment" }] },
    { period: { start: "2024-02-30" } },
    { period: { start: "2022-11-30", end: "2021-11-30" } },
    { telecom: [...role.telecom, ...role.telecom] },
    { telecom: [{ ...role.telecom[0], use: "home" }] },
  ]) expect(() => read({ ...role, ...invalid })).toThrow(ContactError);
});

test("term boundaries use the server day and retain other roles without addresses", () => {
  const current = job("current", "east", "1");
  const { telecom, ...base } = current;
  const ended = { start: "2021-01-01", end: "2026-11-29" };
  const roles = read(
    { ...current, period: { start: "2026-11-30", end: "2026-11-30" } },
    { ...base, id: "past", period: ended },
    { ...base, id: "inactive", active: false },
    { ...base, id: "both", active: false, period: ended },
    { ...base, id: "future", period: { start: "2026-12-01" } }
  );
  expect(roles.map(role => role.status)).toEqual(["Current", "Past", "Inactive", "Past and inactive", "Upcoming"]);
  expect(roles.slice(1).every(r => !("email" in r))).toBe(true);
  expect(() => read({ ...current, period: ended })).toThrow(ContactError);
  expect(() => read(base)).toThrow(ContactError);
});
