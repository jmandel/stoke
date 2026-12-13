import { gunzipSync } from "node:zlib";
import type { Database } from "bun:sqlite";
import { isRestricted } from "../workflow/replay";

export function jiraSelection() {
  const byKey = new Map<string, any>();
  const excluded = new Set<string>();
  function exclude(key: string) {
    excluded.add(key);
    byKey.delete(key);
  }
  function include(db: Database) {
    // Older flattened snapshots have no separate security table. A restriction
    // in any supplied export wins over a public version in another.
    if (db.query("select 1 from sqlite_master where lower(name)='restricted'").get()) {
      for (const { key } of db.query<{ key: string }, []>("select key from restricted").iterate()) exclude(key);
    }
    const current = new Set<string>();
    for (const { key, data } of db
      .query<{ key: string; data: string }, []>("select key,data from issues order by key")
      .iterate()) {
      if (excluded.has(key)) continue;
      const issue = JSON.parse(data);
      if (issue.key !== key)
        throw Error("An issue has a different key in its JSON and database row. Check the Jira export.");
      if (isRestricted(issue)) exclude(key);
      else {
        byKey.set(key, issue);
        current.add(key);
      }
    }
    // The community export deliberately drops Scheduling from flattened issues.
    // Join only the same export and revision. Raw data can veto a public row,
    // never create an issue or fill in a field from a different snapshot.
    if (db.query("select 1 from sqlite_master where type='table' and name='raw'").get()) {
      for (const { body } of db
        .query<{ body: Uint8Array }, []>("select body from raw where kind='search' order by id")
        .iterate()) {
        for (const raw of JSON.parse(gunzipSync(body).toString()).issues) {
          if (isRestricted(raw)) {
            exclude(raw.key);
            continue;
          }
          if (!current.has(raw.key)) continue;
          const doc = byKey.get(raw.key);
          if (!doc || !doc.updated_at || doc.updated_at !== raw.fields?.updated || doc.scheduling != null) continue;
          const labels = raw.fields.customfield_11401;
          if (Array.isArray(labels) && labels.length && labels.every((x) => typeof x === "string"))
            doc.scheduling = labels;
        }
      }
    }
  }
  return { byKey, excluded, include };
}
