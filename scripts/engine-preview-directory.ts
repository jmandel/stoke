// On the offline site copy, import the approved audience projection exactly once.
// Login and voting authority never come from the membership directory.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import settings from "../deploy/ingestion.json";
import { directoryScope } from "../src/community/account";
import { directoryResources } from "../src/community/directory";
import { readDirectorySnapshot } from "../src/demoDirectory";
import { profileRedirects, type Profile } from "../src/demoProfiles";
import { profileDestination } from "../src/personLinks";
import { policyResource } from "../src/engine/access/policy";
import { capacitySystem } from "../src/profileMembership";
import { requireGeneration } from "../src/engine/generations";
import { installDirectoryScope } from "../src/engine/roles/directory";
import { stage } from "../src/engine/access/stage";
import { communityFieldSet } from "../src/port/communityResources";
import { parseResource } from "../src/engine/wire";

// Resolve the reviewed, self-reported graph using its bundle references.
// These facts are editable under the existing membership policy, never ballot grants.
function addReports(entries: any[], reports: Map<string,any>) {
  const refs = new Map<string,string>();
  const collect = (type:string) => entries.filter(e => e.resource.resourceType === type);
  for (const {fullUrl, resource} of collect("Practitioner")) refs.set(fullUrl, "Practitioner/"+resource.id);
  for (const kind of ["Organization","OrganizationAffiliation","PractitionerRole"]) {
    for (const {fullUrl,resource} of collect(kind)) {
      if (kind !== "Organization" && !resource.meta?.tag?.some((t:any)=>
        t.system === capacitySystem && t.code === "self-reported")) continue;
      const resolved = JSON.parse(JSON.stringify(resource, (key, value) => {
        if (key !== "reference") return value;
        assert(refs.has(value), "Missing membership endpoint");
        return refs.get(value);
      }));
      const id = "reported-" + createHash("sha256").update(JSON.stringify(resolved)).digest("hex").slice(0,32);
      const key = kind+"/"+id;
      refs.set(fullUrl, key);
      reports.set(key, {...resolved, id});
    }
  }
}

