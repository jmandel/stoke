// Recover the lost owners of already-reviewed bulk BALDEF records offline.
// The old public export skipped draft Tasks, retaining the creation form
// and both Provenances. Never synthesize arbitrary parents from references.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { readFileSync, realpathSync, statSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateResource, serializeResource } from "../src/engine/wire";
import { jiraSelection } from "../src/port/jiraExport";
import { jiraTemplates } from "../src/workflow/jira-projects";
import { Planner, factsOf, planIssue, simulate, JIRA, IMPORTER, stampDone } from "../src/workflow/replay";
import { digest, records } from "./community-resources";
import { publicText } from "./public-text";

type Person = { id: string; name: string };
type Review = { excluded: string[]; dependents: string[]; manifest: string };
const ref = (r: any) => r.resourceType + "/" + r.id;
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));

export function replayDefinition(doc: any, people: Person[], children: any[]) {
  assert(doc.project === "BALDEF" && /^BALDEF-\d+$/.test(doc.key) && doc.status === "Draft");
  assert(doc.issue_type === "Ballot Definition" && doc.url === JIRA + "/browse/" + doc.key);
  assert(
    !doc.description &&
      !doc.assignee &&
      !doc.work_group &&
      !doc.labels?.length &&
      !doc.links?.length &&
      !doc.comments?.length
  );
  assert(doc.unmapped_custom_fields?.["customfield_11704-child"]);
  const author = doc.reporter ?? doc.creator;
  const matches = people.filter((p) => p.name.trim().toLowerCase() === author.name.trim().toLowerCase());
  assert(author.username && matches.length === 1);
  const person = matches[0];
  // The retained form and Provenance must independently identify this exact
  // Practitioner. This purpose-specific check never creates a person binding.
  const facts = factsOf(
    doc,
    {
      fallback: "jira-unknown",
      id(u) {
        if (!u) return undefined;
        assert(u.username === author.username && u.name === author.name);
        return person.id;
      },
      handle() {
        throw Error("Unexpected mention");
      },
    },
    (text) => {
      assert(!text);
      return "";
    }
  );
  const planner = new Planner(jiraTemplates.BALDEF, "tracker-baldef", "BALDEF");
  assert(children.length === 3);
  const timestamp = children[0].meta.lastUpdated;
  assert(/^\d{4}-\d\d-\d\dT.*Z$/.test(timestamp) && Date.parse(timestamp) >= Date.parse(facts.updated));
  const result = simulate(
    planner,
    planIssue(planner, facts),
    {
      spaceId: "jira-other",
      trackerId: planner.tracker.id,
      names: (id) => {
        assert(id === person.id);
        return person.name;
      },
      issueIdOf: () => undefined,
    },
    timestamp.slice(0, 10)
  );
  const task = result.task;
  assert(
    !result.problems.length && task.status === "draft" && stampDone(task, facts) && result.resources.length === 3
  );
  assert(!task.meta && !task.securityLabel && !task.confidentiality);
  const remaining = [...children];
  for (const r of result.resources) {
    // HAPI supplied ids on Provenance, versioned targets, and metadata on
    // all resources in the same bulk transaction. Compare everything else.
    const index = remaining.findIndex((child) => {
      const expected = { ...r, meta: { ...r.meta, versionId: "1", lastUpdated: timestamp } };
      if (r.resourceType === "Provenance") {
        expected.id = child.id;
        expected.target = r.target.map((t: any) => ({ ...t, reference: t.reference + "/_history/1" }));
      }
      return isDeepStrictEqual(child, JSON.parse(JSON.stringify(expected)));
    });
    assert(index >= 0, "Retained dependent differs from replay");
    remaining.splice(index, 1);
  }
  task.meta = { versionId: "1", lastUpdated: timestamp };
  const clean = JSON.parse(JSON.stringify(task, (_key, v) => (typeof v === "string" ? publicText(v) : v)));
  validateResource(clean);
  return clean;
}

// Read only the reviewed dependents from the original, checksummed CSV
// bundles, before any diagnostic removals. Keep decomposition streaming.
async function retained(dir: string, review: Review) {
  const manifest = join(dir, "bundles.sha256");
  assert(digest(manifest) === review.manifest);
  const sums = readFileSync(manifest, "utf8").trim().split("\n");
  const wanted = new Set(review.dependents);
  assert(wanted.size === review.dependents.length);
  const children = [];
  for (const file of ["actions.zst", "provenance.zst"]) {
    const path = join(dir, file);
    const verify = () => assert(sums.includes(digest(path) + "  " + file));
    verify();
    const proc = Bun.spawn(["zstd", "-dc", "--", path], { stdout: "pipe", stderr: "ignore" });
    let partial = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    try {
      for await (const data of proc.stdout) {
        const lines = (partial + decoder.decode(data, { stream: true })).split("\n");
        partial = lines.pop()!;
        for (const line of lines) {
          const key = line.slice(0, line.indexOf("\x1f"));
          if (!wanted.has(key)) continue;
          const [, version, time, body] = line.split("\x1f");
          const r = JSON.parse(body);
          assert(version === "1" && r.meta.versionId === version && time === r.meta.lastUpdated && key === ref(r));
          children.push(r);
        }
      }
      assert(!partial && !decoder.decode() && (await proc.exited) === 0);
    } finally {
      if (proc.exitCode === null) proc.kill();
    }
    verify();
  }
  assert(children.length === wanted.size && new Set(children.map(ref)).size === wanted.size);
  return children;
}

