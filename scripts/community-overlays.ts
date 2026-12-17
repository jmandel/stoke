// Local decision copies. All captures, reports and site packages stay outside the checkout.
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { overlays } from "../deploy/ingestion.json";
import { collect as collectLeaders } from "./collect-leaders.cjs";
import { buildPlan } from "./community-build";
import { decisionFile } from "../src/port/sourceCredits";

const repo = realpathSync(resolve(import.meta.dir, ".."));
const local = join(repo, overlays.root, overlays.community);
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const shared = ["policy.sqlite", "leaders.json", "declarations.json", "profile-navigation.json"];
const decisions = [...shared, "units/review.json"];
const routes = ["units/review.json", "recovery/review.json", "recovery/expected.json"];
const optional = ["recovery/shared-accounts.json", decisionFile];
const json = (file: string, data: unknown) =>
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" });

function privateDir(dir: string) {
  const st = lstatSync(dir);
  assert(
    st.isDirectory() && !(st.mode & 0o077) && st.uid === process.getuid?.(),
    "Use a private directory owned by this account",
  );
}

function privateRoot(path: string) {
  const root = realpathSync(path);
  assert(root !== repo && !root.startsWith(repo + sep), "Keep Community exports and runs outside the checkout");
  privateDir(root);
  return root;
}

function copy(source: string, target: string, expected: string) {
  if (source.endsWith(".sqlite"))
    for (const suffix of ["-journal", "-wal"]) {
      assert(!statSync(realpathSync(source) + suffix, { throwIfNoEntry: false })?.size, "Use a closed review ledger");
    }
  assert(statSync(source).isFile() && hash(source) === expected, "Decision differs from manifest: " + target);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  chmodSync(target, 0o600);
  assert(hash(target) === expected, "Decision changed during copy");
}

type Pins = Record<string, string>;
type Receipt = { sites: string; reconcile: string; files: Pins; parent?: string };

// One shared policy for both plans, distinct unit decisions and recovery receipts.
// Refuse stale evidence and existing destinations, even on a repeat invocation.
export function adopt(rootPath: string, sitesFile: string, combinedFile: string, dest = local) {
  const root = privateRoot(rootPath);
  assert(!existsSync(dest), "Already adopted. Keep this copy and choose a new checkpoint.");
  const base = dirname(dest);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  privateDir(base);
  const receipt: Receipt = { sites: hash(sitesFile), reconcile: hash(combinedFile), files: {} };
  const sites = read(sitesFile),
    combined = read(combinedFile);
  assert(sites.plan === "sites" && combined.plan === "reconcile", "Expected sites and reconcile manifests");
  for (const file of shared)
    assert(sites.inputs[file] === combined.inputs[file], "Decision mismatch across builds: " + file);
  const temp = mkdtempSync(join(base, ".adopting-"));
  try {
    for (const [prefix, files, pins] of [
      ["inputs", decisions, sites.inputs],
      ["preview/inputs", routes, combined.inputs],
    ] as const) {
      for (const file of [...files, ...optional.filter((f) => pins[f])]) {
        const name = join(prefix, file);
        copy(join(root, name), join(temp, name), pins[file]);
        receipt.files[name] = pins[file];
      }
    }
    assert(receipt.sites === hash(sitesFile) && receipt.reconcile === hash(combinedFile), "Changed manifest");
    json(join(temp, "receipt.json"), receipt);
    renameSync(temp, dest);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return receipt;
}

// An accepted rescan advances the observation baseline. Existing identity events
// must remain byte-for-byte present, even when an earlier decision was corrected.
function history(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    return db.query("select seq,subject,event from decisions order by seq").all();
  } finally {
    db.close();
  }
}

