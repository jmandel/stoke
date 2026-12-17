// Produce one installable directory from a completed private build. No network.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { communityPolicy, sitePolicy } from "./community-build";

const hash = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

export function stageSite(runPath: string, site: string) {
  const { origin, audience } = sitePolicy(site);
  const run = realpathSync(runPath);
  const privateFolder = (path: string) => {
    const stats = lstatSync(path);
    assert(
      stats.isDirectory() &&
        !(stats.mode & 0o077) &&
        stats.uid === process.getuid?.(),
      "Expected a private directory"
    );
  };
  privateFolder(run);
  const manifest = JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
  assert(
    manifest.policy === hash(JSON.stringify(communityPolicy())),
    "Community site configuration changed. Rebuild before staging."
  );
  const expected = manifest.outputs.find((s: any) => s.site === site);
  assert(
    expected?.origin === origin && expected.audience === audience,
    "Wrong site or audience"
  );
  const local = audience === "tailnet";
  const base = local ? "directory/" : "";
  const source = join(run, site);
  privateFolder(source);
  privateFolder(join(source, "profiles"));
  if (local) privateFolder(join(source, "directory"));
  const install = join(run, "install");
  mkdirSync(install, { recursive: true, mode: 0o700 });
  privateFolder(install);
  const stage = join(install, "." + site);
  mkdirSync(stage, { mode: 0o700 });
  mkdirSync(join(stage, "profiles"), { mode: 0o700 });
  if (local) mkdirSync(join(stage, "directory"), { mode: 0o700 });
  // Never recursively copy the run or the source tree. Only write checked bytes.
  function copy(file: string, digest: string) {
    const path = join(source, file);
    assert(lstatSync(path).isFile(), "Expected a regular artifact");
    const bytes = readFileSync(path);
    assert(
      hash(bytes) === digest,
      "Community artifact changed. Rebuild before staging."
    );
    writeFileSync(join(stage, file), bytes, { flag: "wx", mode: 0o600 });
  }
  copy(base + "directory.bin", expected.directory);
  copy(base + "key", expected.key);
  copy("profiles/_index.json", expected.index);
  const ids = Object.keys(expected.hashes);
  assert(
    ids.length === expected.profiles && ids.length === manifest.counts.profiles
  );
  for (const id of ids) {
    assert(/^[A-Za-z0-9.-]{1,64}$/.test(id), "Invalid profile id");
    copy("profiles/" + id + ".json", expected.hashes[id]);
  }
  renameSync(stage, join(install, site));
  return { site, origin, audience, profiles: ids.length };
}

if (import.meta.main) {
  process.umask(0o077);
  const [run, site, ...extra] = process.argv.slice(2);
  assert(
    run && site && !extra.length,
    "Expected a completed run and site"
  );
  console.log(stageSite(run, site));
}
