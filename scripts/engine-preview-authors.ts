// Add proven author references to already imported Confluence content on an
// offline preview. Append new FHIR revisions, preserving source timestamps,
// original display credits, document bytes and prior resource versions.
import assert from "node:assert/strict";
import { SQL } from "bun";
import { importSourceOf } from "../src/connectathon/model";
import { persistProjections, projectRevision } from "../src/engine/commit";
import { requireGeneration } from "../src/engine/generations";
import { parseResource } from "../src/engine/wire";
import { confluenceAccounts, type AuthorEvidence, namePin, sha } from "../src/port/confluenceAuthors";
import { resolveIngestionPaths } from "../src/port/sitePolicy";
import { archiveRoot } from "../src/wiki/archive";
import { prepareAuthors } from "./confluence-author-evidence";

const importer = "Practitioner/u-importer";
const displayPin = (value?: string) => value ? sha(value) : undefined;

export function authorPlan(evidence: AuthorEvidence, practitioners: any[]) {
  const people = new Map(practitioners.map(p => [p.id, p]));
  assert(people.size === practitioners.length, "Duplicate Practitioner");
  const byKey = new Map([...confluenceAccounts(practitioners)].map(([k,p]) => [sha(k), p]));
  function resolve(pin?: string) {
    if (!pin) return;
    const account = byKey.get(pin);
    if (account === null) return;
    const review = evidence.reviewed[pin];
    if (!review) return account && "Practitioner/" + account.id;
    const target = people.get(review.target);
    // Separate approval is needed to move a byline away from its imported
    // account. A reviewed identity alone cannot override a conflicting key.
    if ((account && account.id !== (review.correctedFrom ?? review.target)) ||
        !target || target.implicitRules || target.modifierExtension ||
        !target.name?.some((n: any) => n.text && namePin(n.text) === review.name)) return;
    return "Practitioner/" + target.id;
  }
  const docs = { scanned: 0, changed: 0, linked: 0, unresolved: 0, mismatch: 0, conflict: 0 };
  const pages = { scanned: 0, changed: 0, linked: 0, unresolved: 0, skipped: 0, conflict: 0 };

  function document(r: any) {
    docs.scanned++;
    const id = /^cf-rev-([1-9]\d*)-([1-9]\d*)$/.exec(r.id);
    const edit = evidence.edits[r.id];
    const author = r.author?.[0];
    if (!id || !edit || r.resourceType !== "DocumentReference" || r.status !== "superseded" ||
        r.modifierExtension || r.implicitRules || r.securityLabel?.length ||
        r.context?.related?.length !== 1 || r.context.related[0].reference !== "Composition/cf-" + id[1] ||
        !r.type?.coding?.some((c: any) => c.system === "https://stoke.exe.xyz/fhir/CodeSystem/document-kind" &&
          c.code === "confluence-version") ||
        !r.identifier?.some((i: any) => i.system === "https://confluence.hl7.org/content/version" &&
          i.value === id[1] + "/" + id[2]) ||
        r.content?.length !== 1 || r.content[0].attachment?.contentType !== "text/markdown" ||
        Date.parse(r.date) !== Date.parse(edit.date) || r.author?.length > 1 ||
        displayPin(author?.display) !== edit.display) {
      docs.mismatch++;
      return;
    }
    const reference = resolve(edit.author);
    if (!reference) { docs.unresolved++; return; }
    if (author?.reference === reference) { docs.linked++; return; }
    if (author && Object.keys(author).some(k => k !== "display")) { docs.conflict++; return; }
    docs.changed++;
    return { ...r, author: [{ ...author, reference }] };
  }

  function page(r: any, draft: boolean) {
    pages.scanned++;
    const entry = evidence.pages[r.id];
    const edit = entry && evidence.edits[entry.current];
    const source = importSourceOf(r);
    const by = r.attester?.[0];
    if (!entry || !edit || draft || archiveRoot(r) || r.status !== "final" ||
        r.modifierExtension || r.implicitRules || r.resourceType !== "Composition" ||
        source?.pageId !== r.id.slice(3) || Date.parse(source?.lastEdited ?? "") !== Date.parse(edit.date) ||
        Date.parse(r.date) !== Date.parse(edit.date) || r.subject?.reference !== "Group/cf-" + entry.space.toLowerCase() ||
        !r.author?.some((a: any) => a.reference === importer) ||
        (r.attester && (r.attester.length !== 1 || by.mode !== "official" ||
          Date.parse(by.time) !== Date.parse(edit.date)))) {
      pages.skipped++;
      return;
    }
    const reference = resolve(edit.author);
    if (!reference) { pages.unresolved++; return; }
    if (by?.party?.reference === reference) { pages.linked++; return; }
    if ((by?.party?.reference && by.party.reference !== importer) || by?.party?.identifier ||
        (by?.party?.display && displayPin(by.party.display) !== edit.display)) {
      pages.conflict++;
      return;
    }
    const author = [...r.author];
    for (const ref of [resolve(entry.creator), reference])
      if (ref && !author.some((a: any) => a.reference === ref)) author.push({ reference: ref });
    pages.changed++;
    return { ...r, author, attester: [{ mode: "official", time: r.date, ...by, party: { ...by?.party, reference } }] };
  }
  return { docs, pages, document, page };
}

