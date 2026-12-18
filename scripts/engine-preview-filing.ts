// Fast feedback on the actual tracker definitions before a full preview load.
// The engine-check wrapper owns the disposable cluster. Never open a site DB.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { initialize, seed } from "../src/engine/store";
import { parseResource } from "../src/engine/wire";
import { checkCapacityPolicies } from "./engine-capacity-community";
import { previewGrants } from "./engine-preview-grants";
import { digest } from "./community-resources";
import { provisionDecisions } from "./engine-decision-provision";

import sites from "../deploy/ingestion.json";
import { pageComposition } from "../src/wiki/model";
import { importSourceExt } from "../src/connectathon/model";
import { importJiraSearches } from "./engine-preview-links";
import { importDirectory } from "./engine-preview-directory";
import { buildSiteDirectory } from "./community-build";
import { assertSiteName } from "../src/port/sitePolicy";
import { installPreviewAdmin, operatorRoster } from "./engine-preview-admin";
import { stage } from "../src/engine/access/stage";
import { requireGeneration } from "../src/engine/generations";
import { approvedPolicies, installSimulation, previewPolicies } from "./engine-preview-policies";

const [core, pin, run, runPin, site, ...extra] = process.argv.slice(2);
assert(!extra.length && (!run ? !runPin && !site : runPin && site));
const plan = run ? previewPolicies(run, runPin) : undefined;
const adminFlag = plan && (site === "woodear" || site === "stoke") && sites.sites[site].demoSuperAdmin
  ? ["--super-admin"] : [];
const bundle = plan ? approvedPolicies(site, plan) : undefined;
assert(core && pin && /^[a-f0-9]{64}$/.test(pin), "Expected core.public.zst and its reviewed SHA-256");
assert.equal(digest(core), pin);
const admin = new URL(process.env.ENGINE_TEST_DB!);
assert.equal(admin.hostname, "127.0.0.1");
assert.equal(admin.pathname, "/postgres");
const name = "journey_" + crypto.randomUUID().replaceAll("-", "");
const owner = new SQL(admin.href, { max: 1 });
try {
  await owner`create database ${owner(name)} template template0`;
} finally {
  await owner.close();
}
admin.pathname = "/" + name;
const db = new SQL(admin.href, { max: 1 });
const unit = "Organization/preview-unit";
try {
  // Discard the unrelated bulk of core.public in the stream, before decoding.
  const subset = execFileSync("bash", ["-o", "pipefail", "-c",
    String.raw`zstd -dc -- "$1" | LC_ALL=C awk -F '\037' '/^(Questionnaire|Basic|Group|Practitioner)\// {print $4}'`,
    "subset", core], { maxBuffer: 32 << 20 });
  assert.equal(digest(core), pin);
  const resources = subset.toString().trimEnd().split("\n").map(line => {
    const resource = parseResource(line);
    assert(!resource.meta?.security?.length);
    if (resource.meta) {
      delete resource.meta.versionId;
      delete resource.meta.source;
    }
    return { resource, scope: "public" };
  });
  if (plan) {
    const eligible = new Set(plan.routes.flatMap(r => r.eligible));
    for (const resource of plan.organizations) {
      if (eligible.has("Organization/" + resource.id)) resources.push({ scope: "public", resource });
    }
  } else resources.push({ scope: "public", resource: {
    resourceType: "Organization", id: "preview-unit", active: true, name: "Preview committee",
  } });
  if (!plan) resources.push({ scope: "authority", resource: operatorRoster(false) });
  const example = pageComposition({
    id: "cf-links", space: "cf-fhiri", title: "Links",
    sections: [{ markdown: "[Open](https://jira.hl7.org/issues/?filter=123)" }],
  });
  example.extension = [importSourceExt({ imported: example.date.slice(0,10) })];
  resources.push({ scope: "public", resource: example });
  await initialize(db);
  await seed(db, resources);
  const filters = { "123": "project = FHIR" };
  assert.equal((await importJiraSearches(db, filters)).links, 1);
  assert.equal((await importJiraSearches(db, filters, true)).pages, 1);
  assert.equal((await importJiraSearches(db, filters, true)).pages, 0);
  const versions = await db`select body from revision where key='Composition/cf-links' order by version`;
  assert.equal(versions.length, 2);
  assert(versions[0].body.includes("jira.hl7.org/issues/"));
  assert(versions[1].body.includes("/issues?q="));
  if (plan) {
    // seed() starts each fixture at v1. Reproduce any later imported head
    // using the source image so the installer checks the exact same version.
    await db.begin(async tx => {
      await requireGeneration(tx, true);
      for (const { resource } of resources) {
        const p = plan.participants.get(resource.resourceType + "/" + resource.id);
        if (p && p.meta.versionId !== "1") {
          assert.equal(p.meta.versionId, "2");
          await stage(tx, resource, "public", 1);
        }
      }
    });
    await installSimulation(db, site, plan, false);
    const rows = await db`select r.key,r.scope,v.body from resource r join revision v
      on r.key=v.key and r.current_version=v.version where r.scope='authority'`;
    const actual = checkCapacityPolicies(rows, JSON.parse(bundle!).entry.map((e: any) => e.resource));
    assert.equal(actual.participants, plan.participants.size);
    await installPreviewAdmin(db, site);
    await installPreviewAdmin(db, site, false);
    console.log("Community", await importDirectory(db, site, buildSiteDirectory(assertSiteName(site), { run: run! })));
    console.log("Verified provisioned roles for a fresh capacity clone", actual);
  } else await provisionDecisions(db, "Practitioner/u-you", JSON.stringify(previewGrants(unit)), false);
} finally {
  await db.close();
}

