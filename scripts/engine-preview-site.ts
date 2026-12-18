// Replay and verify one audience's approved profiles directly in memory against
// the clean preview inputs and candidate PostgreSQL database. Never writes
// intermediate directory.bin, key, or profiles/*.json staging files.
import { SQL } from "bun";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { profilePin } from "../src/community/profileNavigation";
import { profileRedirects } from "../src/demoProfiles";
import { requireGeneration } from "../src/engine/generations";
import { isRosterSource } from "../src/port/reconciliation";
import { generation } from "../src/engine/metadata";
import { inspectProfiles, sitePolicy } from "./community-build";
import { canonical } from "./community-compare";
import { digest, records } from "./community-resources";
import { projectRoles } from "./community-roles";
import { projectDirectory } from "./directory-demo";
import { buildProfiles } from "./leader-profiles";
import { profileNavigation } from "./community-navigation";

const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
function pinned(file: string, pin: string) {
  const bytes = readFileSync(file);
  assert(hash(bytes) === pin, "Changed source or release");
  return JSON.parse(bytes.toString());
}

type Source = { run: string; pin: string; sites: string; policy: string };
type Destination = { stage: string; digest: string; url: string; prior?: Pick<Source, "run" | "sites"> };

// Directory and leadership links are projected after native placement. A new
// reviewed roster can accompany the same clean database when the placement
// inputs and all non-roster attribution decisions are unchanged.
function placementInputs(source: Source) {
  const combined = pinned(join(source.run, "manifest.json"), source.pin);
  const sites = pinned(join(source.sites, "manifest.json"), source.policy);
  assert(combined.bindings === sites.bindings, "Inconsistent Community runs");
  const bindings = pinned(join(source.run, "review/bindings.json"), combined.bindings);
  const native = bindings.filter(({ key }: { key: string }) => !isRosterSource(key));
  const inputs = (build: typeof combined) => {
    const { "policy.sqlite": _ledger, "leaders.json": _leaders, ...files } = build.inputs;
    return { files, credits: build.sourceCredits };
  };
  return {
    native,
    combined: inputs(combined),
    sites: inputs(sites),
    recovery: combined.recovery,
    reconciliation: combined.reconciliation,
    issues: combined.rehearsal.issues,
  };
}

async function checkTargets(target: Destination, source: Source, expected: Map<string, string | undefined>) {
  const receipt = pinned(join(target.stage, "preview.json"), target.digest);
  assert(receipt.generation === generation, "Different engine generation");
  if (receipt.pin !== source.pin || receipt.policy !== source.policy) {
    assert(
      target.prior &&
        equal(
          placementInputs({ ...target.prior, pin: receipt.pin, policy: receipt.policy }),
          placementInputs(source),
        ),
      "Preview built from different placement inputs",
    );
  }
  const url = new URL(target.url);
  assert(
    ["postgres:", "postgresql:"].includes(url.protocol) &&
      url.hostname === "127.0.0.1" &&
      /^\/journey_[a-f0-9]{32}$/.test(url.pathname) &&
      !url.search &&
      !url.hash,
    "Expected an isolated candidate DB",
  );
  const db = new SQL(url.href, { max: 1 });
  try {
    await db.begin("isolation level repeatable read read only", async (tx) => {
      await tx`set local row_security=off`;
      await requireGeneration(tx);
      const rows = await tx`select r.key,r.scope,r.current_version,r.deleted,v.body from resource r
        left join revision v on v.key=r.key and v.version=r.current_version
        where r.key in ${tx([...expected.keys()])}`;
      const remaining = new Map(expected);
      for (const row of rows) {
        assert(
          !row.deleted &&
            row.scope === "public" &&
            row.body &&
            expected.get(row.key) === profilePin(row.current_version, row.body),
          "Unexpected, stale or unavailable profile target",
        );
        remaining.delete(row.key);
      }
      assert([...remaining.values()].every((v) => v === undefined), "Missing profile target");
    });
  } finally {
    await db.close();
  }
}

