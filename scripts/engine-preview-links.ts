// Import public Jira searches on a restored native preview. This also upgrades
// already imported pages. Keep source revisions and skip pages with live drafts.
import assert from "node:assert/strict";
import { SQL } from "bun";
import shared from "../deploy/preview-jira-filters.json";
import { groupToSpace, joinTrackers } from "../src/model";
import { persistProjections, projectRevision } from "../src/engine/commit";
import { requireGeneration } from "../src/engine/generations";
import { parseResource } from "../src/engine/wire";
import { jiraSearchResolver, localizePageSearches } from "../src/port/jiraSearchLinks";

export async function importJiraSearches(db: SQL, filters: Record<string, string>, apply = false) {
  return db.begin("isolation level serializable", async tx => {
    await requireGeneration(tx, true);
    const definitions: {body:string}[] = await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.kind in ('Basic','Group') and r.scope='public' and not r.deleted`;
    const heads = definitions.map(row => parseResource(row.body));
    const { trackers } = joinTrackers(heads.filter(r => r.resourceType === "Basic"));
    const homes = heads.filter(r => r.resourceType === "Group").map(groupToSpace).filter(s => s.homeUnit);
    const links = jiraSearchResolver({ trackers, homes, filter: id => Object.hasOwn(filters,id) ? filters[id] : undefined });
    const pages: {key:string}[] = await tx`select r.key from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.kind='Composition' and r.key like 'Composition/cf-%' and r.scope='public' and not r.deleted
      and v.body ilike '%jira.hl7.org/%' and not exists (
        select 1 from resource draft where draft.key=left(r.key,70)||'-draft' and not draft.deleted)
      order by r.key`;
    const counts = { pages: 0, links: 0, external: 0 };
    for (let start = 0; start < pages.length; start += 100) {
      const batch = pages.slice(start, start+100);
      const rows = await tx`select r.key,r.current_version,v.body from resource r join revision v
        on v.key=r.key and v.version=r.current_version where r.key in ${tx(batch.map(p => p.key))} order by r.key`;
      const updates = [];
      for (const row of rows) {
        const next = localizePageSearches(parseResource(row.body), links, outcome => {
          if (outcome.kind === "search") counts.links++;
          if (outcome.kind === "external") counts.external++;
        });
        if (!next) continue;
        counts.pages++;
        const version = row.current_version + 1;
        assert("Composition/"+next.id === row.key);
        updates.push({kind:"Composition", ...projectRevision(next, version, "public")});
      }
      if (apply && updates.length) await persistProjections(tx, updates);
    }
    return counts;
  });
}

if (import.meta.main) {
  const [mode, ...extra] = process.argv.slice(2);
  const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
  assert(process.env.STOKE_DEMO === "1" && url.hostname === "127.0.0.1" &&
    /^\/journey_[a-f0-9]{32}$/.test(url.pathname) && !url.search && !url.hash && !extra.length &&
    ["--check","--install"].includes(mode), "Expected preview and --check or --install");
  const filters = shared;
  assert(Object.entries(filters).every(([id, q]) => /^\d+$/.test(id) && typeof q === "string"));
  const db = new SQL(url.href,{max:1});
  try { console.log(mode, await importJiraSearches(db, filters, mode === "--install")); } finally { await db.close(); }
}
