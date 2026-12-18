import { SQL } from "bun";
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generation } from "../src/engine/metadata";
import { initialize, seed } from "../src/engine/store";
import { inventory } from "../src/port/communityOrganizations";
import { inspectProfiles, communityPolicy, sitePolicy } from "./community-build";
import { canonical } from "./community-compare";
import { digest } from "./community-resources";
import { projectRoles, writeRoles } from "./community-roles";
import { projectDirectory } from "./directory-demo";
import { previewSite } from "./engine-preview-site";
import { buildProfiles } from "./leader-profiles";

const dirs: string[] = [];
afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true });
});
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const known = { resourceType: "Practitioner", id: "known", active: false, name: [{ text: "Reviewed account" }] };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "preview-overlay-"));
  dirs.push(root);
  const inputs = join(root, "inputs"),
    run = join(root, "runs/combined"),
    sites = join(root, "sites");
  const review = join(run, "review");
  for (const folder of [join(inputs, "board"), join(inputs, "units"), review, sites])
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = (file: string) => join(inputs, file);
  const save = (file: string, value: unknown) => {
    writeFileSync(file, JSON.stringify(value));
    return digest(file);
  };
  const db = new Database(path("community.db"));
  const unit = { path: "/Special/committees/x/", name: "Committee" };
  db.exec(`
    create table raw_items(kind,fetched_at);
    insert into raw_items values('directory-source','2026-04-02T00:00:00.000Z');
    create table spaces(space_key,name,space_type,space_status,default_included,excluded_reason,page_count);
    create table directory_entries(position,kind,affiliate_code,affiliate_name,given_name,family_name,source_id,organization_label);
    insert into directory_entries values(1,'Person','a','Issuer','Display','Name','private-id',null);
    create table directory_contacts(position,email,phone);
    insert into directory_contacts values(1,'example@example.org','555-1234');
    create table directory_units(path,name);
    insert into directory_units values('/Special/committees/x/','Committee');
    create table directory_roles(unit_path,contact_id,display,role,term_end);
    insert into directory_roles values('/Special/committees/x/','private-id','Display Name','Co-Chair','May 2027');
    insert into directory_roles values('/Special/committees/x/','unbound','Only Directory','Member',null);
  `);
  db.close();
  const personKey = JSON.stringify(["hl7.org/directory/a", "private-id"]);
  const accountName = known.name[0].text;
  const people = [{ id: known.id, name: accountName }];
  const bindings = save(join(review, "bindings.json"), [
    { key: personKey, names: ["Display Name"], target: "known", targetName: accountName },
  ]);
  save(join(review, "reserved.json"), []);
  const files: Record<string, unknown> = {
    "units/review.json": { version: inventory([unit], []).version, reviewer: "test", reason: "fixture", units: [] },
    "board/chairs.json": { chairs: [] },
    "board/observations.json": { sources: [] },
    "board/leaders.fhir.json": { entry: [] },
    "people.json": people,
    "profile-navigation.json": [],
    "leaders.json": {
      "private-id": { id: known.id, name: "Display Name", accountName, links: ["https://blog.hl7.org/example"] },
      unbound: { id: "leader-test", name: "Only Directory" },
    },
    "declarations.json": [{ id: "claim", affiliate: "a", issuer: "Issuer", personKey, individual: true }],
    "profile-practitioners.ndjson": { key: "Practitioner/known", version: 1, scope: "public", body: JSON.stringify(known) },
  };
  const pins: Record<string, string> = { "community.db": digest(path("community.db")) };
  for (const [file, value] of Object.entries(files)) pins[file] = save(path(file), value);
  const roles = projectRoles(path("community.db"), path("people.json"), review, path("units/review.json"), path("declarations.json"));
  const rehearsal = { roles: writeRoles(run, "roles", roles) };
  const profiles = buildProfiles(
    path("community.db"),
    path("board"),
    path("leaders.json"),
    path("people.json"),
    join(review, "bindings.json"),
    roles.result.memberships,
  );
  let displayHash = "";
  const outputs = ["stoke", "woodear"].map((site) => {
    const policy = sitePolicy(site);
    const projected = projectDirectory(
      path("community.db"),
      policy.audience,
      { accounts: [known.id], people: profiles },
      policy.directoryContacts,
    );
    displayHash = save(join(root, "display.json"), projected.display);
    const hashes = Object.fromEntries(
      projected.profiles.map((p) => [p.id, createHash("sha256").update(canonical(projected.bundles.get(p.id))).digest("hex")]),
    );
    return {
      site,
      ...policy,
      contactCounts: projected.contactCounts,
      entries: projected.entries,
      roles: projected.roles,
      profiles: projected.profiles.length,
      hashes,
      directory: hash(projected.directory),
      index: hash(projected.profiles),
    };
  });
  const shared = {
    inputs: pins,
    policy: save(join(root, "policy.json"), communityPolicy()),
    displayHash,
    bindings,
    counts: inspectProfiles(profiles),
  };
  const pin = save(join(run, "manifest.json"), { ...shared, rehearsal });
  const policy = save(join(sites, "manifest.json"), { ...shared, outputs });
  const stage = save(join(root, "preview.json"), { pin, policy, generation });
  return { source: { run, pin, sites, policy }, root, stage };
}

