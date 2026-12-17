import { isTag } from "domhandler";
// Read only the private, completed collector snapshot. Never fetch live pages.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DomUtils, parseDocument } from "htmlparser2";
import { validateResource } from "../../src/engine/wire";
import { NS } from "../../src/model";
import { collectionId, hash } from "./source";
import type { Field, Row } from "./archive-r4";
import { compile } from "./archive-r4";
import { familyFor } from "./families";
import { pageAnchors, suggestion, type FormDecision } from "./placement";

function payload(db: Database, sha: string) {
  const r = db.query<{ data: Uint8Array }, [string]>("SELECT data FROM payloads WHERE sha256=?").get(sha);
  if (!r) throw Error("Missing archived payload");
  const data = Bun.zstdDecompressSync(r.data);
  if (createHash("sha256").update(data).digest("hex") !== sha) throw Error("Corrupt payload");
  return JSON.parse(Buffer.from(data).toString("utf8"));
}
function entryMetadata(xml: string) {
  const rows = new Map<string, { createdBy: string; ownedBy: string; recordId: string }>();
  const doc = parseDocument(xml, { xmlMode: true });
  for (const el of DomUtils.findAll((n) => n.name === "entry", doc.children)) {
    const get = (k: string) =>
      el.children
        .filter((n) => isTag(n) && n.name === k)
        .map((x) => DomUtils.textContent(x))
        .join("")
        .trim();
    const id = get("id");
    if (!id || rows.has(id)) throw Error("Missing or duplicate source ID");
    rows.set(id, { createdBy: get("createdBy"), ownedBy: get("ownedBy"), recordId: get("recordId") });
  }
  return rows;
}

