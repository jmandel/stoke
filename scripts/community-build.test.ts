import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlan, communityPolicy, sitePolicy } from "./community-build";
import { stageSite } from "./community-stage";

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
  expect(buildPlan(["--plan=public"]).targets.map((t) => t.audience)).toEqual([
    "public",
  ]);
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

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function fixture(run: string, site: string) {
  const root = join(run, site);
  mkdirSync(join(root, "profiles"), { recursive: true, mode: 0o700 });
  const dir = site === "woodear" ? "directory/" : "";
  if (dir) mkdirSync(join(root, dir), { mode: 0o700 });
  function file(path: string) {
    writeFileSync(join(root, path), path);
    return digest(path);
  }
  const contacts = file("directory-contacts.json"); // Also place a stray private file in the public source.
  const output = {
    site,
    ...sitePolicy(site),
    profiles: 1,
    contacts,
    key: file(dir + "key"),
    directory: file(dir + "directory.bin"),
    index: file("profiles/_index.json"),
    hashes: { account: file("profiles/account.json") },
  };
  writeFileSync(
    join(run, "manifest.json"),
    JSON.stringify({
      policy: digest(JSON.stringify(communityPolicy())),
      counts: { profiles: 1 },
      outputs: [output],
    })
  );
  return root;
}
for (const site of ["stoke", "woodear"])
  test(
    "stage only verified " + site + " import files without runtime settings",
    () => {
      const run = mkdtempSync(join(tmpdir(), "community-"));
      try {
        fixture(run, site);
        expect(() =>
          stageSite(run, site === "stoke" ? "woodear" : "stoke")
        ).toThrow();
        stageSite(run, site);
        const dest = join(run, "install", site);
        expect(readdirSync(dest).sort()).toEqual(
          site === "stoke" ? ["directory.bin", "key", "profiles"] : ["directory", "profiles"]
        );
        expect(readFileSync(join(dest, "profiles/account.json"), "utf8")).toBe(
          "profiles/account.json"
        );
      } finally {
        rmSync(run, { recursive: true });
      }
    }
  );
test("a swapped directory key fails before the release folder becomes available", () => {
  const run = mkdtempSync(join(tmpdir(), "community-"));
  try {
    const source = fixture(run, "stoke");
    writeFileSync(join(source, "key"), "changed");
    expect(() => stageSite(run, "stoke")).toThrow(
      /artifact changed/
    );
    expect(readdirSync(join(run, "install"))).not.toContain("stoke");
  } finally {
    rmSync(run, { recursive: true });
  }
});
