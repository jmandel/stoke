import { expect, test } from "bun:test";
import { SYS_SPACE_KEY, TRACKERS_QUERY } from "../src/model";
import { restrictedResult } from "../src/spaceAdmin";
import { rosterFor } from "../src/wiki/membership";
import { adminGroup } from "../src/workflow/access";
import { workspaceCatalog } from "./workspaceCatalog";

const origin = "https://workspace.test";
const person = {id: "person", name: "Participant"};
const term = {person: person.id, role: "cochair" as const, start: "2026-06-05"};
const space = {id: "s", name: "Space", identifier: [{system: SYS_SPACE_KEY, value: "S"}]};
const admins = {
  id: adminGroup, actual: true, active: true, type: "practitioner",
  member: [{entity: {reference: "Practitioner/" + person.id}}],
};

test("workspace resolves authority and restricted status across pages without retaining a previous response", async () => {
  const calls: string[] = [];
  let first = true;
  const get = async (path: string) => {
    calls.push(path);
    if (path === TRACKERS_QUERY) return {entry: []};
    if (path === "Practitioner/$directory") return [person];
    if (path === "Group?_cursor=next")
      return {entry: [{resource: rosterFor(space.id, [term])}, {resource: admins}]};
    if (path.startsWith("Group?identifier=")) {
      if (!first) return {entry: [{resource: space}]};
      return {
        entry: [{resource: space, search: {extension: [{url: restrictedResult, valueBoolean: true}]}}],
        link: [{relation: "next", url: origin + "/fhir/Group?_cursor=next"}],
      };
    }
    throw Error("Unexpected catalog request");
  };
  const a = await workspaceCatalog(get, origin);
  expect(calls).toHaveLength(4);
  expect(a.users.get(person.id)).toEqual(person);
  expect(a.spaces).toMatchObject([{restricted: true, authority: {terms: [term], administrators: [person.id]}}]);
  first = false;
  const b = await workspaceCatalog(get, origin);
  expect(calls).toHaveLength(7);
  expect(b.spaces).toMatchObject([{restricted: false, authority: {terms: [], administrators: []}}]);
});

test("a failed or looping workspace page cannot silently produce an incomplete catalog", async () => {
  for (const loop of [true, false]) {
    const get = async (path: string) => {
      if (path === "Practitioner/$directory") return [];
      if (path === TRACKERS_QUERY) return {};
      if (!loop) throw Error("Workspace unavailable");
      return {link: [{relation: "next", url: "/fhir/Group?_cursor=stuck"}]};
    };
    await expect(workspaceCatalog(get, origin)).rejects.toThrow(loop ? "Repeated FHIR paging link" : "Workspace unavailable");
  }
});
