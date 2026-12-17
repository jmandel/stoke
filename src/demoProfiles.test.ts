import { contentFixture } from "../scripts/fixtures/content";
import { scan } from "../scripts/reconcile-people";
import { profileNavigation } from "../scripts/community-navigation";
import { sourceKey } from "./port/reconciliation";
import { stageSite } from "../scripts/community-stage";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sitePolicy } from "../scripts/community-build";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directoryIndex, emptyFilters } from "../client/communityDirectory";
import { personDetails } from "../client/profileDetails";
import { communityReader } from "./engine/service/directory";
import { withRuntimeRoles } from "./engine/roles/fixture";
import { seed } from "./engine/store";
import { directoryData } from "./community/directory";
import { importDirectory } from "../scripts/engine-preview-directory";
import { reviewedProfiles } from "./demoProfiles";
import { validateResource } from "./engine/wire";
import { simulationHost } from "./simulation";

const link = { contact: "local-source", id: "author", name: "Alex Member" };

let base: string;
let fixture: Awaited<ReturnType<typeof buildFixture>>;
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "reviewed-demo-"));
  fixture = await buildFixture(base);
}, 20_000);
afterAll(async () => {
  if (base) await rm(base, { recursive: true, force: true });
});

async function buildFixture(base: string) {
  const inputs = join(base, "inputs");
  await mkdir(join(inputs, "board"), { recursive: true, mode: 0o700 });
  const source = join(inputs, "source.db");
  const policy = new Database(join(inputs, "policy.sqlite"));
  const db = new Database(source);
  db.exec(`
      create table users(user_key,username,display_name);
      insert into users values('private-user-key','historic-account','Alex Member');
      create table issues(key,data);
      create table raw(id,kind,key,body);
      create table restricted(key);
      create table raw_items(kind,fetched_at);
      insert into raw_items values('directory-source','2026-12-15T00:00:00.000Z');
      create table spaces(space_key,name,space_type,space_status,default_included,excluded_reason,page_count,homepage_id);
      create table pages(id,space_key,version_number,content_hash,is_deleted);
      create table directory_contacts(position,email,phone);
      insert into directory_contacts values(1,'private@example.org','555-1234');
      create table directory_entries(position,source_id,kind,affiliate_name,organization_label,given_name,family_name,affiliate_code);
      insert into directory_entries values(1,'local-source','Person','International','Example Org','Alex','Member','int');
      create table directory_units(path,name);
      insert into directory_units values('/Special/committees/test/','Committee');
      create table directory_roles(contact_id,display,unit_path,role,term_end);
      insert into directory_roles values('local-source','Alex Member','/Special/committees/test/','Co-Chair','Dec 2030');
    `);
  db.close();
  const release = join(base, "runs", "release");
  const dest = join(release, "stoke");
  const json = async (file: string, value: unknown) => {
    const path = join(inputs, file + ".json");
    await writeFile(path, JSON.stringify(value));
    return path;
  };
  const photo =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const sourceId = link.contact;
  const board = {
    sourceId,
    fullUrl: "person",
    observation: "office",
    group: "Voting",
    term: "Dec 2029",
    sha256: createHash("sha256").update(Buffer.from(photo, "base64")).digest("hex"),
  };
  await json("board/observations", {
    source: "https://www.hl7.org/about/hl7board.cfm",
    sources: [board],
  });
  await json("board/chairs", {
    chairs: [{ sourceId, unit: "Committee", affiliation: "Chair affiliation" }],
  });
  await json("board/leaders.fhir", {
    entry: [
      {
        fullUrl: "person",
        resource: {
          resourceType: "Practitioner",
          name: [{ text: link.name }],
          photo: [{ data: photo }],
        },
      },
      {
        fullUrl: "office",
        resource: {
          practitioner: { reference: "person" },
          code: [{ text: "Director" }],
        },
      },
    ],
  });
  const url = "https://blog.hl7.org/appointment";
  await json("leaders", {
    [sourceId]: {
      ...link,
      accountName: link.name,
      links: [url],
      email: "private@example.org",
      phone: "555-1234",
      memberships: [{ issuer: "hidden", individual: true }],
    },
  });
  const old = { id: "cf-old", name: "Historic account" };
  const people = [link, old];
  await json("people", people);
  const personKey = sourceKey("hl7.org/directory/int", sourceId);
  const claim = { id: "declaration", personKey, affiliate: "int", issuer: "International", individual: true };
  const declarations = await json("declarations", [claim]);
  const sources = [
    {
      key: sourceKey("confluence.hl7.org", "private-user-key"),
      names: [link.name],
      handles: ["historic-account"],
      contexts: [],
    },
    { key: personKey, names: [link.name], handles: [], contexts: [] },
  ];
  const initial = scan(policy, sources, people);
  const review = { reviewer: "private-reviewer", reason: "Private corroboration" };
  const reviewed = scan(
    policy,
    sources,
    people,
    initial.pending.map(({ source, version }) => ({
      ...review,
      action: "link",
      key: source.key,
      target: link.id,
      version,
    }))
  );
  policy.close();
  const current = people.map(({ id, name }) => ({
    scope: "public",
    key: "Practitioner/" + id,
    version: 1,
    body: JSON.stringify({ resourceType: "Practitioner", id, active: false, name: [{ text: name }] }),
  }));
  const imported = [
    {
      ...current[1],
      body: JSON.stringify({
        ...JSON.parse(current[1].body),
        identifier: [{ system: "https://confluence.hl7.org/user-key", value: "private-user-key" }],
      }),
    },
  ];
  const heads = current.map((h) => ({
    ...h,
    body: JSON.stringify({ ...JSON.parse(h.body), name: undefined }),
  }));
  for (const [file, rows] of Object.entries({
    "public-heads": heads,
    "profile-practitioners": current,
    "confluence-practitioners": imported,
  }))
    await writeFile(join(inputs, file + ".ndjson"), rows.map((h) => JSON.stringify(h)).join("\n") + "\n");
  const { candidates } = profileNavigation(heads, reviewed.resolved, [link], [], { current, imported });
  expect(candidates).toHaveLength(1);
  await json("profile-navigation", [{ ...candidates[0], ...review, action: "publish" }]);
  const build = (...args: string[]) =>
    Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../scripts/community-build.ts"),
      base,
      ...args,
    ], { env: { ...process.env, STOKE_CONTENT_DECISIONS: contentFixture } });
  const result = build("release", "--refresh");
  if (result.exitCode !== 0) throw Error(result.stderr.toString());
  expect(build("release", "--refresh").exitCode).not.toBe(0);
  expect(build("bad-site", "unsupported").exitCode).not.toBe(0);
  expect((await Bun.file(join(release, "manifest.json")).json()).counts).toEqual({
    profiles: 1,
    portraits: 1,
    links: 1,
    roster: 2,
    affiliations: 1,
  });
  const tailnet = join(release, "woodear");
  for (const site of ["woodear", "stoke"]) expect(stageSite(release, site).profiles).toBe(1);
  expect(await Bun.file(join(dest, "directory-contacts.json")).exists()).toBe(false);
  expect(await Bun.file(join(dest, "profiles", "_index.json")).text()).not.toContain(sourceId);
  const privateProfile = await Bun.file(join(tailnet, "profiles", "author.json")).json();
  const receipt = await Bun.file(join(release, "manifest.json")).json();
  expect(receipt.inputs["declarations.json"]).toBe(
    createHash("sha256")
      .update(JSON.stringify([claim]))
      .digest("hex")
  );
  expect(JSON.stringify(privateProfile)).toContain("self-reported");
  expect(JSON.stringify(privateProfile)).not.toContain("hidden");
  expect(privateProfile.entry[0].resource.telecom).toEqual(
    expect.arrayContaining([
      { system: "email", value: "private@example.org" },
      { system: "phone", value: "555-1234" },
    ])
  );
  expect(await Bun.file(join(tailnet, "directory-contacts.json")).exists()).toBe(false);
  expect(() => sitePolicy("unknown")).toThrow();
  return { dest, tailnet, old, photo, url, privateProfile, json, build, claim, declarations };
}