export function reconstruct(
  db: Database,
  people: Person[],
  owners: string[],
  children: any[],
  heads: Iterable<{ key: string; scope: string }>
) {
  assert(
    owners.length &&
      owners.length === new Set(owners).size &&
      owners.every((k) => /^Task\/jira-baldef-\d+$/.test(k))
  );
  const required = new Set(["Basic/tracker-baldef", "Group/jira-other"]);
  for (const h of heads) {
    assert(!owners.includes(h.key), "Owner already exists");
    if (h.scope === "public") required.delete(h.key);
  }
  assert(!required.size && people.some((p) => p.id === IMPORTER.id));
  assert(new Set(people.map((p) => p.id)).size === people.length);
  assert(children.length === 3 * owners.length && new Set(children.map(ref)).size === children.length);
  const selection = jiraSelection();
  db.transaction(() => selection.include(db, new Set(["BALDEF"])))();
  return owners.map((owner) => {
    const doc = selection.byKey.get(owner.slice("Task/jira-".length).toUpperCase());
    assert(doc, "Missing or restricted source issue");
    const related = children.filter(
      (r) => r.subject?.reference === owner || r.target?.[0].reference === owner + "/_history/1"
    );
    const task = replayDefinition(doc, people, related);
    assert(ref(task) === owner);
    return task;
  });
}

export async function run(
  source: string,
  bundles: string,
  reviewFile: string,
  pin: string,
  output: string,
  dbPath = join(source, "community.db"),
  headsPath = join(source, "issue-heads.ndjson")
) {
  const dir = realpathSync(dirname(output)),
    stat = statSync(dir),
    repo = realpathSync(join(import.meta.dir, ".."));
  const name = basename(output);
  assert(
    /^[a-z0-9][a-z0-9_-]*$/i.test(name) &&
      dir !== repo &&
      !dir.startsWith(repo + sep) &&
      stat.uid === process.getuid?.() &&
      !(stat.mode & 0o077)
  );
  const out = join(dir, name);
  const dbFile = realpathSync(dbPath);
  const fingerprints = () => {
    assert(!existsSync(dbFile + "-wal") && !existsSync(dbFile + "-journal"));
    assert(digest(reviewFile) === pin);
    return {
      review: pin,
      source: digest(dbFile),
      people: digest(join(source, "people.json")),
      heads: digest(headsPath),
    };
  };
  const inputs = fingerprints();
  const review: Review = json(reviewFile);
  const children = await retained(bundles, review);
  const db = new Database(dbFile, { readonly: true });
  let owners;
  try {
    owners = reconstruct(
      db,
      json(join(source, "people.json")),
      review.excluded,
      children,
      records(headsPath)
    );
  } finally {
    db.close();
  }
  assert.deepEqual(inputs, fingerprints());
  mkdirSync(out, { mode: 0o700 });
  try {
    const put = (file: string, lines: string[]) => {
      const path = join(out, file);
      writeFileSync(path, lines.join("\n") + "\n", { flag: "wx", mode: 0o600 });
      return digest(path);
    };
    const resources = put(
      "resources.ndjson",
      owners.map((r) => serializeResource(r))
    );
    const heads = put(
      "heads.ndjson",
      owners.map((r) => JSON.stringify({ key: ref(r), version: 1, scope: "public", body: serializeResource(r) }))
    );
    const receipt = {
      inputs,
      manifest: review.manifest,
      resources,
      heads,
      owners: owners.length,
      children: children.length,
    };
    put("receipt.json", [JSON.stringify(receipt)]);
    return receipt;
  } catch (e) {
    rmSync(out, { recursive: true, force: true });
    throw e;
  }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const [source, bundles, reviewFile, pin, out, ...rest] = process.argv.slice(2);
    assert(!rest.length && out);
    const receipt = await run(source, bundles, reviewFile, pin, out);
    console.log({ reconstructed: receipt.owners, confirmedDependents: receipt.children });
  } catch {
    console.error(
      "Recovery stopped. Check the pinned review, frozen sources, retained records and fresh private output path."
    );
    process.exitCode = 1;
  }
}