export async function importDirectory(db: SQL, site: string, folder: string) {
  assert(site === "woodear" || site === "stoke");
  const config = settings.sites[site];
  const read = (name: string) => JSON.parse(readFileSync(join(folder, "profiles", name + ".json"), "utf8"));
  const profiles: Profile[] = read("_index");
  assert(profiles.every(p=>/^[a-f0-9]{64}$/.test(p.contact)), "Rebuild the directory with stable join keys");
  const directory = await readDirectorySnapshot(config.audience === "public" ? folder : join(folder, "directory"), profiles, true);
  assert(directory.entries.length && directory.roles.length && profiles.length, "Expected reviewed Community input");
  for (const row of directory.entries)
    for (const key of ["email","phone"] as const)
      if (row[key]) assert((row[key] === "REDACTED") === (config.directoryContacts[key] === "redact"),
        "Contact projection differs from the site policy");
  return db.begin("isolation level serializable", async tx => {
    await requireGeneration(tx, true);
    await installDirectoryScope(tx);
    assert(!(await tx`select 1 from resource where scope=${directoryScope} limit 1`).length, "Directory already installed");
    // A restore from a pre-Community field-set export needs the same projection as a fresh import.
    for (const row of await tx`select v.body, r.current_version from resource r join revision v
      on r.key=v.key and r.current_version=v.version where r.kind='Basic' and r.scope='public'
      and not r.deleted and r.key like 'Basic/fields-%' for update of r`) {
      const next = communityFieldSet(parseResource(row.body));
      if (next) await stage(tx, next, "public", row.current_version);
    }
    const users = new Map<string,any>();
    for (const row of await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.kind='Practitioner' and r.scope='public' and not r.deleted`) {
      const person = parseResource(row.body);
      users.set(person.id, person);
    }
    const resources = directoryResources(directory, new Set([...users.keys(), ...profiles.map(p => p.id)]));
    const offices = resources.filter(r => r.resourceType === "PractitionerRole");
    const redirects = profileRedirects(profiles);
    const reports = new Map<string,any>();
    let portraits = 0;
    for (const {id} of profiles) {
      assert(/^[a-zA-Z0-9.-]{1,64}$/.test(id) && id !== ".." && id !== ".");
      const entries = read(id).entry;
      addReports(entries, reports);
      const rows = entries.map((e:any) => e.resource);
      const p = rows.find((r:any) => r.resourceType === "Practitioner");
      assert(p && p.id === id && p.name?.[0]?.text, "Mismatched profile");
      // Only public biography links and the public headshot belong on a public
      // Practitioner. Email and phone remain on each protected directory entry.
      const existing = users.get(id);
      const updated = existing ? structuredClone(existing) :
        { resourceType:"Practitioner", id, active:false, name:p.name };
      updated.name = [p.name[0], ...(existing?.name ?? []).filter((n:any) => n.text !== p.name[0].text)];
      if (p.photo?.length) {
        assert(p.photo.every((a:any) => a.contentType==="image/png" && a.data && !a.url));
        updated.photo = p.photo;
        portraits++;
      }
      for (const contact of p.telecom ?? []) {
        if (contact.system !== "url") continue;
        assert(/^https:\/\//.test(contact.value));
        if (!updated.telecom?.some((t:any) => t.system === "url" && t.value === contact.value))
          (updated.telecom ??= []).push({system:"url", value:contact.value});
      }
      if (!existing || JSON.stringify(existing) !== JSON.stringify(updated))
        await stage(tx, updated, "public", Number(existing?.meta.versionId ?? 0));
      for (const role of rows.filter((r:any) => r.resourceType === "PractitionerRole" && r.meta?.source)) {
        const found = offices.find(r => r.practitioner.reference === "Practitioner/" + id &&
          r.organization.display === role.organization.display && r.code[0].text === role.code[0].text &&
          r.period?.end === role.period?.end);
        if (found) found.meta.source = role.meta.source;
        else {
          assert(role.code[0].text === "Affiliation" && role.organization.display, "Review unmatched office");
          const hash = createHash("sha256").update(JSON.stringify([id, role.organization.display, role.period])).digest("hex");
          resources.push({ ...role, id:"dir-affiliation-" + hash.slice(0,32), practitioner:{reference:"Practitioner/"+id} });
        }
      }
    }
    for (const [id,target] of redirects) {
      const old = users.get(id);
      assert(old && !profiles.some(p=>p.id === id) && profiles.some(p=>p.id===target));
      (old.extension ??= []).push({url:profileDestination,valueReference:{reference:"Practitioner/"+target}});
      await stage(tx, old, "public", Number(old.meta.versionId));
    }
    if (reports.size) {
      assert(config.audience === "tailnet", "Unexpected personal declarations in public import");
      const scope = "member-reports";
      await stage(tx, {resourceType:"Group",id:scope,actual:true,type:"person"}, scope);
      await stage(tx, policyResource({id:scope, scope, root:"Group/"+scope, managers:[],
        readers:[{kind:"signed-in"}]}), "authority");
      for (const r of reports.values()) await stage(tx, r, scope);
    }
    for (const r of resources) await stage(tx, r, directoryScope);
    return {profiles:profiles.length, portraits, offices:offices.length, reported:reports.size, rows:resources.length};
  });
}

if (import.meta.main) {
  const [site, folder, ...extra] = process.argv.slice(2);
  const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
  assert(process.env.STOKE_DEMO === "1" && url.hostname === "127.0.0.1" &&
    /^\/journey_[a-f0-9]{32}$/.test(url.pathname) && !url.search && !url.hash && !extra.length && folder,
    "Expected a restored offline preview, site and verified input directory");
  const db = new SQL(url.href,{max:1});
  try { console.log(site, await importDirectory(db, site, folder)); } finally { await db.close(); }
}
