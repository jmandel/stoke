import { expect, test } from "bun:test";
import { EXT, workspaceAccounts } from "../src/model";
import { accountHandles } from "../src/blocks/stamp";
import { directoryIndex, emptyFilters } from "./communityDirectory";
import { directory } from "./discovery";

const stub = {
  resourceType: "Practitioner", active: false, id: "cf-unknown", name: [{ text: "Unknown" }],
};

const oldHandle = { ...stub, id: "cf-prior", name: [{ text: "Unknown User (prior)" }] };

test("unresolved Confluence references stay out of Community, search and handle lookup", () => {
  const raw = [stub, { ...stub, id: "cf-unknown-012abc" }, oldHandle];
  const before = structuredClone(raw);
  const accounts = workspaceAccounts([...raw, { ...stub, id: "cf-named", name: [{ text: "Pat Lee" }] }]);
  expect(raw).toEqual(before);
  const users = new Map(accounts.map(u => [u.id, u]));
  expect(directoryIndex(users).search("unknown", emptyFilters).visible).toEqual([]);
  expect(directory(users).map(row => row.person.id)).toEqual(["cf-named"]);
  expect(accountHandles(accounts)("@Unknown")).toBeUndefined();
  expect(accountHandles(accounts)("@cf-prior")).toBeUndefined();
  expect(accountHandles(accounts)("@cf-named")).toBe("cf-named");
});

test("a corrected name, active account, login or unrelated id keeps a profile discoverable", () => {
  for (const p of [
    { ...oldHandle, active: true },
    { ...oldHandle, id: "jira-prior" },
    { ...oldHandle, name: [{ text: "Pat Lee (Unknown User)" }] },
    { ...oldHandle, extension: [{ url: EXT.githubLogin, valueString: "pat" }] },
    { ...stub, name: [{ text: "Alex Lee" }] },
    { ...stub, active: true },
    { ...stub, extension: [{ url: EXT.githubLogin, valueString: "pat" }] },
    { ...stub, id: "other" },
    { ...stub, id: "cf-unknown-personal" },
  ]) expect(workspaceAccounts([p]).map(u => u.id)).toEqual([p.id]);
  expect(workspaceAccounts([{ ...stub, active: true, meta: { tag: [{ system: "urn:stoke:demo", code: "retired" }] } }])).toEqual([]);
});
