// One offline entry point. Never connect to a running site or fetch from Atlassian.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync, lstatSync, realpathSync, renameSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import config from "../deploy/ingestion.json";
import { sha } from "../src/port/confluenceAuthors";
import { reviewTracks } from "./confiforms/review-tracks";
import { refreshForms } from "./confiforms/refresh";
import { reviewContent } from "./review-content";

process.umask(0o077);
const repo = resolve(import.meta.dir, "..");
const local = join(repo, config.overlays.root);
const source = resolve(process.env.STOKE_EXPORTS || resolve(repo, config.exports.root));
const paths = Object.fromEntries(
  Object.entries(config.exports)
    .filter(([k]) => k !== "root")
    .map(([k, v]) => [k, join(source, v)]),
);
const community = resolve(process.env.STOKE_COMMUNITY_ROOT || join(repo, "../.agent-scratch/stoke-community"));
const [command, name, ...args] = process.argv.slice(2);
const usage =
  "ingest paths | run NAME [sites|refresh|reconcile] | forms NAME [RUN_NUMBER] | accept NAME | stage NAME SITE NEW_SITE_DIRECTORY";
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const write = (path: string, body: Buffer | string) => writeFileSync(path, body, { flag: "wx", mode: 0o600 });
function privateDir(path: string) {
  const info = lstatSync(path);
  assert(
    info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077),
    "Expected private directory " + path,
  );
}
if (command === "paths") {
  console.log(
    JSON.stringify(
      {
        source,
        paths: Object.fromEntries(Object.entries(paths).map(([k, path]) => [k, { path, present: existsSync(path) }])),
        local,
        community,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}
assert(name && /^[a-z0-9][a-z0-9_-]*$/i.test(name), usage);
assert(
  Bun.spawnSync(["git", "check-ignore", "-q", join(local, "runs", name, "baseline.json")], { cwd: repo }).exitCode ===
    0,
  "Ignore reconciliation before building",
);
privateDir(local);
const runs = join(local, "runs");
mkdirSync(runs, { recursive: true, mode: 0o700 });
privateDir(runs);
const folder = join(runs, name);
const overlay = join(local, config.overlays.forms);
const report = join(folder, "content.json");
const baseline = join(overlay, "baseline.json");
const contentBaseline = join(local, "content/baseline.json");
function runScript(script: string, params: string[]) {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, script), ...params], {
    env: {
      ...process.env,
      STOKE_EXPORTS: source,
      STOKE_INGEST_COMMUNITY_DB: paths.community,
      STOKE_COMMUNITY_ROOT: community,
    },
    cwd: repo,
    stdout: "inherit",
    stderr: "inherit",
  });
  assert(result.exitCode === 0, "Review " + script + " output");
}
if (command === "run" || command === "forms") {
  const plan = args[0] ?? "sites";
  assert(
    args.length <= 1 &&
      (command === "run" ? ["sites", "refresh", "reconcile"].includes(plan) : !args.length || /^[1-9]\d*$/.test(plan)),
    usage,
  );
  mkdirSync(folder, { mode: 0o700 });
  if (command === "run") write(join(folder, "plan.json"), JSON.stringify({ plan }) + "\n");
  const tracks = reviewTracks(paths.confluence);
  write(join(folder,"track-review.json"),JSON.stringify(tracks,null,2)+"\n");
  console.log("Connectathon track review",tracks.counts);
  const result = refreshForms(
    source,
    overlay,
    folder,
    command === "forms" && args.length ? Number(args[0]) : undefined,
  );
  console.log(JSON.stringify(result, null, 2));
  if (command === "run") {
    const content = reviewContent(
      paths.community,
      existsSync(contentBaseline) ? json(contentBaseline).inventory : undefined,
    );
    write(report, JSON.stringify(content) + "\n");
    console.log("Content", content.counts);
    assert(!content.inventory.unconfiguredProjects.length, "Check new projects in content.json");
    runScript("community-overlays.ts", ["build", name, "--plan=" + plan]);
    const identityRun = join(community, "overlays", name, "runs", name);
    runScript("confluence-author-evidence.ts", [paths.community, identityRun, join(folder, "authors.zst")]);
    write(
      join(folder, "complete.json"),
      JSON.stringify({
        identityRun,
        plan,
        authorDigest: sha(readFileSync(join(folder, "authors.zst"))),
        contentDigest: sha(readFileSync(report)),
        baselineDigest: sha(readFileSync(join(folder, "baseline.json"))),
      }) + "\n",
    );
  }
  console.log("Private reports", folder);
} else if (command === "accept" || command === "stage") {
  privateDir(folder);
  const current = join(folder, "baseline.json");
  const receipt = json(current);
  assert(
    receipt.policy === sha(JSON.stringify(config)) &&
      receipt.decisions === sha(JSON.stringify(json(join(overlay, "decisions.json")).decisions)),
    "Review inputs changed. Run again.",
  );
  const complete = existsSync(join(folder, "complete.json")) ? json(join(folder, "complete.json")) : undefined;
  assert(complete || (!existsSync(report) && !existsSync(join(folder, "plan.json"))), "Incomplete run");
  if (complete)
    assert(
      sha(readFileSync(current)) === complete.baselineDigest && sha(readFileSync(report)) === complete.contentDigest,
      "Changed review inventory",
    );
  if (command === "accept") {
    assert(!args.length, usage);
    for (const [from, to] of [[current, baseline], ...(complete ? [[report, contentBaseline]] : [])]) {
      if (existsSync(to))
        write(join(folder, "previous-" + basename(to === baseline ? current : report)), readFileSync(to));
      write(to + ".next", readFileSync(from));
      renameSync(to + ".next", to);
    }
    console.log("Updated comparison baseline only. No decisions were changed.");
  } else {
    const [site, path] = args;
    assert(args.length === 2 && complete && Object.hasOwn(config.sites, site), usage);
    const target = realpathSync(path);
    privateDir(target);
    assert(
      basename(target) === site && existsSync(join(target, "profiles/_index.json")),
      "Expected staged Community directory for " + site,
    );
    const manifest = json(join(complete.identityRun, "manifest.json"));
    const expected = manifest.outputs.find((x: any) => x.site === site);
    assert(
      expected && expected.origin === config.sites[site as keyof typeof config.sites].origin,
      "Wrong site manifest",
    );
    const dir = expected.audience === "tailnet" ? join(target, "directory") : target;
    for (const [file, digest] of [
      [join(dir, "directory.bin"), expected.directory],
      [join(dir, "key"), expected.key],
      [join(target, "profiles/_index.json"), expected.index],
    ]) {
      assert(sha(readFileSync(file)) === digest, "Staged directory differs from identity run");
    }
    for (const [id, digest] of Object.entries(expected.hashes)) {
      assert(
        /^[A-Za-z0-9.-]{1,64}$/.test(id) && sha(readFileSync(join(target, "profiles", id + ".json"))) === digest,
        "Staged profile differs from identity run",
      );
    }
    const pkg = readFileSync(join(folder, site, "forms.zst")),
      authors = readFileSync(join(folder, "authors.zst"));
    assert(
      sha(pkg) === receipt.sites.find((s: any) => s.site === site)?.sha256 && sha(authors) === complete.authorDigest,
      "Changed site inputs",
    );
    assert(
      !existsSync(join(target, "forms.zst")) && !existsSync(join(target, "authors.zst")),
      "Use a new site directory",
    );
    write(join(target, "forms.zst"), pkg);
    write(join(target, "authors.zst"), authors);
    console.log("export STOKE_PREVIEW_FORMS_SHA=" + sha(pkg) + " STOKE_PREVIEW_AUTHORS_SHA=" + sha(authors));
  }
} else throw Error(usage);
