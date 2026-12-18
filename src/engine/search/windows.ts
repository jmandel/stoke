import { createHash } from "node:crypto";
import type { Hit } from "./hits";

type Rows = (Hit & { total?: string | number })[];
type Visibility = { scopes: string[]; only?: string[]; ownerTask?: string; issuesOnly?: boolean; epoch: string };

// A PostgreSQL repeatable-read snapshot identifies the committed rows this
// reader can see. Share only ordered public hit IDs and versions. Each caller
// resolves its own grant and reads revision bodies under row security.
export class SearchWindows<T extends { length: number } = Rows> {
  private entries = new Map<string, {pending:Promise<T>; hits:number}>();
  private hits = 0;

  private evictOldest() {
    const key = this.entries.keys().next().value!;
    this.hits -= this.entries.get(key)!.hits;
    this.entries.delete(key);
  }

  async get(
    snapshot: string,
    generation: string,
    grant: Visibility,
    query: { sql: string; values: string[] },
    load: () => Promise<T>
  ): Promise<T> {
    // Share across actors only for the public scope. Keep restricted reads
    // independent even when two principals have identical current rights.
    if (
      grant.scopes.length !== 1 ||
      grant.scopes[0] !== "public" ||
      grant.only !== undefined ||
      grant.ownerTask !== undefined ||
      grant.issuesOnly === true
    )
      return load();
    // The epoch binds credentials and cursors to their principal. Once a
    // reader is known to have exactly public visibility, the row policy
    // depends on neither the principal nor the credential version.
    const key = createHash("sha256")
      .update(JSON.stringify([snapshot, generation, query.sql, query.values]))
      .digest("hex");
    const found = this.entries.get(key);
    if (found) return found.pending;
    // Dozens of rooms can request separate issues, comments and attachments
    // at once. Bound both distinct queries and the total number of hits.
    if (this.entries.size >= 128) this.evictOldest();
    const entry = {pending:load(), hits:0};
    this.entries.set(key, entry);
    try {
      const result = await entry.pending;
      if (this.entries.get(key) === entry) {
        if (result.length > 1000) this.entries.delete(key);
        else {
          entry.hits = result.length;
          this.hits += entry.hits;
          while (this.hits > 32000) this.evictOldest();
        }
      }
      return result;
    } catch (error) {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      throw error;
    }
  }
}
