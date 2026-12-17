// Offline only. Capture a comparable inventory even when an archive has no review notes.
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha } from "../../src/port/confluenceAuthors";
import { releasePages } from "../demo-release";
import { collectionId } from "./source";
import { entryFingerprint, type FormDecision } from "./placement";
import { inspect } from "./prepare";
import { replay } from "./replay";
import config from "../../deploy/ingestion.json";

export function parseDecisions(input: any): Record<string, FormDecision> {
  assert(
    input?.version === 1 && input.decisions && typeof input.decisions === "object" && !Array.isArray(input.decisions),
    "Expected form decisions version 1",
  );
  const claimed = new Set<string>();
  const validKey = (x: any) =>
    Number.isSafeInteger(x?.page) &&
    x.page > 0 &&
    typeof x.name === "string" &&
    x.name.trim() &&
    !/attend/i.test(x.name);
  for (const [key, d] of Object.entries<FormDecision>(input.decisions)) {
    const mapped = d.source !== undefined || d.templateName !== undefined;
    const choice = d.preferredEntry !== undefined || d.fingerprint !== undefined;
    if (mapped) {
      assert(typeof d.reviewer === "string" && d.reviewer.trim(), "Missing mapping reviewer " + key);
      if (d.source !== undefined) {
        assert(validKey(d.source), "Invalid current form key " + key);
        const live = collectionId(String(d.source.page), d.source.name);
        assert(!claimed.has(live) && !Object.hasOwn(input.decisions, live), "Conflicting form aliases " + key);
        claimed.add(live);
      }
      if (d.templateName !== undefined)
        assert(
          typeof d.templateName === "string" && d.templateName.trim() && !/attend/i.test(d.templateName),
          "Invalid template name " + key,
        );
    }
    assert(
      validKey(d) &&
        key === collectionId(String(d.page), d.name) &&
        typeof d.reason === "string" &&
        d.reason.trim() &&
        d.reason !== "review-again" &&
        (mapped || choice) &&
        (!choice ||
          (/^[0-9a-f]{32}$/.test(d.fingerprint ?? "") &&
            (d.preferredEntry === null || (typeof d.preferredEntry === "string" && d.preferredEntry.trim())))),
      "Invalid presentation decision " + key,
    );
  }
  return input.decisions;
}

type Index = Record<string, string>;
type Inventory = { collections: Index; placements: Index; notes: Index; responses: Index; hosted: Index };
export function delta(before: Index, after: Index) {
  const keys = Object.keys(after);
  return {
    added: keys.filter((k) => !Object.hasOwn(before, k)),
    changed: keys.filter((k) => Object.hasOwn(before, k) && before[k] !== after[k]),
    removed: Object.keys(before).filter((k) => !Object.hasOwn(after, k)),
  };
}
const json = (file: string, data: unknown) =>
  writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const digest = (data: unknown) => sha(JSON.stringify(data));