// Rebuild from the original roster, explicit declarations, portraits and
// directory contact positions. Never use a displayed name as a join key.
function projection(source: Source) {
  const { run, pin, sites, policy } = source;
  const combined = pinned(join(run, "manifest.json"), pin);
  const reviewed = pinned(join(sites, "manifest.json"), policy);
  const inputs = join(run, "../../inputs"),
    review = join(run, "review");
  const path = (name: string) => join(inputs, name);
  for (const name of [
    "community.db",
    "people.json",
    "leaders.json",
    "board/leaders.fhir.json",
    "board/observations.json",
    "board/chairs.json",
    "declarations.json",
    "profile-practitioners.ndjson",
    "profile-navigation.json",
    "units/review.json",
  ]) {
    assert(digest(path(name)) === combined.inputs[name], "Changed overlay input");
    // The site-only run does not project native offices. The unit review
    // for that private migration comes from the reconciled build only.
    if (name !== "units/review.json")
      assert(combined.inputs[name] === reviewed.inputs[name], "Incompatible profile evidence");
  }
  const bindings = join(review, "bindings.json");
  assert(
    combined.bindings === reviewed.bindings &&
      digest(bindings) === combined.bindings &&
      combined.displayHash === reviewed.displayHash &&
      combined.policy === reviewed.policy,
    "Different profile decisions",
  );
  const db = path("community.db"),
    targets = path("people.json");
  const roles = projectRoles(db, targets, review, path("units/review.json"), path("declarations.json"));
  assert(
    hash(roles.result.rows.map(({ resource }) => JSON.stringify(resource) + "\n").join("")) ===
      combined.rehearsal.roles.resourceHash,
    "Private role projection changed",
  );
  const people = buildProfiles(db, path("board"), path("leaders.json"), targets, bindings, roles.result.memberships);
  const counts = inspectProfiles(people);
  assert(equal(counts, combined.counts) && equal(counts, reviewed.counts), "Changed profile enrichment");
  const accounts: string[] = JSON.parse(readFileSync(targets, "utf8")).map((p: any) => p.id);
  const navigation = combined.inputs["public-heads.ndjson"]
    ? profileNavigation(
        records(path("public-heads.ndjson")),
        JSON.parse(readFileSync(join(review, "resolved.json"), "utf8")),
        people.index,
        JSON.parse(readFileSync(path("profile-navigation.json"), "utf8")),
        {
          current: records(path("profile-practitioners.ndjson")),
          imported: combined.inputs["confluence-practitioners.ndjson"]
            ? records(path("confluence-practitioners.ndjson"))
            : undefined,
        },
      )
    : undefined;
  const pins = new Map<string, string>();
  for (const row of records(path("profile-practitioners.ndjson"))) {
    const r = JSON.parse(row.body);
    assert(
      row.scope === "public" &&
        row.key === "Practitioner/" + r.id &&
        r.resourceType === "Practitioner" &&
        !pins.has(row.key) &&
        Number.isSafeInteger(row.version) &&
        row.version > 0,
      "Invalid source Practitioner",
    );
    pins.set(row.key, profilePin(row.version, row.body));
  }
  return { reviewed, counts, db, people, accounts, pins, redirects: navigation?.redirects };
}

export async function previewSite(source: Source, site: string, target?: Destination) {
  const policy = sitePolicy(site);
  const { reviewed, counts, db, people, accounts, pins, redirects: navRedirects } = projection(source);
  const expected = reviewed.outputs.find((r: any) => r.site === site);
  assert(expected && equal(policy.directoryContacts, expected.directoryContacts), "Wrong audience");
  const projected = projectDirectory(
    db,
    policy.audience,
    { people, accounts, redirects: navRedirects },
    policy.directoryContacts,
  );
  const profiles = projected.profiles;
  const redirects = profileRedirects(profiles);
  assert(
    hash(JSON.stringify(projected.display)) === reviewed.displayHash &&
      equal(projected.contactCounts, expected.contactCounts) &&
      hash(JSON.stringify(projected.directory)) === expected.directory &&
      hash(JSON.stringify(profiles)) === expected.index,
    "Directory, profile assignments or contact totals differ",
  );
  assert(
    profiles.length === Object.keys(expected.hashes).length && profiles.length === counts.profiles,
    "Profile count differs from manifest",
  );
  const targets = new Map<string, string | undefined>();
  for (const id of [...profiles.map((p) => p.id), ...redirects.keys()]) {
    const key = "Practitioner/" + id;
    const pin = pins.get(key);
    assert(id.startsWith("leader-") ? !pin : !!pin, "Unreviewed Practitioner binding");
    targets.set(key, pin);
  }
  for (const { id } of profiles) {
    assert(/^[A-Za-z0-9.-]{1,64}$/.test(id));
    const bundle = projected.bundles.get(id);
    assert(bundle && hash(canonical(bundle)) === expected.hashes[id], "Altered site artifact");
  }
  if (target) await checkTargets(target, source, targets);
  const displayOnly = [...targets.values()].filter((v) => !v).length;
  return {
    site,
    origin: policy.origin,
    audience: policy.audience,
    ...counts,
    entries: projected.directory.entries.length,
    roles: projected.directory.roles.length,
    contacts: projected.contactCounts,
    linked: profiles.length - displayOnly,
    displayOnly,
    redirects: redirects.size,
    databaseVerified: !!target,
    data: projected,
  };
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const [run, pin, sites, policy, site, mode, stage, sha, ...extra] = process.argv.slice(2);
    const prior = extra[0] === "--prior" && extra.length === 3 ? { run: extra[1], sites: extra[2] } : undefined;
    assert(
      site &&
        (mode === "--offline"
          ? !stage && !sha && !extra.length
          : mode === "--database" && stage && sha && process.env.STOKE_ENGINE_REHEARSAL && (!extra.length || prior)),
    );
    const target = stage ? { stage, digest: sha, url: process.env.STOKE_ENGINE_REHEARSAL!, prior } : undefined;
    const { data: _data, ...summary } = await previewSite({ run, pin, sites, policy }, site, target);
    console.log(JSON.stringify(summary));
  } catch {
    console.error("Preview site check failed. Review the source pins, audience and Practitioner versions.");
    process.exitCode = 1;
  }
}
