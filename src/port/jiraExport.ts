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
  function include(db: Database, projects?: ReadonlySet<string>) {
    // Older flattened snapshots have no separate security table. A restriction
    // in any supplied export wins over a public version in another.
    if (
      db
        .query("select 1 from sqlite_master where lower(name)='restricted'")
        .get()
    ) {
      for (const { key } of db
        .query<{ key: string }, []>("select key from restricted")
        .iterate())
        exclude(key);
    }
    const current = new Set<string>();
    for (const { key, data } of db
      .query<{ key: string; data: string }, []>(
        "select key,data from issues order by key"
      )
      .iterate()) {
      if (excluded.has(key) || (projects && !projects.has(key.split("-")[0])))
        continue;
      const issue = JSON.parse(data);
      if (issue.key !== key)
        throw Error(
          "An issue has a different key in its JSON and database row. Check the Jira export."
        );
      if (isRestricted(issue)) exclude(key);
      else {
        byKey.set(key, issue);
        current.add(key);
      }
    }
    // The community export deliberately drops Scheduling from flattened issues.
    // Join only the same export and revision. Raw data can veto a public row,
    // never create an issue or fill in a field from a different snapshot.
    if (
      db
        .query("select 1 from sqlite_master where type='table' and name='raw'")
        .get()
    ) {
      const hasKeys =
        projects &&
        db
          .query("select 1 from pragma_table_info('raw') where name='key'")
          .get();
      for (const { key, body } of db
        .query<{ key: string; body: Uint8Array }, []>(
          `select ${
            hasKeys ? "key" : "null as key"
          },body from raw where kind='search' order by id`
        )
        .iterate()) {
        if (projects && key?.includes(":") && !projects.has(key.split(":")[0]))
          continue;
        for (const raw of JSON.parse(gunzipSync(body).toString()).issues) {
          if (isRestricted(raw)) {
            exclude(raw.key);
            continue;
          }
          if (!current.has(raw.key)) continue;
          const doc = byKey.get(raw.key);
          if (!doc || !doc.updated_at || doc.updated_at !== raw.fields?.updated)
            continue;
          if (
            doc.project === "BALDEF" &&
            raw.fields.customfield_11704?.child?.value
          ) {
            doc.unmapped_custom_fields ??= {};
            doc.unmapped_custom_fields["customfield_11704-child"] =
              raw.fields.customfield_11704.child.value;
          }
          if (
            doc.issue_type === "Ballot Vote" &&
            /^BALLOT-\d+$/.test(raw.fields.parent?.key)
          )
            doc.submissionKey = raw.fields.parent.key;
          if (doc.scheduling != null) continue;
          const labels = raw.fields.customfield_11401;
          if (
            Array.isArray(labels) &&
            labels.length &&
            labels.every((x) => typeof x === "string")
          )
            doc.scheduling = labels;
        }
      }
    }
  }
  function connectBallots() {
    const index = new Map<string, string | null>();
    for (const d of byKey.values()) {
      if (d.project !== "BALDEF") continue;
      const fields = d.unmapped_custom_fields;
      const cycle = fields?.customfield_11704,
        product = fields?.["customfield_11704-child"];
      if (!cycle || !product) continue;
      const code = cycle + "-" + product;
      index.set(code, index.has(code) ? null : d.key);
    }
    let matched = 0,
      records = 0;
    for (const d of byKey.values()) {
      if (d.project !== "BALLOT") continue;
      records++;
      delete d.definitionKey;
      const parts = String(d.summary ?? "").split(" : ");
      if (parts.length < 2) continue;
      const key = index.get(parts.at(-1)!);
      if (key && !excluded.has(key)) {
        d.definitionKey = key;
        matched++;
      }
    }
    return { matched, records };
  }
  return { byKey, excluded, include, connectBallots };
}
