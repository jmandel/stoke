import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { profileNavigation } from "./community-navigation";
import { scan } from "./reconcile-people";
import type { Decision } from "../src/port/reconciliation";
import { sourceKey } from "../src/port/reconciliation";
import { reviewedProfiles, profileRedirects } from "../src/demoProfiles";

const key = "protected-source";
const source = {
  key: sourceKey("confluence.hl7.org", key),
  names: ["Morgan Example"],
  handles: ["former"],
  contexts: [],
};
const old = "cf-former";
const profiles = ["survivor", "separate"].map((id) => ({ id, name: source.names[0], contact: "contact-" + id }));
const people = [{ id: old, name: "Former" }, ...profiles];
const head = (id: string, legacy = false, active = false) => ({
  key: "Practitioner/" + id,
  scope: "public",
  version: 1,
  body: JSON.stringify({
    resourceType: "Practitioner",
    id,
    active,
    name: [{ text: "Historic" }],
    ...(legacy && { identifier: [{ system: "https://confluence.hl7.org/user-key", value: key }] }),
  }),
});
const heads = people.map((p) => head(p.id, p.id === old));
const audit = { reviewer: "reviewer", reason: "Reviewed exact source contribution" };

test("only a separately published navigation survives replay, never a hold, split or re-merge", () => {
  const db = new Database(":memory:");
  try {
    const step = (action?: Decision["action"], target?: string) => {
      const before = scan(db, [source], people);
      if (!action) return before.resolved;
      const row = [...before.resolved, ...before.pending, ...before.held][0];
      return scan(db, [source], people, [{ ...audit, action, target, key: source.key, version: row.version }])
        .resolved;
    };
    const linked = step("link", "survivor");
    const trial = profileNavigation(heads, linked, profiles, []);
    expect(trial.redirects.size).toBe(0);
    const publish = { ...trial.candidates[0], ...audit, action: "publish" as const };
    const replay = () => profileNavigation(heads, step(), profiles, [publish]);
    expect([...replay().redirects]).toEqual([[old, "survivor"]]);
    expect([...replay().redirects]).toEqual([[old, "survivor"]]);
    expect(() => profileNavigation(heads, linked, profiles, [publish, publish])).toThrow();
    expect(profileNavigation(heads, linked, profiles, [{ ...publish, to: "separate" }]).withheld).toBe(1);
    for (const replacement of [head(old), head(old, true, true), { ...heads[0], version: 2 }])
      expect(profileNavigation([replacement, ...heads.slice(1)], linked, profiles, [publish]).withheld).toBe(1);
    expect(profileNavigation([...heads, head("cf-also", true)], linked, profiles, [publish]).withheld).toBe(1);
    expect(() =>
      profileNavigation([...heads, { ...head("hidden"), scope: "private" }], linked, profiles, [publish])
    ).toThrow();
    step("reopen");
    expect(replay().withheld).toBe(1);
    step("hold");
    expect(replay().withheld).toBe(1);
    step("reopen");
    step("link", "separate");
    expect(replay().withheld).toBe(1);
    const split = { ...replay().candidates[0], ...audit, action: "publish" as const };
    expect([...profileNavigation(heads, step(), profiles, [split]).redirects]).toEqual([[old, "separate"]]);
    step("reopen");
    step("link", "survivor");
    expect(replay().withheld).toBe(1);
  } finally {
    db.close();
  }
});

test("the overlay rejects chains and cannot take aliases from an unreviewed profile", () => {
  const links = reviewedProfiles(
    [{ ...profiles[0], redirectFrom: [old] }],
    people.map((p) => p.id)
  );
  expect(profileRedirects(links).size).toBe(0);
  expect(() => profileRedirects(profiles.map((p) => ({ ...p, redirectFrom: [old] })))).toThrow();
  expect(() =>
    profileRedirects([
      { ...profiles[0], redirectFrom: [old] },
      { ...profiles[1], id: old },
    ])
  ).toThrow();
});

test("restore the original keyed assignment only against matching public heads and count distinct cases", () => {
  const linked = [{ source, candidates: [], version: "v1", target: profiles[0].id, status: "linked" as const }];
  const withFields = (row: typeof heads[number], extra: object) => ({
    ...row,
    body: JSON.stringify({ ...JSON.parse(row.body), ...extra }),
  });
  const current = [head(old), ...heads.slice(1)];
  const projection = current.map((row) => withFields(row, { name: undefined }));
  const imported = [heads[0]];
  const run = (evidence = { current, imported }) => profileNavigation(projection, linked, profiles, [], evidence);
  expect(() => profileNavigation(projection, linked, profiles, [])).toThrow("full public");
  expect(() =>
    run({ current, imported: [withFields(imported[0], { meta: { tag: [{ code: "SUBSETTED" }] } })] })
  ).toThrow("full public");
  expect(() => run({ current: current.slice(1), imported })).toThrow("set changed");
  expect(() => run({ current: [{ ...current[0], version: 2 }, ...current.slice(1)], imported })).toThrow(
    "snapshot changed"
  );
  const result = run();
  expect(result.matches.distinct).toBe(1);
  expect(result.candidates).toHaveLength(1);
  const publish = { ...result.candidates[0], ...audit, action: "publish" as const };
  const reload = (archive: typeof imported) =>
    profileNavigation(projection, linked, profiles, [publish], { current, imported: archive });
  expect([...reload(imported).redirects]).toEqual([[old, profiles[0].id]]);
  expect(reload([]).matches.missing).toBe(1);
  expect(reload([{ ...imported[0], version: 2 }]).withheld).toBe(1);
  expect(run({ current: heads, imported }).matches.duplicate).toBe(0);
  const identifier = JSON.parse(imported[0].body).identifier[0];
  const duplicate = reload([withFields(imported[0], { identifier: [identifier, identifier] })]);
  expect(duplicate.matches.duplicate).toBe(1);
  expect(duplicate.redirects.size).toBe(0);
  const ambiguous = reload([...imported, head("cf-duplicate", true)]);
  expect(ambiguous.matches.ambiguous).toBe(1);
  expect(ambiguous.redirects.size).toBe(0);
  expect(reload([withFields(imported[0], { name: [{ text: "Changed" }] })]).matches.ambiguous).toBe(1);
  expect(reload([head(profiles[0].id, true)]).matches.same).toBe(1);
  const unknown = { name: [{ text: "Unknown" }] };
  const placeholders = {
    current: [withFields(current[0], unknown), ...current.slice(1)],
    imported: [withFields(imported[0], unknown)],
  };
  expect(run(placeholders).matches.emptyPlaceholders).toBe(1);
  expect(run(placeholders).candidates).toHaveLength(0);
  const page = {
    scope: "public",
    key: "Composition/cf-42",
    version: 1,
    body: JSON.stringify({
      resourceType: "Composition",
      id: "cf-42",
      author: [{ reference: "Practitioner/" + old }],
    }),
  };
  const credited = profileNavigation([...projection, page], linked, profiles, [], placeholders);
  expect(credited.candidates[0].pages).toBe(1);
  expect(credited.redirects.size).toBe(0);
});