export function checkpoint(from: string, to: string, ledger: string, leaders?: string) {
  privateDir(from);
  assert(!existsSync(to), "Choose a fresh checkpoint name");
  const original = join(from, "receipt.json");
  const receipt: Receipt = read(original);
  receipt.parent = hash(original);
  const temp = mkdtempSync(join(dirname(to), ".reviewing-"));
  try {
    for (const file of Object.keys(receipt.files)) {
      assert(!file.split("/").some((p) => !p || p === ".." || p === "."), "Invalid decision path");
      const old = join(from, file);
      assert(hash(old) === receipt.files[file], "Original decision changed");
      const source =
        file === "inputs/policy.sqlite" ? ledger : file === "inputs/leaders.json" && leaders ? leaders : old;
      receipt.files[file] = hash(source);
      copy(source, join(temp, file), receipt.files[file]);
    }
    const before = history(join(from, "inputs/policy.sqlite"));
    const after = history(join(temp, "inputs/policy.sqlite"));
    assert(
      JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before),
      "Prior review history must be preserved",
    );
    json(join(temp, "receipt.json"), receipt);
    renameSync(temp, to);
    return { checkpoint: to, added: after.length - before.length };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function stage(rootPath: string, name: string, plan: string, dest = local, leadership = process.env.STOKE_LEADERSHIP) {
  const root = privateRoot(rootPath);
  assert(/^[a-z0-9][a-z0-9_-]*$/i.test(name), "Expected fresh run name");
  privateDir(dest);
  const { options } = buildPlan(["--plan=" + plan]);
  const receipt: Receipt = read(join(dest, "receipt.json"));
  const prefix = options.recover ? "preview/inputs" : "inputs";
  const external = join(root, prefix);
  const parent = join(root, "overlays");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  privateDir(parent);
  const scratch = join(parent, name);
  mkdirSync(scratch, { mode: 0o700 });
  const inputs = join(scratch, "inputs");
  for (const file of [...shared, ...(options.recover ? routes : ["units/review.json"]), ...optional]) {
    const relative = join(shared.includes(file) ? "inputs" : prefix, file);
    const pin = receipt.files[relative];
    if (!pin && optional.includes(file)) {
      assert(!existsSync(join(external, file)), "New optional decisions require adoption: " + file);
      continue;
    }
    copy(join(dest, relative), join(inputs, file), pin);
  }
  if (options.refresh) collectLeaders(join(inputs, "board"), leadership);
  const sources = [
    options.refresh ? "source.db" : "community.db",
    "people.json",
    ...(options.refresh ? [] : ["board"]),
    "public-heads.ndjson",
    "profile-practitioners.ndjson",
    "confluence-practitioners.ndjson",
    ...(options.migration
      ? ["units/inventory.json", "units/issues.ndjson", "units/summary.json", "units/units.json"]
      : []),
    ...(options.recover ? ["recovery/bundles"] : options.migration ? ["issue-heads.ndjson"] : []),
    ...(options.reconcile ? ["recovery/earlier.db"] : []),
  ];
  for (const file of sources) {
    const path = join(inputs, file);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const input = file === "source.db" && process.env.STOKE_INGEST_COMMUNITY_DB ? process.env.STOKE_INGEST_COMMUNITY_DB : join(external,file);
    symlinkSync(realpathSync(input), path);
  }
  json(join(scratch, "receipt.json"), receipt);
  return scratch;
}

export function report(run: string) {
  const counts = read(join(run, "review/counts.json"));
  const summary: Record<string, number> = {};
  for (const k of ["delta", "removed", "held", "merges", "pending", "bindings"])
    summary[k] = read(join(run, "review", k + ".json")).length;
  return { run, counts, summary };
}

if (import.meta.main) {
  process.umask(0o077);
  const [mode, ...args] = process.argv.slice(2);
  const root = resolve(process.env.STOKE_COMMUNITY_ROOT ?? join(repo, "../.agent-scratch/stoke-community"));
  const selected = process.env.STOKE_COMMUNITY_CHECKPOINT;
  assert(!selected || /^[a-z0-9][a-z0-9_-]*$/i.test(selected), "Invalid checkpoint name");
  const dest = selected ? local + "-" + selected : local;
  assert(
    Bun.spawnSync(["git", "check-ignore", "--quiet", join(dest, "inputs/policy.sqlite")], { cwd: repo }).exitCode === 0,
    "Ignore /reconciliation/ in Git first",
  );
  if (mode === "adopt" && args.length === 2) {
    const result = adopt(root, args[0], args[1], dest);
    console.log({ dest, decisions: Object.keys(result.files).length });
  } else if (mode === "checkpoint" && [2, 3].includes(args.length)) {
    assert(/^[a-z0-9][a-z0-9_-]*$/i.test(args[0]), "Invalid checkpoint name");
    console.log(checkpoint(dest, local + "-" + args[0], args[1], args[2]));
  } else if ((mode === "stage" || mode === "build") && args.length === 2 && args[1].startsWith("--plan=")) {
    const [name, arg] = args;
    const path = stage(root, name, arg.slice(7), dest);
    if (mode === "stage") {
      console.log(path);
      process.exit(0);
    }
    const run = join(path, "runs", name);
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", join(import.meta.dir, "community-build.ts"), path, name, arg],
      { stdout: "inherit", stderr: "inherit" },
    );
    if (existsSync(join(run, "review/counts.json"))) console.log(JSON.stringify(report(run)));
    if (result.exitCode !== 0) throw Error("Community build failed. Inspect " + run);
  } else
    throw Error(
      "Expected adopt SITES_MANIFEST RECONCILE_MANIFEST or stage/build RUN --plan=NAME or checkpoint NAME POLICY [LEADERS]",
    );
}
