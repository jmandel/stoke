import { contentDecisions } from "./contentPolicy";
import { gunzipSync } from "node:zlib";
import type { Database } from "bun:sqlite";
import { isRestricted, jiraCommentIds, omitJiraComments } from "../workflow/replay";

import type { JiraAccounts } from "./jiraAccounts";
import { approvedJiraComment } from "./jiraCommentPolicy";
export { approvedJiraComment, reviewedJiraComments, jiraCommentPolicyVersion } from "./jiraCommentPolicy";

// The flattened export omits comment visibility. Match the complete numbered
// list against this exact issue revision before deciding which rows may leave.
function checkComments(doc: any, raw: any, blocked: Set<string>) {
  const flat = doc.comments ?? [], page = raw.fields.comment, rows = page?.comments;
  if (!Array.isArray(flat) || !Array.isArray(rows) || page.startAt !== 0 ||
      page.total !== rows.length || flat.length !== rows.length ||
      new Set(rows.map((c: any) => c?.id)).size !== rows.length)
    throw Error("Incomplete Jira comment evidence");
  let ids: string[] | undefined;
  for (const [i, c] of rows.entries()) {
    const note = flat[i];
    if (!c?.id || typeof c.body !== "string" || c.created !== note?.created_at ||
        c.body !== note.body || c.author?.name !== note.author?.username ||
        c.author?.displayName !== note.author?.name)
      throw Error("Jira comment does not match raw revision");
    if ((c.visibility && !approvedJiraComment(doc.key, c)) || note.visibility || isRestricted(c) || isRestricted(note))
      blocked.add("Communication/" + (ids ??= jiraCommentIds(doc))[i]);
  }
}

export function restrictedJiraComments(db: Database): Set<string> {
  const source = jiraSelection(undefined, "placement", "required");
  source.include(db);
  return source.restrictedComments;
}

export function jiraSelection(accounts?: Pick<JiraAccounts, "observe"> & { observeSelected?(doc: any, raw: any): void }, projection: "full" | "placement" | "audit" = "full", comments?: "required") {
  const restrictedComments = new Set<string>();
  const affected = new Set<string>();
  const byKey = new Map<string, any>();
  const withheld = contentDecisions().withheldIssues;
  const excluded = new Set<string>();
  function exclude(key: string) {
    excluded.add(key);
    byKey.delete(key);
  }
  // A narrow replay still observes matching raw IDs from every selected
  // project. Retaining only requested documents must not hide collisions.
  function include(db: Database, projects?: ReadonlySet<string>, retain?: ReadonlySet<string>) {
    const observeOnly = retain && new Map<string, string>();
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
    const pending = new Set<string>();
    const checked = new Set<string>();
    const lookup = db.query<{ data: string }, [string]>("select data from issues where key=?");
    for (const { key, data } of db
      .query<{ key: string; data: string }, []>(
        "select key,data from issues order by key"
      )
      .iterate()) {
      if (withheld.has(key)) exclude(key);
      if (excluded.has(key) || (projects && !projects.has(key.split("-")[0])))
        continue;
      const issue = JSON.parse(data);
      if (issue.key !== key)
        throw Error(
          "An issue has a different key in its JSON and database row. Check the Jira export."
        );
      if (isRestricted(issue)) exclude(key);
      else if (retain && !retain.has(key)) {
        if (issue.updated_at) observeOnly!.set(key, issue.updated_at);
      } else {
        // A placement replay needs four fields. Keeping every description,
        // comment and change history alive until the raw scan costs GiB.
        // Apply restrictions to the complete source before projecting.
        if (projection === "audit") {
          // Multiple evidence passes need the same frozen JSON. Keep only
          // the fields used by the raw join unpacked between iterations.
          byKey.set(key, {
            data, project: issue.project, issue_type: issue.issue_type,
            updated_at: issue.updated_at, scheduling: issue.scheduling,
          });
        } else {
          byKey.set(key, projection === "full" ? issue : {
            key, project: issue.project, work_group: issue.work_group, updated_at: issue.updated_at,
          });
        }
        if (comments && issue.comments?.length) pending.add(key);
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
      let batches = 0;
      for (const { key, body } of db
        .query<{ key: string; body: Uint8Array }, []>(
          `select ${
            hasKeys ? "key" : "null as key"
          },body from raw where kind='search' order by id`
        )
        .iterate()) {
        // A complete visibility audit decodes every search response plus
        // its matching issue bodies. Release those temporary trees in batches.
        if (comments && projection === "placement" && ++batches % 64 === 0) Bun.gc(true);
        if (projects && key?.includes(":") && !projects.has(key.split(":")[0]))
          continue;
        for (const raw of JSON.parse(gunzipSync(body).toString()).issues) {
          if (isRestricted(raw)) {
            exclude(raw.key);
            continue;
          }
          if (!current.has(raw.key)) {
            if (observeOnly && !excluded.has(raw.key) && raw.fields?.updated &&
                observeOnly.get(raw.key) === raw.fields.updated)
              accounts?.observe(raw);
            continue;
          }
          const doc = byKey.get(raw.key);
          if (!doc || !doc.updated_at || doc.updated_at !== raw.fields?.updated)
            continue;
          accounts?.observe(raw);
          accounts?.observeSelected?.(doc,raw);
          const rawPage = raw.fields?.comment;
          if ((comments && (pending.has(raw.key) || rawPage?.total || rawPage?.comments?.length)) ||
              (projection === "full" && rawPage?.comments?.some((c: any) => c.visibility || isRestricted(c)))) {
            if (checked.has(raw.key)) throw Error("Duplicate Jira comment evidence");
            const original = projection === "full" ? doc : JSON.parse(lookup.get(raw.key)!.data);
            const before = restrictedComments.size;
            checkComments(original, raw, restrictedComments);
            if (restrictedComments.size > before) affected.add(raw.key);
            pending.delete(raw.key);
            checked.add(raw.key);
          }
          if (projection === "placement") continue;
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
    for (const key of pending)
      if (!excluded.has(key)) throw Error("Missing matching Jira comment evidence");
    if (projection === "full") for (const key of affected) {
      const doc = byKey.get(key);
      if (current.has(key) && doc?.comments?.length) omitJiraComments(doc, restrictedComments);
    }
  }
  function connectBallots() {
    if (projection !== "full") throw Error("Ballot linking requires complete Jira records");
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
  function* documents() {
    for (const value of byKey.values()) {
      if (projection !== "audit") {
        yield value;
        continue;
      }
      const issue = JSON.parse(value.data);
      if (value.unmapped_custom_fields)
        Object.assign(issue.unmapped_custom_fields ??= {}, value.unmapped_custom_fields);
      if (value.submissionKey !== undefined) issue.submissionKey = value.submissionKey;
      if (value.scheduling != null && issue.scheduling == null) issue.scheduling = value.scheduling.slice();
      yield issue;
    }
  }
  return { byKey, excluded, include, connectBallots, documents, restrictedComments };
}