test("separate site projections reproduce original and redacted contacts, sourced roles and profile links in memory", async () => {
  const { source, root } = fixture();
  for (const site of ["stoke", "woodear"]) {
    const result = await previewSite(source, site);
    expect(result).toMatchObject({ databaseVerified: false, linked: 1, displayOnly: 1, links: 1, roster: 2 });
    const pub = site === "stoke";
    const visible = result.data.directory;
    expect(visible.entries[0].email).toBe(pub ? "REDACTED" : "example@example.org");
    expect(visible.entries[0].phone).toBe(pub ? "REDACTED" : "555-1234");
    const profile = JSON.stringify(result.data.bundles.get("known"));
    expect(profile.includes("self-reported")).toBe(!pub);
    expect(profile.includes("example@example.org")).toBe(!pub);
    expect(profile).toContain("https://blog.hl7.org/example");
    expect(profile).toContain("leadership.cfm");
  }
  expect(existsSync(join(source.sites, "install"))).toBe(false);
  expect(existsSync(join(root, "stoke"))).toBe(false);
});

test("a mismatched profile digest in the site manifest is refused", async () => {
  const { source } = fixture();
  const manifestPath = join(source.sites, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.outputs.find((o: any) => o.site === "stoke").hashes.known = "0".repeat(64);
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const updatedPolicy = digest(manifestPath);
  await expect(previewSite({ ...source, policy: updatedPolicy }, "stoke")).rejects.toThrow("Altered site artifact");
});

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "read-only candidate verification accepts inactive targets, refuses drift and invented accounts",
  async () => {
    const { source, root, stage } = fixture();
    const url = new URL(process.env.ENGINE_TEST_DB!);
    const admin = new SQL(url.href);
    const name = "journey_" + randomUUID().replaceAll("-", "");
    try {
      await admin`create database ${admin(name)}`;
    } finally {
      await admin.close();
    }
    url.pathname = "/" + name;
    const db = new SQL(url.href);
    const verify = (pin = stage) => previewSite(source, "stoke", { url: url.href, stage: root, digest: pin });
    try {
      await initialize(db);
      await expect(verify()).rejects.toThrow("Missing profile target");
      await seed(db, [{ resource: known, scope: "public" }]);
      await expect(verify("0".repeat(64))).rejects.toThrow("Changed source or release");
      expect((await verify()).databaseVerified).toBe(true);
      // A different roster can share the stage. A different author cannot.
      const run = join(root, "old");
      mkdirSync(join(run, "review"), { recursive: true });
      const prior = { run, sites: run };
      const old = JSON.parse(readFileSync(join(source.run, "manifest.json"), "utf8"));
      const oldFile = join(run, "manifest.json"),
        bindings = join(run, "review/bindings.json");
      const checkPrior = (system: string) => {
        writeFileSync(bindings, JSON.stringify([{ key: JSON.stringify([system, "id"]), target: "known" }]));
        writeFileSync(oldFile, JSON.stringify({ ...old, bindings: digest(bindings) }));
        writeFileSync(
          join(root, "preview.json"),
          JSON.stringify({ generation, pin: digest(oldFile), policy: digest(oldFile) }),
        );
        return previewSite(source, "stoke", { url: url.href, stage: root, digest: digest(join(root, "preview.json")), prior });
      };
      const original = readFileSync(join(root, "preview.json"));
      expect((await checkPrior("hl7.org/leadership")).databaseVerified).toBe(true);
      await expect(checkPrior("jira.hl7.org")).rejects.toThrow("different placement");
      old.inputs["people.json"] = "changed";
      await expect(checkPrior("hl7.org/leadership")).rejects.toThrow("different placement");
      writeFileSync(join(root, "preview.json"), original);
      expect(await db`select key from resource`).toHaveLength(1);
      await seed(db, [{ resource: { ...known, id: "leader-test" }, scope: "public" }]);
      await expect(verify()).rejects.toThrow("Unexpected, stale or unavailable profile target");
    } finally {
      await db.close();
    }
  },
  30000,
);