test("the offline export rejects stale, malformed or unbound declarations", async () => {
  const { privateProfile, json, build, claim, declarations } = fixture;
  const privateDetails = personDetails(privateProfile, link.id)!;
  expect(privateDetails.memberships.map((m) => m.issuer)).toEqual(["International"]);
  // A removed term must not resurface from the old leader profile. Neither
  // its absence nor a malformed declaration can implicitly grant a role.
  await json("declarations", []);
  const removed = build("removed", "--refresh");
  if (removed.exitCode !== 0) throw Error(removed.stderr.toString());
  const revised = await Bun.file(join(base, "runs", "removed", "woodear", "profiles", "author.json")).json();
  expect(personDetails(revised, link.id)?.memberships).toEqual([]);
  expect(personDetails(revised, link.id)?.roles).toEqual(privateDetails.roles);
  await json("declarations", [{ ...claim, status: "withdrawn" }]);
  expect(build("unsupported", "--refresh").stderr.toString()).toContain(
    "Invalid membership declaration fields"
  );
  await json("declarations", [{ ...claim, personKey: sourceKey("hl7.org/directory/int", "missing") }]);
  expect(build("missing-holder", "--refresh").stderr.toString()).toContain("Missing reviewed holder");
  await rm(declarations);
  expect(build("legacy-only", "--refresh").stderr.toString()).toContain("Review declarations.json");
}, 20_000);

