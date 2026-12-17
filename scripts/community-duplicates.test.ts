import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYS_ISSUE_KEY } from "../src/model";
import { auditDuplicates, run } from "./community-duplicates";

const people = [
  { id: "a", name: "AlexRoe" },
  { id: "b", name: "Alex Roe" },
  ...["writer", "agent", "owner", "none"].map((id) => ({ id, name: "Unknown" })),
];
const listing = { id: "1", name: "Álex Roe", profile: "a", affiliate: "Example", org: "Org", kind: "Person" };
const role = { id: "1", name: listing.name, unit: "WG", role: "Co-Chair", term: "2030" };
const directory = { entries: [listing], roles: [role] };
const head = (resourceType: string, id: string, fields: object) => ({
  key: resourceType + "/" + id,
  scope: "public",
  version: 1,
  body: JSON.stringify({ resourceType, id, ...fields }),
});
const ref = (id: string) => ({ reference: "Practitioner/" + id });
const heads = [
  ...people.map((p) => head("Practitioner", p.id, { active: p.id !== "none" })),
  head("Practitioner", "outsider", { active: true }),
  head("Task", "example", {
    identifier: [{ system: SYS_ISSUE_KEY, value: "TEST-1" }],
    requester: ref("writer"),
    owner: ref("owner"),
  }),
  head("Task", "not-an-issue", { requester: ref("none") }),
  head("Communication", "note", { sender: ref("b"), payload: [{ contentString: "private@example.org" }] }),
  head("Composition", "doc", { author: [ref("a"), ref("a"), ref("outsider")] }),
  head("Provenance", "record", { agent: [{ who: ref("agent") }] }),
];

test("use the Community index after overlays, separate bylines, senders, owners and agents", () => {
  const report = auditDuplicates(people, directory, heads);
  expect(auditDuplicates([...people].reverse(), directory, [...heads].reverse())).toEqual(report);
  expect(report.summary.people).toBe(6);
  expect(report.summary.duplicateGroups).toBe(1);
  expect(report.summary.coverage.outsideDirectory.pages).toBe(1);
  expect(report.duplicates[0]).toMatchObject({ tier: "office", contributions: 2, contributors: 2, offices: 1 });
  expect(report.duplicates[0].members[0]).toMatchObject({ pages: 1, offices: 1, listings: 1 });
  expect(report.unknown.map((r) => r.key)).toEqual([
    "profile/writer",
    "profile/agent",
    "profile/owner",
    "profile/none",
  ]);
  expect(report.summary.unknown).toMatchObject({
    contributors: 1,
    agentOnly: 1,
    assignmentOnly: 1,
    inactive: 1,
    quiet: 1,
  });
  expect(JSON.stringify(report)).not.toMatch(/Álex|Alex|example\.org/);
});

test("unlinked directory facts remain separate and review is ordered by impact", () => {
  const extra = [
    { ...listing, id: "2", profile: undefined, name: "Jo Li" },
    { ...listing, id: "3", profile: undefined, name: "jo li" },
  ];
  const report = auditDuplicates(people, { entries: extra, roles: [] }, heads);
  expect(report.summary.people).toBe(8);
  expect(report.duplicates.map((g) => g.tier)).toEqual(["multipleContributors", "quiet"]);
  expect(report.summary.exactExtras).toBe(1);
  expect(report.summary.compactExtras).toBe(2);
});

test("reject conflicting profiles, private contacts, absent accounts and duplicate or private heads", () => {
  expect(() =>
    auditDuplicates(people, { entries: [listing], roles: [{ ...role, profile: "b" }] }, heads),
  ).toThrow();
  expect(() =>
    auditDuplicates(people, { entries: [{ ...listing, email: "a@example.org" }], roles: [] }, heads),
  ).toThrow();
  expect(() => auditDuplicates(people, directory, heads.slice(1))).toThrow();
  expect(() => auditDuplicates(people, directory, [...heads, heads[0]])).toThrow();
  expect(() =>
    auditDuplicates(people, directory, [{ ...heads[0], scope: "restricted" }, ...heads.slice(1)]),
  ).toThrow();
  expect(() => auditDuplicates(people, directory, heads.slice(0, -1))).toThrow();
});

test("private reports are deterministic, never overwrite another run or print record keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "duplicates-"));
  try {
    const path = (key: string) => join(dir, key);
    writeFileSync(path("people"), JSON.stringify(people));
    writeFileSync(path("directory"), JSON.stringify(directory));
    writeFileSync(path("heads"), heads.map((r) => JSON.stringify(r)).join("\n"));
    const audit = (name: string) => run(dir, path("people"), path("directory"), path("heads"), name);
    expect(JSON.stringify(audit("first"))).not.toContain("profile/");
    audit("second");
    expect(readFileSync(path("first.json"), "utf8")).toBe(readFileSync(path("second.json"), "utf8"));
    expect(statSync(path("first.json")).mode & 0o777).toBe(0o600);
    expect(() => audit("first")).toThrow();
    expect(() => audit("../outside")).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a public navigation decision cannot conceal two contributors from private review", () => {
  const displayed = { ...directory, redirects: [["b", "a"] as [string, string]] };
  expect(auditDuplicates(people, displayed, heads)).toEqual(auditDuplicates(people, directory, heads));
});
