// Private, offline source observations. No display name is an identity key.
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { jiraEvidence } from "../src/port/jiraEvidence";
import { JiraAccounts } from "../src/port/jiraAccounts";
import { jiraSelection } from "../src/port/jiraExport";
import { jiraToMarkdown } from "../src/port/jira";
import { factsOf } from "../src/workflow/replay";
import { sourceKey } from "../src/port/reconciliation";
import type { Observation } from "../src/port/reconciliation";

export function communityPacket(db: Database, boardDir?: string, accounts = new JiraAccounts()) {
  const people = new Map<string, { names: Set<string>; handles: Set<string>; contexts: Set<string> }>();
  function add(system: string, id: string, name?: string, handle?: string, context?: string) {
    if (!id) return;
    const key = sourceKey(system, id);
    let row = people.get(key);
    if (!row) people.set(key, (row = { names: new Set(), handles: new Set(), contexts: new Set() }));
    if (name?.trim()) row.names.add(name.trim());
    if (handle?.trim()) row.handles.add(handle.trim());
    if (context?.trim()) row.contexts.add(context.trim());
  }
  for (const u of db.query<any, []>("select user_key,username,display_name from users").iterate())
    add("confluence.hl7.org", u.user_key, u.display_name, u.username);
  const selection = jiraSelection(accounts, "audit");
  selection.include(db);
  function jira(u: any) {
    if (u?.username) add(...accounts.identity(u.username), u.name, u.username);
    return undefined;
  }
  // Use exactly the same fields and markup parser as the mirror. In particular
  // a mention inside a literal code sample must not invent an identity.
  const mentioned = new Set<string>();
  for (const d of selection.documents()) {
    function mention(handle: string) {
      mentioned.add(d.key);
      add(...accounts.identity(handle), undefined, handle);
      return handle;
    }
    jira(d.creator);
    factsOf(d, { id: jira, handle: mention, fallback: "" }, (text) =>
      text?.includes("[~") ? jiraToMarkdown(text, { user: mention }) : "",
    );
  }
  for (const e of db
    .query<
      any,
      []
    >("select affiliate_code,source_id,given_name,family_name,organization_label from directory_entries where kind='Person'")
    .iterate()) {
    add(
      "hl7.org/directory/" + e.affiliate_code,
      e.source_id,
      [e.given_name, e.family_name].filter(Boolean).join(" "),
      undefined,
      e.organization_label,
    );
  }
  for (const r of db.query<any, []>("select contact_id,display,unit_path from directory_roles").iterate())
    add("hl7.org/leadership", r.contact_id, r.display, undefined, r.unit_path);
  if (boardDir) {
    const file = (name: string) => JSON.parse(readFileSync(join(boardDir, name), "utf8"));
    const entries = file("leaders.fhir.json").entry;
    for (const r of file("observations.json").sources) {
      const p = entries.find((e: any) => e.fullUrl === r.fullUrl)?.resource;
      if (p?.resourceType !== "Practitioner") throw Error("Invalid board observation");
      add("hl7.org/board", r.sourceId, p.name[0].text, undefined, r.group);
    }
  }
  const sources = [...people]
    .map(
      ([key, r]): Observation => ({
        key,
        names: [...r.names].sort(),
        handles: [...r.handles].sort(),
        contexts: [...r.contexts].sort(),
      }),
    )
    .sort((a, b) => a.key.localeCompare(b.key));
  return {
    accounts,
    docs: selection.documents,
    mentioned,
    sources,
    jiraReview: jiraEvidence(sources, accounts, selection.documents()),
  };
}

export function collect(db: Database, boardDir?: string) {
  return communityPacket(db, boardDir).sources;
}