type Source = {
  page: number;
  name: string;
  status: string;
  entries: number | null;
  definition: string;
  raw: string | null;
};
type Instance = Source & { rows: Row[]; collection: string };
type Batch = { fields: Field[]; family: ReturnType<typeof familyFor>; copies: Instance[] };
const pageRef = (page: number) => "Composition/cf-" + page;
// A verifier can compare each byte to a reviewed packet without writing
// another private copy. The completion report remains the last record.
export function replay(
  path: string,
  out: string | ((name: string, data: string) => void),
  wanted?: number,
  decisions: Record<string, FormDecision> = {},
) {
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const snapshot = db
      .query<{ run: number; finished: string | null }, [number | null]>(
        "select run,finished from runs where run=coalesce(?,(select max(run) from runs))",
      )
      .get(wanted ?? null);
    if (!snapshot?.finished) throw Error("Select a completed collector run");
    const run = snapshot.run;
    const source = db
      .query<Source, [number]>(
        `select f.page,f.name,f.status,f.entries,v.sha256 as definition,r.sha256 as raw from forms f
 left join form_versions v on v.run=f.run and v.page=f.page and v.name=f.name and v.kind='definition'
 left join form_versions r on r.run=f.run and r.page=f.page and r.name=f.name and r.kind='raw'
 where f.run=? and lower(f.name) not like '%attend%' order by f.page,f.name`,
      )
      .all(run);
    if (!source.length) throw Error("No non-attendance forms in run");
    if (typeof out === "string") mkdirSync(out, { mode: 0o700 });
    const emitFile = (name: string, data: string) =>
      typeof out === "string" ? appendFileSync(join(out, name), data, { mode: 0o600 }) : out(name, data);
    const log = (file: string, row: unknown) => emitFile(file + ".ndjson", JSON.stringify(row) + "\n");
    const counters: Record<string, number> = {};
    const note = (reason: string, detail: object = {}) => {
      counters[reason] = (counters[reason] ?? 0) + 1;
      log("review", { reason, ...detail });
    };
    const emitted = new Map<string, string>();
    const emit = <R extends { resourceType: string; id: string }>(r: R) => {
      const key = r.resourceType + "/" + r.id;
      const fingerprint = hash(r);
      if (emitted.has(key)) {
        if (r.resourceType === "Questionnaire" && emitted.get(key) === fingerprint) return;
        throw Error("Duplicate or colliding resource " + key);
      }
      validateResource(r);
      log(r.resourceType, r);
      emitted.set(key, fingerprint);
    };
    const defs = new Set<string>(),
      batches = new Map<string, Batch>();
    const rowsFor = db.query<{ id: string; created: string; answers: string }, [number, number, string]>(
      "select id,created,answers from entries where run=? and page=? and name=? order by created,id",
    );
    const stats = {
      instances: source.length,
      denied: 0,
      empty: 0,
      unavailable: 0,
      questionnaires: 0,
      responses: 0,
      placements: 0,
      crossPage: 0,
      anchorsMissing: 0,
      files: 0,
      matchedFiles: 0,
      creatorIdentifiers: 0,
      reviewedPairs: 0,
    };
    // Preserve external IDs across a reviewed move without reassigning
    // ownership. The new home, access and XML still come from the live export.
    const aliases = new Map<string, string>();
    for (const [id, decision] of Object.entries(decisions)) {
      if (!decision.source) continue;
      const current = collectionId(String(decision.source.page), decision.source.name);
      if (aliases.has(current)) throw Error("Conflicting form aliases");
      aliases.set(current, id);
    }
    const identity = (page: number, name: string) => {
      const id = collectionId(String(page), name);
      return aliases.get(id) ?? id;
    };
    const schemaCache = new Map<string, { formName: string; fields: Record<string, Field> }>();
    for (const f of source) {
      if (!f.definition) throw Error("Missing definition. Check collector exceptions for page " + f.page);
      if (!schemaCache.has(f.definition)) schemaCache.set(f.definition, payload(db, f.definition));
      const def = schemaCache.get(f.definition)!;
      if (def.formName !== f.name) throw Error("Definition mismatch");
      const fields = Object.values(def.fields);
      defs.add(f.definition);
      const collection = identity(f.page, f.name);
      const mapped = decisions[collection];
      const family = familyFor(mapped?.templateName ?? mapped?.name ?? f.name, new Set(fields.map((x) => x.name)));
      if (mapped?.templateName && family.review) throw Error("Unrecognized reviewed template " + collection);
      const key = hash([family.slug, fields]);
      if (!batches.has(key)) batches.set(key, { fields, family, copies: [] });
      const rows = rowsFor.all(run, f.page, f.name).map((x) => ({ ...x, answers: JSON.parse(x.answers) }));
      if (rows.length !== (f.entries ?? 0)) throw Error("Entry count mismatch");
      if (f.status === "empty") stats.empty++;
      else if (f.status === "denied") stats.denied++;
      else if (f.status !== "exported") stats.unavailable++;
      if ((f.status === "empty" || f.status === "exported") && !f.raw) throw Error("Missing raw dataset");
      if (!["empty", "exported"].includes(f.status) && rows.length) throw Error("Entries for unavailable collection");
      if ((f.status === "empty" && rows.length) || (f.status === "exported" && !rows.length))
        throw Error("Incorrect collection status");
      batches.get(key)!.copies.push({ ...f, rows, collection });
    }
    const families = new Map<
      string,
      { title: string; versions: Set<string>; definitions: Set<string>; instances: number; responses: number }
    >();
    const mapped = new Map<string, string>();
    const files = db.query<{ sha256: string | null; blob_key: string }, [number, number, string, string]>(
      "select sha256,blob_key from attachments where run=? and page=? and id=? and version=?",
    );
    for (const { family, fields, copies } of batches.values()) {
      const sl = family.slug;
      if (family.review) note("unclassified-family", { family: sl });
      const schema = compile(
        family,
        fields,
        copies.flatMap((x) => x.rows),
        (reason, detail) => note(reason, { family: sl, ...detail }),
      );
      const { canonical, questionnaire } = schema;
      emit(questionnaire);
      if (!families.has(sl))
        families.set(sl, {
          title: family.title,
          versions: new Set(),
          definitions: new Set(),
          instances: 0,
          responses: 0,
        });
      const counts = families.get(sl)!;
      counts.versions.add(canonical);
      for (const f of copies) {
        const { page, name, rows, collection } = f;
        if (mapped.has(collection)) throw Error("Duplicate collection");
        mapped.set(collection, canonical);
        counts.definitions.add(f.definition);
        counts.instances++;
        counts.responses += rows.length;
        const meta = f.raw ? entryMetadata(payload(db, f.raw).data) : new Map();
        if (meta.size !== rows.length) throw Error("Raw record count mismatch");
        const decision = suggestion(rows, decisions[collection]);
        if (decision?.reason === "review-again") note("review-again", { collection });
        else if (decision) stats.reviewedPairs++;
        const responseIds: string[] = [];
        for (const row of rows) {
          const sourceMeta = meta.get(row.id);
          if (!sourceMeta) throw Error("Unmatched entry ID");
          const evidence = { collection, entry: row.id };
          let fileIndex = 0;
          const stable = decisions[collection];
          const qr = schema.convert(
            String(stable?.page ?? page),
            stable?.name ?? name,
            row,
            (reason, detail) => note(reason, { ...evidence, ...detail }),
            (file) => {
              const match = file.id && file.version ? files.get(run, page, file.id, file.version) : null;
              stats.files++;
              if (match?.sha256) stats.matchedFiles++;
              else note("unverified-file", { ...evidence, index: fileIndex });
              log("files", { ...evidence, index: fileIndex++, ...file, ...match });
            },
          );
          // Preserve creator identity as an external logical identifier only.
          // Never treat the current owner as the author or a login as a Stoke ID.
          if (sourceMeta.createdBy) stats.creatorIdentifiers++;
          emit(
            sourceMeta.createdBy
              ? {
                  ...qr,
                  author: {
                    identifier: {
                      system: NS + "/identifier/confiforms-creator",
                      value: sourceMeta.createdBy,
                    },
                  },
                }
              : qr,
          );
          stats.responses++;
          responseIds.push(qr.id);
          log("responses", { ...evidence, response: qr.id, ...sourceMeta });
        }
        log("collections", {
          page,
          name,
          collection,
          identifierSystem: NS + "/identifier/" + collection,
          sourcePage: pageRef(page),
          family: sl,
          hiddenFields: fields.filter((f) => f.type === "hidden").map((f) => f.name),
          questionnaire: canonical,
          definition: f.definition,
          raw: f.raw,
          status: f.status,
          entries: f.entries,
          review: decision,
          ...(decision?.preferredEntry
            ? { suggestedResponse: responseIds[rows.findIndex((r) => r.id === decision.preferredEntry)] }
            : {}),
        });
      }
    }
    const placements = db
      .query<{ page: number; storage: number; name: string }, [number]>(
        "select distinct page,storage,name from placements where run=? and lower(name) not like '%attend%' order by page,storage,name",
      )
      .all(run);
    const byPage = new Map<number, typeof placements>();
    for (const p of placements) {
      if (!byPage.has(p.page)) byPage.set(p.page, []);
      byPage.get(p.page)!.push(p);
    }
    const getSource = db.query<{ version: number; xml: Uint8Array }, [number, number]>(
      "select version,xml from source_pages where run=? and page=?",
    );
    const placed = new Set<string>();
    for (const [page, links] of byPage) {
      const src = getSource.get(run, page);
      const anchors = src
        ? pageAnchors(String(page), src.version, Buffer.from(Bun.zstdDecompressSync(src.xml)).toString())
        : [];
      for (const p of links) {
        const collection = identity(p.storage, p.name);
        const canonical = mapped.get(collection);
        if (!canonical) {
          note("unresolved-placement", p);
          continue;
        }
        const cross = p.storage !== page;
        const ambiguous = cross && links.filter((x) => x.name === p.name && x.storage !== page).length > 1;
        const controls = ambiguous ? [] : anchors.filter((a) => a.name === p.name && a.cross === cross);
        if (!controls.length) {
          stats.anchorsMissing++;
          note("missing-anchor", p);
        }
        if (cross) stats.crossPage++;
        stats.placements++;
        placed.add(collection);
        log("placements", {
          ...p,
          sourcePage: pageRef(page),
          version: src?.version,
          collection,
          questionnaire: canonical,
          controls,
        });
      }
    }
    for (const collection of mapped.keys()) if (!placed.has(collection)) note("no-placement", { collection });
    for (const ex of db
      .query<{ reason: string; page: number; name: string }, [number]>(
        "select reason,page,name from exceptions where run=? and lower(name) not like '%attend%' order by page,name,reason",
      )
      .all(run)) {
      if (ex.name || byPage.has(ex.page) || ex.reason === "unresolved-binding")
        note("source-" + ex.reason, { page: ex.page, name: ex.name });
    }
    stats.questionnaires = emitted.size - stats.responses;
    const summary = {
      run,
      finished: snapshot.finished,
      scope: "Private review only. Non-attendance forms.",
      definitions: defs.size,
      families: families.size,
      ...stats,
      review: counters,
      inventory: [...families]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([slug, f]) => ({ slug, ...f, versions: f.versions.size, definitions: f.definitions.size })),
    };
    // The report is the completion marker. Ignore partial folders without it.
    emitFile("report.json", JSON.stringify(summary, null, 2) + "\n");
    return summary;
  } finally {
    db.close();
  }
}
if (import.meta.main) {
  process.umask(0o077);
  const [db, out, run, ...extra] = process.argv.slice(2);
  if (!db || !out || extra.length || (run !== undefined && !/^[1-9]\d*$/.test(run)))
    throw Error("Usage: replay.ts ARCHIVE_DB NEW_PRIVATE_FOLDER [RUN]");
  const { inventory, ...summary } = replay(db, out, run ? Number(run) : undefined);
  console.log(JSON.stringify(summary, null, 2));
}
