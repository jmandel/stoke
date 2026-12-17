// Materialize only the paired account witnesses. The sealed build already
// selected Jira events and audited their raw authors. Re-read its per-account
// examples by indexed issue key rather than decompressing the entire export.
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { jiraAccountSystem } from "../src/port/jiraAccounts";
import { sourceKey, type Review } from "../src/port/reconciliation";
import { supplementalJira } from "../src/port/supplementalJira";
import { isRestricted } from "../src/workflow/replay";
import { digest, records } from "./community-resources";
import type { scan } from "./reconcile-people";

type Actor = { key: string; username: string; name: string };
export type Reads = {
  wiki: (Actor & { page: number; role: "author" | "creator" | "last-edit" | "comment" })[];
  events: (Actor & { id: string; kind: "move" | "field"; record: any })[];
  markup: string[];
};
export type Coverage = {
  key: string; field: number; move: number; missing: number; conflict: number; examples: string[];
};
export const wikiSystem = "confluence.hl7.org";
type Binding = ReturnType<typeof scan>["bindings"][number];

function readWiki(heads: string, original: string, db: Database, keys: Set<string>) {
  const users = new Map<string, Actor>();
  for (const u of db.query<{user_key: string; username: string; display_name: string}, []>(
    "select user_key,username,display_name from users"
  ).iterate()) {
    const key = sourceKey(wikiSystem, u.user_key);
    if (!keys.has(key)) continue;
    assert(!users.has(key) && u.username?.trim() && u.display_name?.trim());
    users.set(key, { key, username: u.username, name: u.display_name });
  }
  assert(users.size === keys.size);
  const credits = new Map<string, Actor>();
  for (const row of records(original)) {
    const p = JSON.parse(row.body);
    const ids = (p.identifier ?? []).filter((i: any) => i.system === "https://confluence.hl7.org/user-key");
    if (!ids.length) continue;
    assert(ids.length === 1 && p.resourceType === "Practitioner" && row.key === "Practitioner/" + p.id);
    const actor = users.get(sourceKey(wikiSystem, ids[0].value));
    if (actor) {
      assert(!credits.has(row.key));
      credits.set(row.key, actor);
    }
  }
  const wiki: Reads["wiki"] = [];
  for (const row of records(heads)) {
    if (row.scope !== "public" || !/^Composition\/cf-\d+$/.test(row.key)) continue;
    const page = JSON.parse(row.body);
    assert(page.resourceType === "Composition" && row.key === "Composition/" + page.id);
    for (const ref of page.author ?? []) {
      const actor = credits.get(ref.reference);
      if (actor) wiki.push({ ...actor, role: "author", page: Number(page.id.slice(3)) });
    }
  }
  assert(wiki.length, "No keyed page credits");
  return wiki;
}

export function readJiraExamples(db: Database, rows: Coverage[]) {
  const events: Reads["events"] = [];
  const markup: string[] = [];
  const evidence = supplementalJira();
  const byIssue = new Map<string, any>();
  const restricted = new Set(db.query<{key: string}, []>("select key from restricted").all().map(r => r.key));
  const query = db.query<{data: string}, [string]>("select data from issues where key=?");
  const coverage = rows.map(row => {
    assert(!row.missing && !row.conflict && row.examples.length && row.examples.length <= row.field + row.move);
    let field = 0, move = 0;
    for (const id of row.examples) {
      const match = /^jira-([a-z]+-\d+)-(field|move)-(\d+)(?:-\d+)?$/.exec(id);
      assert(match);
      const issue = match[1].toUpperCase();
      const kind = match[2] === "field" ? "field" : "move";
      if (!byIssue.has(issue)) {
        const results = query.all(issue);
        assert(results.length === 1 && !restricted.has(issue));
        const doc = JSON.parse(results[0].data);
        assert(doc.key === issue && !isRestricted(doc) && evidence.collect(doc));
        byIssue.set(issue, doc);
        for (const text of [doc.description, ...(doc.comments ?? []).map((c: any) => c.body)])
          if (typeof text === "string" && text.includes("[~")) markup.push(text);
      }
      const record = (kind === "field" ? evidence.fieldChanges : evidence.originals).get(id);
      const changes = byIssue.get(issue).changelog.histories.filter((h: any) => String(h.id) === match[3]);
      assert(record && changes.length === 1 && changes[0].author?.username?.trim() && changes[0].author?.name?.trim());
      const { username, name } = changes[0].author;
      events.push({ key: row.key, id, kind, name, username, record });
      if (kind === "field") field++;
      else move++;
    }
    assert(field <= row.field && move <= row.move);
    return { ...row, field, move };
  });
  return { events, markup, coverage, issues: byIssue.size };
}