function seedPeople(db: import("bun").SQL) {
  return seed(
    db,
    [fixture.old, link, { id: "viewer", name: "Viewer" }].map(({ id, name }) => ({
      scope: "public",
      resource: { resourceType: "Practitioner", id, active: id === "viewer", name: [{ text: name }] },
    }))
  );
}

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "the tailnet import serves listing contacts but keeps declared roles in their separate scope",
  async () => {
    await withRuntimeRoles(async (db) => {
      await seedPeople(db);
      const imported = await importDirectory(db, "woodear", fixture.tailnet);
      expect(imported.reported).toBeGreaterThan(0);
      const host = "workspace.example.ts.net:8798";
      const serve = communityReader(
        db,
        async () => ({ practitioner: "viewer", method: "github" }),
        "https://" + host,
        true
      );
      const response = await serve(
        new Request("https://" + host + "/fhir/Practitioner/$profile?id=author", {
          headers: { host, "sec-fetch-site": "same-origin", "tailscale-user-login": "test" },
        })
      );
      expect(response.status).toBe(200);
      const bundle = await response.json();
      validateResource(bundle);
      const details = personDetails(bundle, link.id)!;
      expect(details.contacts).toEqual(
        expect.arrayContaining([
          { system: "email", value: "private@example.org" },
          { system: "phone", value: "555-1234" },
        ])
      );
      expect(details.memberships).toHaveLength(0);
      expect(details.roles.map((r) => r.title).sort()).toEqual(["Co-Chair", "Director"]);
      expect(JSON.stringify(bundle)).not.toContain("self-reported");
    });
  },
  20_000
);

