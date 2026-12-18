// One offline build-host entry point. Never connect to a running site or fetch from Atlassian.
// Loads directly from SQLite + reconciliation overlays using deploy/ingestion.json — zero .zst bundles.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync, lstatSync, renameSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import config from "../deploy/ingestion.json";
import { sha } from "../src/port/confluenceAuthors";
import { assertSiteName, resolveIngestionPaths } from "../src/port/sitePolicy";
import { reviewTracks } from "./confiforms/review-tracks";
import { refreshForms } from "./confiforms/refresh";
import { reviewContent } from "./review-content";

process.umask(0o077);
const { repoRoot: repo, exportsRoot: source, overlaysRoot: local, exports: paths } = resolveIngestionPaths();
const community = resolve(process.env.STOKE_COMMUNITY_ROOT || join(repo, "../.agent-scratch/stoke-community"));
const [command, ...rest] = process.argv.slice(2);
const usage =
  "ingest paths | run NAME [sites|refresh|reconcile] | forms NAME [RUN_NUMBER] [--packet] | accept NAME | load SITE [--check|--install] [--run NAME | --identity-run DIR]";
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const write = (path: string, body: Buffer | string) => writeFileSync(path, body, { flag: "wx", mode: 0o600 });
function privateDir(path: string) {
  const info = lstatSync(path);
  assert(
    info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077),
    "Expected private directory " + path,
  );
}
function runScript(script: string, params: string[], extraEnv: Record<string, string> = {}) {
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, script), ...params], {
    env: {
      ...process.env,
      STOKE_EXPORTS: source,
      STOKE_INGEST_COMMUNITY_DB: paths.community,
      STOKE_COMMUNITY_ROOT: community,
      ...extraEnv,
    },
    cwd: repo,
    stdout: "inherit",
    stderr: "inherit",
  });
  assert(result.exitCode === 0, "Review " + script + " output");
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

if (command === "load") {
  const [siteArg, ...flags] = rest;
  const site = assertSiteName(siteArg ?? "");
  let mode: "--check" | "--install" = "--check";
  let runName: string | undefined;
  let identityRun: string | undefined;
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i];
    if (f === "--check" || f === "--install") mode = f;
    else if (f === "--run") runName = flags[++i];
    else if (f === "--identity-run") identityRun = flags[++i];
    else throw Error(usage);
  }
  assert(process.env.STOKE_ENGINE_REHEARSAL, "Set STOKE_ENGINE_REHEARSAL to the local loopback PG database");
  if (runName) {
    assert(!identityRun && /^[a-z0-9][a-z0-9_-]*$/i.test(runName), usage);
    const completePath = join(local, "runs", runName, "complete.json");
    assert(existsSync(completePath), "Incomplete or missing review run: " + runName);
    identityRun = json(completePath).identityRun;
  }
  const env = { STOKE_DEMO: "1" };
  runScript("engine-upgrade-meetings.ts", [mode], env);
  runScript("engine-preview-admin.ts", [site, mode === "--install" ? "--install" : "--validate"], env);
  if (identityRun) {
    if (mode === "--install")
      runScript("engine-preview-directory.ts", ["--site", site, "--identity-run", identityRun, "--db", paths.community], env);
    runScript("engine-preview-links.ts", [mode], env);
    runScript("engine-preview-authors.ts", [mode, "--identity-run", identityRun, "--db", paths.community], env);
  } else {
    runScript("engine-preview-links.ts", [mode], env);
  }
  runScript("confiforms/install.ts", ["--site", site, mode], env);
  if (existsSync(join(import.meta.dir, "import-whova.ts")) && existsSync(paths.whova)) {
    runScript("import-whova.ts", ["--site", site, mode], env);
  }
  process.exit(0);
}

const [name, ...args] = rest;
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

if (command === "run" || command === "forms") {
  const writePacket = command === "forms" && args.includes("--packet");
  const cleanArgs = args.filter((a) => a !== "--packet");
  const plan = cleanArgs[0] ?? "sites";
  assert(
    cleanArgs.length <= 1 &&
      (command === "run" ? ["sites", "refresh", "reconcile"].includes(plan) : !cleanArgs.length || /^[1-9]\d*$/.test(plan)),
    usage,
  );
  mkdirSync(folder, { mode: 0o700 });
  if (command === "run") write(join(folder, "plan.json"), JSON.stringify({ plan }) + "\n");
  const tracks = reviewTracks(paths.confluence);
  write(join(folder, "track-review.json"), JSON.stringify(tracks, null, 2) + "\n");
  console.log("Connectathon track review", tracks.counts);
  const result = refreshForms(
    source,
    overlay,
    folder,
    command === "forms" && cleanArgs.length ? Number(cleanArgs[0]) : undefined,
    { writePacket },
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
    write(
      join(folder, "complete.json"),
      JSON.stringify({
        identityRun,
        plan,
        contentDigest: sha(readFileSync(report)),
        baselineDigest: sha(readFileSync(join(folder, "baseline.json"))),
      }) + "\n",
    );
  }
  console.log("Private reports", folder);
} else if (command === "accept") {
  assert(!args.length, usage);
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
  for (const [from, to] of [[current, baseline], ...(complete ? [[report, contentBaseline]] : [])]) {
    if (existsSync(to))
      write(join(folder, "previous-" + basename(to === baseline ? current : report)), readFileSync(to));
    write(to + ".next", readFileSync(from));
    renameSync(to + ".next", to);
  }
  console.log("Updated comparison baseline only. No decisions were changed.");
} else throw Error(usage);
