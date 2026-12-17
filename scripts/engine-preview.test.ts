import { SQL } from "bun";
import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "../src/engine/store";
import { SYS_ISSUE_KEY, basicToFieldSet, fieldSetToBasic } from "../src/model";
import { communityFieldSet } from "../src/port/communityResources";
import { HL7_FIELDS } from "../src/workflow/hl7";
import { digest, records } from "./community-resources";
import type { preparePlacement } from "./engine-community-preflight";
import { buildPreview } from "./engine-preview-build";
import { bundles, stagePreview } from "./engine-preview-stage";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });
const stamp = "2026-12-15T18:00:00.000Z", at = "2026-04-01T11:23:00.123456+03:00";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const task = (id: string, version: number, description: string) => ({
  resourceType: "Task", id, status: "requested", intent: "order", description,
  meta: { versionId: String(version), lastUpdated: at },
});
const old = task("placed", 1, "earliest"), current = task("placed", 2, "exact predecessor");
const owner = { ...task("jira-baldef-1", 1, "restored"), status: "draft",
  identifier: [{system: SYS_ISSUE_KEY, value: "BALDEF-1"}] };
const title = "Meeting\u2028minutes";
const page = { resourceType: "Composition", id: "minutes", title, status: "final", type: { text: "minutes" },
  date: at, author: [{ display: "Clerk" }], meta: { versionId: "1", lastUpdated: at } };
const fields = fieldSetToBasic(HL7_FIELDS);
Object.assign(fields.meta, page.meta);
fields.extension.push({ url: "https://example.org/extra", valueString: "keep" });
const key = (r: any) => r.resourceType + "/" + r.id;
const body = (r: any) => JSON.stringify(r).replace('{"resourceType"', '{ "resourceType"');
const line = (r: any) => [key(r), r.meta.versionId, at, body(r), "[]"].join("\x1f") + "\n";

function fixture(variant = "") {
  const dir = mkdtempSync(join(tmpdir(), "engine-preview-"));
  dirs.push(dir);
  const input = join(dir, "inputs/recovery/bundles"), run = join(dir, "runs/combined");
  for (const d of [input, run]) mkdirSync(d, { recursive: true });
  const entries: Record<string, string> = {
    "core.public": line(variant === "draft" ? { ...page, status: "preliminary" } : page) + line(current),
    "versions.public": line(task("placed", 1, "obsolete")),
    "credential-fixes": line(old),
  };
  if (variant === "orphan") entries.fix = line({ resourceType: "Communication", id: "orphan", status: "completed",
    partOf: [{ reference: "Task/missing" }], meta: { versionId: "1", lastUpdated: at } });
  if (variant === "large") entries.fix = Array.from({ length: 23 }, (_, i) =>
    line({ ...page, id: "batch-" + (23 - i), title: "Batch " + ("a".repeat(64000)) })).join("");
  if (variant === "duplicate") entries.fix = line(page);
  if (variant === "fields") entries.fix = line(fields);
  if (variant === "unmatched") entries["credential-fixes"] += line(task("unmatched", 1, "unmatched"));
  if (variant === "held") entries.fix = line(task("held", 1, "occupied"));
  const sums = bundles.map(name => {
    const path = join(input, name + ".zst");
    const proc = Bun.spawnSync(["zstd", "-qc"], { stdin: Buffer.from(entries[name] ?? "") });
    expect(proc.exitCode).toBe(0);
    writeFileSync(path, proc.stdout);
    return digest(path) + "  " + name + ".zst\n";
  }).join("");
  writeFileSync(join(input, "bundles.sha256"), sums);
  const extra = variant === "large" ? 23 : Number(variant === "orphan" || variant === "fields");
  const audit = { loader: digest(join(import.meta.dir, "engine-public-load.sql")), heads: 3 + extra, revisions: 4 + extra };
  const manifest = JSON.stringify({ recovery: { manifest: sha(sums), audit } });
  writeFileSync(join(run, "manifest.json"), manifest);
  const stage = join(dir, "candidate");
  const replay: typeof preparePlacement = async (_, __, visit) => {
    const expected = new Map();
    for (const r of [owner, current]) {
      const version = Number(r.meta.versionId);
      const prior = { version, key: key(r), body: body(r), scope: "public" };
      expected.set(key(r), { version, changed: true, hash: sha(body(r)) });
      visit!({ key: key(r), version: version + 1, prior, resource: { ...r, description: "placed" } });
    }
    const home = { resourceType: "Group", id: "home", actual: true, type: "person", name: "Home" };
    visit!({ key: key(home), version: 1, scope: "private-home", resource: home });
    visit!({ key: "Task/new", version: 1, resource: task("new", 1, "created") });
    return {
      expected, earlier: new Map([["Task/placed@1", sha(body(old))]]), reconstructed: new Set([key(owner)]),
      repairs: new Map([[key(owner), { original: body(owner), proposed: owner }]]), sample: undefined,
      vacant: new Set([key(home), "Task/new", "Task/held"]), owners: new Map(), counters: new Map(),
      held: new Map([["Task/held", "FHIR-9"]]), dependents: new Map(), reservations: new Map(),
      dependencies: { watched: new Set(), revisions: new Map(), recoveredChildren: new Set() },
    };
  };
  return { dir, stage, build: () => stagePreview(stage, stamp,
    ["--intake", dir, "policy", at, "report", "--reconciled", run, sha(manifest)], replay) };
}