const dir = mkdtempSync(join(tmpdir(), "preview-filing-"));
try {
  const tar = join(dir, "runtime.tar");
  const runtime = join(dir, "app");
  mkdirSync(runtime);
  await Bun.write(tar, execFileSync("bash", ["scripts/engine-release.sh"], { maxBuffer: 64 << 20 }));
  execFileSync("tar", ["-xf", tar, "-C", runtime]);
  symlinkSync(join(process.cwd(), "node_modules"), join(runtime, "node_modules"));
  mkdirSync(join(runtime, "data"));
  const build = digest(tar).slice(0,16);
  const bind = "127.0.0.1";
  const reservation = Bun.listen({ hostname: bind, port: 0, socket: { data() {} } });
  const port = String(reservation.port);
  reservation.stop();
  const base = "http://" + bind + ":" + port;
  const worker = Bun.spawn([process.execPath, "--no-env-file", "scripts/engine-demo.ts"], {
    cwd: runtime, stdout: "ignore", stderr: "inherit",
    env: {
      PATH: process.env.PATH, HOME: dir, NODE_ENV: "production", STOKE_BUILD_ID: build,
      STOKE_DEMO: "1", STOKE_DEMO_BIND: bind, STOKE_ENGINE_REHEARSAL: admin.href,
      STOKE_PUBLIC_PROJECTIONS: "1", STOKE_ENGINE_MIXED: "1", STOKE_ENGINE_TRACKER_INTAKE: "1",
      STOKE_BINARY_SWEEP: "off",
      PORT: port, PUBLIC_URL: base, SESSION_SECRET: crypto.randomUUID(),
    },
  });
  try {
    for (let i = 0; ; i++) {
      assert(i < 150 && worker.exitCode === null, "Preview worker unavailable");
      const status = await fetch(base + "/auth/me", { signal: AbortSignal.timeout(1000) }).catch(() => null);
      if (status?.ok) break;
      await Bun.sleep(100);
    }
    if (plan) {
      const directoryCheck = Bun.spawn(["node", "scripts/check-preview-community.cjs", site, build, base],
        { stdout: "inherit", stderr: "inherit" });
      assert.equal(await directoryCheck.exited, 0);
      const adminCheck = Bun.spawn(["node", "scripts/check-preview-admin.cjs", base, build, ...adminFlag],
        { stdout: "inherit", stderr: "inherit" });
      assert.equal(await adminCheck.exited, 0);
    }
    const check = Bun.spawn(["node", "scripts/check-preview-filing.cjs", base, build],
      { stdout: "inherit", stderr: "inherit" });
    assert.equal(await check.exited, 0);
    const triage = Bun.spawn(["node", "scripts/check-preview-triage.cjs", base, build, ...(bundle ? ["--reviewed", ...adminFlag] : [unit])],
      { stdin: "pipe", stdout: "inherit", stderr: "inherit" });
    if (bundle) { triage.stdin.write(bundle); triage.stdin.end(); }
    assert.equal(await triage.exited, 0);
    console.log("Verified imported forms on build", build);
  } finally {
    worker.kill();
    await worker.exited;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
