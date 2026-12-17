// Write a lossy, search-only R4 projection. Never copy source databases.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { createWriteStream } from "node:fs";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { releasePages } from "../demo-release";
import { clean } from "./clean";
import { jiraSelection } from "../../src/port/jiraExport";
import { narrativeOf } from "../../src/narrative";
import { CS_WIKI } from "../../src/wiki/model";
import { SYS_ISSUE_KEY, SYS_SPACE_KEY } from "../../src/model";
import assert from "node:assert/strict";

const [base, out, mode] = process.argv.slice(2);
assert(mode === undefined || mode === "--full-pages");
const fullPages = mode === "--full-pages";
assert(base && out?.endsWith(".ndjson.gz"));
const path = join(base, "confluence/data.db");
const allowed = new Set(releasePages(path).map((p) => p.id));
const projects = new Set(["FHIR", "HTA", "PSS", "UP"]);
const counts = new Map<string, number>();
function line(group: string, r: any) {
  counts.set(group, 1 + (counts.get(group) ?? 0));
  return JSON.stringify(r) + "\n";
}
function* records() {
  const db = new Database(path, { readonly: true });
  const spaces = new Set<string>();
  try {
    for (const p of db
      .query(
        "select id,title,space_key,plain_text,version_when from pages where status='current' and is_deleted=0 order by id"
      )
      .iterate() as Iterable<any>) {
      if (!allowed.has(p.id)) continue;
      const title = clean(p.title, 512);
      if (!title || !Number.isFinite(Date.parse(p.version_when))) continue;
      const space = p.space_key;
      if (!spaces.has(space)) {
        yield line("groups", {
          resourceType: "Group",
          id: space,
          type: "practitioner",
          actual: true,
          identifier: [{ system: SYS_SPACE_KEY, value: space }],
          name: space,
        });
        spaces.add(space);
      }
      yield line("pages", {
        resourceType: "Composition",
        id: "cf-" + p.id,
        title,
        status: "final",
        type: { coding: [{ system: CS_WIKI, code: "wiki-page" }] },
        subject: { reference: "Group/" + space },
        author: [{ display: "Anonymous" }],
        date: new Date(p.version_when).toISOString(),
        text: narrativeOf([
          [1, title],
          [0, clean(p.plain_text, fullPages ? Infinity : 4096)],
        ]),
      });
    }
  } finally {
    db.close();
  }
  if (fullPages) return;
  const jira = new Database(join(base, "jira/jira.db"), { readonly: true });
  const selection = jiraSelection();
  try {
    selection.include(jira, projects);
  } finally {
    jira.close();
  }
  for (const [key, d] of selection.byKey) {
    const project = key.split("-")[0];
    assert(projects.has(project) && !selection.excluded.has(key));
    const title = clean(d.summary, 512);
    if (!title || !Number.isFinite(Date.parse(d.updated_at))) continue;
    const context = clean(
      [d.work_group, d.specification]
        .flat()
        .filter((x) => typeof x === "string")
        .join(" "),
      512
    );
    yield line(project, {
      resourceType: "Task",
      id: "jira-" + key.toLowerCase(),
      intent: "order",
      status: d.resolved_at ? "completed" : "requested",
      identifier: [{ system: SYS_ISSUE_KEY, value: key }],
      description: title,
      lastModified: new Date(d.updated_at).toISOString(),
      text: narrativeOf([
        [1, title],
        [0, context],
        [0, clean(d.description)],
      ]),
    });
  }
}
await pipeline(
  records(),
  createGzip(),
  createWriteStream(out, { flags: "wx", mode: 0o600 })
);
console.log(Object.fromEntries(counts));