test("fresh preview preserves original bytes, history, corrections, source times and protected scopes", async () => {
  const { stage, build } = fixture();
  const result = await build();
  expect(result).toMatchObject({ heads: 5, versions: 8, creates: 2, updates: 2, restored: 1, held: 1 });
  const revisions = [...records(join(stage, "database/revision.ndjson"))];
  expect(revisions.map(row => row.key)).toEqual(["Composition/minutes", "Group/home", "Task/jira-baldef-1",
    "Task/jira-baldef-1", "Task/new", "Task/placed", "Task/placed", "Task/placed"]);
  expect(revisions[0]).toMatchObject({ body: body(page), recorded: "2026-04-01T08:23:00.123456Z" });
  expect(revisions[2].body).toBe(body(owner));
  expect(revisions[5].body).toBe(body(old));
  expect(revisions[6].body).toBe(body(current));
  expect(JSON.parse(revisions[7].body).meta).toEqual({ versionId: "3", lastUpdated: stamp });
  expect((await fixture().build()).digest).toBe(result.digest);
});
test("Community placement retires the Work Group definition and preserves Jira replay", async () => {
  const { stage, build } = fixture("fields");
  expect(await build()).toMatchObject({ heads: 6, versions: 10, creates: 2, updates: 3 });
  const revisions = [...records(join(stage, "database/revision.ndjson"))].filter(r => r.key === key(fields));
  expect(revisions).toHaveLength(2);
  expect(revisions[0].body).toBe(body(fields));
  const next = JSON.parse(revisions[1].body);
  expect(next.meta).toEqual({ ...fields.meta, versionId: "2", lastUpdated: stamp });
  expect(next.extension.at(-1)).toEqual(fields.extension.at(-1));
  expect(basicToFieldSet(next).fields).toEqual(HL7_FIELDS.fields.filter(f => f.key !== "workgroup"));
  expect(basicToFieldSet(next).source).toBe(HL7_FIELDS.source);
  expect(revisions[1].body).not.toMatch(/work ?group/i);
  expect(communityFieldSet(next)).toBeUndefined();
});
test("sort and UTF-8 reader retain records across multiple backpressure boundaries", async () => {
  const { stage, build } = fixture("large");
  expect((await build()).versions).toBe(31);
  const keys = [...records(join(stage, "database/resource.ndjson"))].map(r => r.key);
  expect(keys.length).toBe(28);
  expect(keys).toEqual(keys.toSorted());
});
for (const variant of ["duplicate", "unmatched", "draft", "held"])
  test("refuse " + variant + " in fresh source", async () => {
    const { stage, build } = fixture(variant);
    await expect(build()).rejects.toThrow();
    expect(await Bun.file(join(stage, "preview.json")).exists()).toBe(false);
  });

