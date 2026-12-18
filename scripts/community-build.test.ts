import { expect, test } from "bun:test";
import { buildPlan, communityPolicy, sitePolicy } from "./community-build";

test("Community receipt retains the original fields when other import settings change", () => {
  const policy = communityPolicy();
  expect(Object.keys(policy)).toEqual(["format", "plans", "sites"]);
  for (const [name, site] of Object.entries(policy.sites)) {
    expect(Object.keys(site)).toEqual(["origin", "audience", "demoSuperAdmin", "directoryContacts"]);
    expect(site).toMatchObject(sitePolicy(name));
  }
});

test("named plans preserve the same checks on fresh capture and replay", () => {
  const full = buildPlan(["--plan=refresh"]);
  expect(full.sites).toEqual(["stoke", "woodear"]);
  expect(full.options).toEqual({
    refresh: true,
    audit: true,
    migration: true,
    officers: true,
    recover: false,
    reconcile: false,
  });
  const replay = buildPlan(["--plan=replay"]);
  const sites = buildPlan(["--plan=sites"]);
  expect(sites.targets).toEqual(full.targets);
  expect(sites.options).toEqual({ ...full.options, refresh: false, migration: false, officers: false });
  expect(replay.options).toEqual({ ...full.options, refresh: false });
  expect(replay.targets).toEqual(full.targets);
  expect(buildPlan(["--plan=restore"]).options).toEqual({
    ...replay.options,
    recover: true,
  });
  expect(buildPlan(["--plan=reconcile"]).options).toEqual({
    ...replay.options,
    recover: true,
    reconcile: true,
  });
  expect(buildPlan(["--plan=public"]).targets.map((t) => t.audience)).toEqual(["public"]);
  for (const args of [
    ["--plan=public", "woodear"],
    ["--plan=unknown"],
    ["--refreh"],
    ["--recover"],
    ["--migration", "--reconcile"],
    ["--plan=restore", "--reconcile"],
    ["--refresh", "--recover", "--migration"],
    ["stoke", "stoke"],
    ["--officers", "--audit", "--migration", "stoke"],
  ]) {
    expect(() => buildPlan(args)).toThrow();
  }
});