export function refreshForms(root: string, overlay: string, output: string, selected?: number) {
  const source = join(root, config.exports.forms);
  const decisions = parseDecisions(read(join(overlay, "decisions.json")));
  const packet = join(output, "packet");
  const { run } = replay(source, packet, selected, decisions);
  const lines = (name: string): any[] => {
    const file = join(packet, name + ".ndjson");
    return existsSync(file)
      ? readFileSync(file, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  };
  const { summary, forSite } = inspect(source, packet, run, decisions);
  const hosts = new Map(
    releasePages(join(root, config.exports.confluence)).map((p) => [Number(p.id), p.version_number]),
  );
  const titles = new Map<number, string>();
  const wiki = new Database(join(root, config.exports.confluence), { readonly: true });
  try {
    const title = wiki.query<{ title: string }, [number]>("select title from pages where id=?");
    for (const { page } of lines("placements")) if (hosts.has(page)) titles.set(page, title.get(page)!.title);
  } finally {
    wiki.close();
  }
  const inventory: Inventory = { collections: {}, placements: {}, notes: {}, responses: {}, hosted: {} };
  const requests = new Set<string>();
  const placements = lines("placements");
  for (const p of placements) {
    inventory.placements[p.page + "/" + p.collection] = digest(p);
    if (!hosts.has(p.page)) continue;
    assert(hosts.get(p.page) === p.version, "Refresh mismatched wiki and form exports for page " + p.page);
    inventory.hosted[p.page] = String(p.version);
    if (p.controls.some((x: any) => x.mode === "request")) requests.add(p.collection);
  }
  const candidates = [];
  const collections = lines("collections");
  const db = new Database(source, { readonly: true });
  try {
    for (const c of collections) {
      inventory.collections[c.collection] = digest(c);
      if ((requests.has(c.collection) && c.entries > 1 && !c.review) || c.review?.reason === "review-again") {
        const rows = db
          .query<{ id: string; created: string; answers: string }, [number, number, string]>(
            "select id,created,answers from entries where run=? and page=? and name=? order by created,id",
          )
          .all(run, c.page, c.name)
          .map((r) => ({ ...r, answers: JSON.parse(r.answers) }));
        candidates.push({
          collection: c.collection,
          page: c.page,
          name: c.name,
          fingerprint: entryFingerprint(rows),
          entries: rows.map((r) => r.id),
        });
      }
    }
  } finally {
    db.close();
  }
  for (const qr of lines("QuestionnaireResponse")) inventory.responses[qr.id] = digest(qr);
  const notes = lines("review");
  for (const note of notes) inventory.notes[digest(note)] = note.reason;
  const file = join(overlay, "baseline.json");
  const baseline = existsSync(file) ? read(file) : null;
  if (baseline) assert(baseline.version === 1 && baseline.inventory, "Invalid form baseline");
  const diff = Object.fromEntries(
    (Object.keys(inventory) as (keyof Inventory)[]).map((k) => [k, delta(baseline?.inventory[k] ?? {}, inventory[k])]),
  );
  const newNotes = notes.filter((note) => !baseline?.inventory.notes[digest(note)]);
  const missingDecisions = Object.keys(decisions).filter((k) => !inventory.collections[k]);
  const unresolved = notes
    .filter((n) => n.reason === "source-unresolved-binding" || n.reason === "unresolved-placement")
    .map((n) => ({ ...n, eligiblePage: hosts.has(n.page), hasPlacement: Object.hasOwn(inventory.hosted, n.page) }));
  const missingHomes = placements
    .filter((p) => hosts.has(p.page) && !hosts.has(p.storage))
    .map(({ page, collection, storage }) => ({ page, collection, storage }));
  const denied = collections
    .filter((c) => c.status === "denied")
    .map(({ page, collection }) => ({ page, collection, eligiblePage: hosts.has(page) }));
  const access: Index = {};
  const byId = new Map(collections.map((c) => [c.collection, c]));
  const staleAliases = Object.entries(decisions)
    .filter(([id, d]) => d.source && (byId.get(id)?.page !== d.source.page || byId.get(id)?.name !== d.source.name))
    .map(([id]) => id);
  const hosted = new Set(Object.keys(inventory.hosted).map(Number));
  assert(hosted.size, "No form placements match the hosted pages");
  const sites = [];
  for (const site of ["woodear", "stoke"] as const) {
    const pkg = forSite(site, hosted, titles);
    let withheldResponses = 0;
    for (const g of pkg.collections) {
      const source = byId.get(g.collection);
      access[site + "/" + g.collection] = [source.status, g.access, g.scope, g.storage].join("/");
      withheldResponses += (source.entries ?? 0) - g.count;
    }
    const bytes = Bun.zstdCompressSync(Buffer.from(JSON.stringify(pkg)));
    const dir = join(output, site);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "forms.zst"), bytes, { flag: "wx", mode: 0o600 });
    writeFileSync(join(dir, "forms.sha256"), sha(bytes) + "\n", { flag: "wx", mode: 0o600 });
    sites.push({
      site,
      pages: pkg.pages.length,
      placements: placements.filter((p) => hosted.has(p.page)).length,
      sourceCollections: pkg.collections.length,
      collections: pkg.resources.filter((r) => r.resource.resourceType === "Basic").length,
      documentPages: pkg.collections.filter((g) => g.document).length,
      withheldResponses,
      responses: pkg.resources.filter((r) => r.resource.resourceType === "QuestionnaireResponse").length,
      sha256: sha(bytes),
    });
  }
  // The first v2 comparison establishes an access baseline. Older inventory
  // hashes still cover raw access outcomes but did not record site policies.
  const accessChanges = baseline?.access ? delta(baseline.access, access) : null;
  json(join(output, "review.json"), {
    diff,
    newNotes,
    candidates,
    missingDecisions,
    unresolved,
    missingHomes,
    denied,
    accessChanges,
    staleAliases,
  });
  const receipt = {
    version: 1,
    run,
    snapshot: summary.snapshot,
    policy: digest(config),
    decisions: digest(decisions),
    sites,
  };
  json(join(output, "baseline.json"), { ...receipt, inventory, access });
  const changes = Object.fromEntries(
    Object.entries(diff).map(([key, value]) => [key, value.added.length + value.changed.length + value.removed.length]),
  );
  return {
    ...receipt,
    changes,
    unresolved: unresolved.length,
    unresolvedWithoutPlacement: unresolved.filter((n) => !n.hasPlacement).length,
    missingHomes: missingHomes.length,
    staleAliases: staleAliases.length,
    eligibleDenied: denied.filter((d) => d.eligiblePage).length,
    accessChanges:
      accessChanges && accessChanges.added.length + accessChanges.removed.length + accessChanges.changed.length,
    newNotes: newNotes.length,
    candidates: candidates.length,
    missingDecisions: missingDecisions.length,
  };
}
