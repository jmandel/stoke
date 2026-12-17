// Rebuildable, offline publication boundary. The archive never gets edited here.
import { Database } from "bun:sqlite";
import { resolve, join } from "node:path";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { publicSpaces, withheldPages } from "./public-spaces";
import { stageFiles } from "./release-files";
import { coverage } from "./history-coverage";

type Page = { id: number; version_number: number; space_key: string };
export function releasePages(snapshot: string): Page[] {
  const allowed = new Set(publicSpaces(snapshot));
  const db = new Database(snapshot, { readonly: true });
  try {
    const pages = db
      .query(
        `SELECT id,space_key,version_number,parent_id FROM pages WHERE is_deleted=0
 ORDER BY space_key IN ('FHIRI','FMG') DESC,version_when DESC,id`
      )
      .all() as (Page & { parent_id: number | null })[];
    const index = new Map(pages.map((p) => [p.id, p]));
    return pages
      .filter((p) => {
        if (!allowed.has(p.space_key)) return false;
        const seen = new Set<number>();
        for (
          let row: typeof p | undefined = p;
          row;
          row = row.parent_id == null ? undefined : index.get(row.parent_id)
        ) {
          if (withheldPages.has(String(row.id))) return false;
          if (seen.has(row.id)) throw Error("Cycle in release inventory");
          seen.add(row.id);
        }
        return true;
      })
      .map(({ id, space_key, version_number }) => ({
        id,
        space_key,
        version_number,
      }));
  } finally {
    db.close();
  }
}
export function releaseFilters(
  initial: Record<string, string>,
  records: any,
  ids: Set<string>
) {
  const filters = { ...initial };
  const add = (query: string) => {
    for (const match of query.matchAll(
      /\bfilter\s*=\s*["']?([1-9]\d{0,12})\b/gi
    ))
      ids.add(match[1]);
  };
  for (const id of ids) {
    const r = records[id];
    if (
      !filters[id] &&
      r?.status === 200 &&
      r.shared === true &&
      typeof r.jql === "string"
    )
      filters[id] = r.jql;
    if (filters[id]) add(filters[id]);
  }
  return filters;
}
export function freeze(
  path: string,
  out: string,
  pages: Page[],
  snapshot: string
) {
  const original = new Database(snapshot, { readonly: true });
  const metadata = original.query(
    "SELECT version_when,version_number,space_key FROM pages WHERE id=? AND is_deleted=0"
  );
  const index: any[][] = [];
  try {
    for (const p of pages) {
      const row = metadata.get(p.id) as any;
      if (
        row?.space_key !== p.space_key ||
        row.version_number !== p.version_number ||
        !row.version_when
      )
        throw Error("Source changed during preparation");
      index.push([
        p.id,
        p.version_number,
        "snapshot",
        new Date(row.version_when).toISOString(),
      ]);
    }
  } finally {
    original.close();
  }
  const dest = new Database(out, { create: true });
  try {
    dest.exec(
      "CREATE TABLE revisions(page INTEGER,version INTEGER,status INTEGER,data BLOB,PRIMARY KEY(page,version)) WITHOUT ROWID"
    );
    if (!existsSync(path)) return index;
    const source = new Database(path, { readonly: true });
    try {
      const rows = source.query(
        "SELECT version,status,data FROM revisions WHERE page=? AND version>=1 AND version<? ORDER BY version DESC"
      );
      const insert = dest.prepare("INSERT INTO revisions VALUES(?,?,?,?)");
      source.transaction(() =>
        dest.transaction(() => {
          for (const p of pages)
            for (const r of rows.all(p.id, p.version_number) as any[]) {
              if (r.status === 200) {
                const body = JSON.parse(
                  new TextDecoder().decode(Bun.zstdDecompressSync(r.data))
                );
                if (
                  body.id !== p.id ||
                  body.version?.number !== r.version ||
                  body.space !== p.space_key ||
                  !body.version.when ||
                  typeof body.body?.value !== "string"
                )
                  throw Error("Unverified source version");
                index.push([
                  p.id,
                  r.version,
                  "recovered",
                  new Date(body.version.when).toISOString(),
                ]);
              } else if ([204, 404, 409].includes(r.status))
                index.push([p.id, r.version, "missing", null]);
              else throw Error("Unexpected revision status");
              insert.run(p.id, r.version, r.status, r.data);
            }
        })()
      )();
    } finally {
      source.close();
    }
  } finally {
    dest.close();
  }
  return index;
}
if (import.meta.main) {
  const [mode, data, archive, out, finalDirectory] = Bun.argv.slice(2);
  if (mode === "filters") {
    const { filters } = pageFilters(resolve(data, "community.db"), []);
    process.stdout.write(JSON.stringify(filters, null, 2) + "\n");
    process.exit(0);
  }
  if (!["request", "prepare", "coverage"].includes(mode) || !out)
    throw Error("Invalid release stage");
  mkdirSync(out, { recursive: true, mode: 0o700 });
  const save = (file: string, value: unknown) =>
    writeFileSync(join(out, file + ".json"), JSON.stringify(value), {
      mode: 0o600,
    });
  const snapshot = resolve(data, "community.db");
  const pages = releasePages(snapshot);
  save("pages", pages);
  const files = stageFiles(
    snapshot,
    pages,
    out,
    mode === "request" ? undefined : archive,
    finalDirectory,
    process.env.STOKE_SEED_BLOBS
  );
  if (mode === "request") process.exit(0);
  const { filters, initial, ids } = pageFilters(snapshot, pages);
  save("filters", filters);
  const history = snapshot;
  const frozen = resolve(out, "history.db");
  if (mode === "prepare")
    save("revision-index", freeze(history, frozen, pages, snapshot));
  const db = mode === "prepare" ? frozen : history;
  const summary = {
    pages: pages.length,
    spaces: new Set(pages.map((p) => p.space_key)).size,
    history: existsSync(db) ? coverage(pages, db) : null,
    files,
    filters: {
      baseline: Object.keys(initial).length,
      available: Object.keys(filters).length,
      unavailable: [...ids].filter((id) => !filters[id]).length,
    },
  };
  save("coverage", summary);
  console.log(JSON.stringify(summary, null, 2));
}

export function pageFilters(snapshot: string, pages: Pick<Page, "id">[]) {
  const raw = new Database(snapshot, {
    readonly: true,
  });
  const owner = new Set(pages.map((p) => p.id)),
    ids = new Set<string>();
  for (const row of raw
    .query(
      "SELECT page_id,params_json FROM page_macros WHERE macro_name='jira'"
    )
    .all() as any[]) {
    if (!owner.has(row.page_id)) continue;
    const q = JSON.parse(row.params_json).jqlQuery;
    if (typeof q === "string")
      for (const m of q.matchAll(/\bfilter\s*=\s*["']?([1-9]\d{0,12})\b/gi))
        ids.add(m[1]);
  }
  const initial = Object.fromEntries(
    (
      raw
        .query("select id,jql from filters where jql is not null")
        .all() as any[]
    ).map((r) => [r.id, r.jql])
  );
  const extra: Record<string, {status:number; shared:boolean; jql:string}> = Object.fromEntries(
    (raw.query("select * from filter_dependencies").all() as any[]).map((r) => [
      r.id,
      { ...r, shared: r.shared === 1 },
    ])
  );
  raw.close();
  // Plain links can name shared filters absent from the Jira macro table.
  // Include global dependencies without scanning every exported page body.
  for (const [id, record] of Object.entries(extra))
    if (record.shared && record.status === 200) ids.add(id);
  const filters = releaseFilters(initial, extra, ids);
  return { filters, initial, ids };
}