export type PairManifest = {
  inputs: Record<string, string>;
  options: { refresh: boolean };
  bindings: string;
  eventSummary: Record<"field" | "move", { linked: number; blocked: number }>;
};

export function pairInputFile(run: string, refresh: boolean, file: string) {
  return join(refresh && file === "community.db" ? run : join(run, "../../inputs"), file);
}

export function pairInputs(run: string, expectedPin?: string, draft?: PairManifest) {
  const bytes = draft ? Buffer.from(JSON.stringify(draft)) : readFileSync(join(run, "manifest.json"));
  const manifest: PairManifest = draft ?? JSON.parse(bytes.toString("utf8"));
  const pin = createHash("sha256").update(createHash("sha256").update(bytes).digest("hex"));
  const read = (name: string) => {
    const path = join(run, "review", name + ".json");
    const bytes = readFileSync(path);
    const hash = createHash("sha256").update(bytes).digest("hex");
    pin.update(hash);
    if (name === "bindings") assert(hash === manifest.bindings);
    return JSON.parse(bytes.toString("utf8"));
  };
  const bindings: Binding[] = read("bindings");
  const sources = ["resolved", "held", "pending"].flatMap(read)
    .map((r: Review) => r.source).sort((a, b) => a.key.localeCompare(b.key));
  const report = read("eventActors");
  assert(!report.ambiguous && !report.unknown && !report.dropped);
  const bound = new Set(bindings.map(b => b.key));
  const all: Coverage[] = report.accounts;
  assert(new Set(all.map(r => r.key)).size === all.length);
  for (const kind of ["field", "move"] as const) {
    const { linked, blocked } = manifest.eventSummary[kind];
    const total = (approved: boolean) => all.reduce((n, r) =>
      n + (bound.has(r.key) === approved ? r[kind] : 0), 0);
    assert(total(true) === linked && total(false) === blocked, "Changed event coverage");
  }
  const fingerprint = pin.digest("hex");
  if (expectedPin) assert(expectedPin === fingerprint, "Changed witness packet");
  function input(name: string) {
    const path = pairInputFile(run, manifest.options.refresh, name);
    if (name.endsWith(".db") || name.endsWith(".sqlite"))
      for (const file of [path, realpathSync(path)])
        assert(!Bun.file(file + "-wal").size && !Bun.file(file + "-journal").size);
    assert(digest(path) === manifest.inputs[name], "Changed input");
    return path;
  }
  const targets = JSON.parse(readFileSync(input("people.json"), "utf8"));
  const ledger = readFileSync(input("policy.sqlite"));
  const keys = (system: string) => bindings.filter(b => JSON.parse(b.key)[0] === system);
  const jira = keys(jiraAccountSystem), wiki = keys(wikiSystem);
  const jiraTargets = new Set(jira.map(b => b.target)), wikiTargets = new Set(wiki.map(b => b.target));
  const jiraKeys = new Set(jira.filter(b => wikiTargets.has(b.target)).map(b => b.key));
  const wikiKeys = new Set(wiki.filter(b => jiraTargets.has(b.target)).map(b => b.key));
  if (!jiraKeys.size && draft) return;
  const db = new Database(input("community.db"), { readonly: true });
  try {
    const rows = all.filter(r => jiraKeys.has(r.key));
    const { coverage, events, markup, issues } = readJiraExamples(db, rows);
    const reads = {
      events, markup,
      wiki: readWiki(input("public-heads.ndjson"), input("confluence-practitioners.ndjson"), db, wikiKeys),
    };
    return { ledger, sources, targets, bindings, coverage, reads, issues, fingerprint };
  } finally {
    db.close();
  }
}
