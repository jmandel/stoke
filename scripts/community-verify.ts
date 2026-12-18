// Compare live FHIR responses to the direct in-memory Community projection.
// No contact data in logs, no directory.bin or profiles/*.json files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { buildSiteDirectory, sitePolicy } from "./community-build";
import { canonical } from "./community-compare";
import { directoryData, directoryResources } from "../src/community/directory";
import { assertSiteName } from "../src/port/sitePolicy";
import { validateResource } from "../src/engine/wire";

const [run, siteArg, localPort, ...extra] = process.argv.slice(2);
const site = assertSiteName(siteArg ?? "");
const { origin, audience, directoryContacts } = sitePolicy(site);
assert(!extra.length && (!localPort || (audience === "public" && /^\d+$/.test(localPort))));
const base = localPort ? "http://127.0.0.1:" + localPort : origin;
const manifest = await Bun.file(join(run, "manifest.json")).json();
const expected = manifest.outputs.find((s: any) => s.site === site);
assert(expected?.origin === origin && expected.audience === audience);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function get(path: string) {
  const response = await fetch(base + path, {
    redirect: "error",
    headers: {
      host: new URL(origin).host,
      "sec-fetch-site": "same-origin",
      "x-stoke-acting-as": "u-you",
    },
  });
  assert.equal(response.status, 200);
  assert(response.headers.get("cache-control")?.includes("no-store"), "Community response must not be cached");
  const bundle = await response.json();
  validateResource(bundle);
  if (audience === "public") {
    assert(
      !/("address"|"identifier"|"contact"|"sourceId"|mailto:|tel:|self-reported)/i.test(JSON.stringify(bundle)),
      "Unexpected private field",
    );
  }
  assert(
    bundle.resourceType === "Bundle" && bundle.type === "collection" && bundle.entry?.length,
    "Expected FHIR collection",
  );
  const resources = new Map<string, any>();
  for (const { fullUrl, resource } of bundle.entry) {
    const key = resource.resourceType + "/" + resource.id;
    assert(
      fullUrl?.endsWith("/fhir/" + key) && resource.id && !resources.has(key),
      "Missing or duplicate FHIR identity",
    );
    assert(
      !resource.telecom?.some((point: any) => point.system !== "url"),
      "Contacts belong on protected listings",
    );
    if (audience === "public" && resource.resourceType === "List")
      for (const row of resource.entry ?? [])
        for (const ext of row.extension ?? [])
          if (ext.valueContactPoint) assert(ext.valueContactPoint.value === "REDACTED", "Unexpected contact value");
    resources.set(key, resource);
  }
  return resources;
}

const projected = buildSiteDirectory(site, { run });
assert(digest(projected.directory) === expected.directory, "Directory projection differs from build");
assert(digest(projected.profiles) === expected.index, "Profile index differs from build");
const profiles = projected.profiles;
const ids = new Set(profiles.map((p) => p.id));
assert.equal(ids.size, expected.profiles);
const snapshot = projected.directory;
const released = directoryResources(snapshot, ids);
const resources = await get("/fhir/Practitioner/$community");
for (const r of released) {
  const current = resources.get(r.resourceType + "/" + r.id);
  assert(current, "Missing imported directory resource");
  // The engine adds revision metadata and the biography import enriches
  // office terms with source citations. Neither changes the listing itself.
  const { versionId, lastUpdated, ...meta } = current.meta ?? {};
  if (r.resourceType === "PractitionerRole") delete meta.source;
  assert(isDeepStrictEqual({ ...current, meta }, r), "Directory facts differ from release");
}
const directory = directoryData(resources.values());
assert.equal(directory.entries.length, expected.entries);
assert.equal(directory.roles.length, snapshot.roles.length);
assert(isDeepStrictEqual(new Map(directory.redirects), new Map(snapshot.redirects)), "Profile redirects differ from release");
for (const field of ["email", "phone"] as const) {
  const contacts = directory.entries.filter((row) => row[field]);
  assert.equal(contacts.length, expected.contactCounts[field], "Missing directory contacts");
  assert(
    contacts.every((row) => (row[field] === "REDACTED") === (directoryContacts[field] === "redact")),
    "Contact redaction differs from site policy",
  );
}

const linked = new Map<string, Map<string, any>>();
for (const [key, r] of resources) {
  const owner = r.practitioner?.reference ?? r.entry?.[0]?.item?.reference;
  if (!owner) continue;
  if (!linked.has(owner)) linked.set(owner, new Map());
  linked.get(owner)!.set(key, r);
}
let portraits = 0;
for (const { id, name } of profiles) {
  assert(/^[a-zA-Z0-9.-]{1,64}$/.test(id) && Object.hasOwn(expected.hashes, id));
  const built = projected.bundles.get(id);
  assert(built && createHash("sha256").update(canonical(built)).digest("hex") === expected.hashes[id], "Profile projection differs from build");
  const path = "/fhir/Practitioner/$profile?id=" + encodeURIComponent(id);
  const key = "Practitioner/" + id;
  const detail = await get(path);
  const person = detail.get(key);
  assert(
    person?.name?.[0]?.text === name && isDeepStrictEqual(person.name, resources.get(key)?.name),
    "Profile name differs from directory",
  );
  detail.delete(key);
  assert(linked.has(key) && isDeepStrictEqual(detail, linked.get(key)), "Profile listings or roles differ from directory");
  const photo = built.entry.find((e: any) => e.resource.resourceType === "Practitioner")?.resource.photo;
  assert(isDeepStrictEqual(person.photo, photo), "Portrait differs from release");
  if (photo?.length) {
    const thumb = await get(path + "&_elements=photo");
    assert(
      thumb.size === 1 && isDeepStrictEqual(thumb.get(key), { resourceType: "Practitioner", id, photo }),
      "Incorrect photo projection",
    );
    portraits++;
  }
}
assert.equal(portraits, manifest.counts.portraits);
console.log({
  site,
  stage: !!localPort,
  profiles: ids.size,
  portraits,
  listings: directory.entries.length,
  roles: directory.roles.length,
});
