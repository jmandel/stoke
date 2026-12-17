// Private, offline input for engine-preview-authors. Keep all raw identities,
// page text and reviewer records on the build host.
import assert from "node:assert/strict";
import { confluenceAccounts, type AuthorEvidence, type SourceEdit, namePin, sha } from "../src/port/confluenceAuthors";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { importIdentity } from "../src/port/importIdentity";
import type { Binding } from "../src/port/reviewedPeople";
import { packetCredits } from "../src/port/sourceCredits";
import { releasePages } from "./demo-release";
import { publicText } from "./public-text";

const identity = importIdentity(true);
export function sourceEdit(when: string, by?: { userKey?: string; displayName?: string }): SourceEdit {
  return {
    date: new Date(when).toISOString(),
    author: by?.userKey?.trim() ? sha(identity.label(by.userKey)) : undefined,
    display: by?.displayName ? sha(publicText(identity.label(by.displayName))) : undefined,
  };
}

export function prepareAuthors(snapshot: string, run: string): AuthorEvidence {
  const manifest = JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
  const path = join(run, "review/bindings.json");
  const bytes = readFileSync(path);
  assert(sha(bytes) === manifest.bindings, "Changed identity review");
  const bindings: Binding[] = JSON.parse(bytes.toString());
  const corrections = packetCredits(path, bindings, manifest);
  const reviewed: AuthorEvidence["reviewed"] = {};
  for (const row of bindings) {
    const [system, key] = JSON.parse(row.key);
    if (system !== "confluence.hl7.org") continue;
    const pin = sha(identity.label(key));
    assert(key.trim() && !reviewed[pin], "Missing or duplicate Confluence binding");
    const correction = corrections?.get(row.key);
    reviewed[pin] = {
      target: correction?.to ?? row.target,
      name: namePin(correction?.name ?? row.targetName),
      correctedFrom: correction?.from,
    };
  }
  // The public demo projection removes Practitioner identifiers. Verify the
  // imported account and its exact public ID against both frozen inventories
  // from this same review. The name is only a stale-target check.
  function people(file: string) {
    const bytes = readFileSync(join(run, "../../inputs", file));
    assert(sha(bytes) === manifest.inputs[file], "Changed Practitioner inventory");
    const people = new Map<string, any>();
    for (const line of bytes.toString().trimEnd().split("\n")) {
      const row = JSON.parse(line);
      const p = JSON.parse(row.body);
      assert(row.scope === "public" && p.resourceType === "Practitioner" &&
        row.key === "Practitioner/" + p.id && !people.has(p.id), "Unexpected Practitioner inventory");
      people.set(p.id, p);
    }
    return people;
  }
  const original = people("confluence-practitioners.ndjson");
  const current = people("profile-practitioners.ndjson");
  for (const [key, person] of confluenceAccounts(original.values())) {
    const pin = sha(key);
    const prior = reviewed[pin];
    if (!person || (prior && (prior.correctedFrom ?? prior.target) !== person.id)) {
      delete reviewed[pin];
      continue;
    }
    const target = current.get(person.id);
    if (prior || person.active !== false || target?.active !== false ||
        !person.name?.[0]?.text || target.name?.[0]?.text !== person.name[0].text) continue;
    reviewed[pin] = { target: person.id, name: namePin(person.name[0].text) };
  }
  const edits: AuthorEvidence["edits"] = {};
  const pages: AuthorEvidence["pages"] = {};
  const allowed = releasePages(snapshot);
  const db = new Database(snapshot, { readonly: true });
  let decoded = 0;
  try {
    const head = db.query(`select p.version_when,p.version_by_key,p.creator_key,
      coalesce(u.display_name,p.version_by) as display
      from pages p left join users u on u.user_key=p.version_by_key
      where p.id=? and p.version_number=? and p.space_key=? and p.is_deleted=0`);
    const revisions = db.query<{version:number;data:Uint8Array}, [number,number]>(
      "select version,data from revisions where page=? and version>=1 and version<? and status=200");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    db.transaction(() => {
      for (const { id, version_number: version, space_key: space } of allowed) {
        const p = head.get(id, version, space) as any;
        assert(p?.version_when && Number.isSafeInteger(version) && version > 0);
        const current = "cf-rev-" + id + "-" + version;
        pages["cf-" + id] = { space, current, creator: p.creator_key?.trim() ? sha(identity.label(p.creator_key)) : undefined };
        edits[current] = sourceEdit(p.version_when, { userKey: p.version_by_key, displayName: p.display });
        for (const row of revisions.iterate(id, version)) {
          const r = JSON.parse(decoder.decode(Bun.zstdDecompressSync(row.data)));
          if (++decoded % 4096 === 0) Bun.gc(true);
          assert(String(r.id) === String(id) && r.version?.number === row.version && r.space === space &&
            r.version.when && typeof r.body?.value === "string", "Wrong Confluence revision");
          edits["cf-rev-" + id + "-" + row.version] = sourceEdit(r.version.when, r.version.by);
        }
      }
    })();
  } finally {
    db.close();
  }
  return { pages, edits, reviewed };
}

if (import.meta.main) {
  const [source, run, output, ...extra] = process.argv.slice(2);
  assert(output && !extra.length, "Expected frozen community.db, verified identity run and new private output path");
  const evidence = prepareAuthors(source, run);
  const bytes = Bun.zstdCompressSync(Buffer.from(JSON.stringify(evidence)), { level: 5 });
  writeFileSync(output, bytes, { mode: 0o600, flag: "wx" });
  console.log({ pages: Object.keys(evidence.pages).length, edits: Object.keys(evidence.edits).length,
    keyed: Object.values(evidence.edits).filter(e => e.author).length, sha256: sha(bytes) });
}