const admin = process.env.ENGINE_TEST_DB;
const container = process.env.STOKE_TEST_PARALLEL_PG;
const parallel = container ? {container,workers:2} : undefined;
const base = "http://localhost/fhir";
test.skipIf(!admin)("fresh PG16 native restore, search, history, access and standard backup readback", async () => {
  const { dir, stage, build } = fixture("fields");
  const result = await build();
  const saved = join(dir, "backup");
  await expect(buildPreview(admin!, stage, sha("wrong"), base)).rejects.toThrow("Changed preview receipt");
  const info = await buildPreview(admin!, stage, result.digest, base, saved, undefined, parallel);
  expect(info.backup).toBe(digest(join(saved, "manifest.json")));
  expect(info.heads).toBe(6);
  const db = new SQL(new URL("/" + info.database, admin!).href);
  try {
    const engine = new Engine(db, base);
    const get = (path: string, scopes = ["public"]) => engine.handle(new Request(base + "/" + path),
      { actor: "anonymous", epoch: "one", scopes });
    expect((await (await get("Composition/minutes")).json()).title).toBe(title);
    expect((await (await get(key(fields))).json()).meta.versionId).toBe("2");
    expect(await (await get(key(fields))).text()).not.toMatch(/work ?group/i);
    expect(await (await get(key(fields) + "/_history/1")).text()).toContain("workgroup");
    expect((await (await get("Task/placed/_history/1")).json()).description).toBe("earliest");
    expect((await (await get("Task/placed")).json()).description).toBe("placed");
    expect((await (await get("Task?_id=new")).json()).entry[0].resource.id).toBe("new");
    expect((await get("Task/held")).status).toBe(404);
    expect((await get("Group/home")).status).toBe(404);
    expect((await get("Group/home", ["private-home"])).status).toBe(200);
    expect(await db`select 1 from outbox`).toHaveLength(0);
  } finally {
    await db.close();
  }
  const source = process.env.STOKE_TEST_TRANSFER_PG;
  if (source) {
    // Exercise clone cleanup on both success and command failure.
    const trial = (status: number) => execFileSync("bash", [
      "scripts/engine-preview-trial.sh", source, process.execPath, "--no-env-file", "-e", `
        const url = process.env.STOKE_ENGINE_REHEARSAL;
        if (url !== process.env.STOKE_CAPACITY_CLONE || url.endsWith("/${info.database}")) process.exit(90);
        const db = new Bun.SQL(url);
        const [row] = await db.unsafe("select count(*) as heads from resource");
        if (Number(row.heads) !== 6) process.exit(91);
        await db.unsafe("create table trial_marker (value int)");
        await db.close();
        process.exit(${status});
      `], { env: { ...process.env, STOKE_ENGINE_REHEARSAL: new URL("/" + info.database, admin!).href },
        stdio: "pipe" });
    trial(0);
    try {
      trial(42);
      throw Error("Lost the trial exit status");
    } catch (err: any) {
      expect(err.status).toBe(42);
    }
    // Pack checks that there are no leftover databases.
    const volume = "stoke-preview-test-" + randomBytes(12).toString("hex");
    const image = execFileSync("docker", ["inspect", "-f", "{{.Image}}", source], {encoding: "utf8"}).trim();
    const archive = join(dir, "transfer");
    const transfer = (...args: string[]) => execFileSync("bash", ["scripts/engine-preview-transfer.sh", ...args],
      { encoding: "utf8", stdio: "pipe" });
    transfer("pack", source, info.database, archive);
    const freePort = async () => {
      const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = String(listener.port);
      await listener.stop(true);
      return port;
    };
    const port = await freePort();
    const unpack = (pin: string) => transfer("unpack", volume, info.database, archive, pin, image, port);
    const pin = digest(join(archive, "checksums"));
    expect(() => unpack(sha("wrong"))).toThrow();
    try {
      expect(unpack(pin)).toContain("Verified fresh simulation volume");
      expect(() => unpack(pin)).toThrow(/already exists/);
      const dsn = (await Bun.file(join(archive, volume + ".env")).text()).trim().split("=")[1];
      expect(new URL(dsn).port).toBe(port);
      const appPort = await freePort(), origin = "http://127.0.0.1:" + appPort;
      const worker = Bun.spawn([process.execPath, "--no-env-file", "scripts/engine-demo.ts"], {
        cwd: process.env.STOKE_PREVIEW_RUNTIME || process.cwd(),
        env: {
          HOME: dir, PATH: process.env.PATH, STOKE_ENGINE_REHEARSAL: dsn, SESSION_SECRET: randomBytes(32).toString("hex"),
          PORT: appPort, PUBLIC_URL: origin, STOKE_DEMO: "1", STOKE_DEMO_BIND: "127.0.0.1",
          NODE_ENV: "production",
          STOKE_ENGINE_MIXED: "1", STOKE_PUBLIC_PROJECTIONS: "1",
          STOKE_ENGINE_TRACKER_INTAKE: "1", STOKE_BINARY_SWEEP: "off",
        },
        stdout: "ignore", stderr: "inherit",
      });
      try {
        for (let tries = 0; tries < 100; tries++) {
          const ready = await fetch(origin + "/auth/me", { signal: AbortSignal.timeout(1000) }).catch(() => null);
          if (ready?.ok || worker.exitCode !== null) break;
          await Bun.sleep(150);
        }
        const get = (path: string) => fetch(origin + "/fhir/" + path);
        const current = await get("Task/placed");
        expect(current.status).toBe(200);
        expect((await current.json()).description).toBe("placed");
        expect((await (await get("Task/placed/_history/1")).json()).description).toBe("earliest");
        expect((await get("Group/home")).status).toBe(404);
      } finally {
        worker.kill();
        await worker.exited;
      }
    } finally {
      execFileSync("docker", ["rm", "-f", volume], { stdio: "ignore" });
      execFileSync("docker", ["volume", "rm", volume]);
    }
  }
}, process.env.STOKE_TEST_TRANSFER_PG ? 240000 : 60000);

test.skipIf(!admin)("an unresolved public owner fails before exporting the workspace", async () => {
  const { dir, stage, build } = fixture("orphan");
  const result = await build();
  const saved = join(dir, "backup");
  let created = "";
  await expect(buildPreview(admin!, stage, result.digest, base, saved,
    (step, value) => { if (step === "created") created = String(value); }, parallel)).rejects.toThrow("ineligible owner");
  if (parallel) {
    expect(created).toMatch(/^journey_[a-f0-9]{32}$/);
    const db = new SQL(admin!);
    try {
      expect(await db`select from pg_database where datname=${created}`).toHaveLength(0);
    } finally {
      await db.close();
    }
  }
  expect(await Bun.file(join(saved, "manifest.json")).exists()).toBe(false);
}, 30000);
