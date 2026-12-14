// Freeze the rows used by the seed in a single read transaction. File
// references are immutable SHA-256 digests. The bytes stay in the collector.
import { Database } from "bun:sqlite";
import { closeSync, openSync, rmSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function seedSnapshot(source: string, target: string) {
  closeSync(openSync(target, "wx", 0o600));
  const db = new Database(target, 2 | 64); // READWRITE | URI
  try {
    db.run("ATTACH DATABASE ? AS src", [
      pathToFileURL(source).href + "?mode=ro",
    ]);
    db.transaction(() => {
      const version = db.query<{user_version:number},[]>("PRAGMA src.user_version").get()!.user_version;
      db.exec("PRAGMA main.user_version="+version);
      for (const name of [
        "spaces",
        "pages",
        "users",
        "attachments",
        "comments",
        "templates",
        "excluded_pages",
        "page_macros",
        "revisions",
        "file_transfers",
        "issues",
        "restricted",
        "filters",
        "filter_dependencies",
      ]) {
        db.exec(`CREATE TABLE ${name} AS SELECT * FROM src.${name}`);
      }
      db.exec(`
        CREATE TABLE raw AS SELECT * FROM src.raw WHERE kind='search';
        CREATE TABLE raw_items AS SELECT * FROM src.raw_items WHERE kind='comment';
        CREATE UNIQUE INDEX page_id ON pages(id);
        CREATE INDEX page_space ON pages(space_key);
        CREATE INDEX by_owner ON attachments(page_id,space_key);
        CREATE INDEX exclusions ON excluded_pages(id);
        CREATE INDEX history ON revisions(page,version);
        CREATE INDEX comment_id ON raw_items(id);
        CREATE INDEX by_file ON file_transfers(key,status,id);
        CREATE UNIQUE INDEX issue_key ON issues(key);
      `);
    })();
  } catch (error) {
    rmSync(target);
    throw error;
  } finally {
    db.close();
  }
}

if (import.meta.main) seedSnapshot(Bun.argv[2], Bun.argv[3]);