export async function importAuthors(db: SQL, evidence: AuthorEvidence, install = false) {
  return db.begin(install ? "isolation level serializable" : "isolation level repeatable read read only", async tx => {
    await requireGeneration(tx, install);
    const people = await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
      where r.kind='Practitioner' and r.scope='public' and not r.deleted`;
    const plan = authorPlan(evidence, people.map((row: any) => JSON.parse(row.body)));
    const keys: {key: string; draft: boolean}[] = await tx`select r.key,
      case when r.kind='Composition' then exists(select from resource d where d.key=r.key||'-draft' and not d.deleted)
        else false end as draft
      from resource r where r.scope='public' and not r.deleted and
        (r.key ~ '^DocumentReference/cf-rev-[0-9]+-[0-9]+$' or r.key ~ '^Composition/cf-[0-9]+$') order by r.key`;
    for (let i = 0; i < keys.length; i += 256) {
      const batch = keys.slice(i, i + 256);
      const draft = new Set(batch.filter(k => k.draft).map(k => k.key));
      const rows = await tx`select r.key,r.current_version,v.body from resource r join revision v
        on r.key=v.key and r.current_version=v.version where r.key in ${tx(batch.map(k => k.key))} order by r.key`;
      assert(rows.length === batch.length);
      const changes = [];
      for (const {key, current_version, body} of rows) {
        const r = JSON.parse(body);
        assert(key === r.resourceType + "/" + r.id);
        const doc = r.resourceType === "DocumentReference";
        const next = doc ? plan.document(r) : plan.page(r, draft.has(key));
        if (!install || !next) continue;
        // Preserve original JSON decimal tokens on the new version.
        const updated = parseResource(body);
        updated.author = next.author;
        if (!doc) updated.attester = next.attester;
        updated.meta = { ...updated.meta, lastUpdated: new Date().toISOString() };
        changes.push({ kind: r.resourceType, ...projectRevision(updated, Number(current_version) + 1, "public") });
      }
      if (changes.length) await persistProjections(tx, changes, { compareTerms: true });
    }
    return { documents: plan.docs, pages: plan.pages };
  });
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let mode: "--check" | "--install" | undefined;
  let identityRun: string | undefined;
  let communityDb: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--check" || arg === "--install") mode = arg;
    else if (arg === "--identity-run") identityRun = args[++i];
    else if (arg === "--db") communityDb = args[++i];
    else if (!identityRun) identityRun = arg;
    else if (!communityDb) communityDb = arg;
    else throw Error("Usage: engine-preview-authors.ts (--check|--install) --identity-run RUN [--db COMMUNITY_DB]");
  }
  const url = new URL(process.env.STOKE_ENGINE_REHEARSAL!);
  assert(
    process.env.STOKE_DEMO === "1" &&
      url.hostname === "127.0.0.1" &&
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      /^\/journey_[a-f0-9]{32}$/.test(url.pathname) &&
      !url.search &&
      !url.hash &&
      mode &&
      identityRun,
    "Usage: engine-preview-authors.ts (--check|--install) --identity-run RUN [--db COMMUNITY_DB]",
  );
  const source = communityDb ?? resolveIngestionPaths().exports.community;
  const evidence = prepareAuthors(source, identityRun);
  const db = new SQL(url.href, { max: 1, idleTimeout: 0 });
  try {
    console.log(JSON.stringify(await importAuthors(db, evidence, mode === "--install")));
  } finally {
    await db.close();
  }
}
