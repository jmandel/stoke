import { excludedSpace } from "../../src/port/contentPolicy";
// Offline only. No records in this packet are authorized for publication.
import { Database } from "bun:sqlite";
import { createReadStream, mkdirSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { validateResource } from "../../src/engine/wire";
import { definition, ref, response, sourceId, type Entry } from "./convert";
import { attendance, snapshot } from "./attendance";
import { hash, indexPages, key, parsePage, type Page, type PageForms } from "./source";

const count = (values: string[]) =>
  Object.fromEntries([...new Set(values)].sort().map((v) => [v, values.filter((x) => x === v).length]));
function archive(id: string, raw: string, mime: string) {
  const data = Buffer.from(raw);
  const encoded = data.toString("base64");
  if (!Buffer.from(encoded, "base64").equals(data)) throw Error("Archive encoding failed");
  return {
    resourceType: "DocumentReference",
    id,
    status: "current",
    content: [{ attachment: { contentType: mime, data: encoded, size: data.length } }],
  };
}
export function stage(pages: PageForms[], out: string, rows?: string[]) {
  const { byKey, resolve } = indexPages(pages);
  const seen = new Set<string>(),
    schemas = new Map<string, ReturnType<typeof definition>>();
  const ids: string[] = [],
    review: string[] = [],
    modes: string[] = [],
    types: string[] = [],
    events: string[] = [],
    rules: string[] = [];
  const historical = new Map<string, Entry[]>();
  let historyUnresolved = 0,
    historicalRows = 0,
    historyForms = 0,
    historyControls = 0;
  let archived = 0,
    converted = 0,
    translated = 0,
    loose = 0;
  mkdirSync(out, { mode: 0o700 });
  function log(file: string, value: unknown) {
    appendFileSync(join(out, file + ".ndjson"), JSON.stringify(value) + "\n", { mode: 0o600 });
  }
  function note(reason: string, detail: object) {
    review.push(reason);
    log("review", { reason, ...detail });
  }
  function emit(resource: any) {
    const id = resource.resourceType + "/" + resource.id;
    if (seen.has(id)) throw Error("Duplicate staged key " + id);
    validateResource(resource);
    log("resources", resource);
    seen.add(id);
    ids.push(resource.resourceType);
  }
  for (const { page, forms, loose: other } of pages) {
    emit({
      ...archive("cfm-page-" + page.id, page.xml, "application/xml"),
      description: page.title,
      subject: ref("Composition/cf-" + page.id),
    });
    const historyOnly = forms.length > 0 && forms.every(attendance);
    for (const macro of other) {
      if (historyOnly) continue;
      loose++;
      note("unbound-" + macro.name, { page: page.id, ordinal: macro.ordinal });
    }
    for (const f of forms) {
      if (attendance(f)) {
        historyForms++;
        log("attendance", {
          page: page.id,
          version: page.version,
          ordinal: f.root.ordinal,
          name: f.name,
          fields: f.fields.length,
        });
        continue;
      }
      const s = definition(f),
        { q, collection } = s;
      const source = { page: page.id, name: f.name };
      schemas.set(key(page.id, f.name), s);
      if (!seen.has("Questionnaire/" + q.id)) emit(q);
      translated += s.translated;
      for (const reason of s.review) note(reason, source);
      rules.push(...f.rules.map((x) => x.action));
      events.push(...f.actions.map((x) => x.action));
      types.push(...f.fields.map((x) => x.type));
      log("definitions", {
        ...source,
        version: page.version,
        space: page.space,
        kind: s.kind,
        collection,
        identifierSystem: s.identifierSystem,
        archiveOnly: s.archiveOnly,
        evidence: sourceId(page.id),
        questionnaire: q.id,
        ordinal: f.root.ordinal,
        fields: f.fields.length,
        policy: f.root.params,
        rules: f.rules,
        actions: f.actions,
        translated: s.translated,
        review: s.review,
      });
    }
  }
  for (const { page, controls } of pages) {
    for (const c of controls) {
      const { root, columns, edits } = c;
      const target = resolve(c);
      if (target ? attendance(target) : /attend/i.test(root.params.formName ?? "")) {
        if (!target) {
          historyUnresolved++;
          note("unresolved-attendance", { page: page.id, ordinal: root.ordinal });
        }
        historyControls++;
        log("attendance-placements", {
          page: page.id,
          version: page.version,
          ordinal: root.ordinal,
          targetPage: target?.page.id,
          name: root.params.formName,
        });
        continue;
      }
      const id = target && schemas.get(key(target.page.id, target.name))!.collection;
      const mode = !target ? "unresolved" : target.page.id === page.id ? "local" : "cross-page";
      modes.push(mode);
      const source = { page: page.id, ordinal: root.ordinal };
      if (!id) note("unresolved-control", source);
      const missing = target
        ? columns.filter((x) => x.fieldName && !target.fields.some((v) => v.fieldName === x.fieldName))
        : [];
      if (missing.length) note("check-view-fields", { ...source, fields: missing.map((x) => x.fieldName) });
      // Layout and automation details belong in the private import manifest.
      log("placements", { ...source, version: page.version, mode, collection: id, root, columns, edits });
    }
  }
  for (const [i, line] of (rows ?? []).entries()) {
    const row: Entry = JSON.parse(line);
    if (
      !row ||
      ![row.id, row.formName, row.pageId].every((x) => typeof x === "string" && x.trim()) ||
      !row.fields ||
      typeof row.fields !== "object" ||
      Array.isArray(row.fields)
    )
      throw Error("Invalid entry " + (i + 1));
    const id = "cfm-entry-" + hash([row.pageId, row.formName, row.id]);
    emit(archive(id, line, "application/json"));
    archived++;
    const k = key(row.pageId, row.formName);
    const f = byKey.get(k);
    if (f && attendance(f)) {
      if (!historical.has(k)) historical.set(k, []);
      historical.get(k)!.push(row);
      historicalRows++;
      continue;
    }
    const schema = schemas.get(k);
    if (!schema) {
      note("missing-definition", { id });
      continue;
    }
    const candidate = response(row, schema);
    if (candidate.resource) {
      emit(candidate.resource);
      converted++;
      log("responses", {
        response: "QuestionnaireResponse/" + candidate.resource.id,
        collection: schema.collection,
        evidence: "DocumentReference/" + id,
      });
    } else note("held-response", { id, fields: candidate.unresolved });
  }
  for (const [k, values] of historical) {
    const f = byKey.get(k)!;
    const id = "cfm-roll-" + hash(k);
    emit({ ...archive(id, snapshot(f, values), "text/html"), subject: ref("Composition/cf-" + f.page.id) });
    log("snapshots", {
      evidence: sourceId(f.page.id),
      page: f.page.id,
      name: f.name,
      id,
      entries: values.length,
    });
  }
  const report = {
    audience: "private review only",
    pages: pages.length,
    definitions: byKey.size,
    attendance: {
      forms: historyForms,
      controls: historyControls,
      unresolved: historyUnresolved,
      snapshots: historical.size,
      entries: historicalRows,
    },
    nonAttendance: schemas.size,
    families: count([...schemas.values()].map((s) => s.kind)),
    fields: types.length,
    fieldTypes: count(types),
    controls: modes.length,
    bindings: count(modes),
    rules: count(rules),
    translated,
    disabledActions: count(events),
    loose,
    entries:
      rows === undefined
        ? "NO SUBMISSION EXPORT"
        : { archived, converted, held: archived - converted - historicalRows },
    review: count(review),
    resources: count(ids),
  };
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  return report;
}

export async function readPages(folder: string, inventory: string) {
  const ids = new Set<string>();
  if (inventory !== "--eligible") {
    for await (const line of createInterface({ input: createReadStream(inventory) })) {
      if (!line.includes("Composition/cf-")) continue;
      const row = JSON.parse(line);
      const match = /^Composition\/cf-(\d+)$/.exec(row.key);
      if (match && !row.deleted) ids.add(match[1]);
    }
    if (!ids.size) throw Error("Expected preview resource.ndjson with Composition/cf- pages");
  }
  const open = (file: string) => new Database(join(folder, file), { readonly: true });
  const data = open("data.db");
  try {
    data.exec("pragma query_only=on; pragma temp_store=memory");
    // Inspect storage XML directly, including pages the flattened macro index may miss.
    const rs = data.query<any, []>(`select p.id,p.space_key,p.title,p.version_number,p.body_storage
      from pages p join spaces s using(space_key)
      where p.is_deleted=0 and s.excluded_reason is null
      and not exists(select 1 from excluded_pages x where x.id=p.id)
      and instr(p.body_storage,'confiform')>0 order by p.id`);
    const result = [];
    for (const row of rs.iterate()) {
      if (excludedSpace(row.space_key) || (ids.size && !ids.has(String(row.id)))) continue;
      const page: Page = {
        id: String(row.id),
        space: row.space_key,
        title: row.title,
        version: row.version_number,
        xml: row.body_storage,
      };
      const parsed = parsePage(page);
      if (parsed.forms.length || parsed.controls.length || parsed.loose.length) result.push(parsed);
    }
    if (!result.length) throw Error("No ConfiForms source pages selected");
    return result;
  } finally {
    data.close();
  }
}

if (import.meta.main) {
  process.umask(0o077);
  const [dir, inventory, out, entries, ...extra] = process.argv.slice(2);
  if (!out || extra.length)
    throw Error("Expected CONFLUENCE_FOLDER (--eligible|RESOURCE_NDJSON) NEW_PRIVATE_FOLDER [ENTRY_NDJSON]");
  const pages = await readPages(dir, inventory);
  const lines = entries
    ? readFileSync(entries, "utf8")
        .split(/\r?\n/)
        .filter((x) => x.trim())
    : undefined;
  console.log(JSON.stringify(stage(pages, out, lines), null, 2));
}