test.skipIf(!process.env.ENGINE_TEST_DB)(
  "a reviewed demo identity joins directory and authorship on one searchable row and one FHIR profile",
  async () => {
    const { dest, old, photo, url, privateProfile } = fixture;
    await withRuntimeRoles(async (db) => {
      await seedPeople(db);
      await importDirectory(db, "stoke", dest);
      const account = { practitioner: "viewer", method: "picked" };
      const serve = communityReader(db, async () => account, "https://" + simulationHost, false);
      const request = (path: string) =>
        serve(
          new Request("https://" + simulationHost + path, {
            headers: { host: simulationHost, "sec-fetch-site": "same-origin" },
          })
        );
      const listing = await request("/fhir/Practitioner/$community");
      const path = "/fhir/Practitioner/$profile?id=author";
      const profile = await request(path);
      for (const result of [listing, profile]) {
        expect(result.status).toBe(200);
        expect(result.headers.get("cache-control")).toContain("no-store");
        expect(await result.clone().text()).not.toMatch(
          /local-source|example.org|555-1234|hidden|self-reported/
        );
      }
      const previous = await request(path.replace("author", old.id));
      expect(previous.status).toBe(200);
      const redirect = await previous.json();
      validateResource(redirect);
      expect(personDetails(redirect, old.id)?.redirect).toBe(link.id);
      expect(personDetails(redirect, "someone-else")).toBeUndefined();
      expect(JSON.stringify(redirect)).not.toMatch(
        /private-user-key|private-reviewer|Private corroboration|photo|telecom/
      );
      const accounts = new Map([
        [link.id, { id: link.id, name: link.name }],
        [old.id, old],
      ]);
      const community = await listing.json();
      validateResource(community);
      const data = directoryData(community.entry.map((e: any) => e.resource));
      expect(data.redirects).toEqual([[old.id, link.id]]);
      expect(JSON.stringify(data)).not.toMatch(/private-user-key|private-reviewer|Private corroboration/);
      const index = directoryIndex(accounts, data);
      expect(index.search("", emptyFilters).visible).toHaveLength(1);
      expect(index.search("historic account", emptyFilters).visible[0].profile).toBe(link.id);
      expect(accounts.size).toBe(2);
      const rows = index.search("alex", emptyFilters).visible;
      expect(rows).toHaveLength(1);
      expect(rows[0].profile).toBe("author");
      expect(rows[0].listings[0].org).toBe("Example Org");
      expect(rows[0].roles.map((r) => r.role).sort()).toEqual(["Co-Chair", "Director"]);
      expect(index.search("alex", { ...emptyFilters, member: true, leadership: true }).visible).toEqual(rows);
      const bundle = await profile.json();
      validateResource(bundle);
      expect(data.entries[0]).toMatchObject({
        email: "REDACTED",
        phone: "REDACTED",
      });
      const details = personDetails(bundle, "author")!;
      expect(details.contacts).toEqual(
        expect.arrayContaining([
          { system: "email", value: "REDACTED" },
          { system: "phone", value: "REDACTED" },
        ])
      );
      const privateDetails = personDetails(privateProfile, link.id)!;
      expect(details.portrait).toBe("data:image/png;base64," + photo);
      expect(details.appointment).toBe(url);
      expect(details.roles).toEqual(expect.arrayContaining(privateDetails.roles));
      expect(details.affiliations).toEqual(privateDetails.affiliations);
      expect(details.affiliations[0].unit).toBe("Chair affiliation");
      expect(details.roles.every((r) => r.source)).toBe(true);
      expect(details.memberships).toHaveLength(0);
      expect(privateDetails.memberships.map((m) => m.issuer)).toEqual(["International"]);
      const thumbnail = await (await request(path + "&_elements=photo")).json();
      expect(thumbnail.entry[0].resource.photo[0].data).toBe(photo);
      expect(Object.keys(thumbnail.entry[0].resource).sort()).toEqual(["id", "photo", "resourceType"]);
      expect(details.roles.map((r) => r.title).sort()).toEqual(["Co-Chair", "Director"]);
      expect(details.listings[0].label).toBe("Example Org");
      accounts.set("different", { id: "different", name: link.name });
      expect(directoryIndex(accounts, data).search("alex", emptyFilters).visible).toHaveLength(2);
      expect((await request(path.replace("author", "different"))).status).toBe(404);
      account.practitioner = "other";
      expect((await request(path.replace("author", old.id))).status).toBe(403);
      expect((await request(path)).status).toBe(403);
    });
  },
  20_000
);

test("the demo export rejects conflicting or absent account bindings", () => {
  expect(() => reviewedProfiles([link], [])).toThrow();
  expect(() => reviewedProfiles([link, { ...link, id: "other" }], ["author", "other"])).toThrow();
  expect(() => reviewedProfiles([link, { ...link, contact: "another" }], ["author"])).toThrow();
  expect(() => reviewedProfiles([{ ...link, name: "private@example.org" }], ["author"])).toThrow();
});
