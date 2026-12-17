import { JiraAccounts, jiraAccountSystem } from "./jiraAccounts";
import { sourceKey } from "./reconciliation";

// jiraSelection supplies raw search rows from the exact issue key and export
// revision. A username seen elsewhere cannot prove authorship of this event.
export class JiraEventCoverage extends JiraAccounts {
  constructor(private mode: "diagnostic" | "strict" = "diagnostic") {
    super();
  }
  private raw = new Map<
    string,
    {
      actor: string | null;
      username: string;
      display: string;
      field: boolean;
      move: boolean;
    }
  >();
  private dropped = 0;
  private rows = new Map<
    string,
    {
      key: string;
      field: number;
      move: number;
      missing: number;
      conflict: number;
      examples: string[];
    }
  >();
  private unknown = 0;
  private ambiguous = 0;

  override observe(issue: any) {
    super.observe(issue);
    for (const h of issue.changelog?.histories ?? []) {
      if (h.id == null || h.id === "") continue;
      const field = !!h.items?.some((i: any) => ["Scheduling", "Request in-person"].includes(i.field));
      const move = !!h.items?.some((i: any) => i.field === "status");
      if (!field && !move) continue;
      const id = issue.key + "/" + h.id;
      const actor = h.author?.key || "";
      const username = h.author?.name ?? "";
      const display = h.author?.displayName ?? "";
      const prior = this.raw.get(id);
      if (!prior) this.raw.set(id, { actor, username, display, field, move });
      else if (
        prior.actor !== actor ||
        prior.username !== username ||
        prior.display !== display ||
        prior.field !== field ||
        prior.move !== move
      )
        prior.actor = null;
    }
  }

  record(issue: string, history: any, kind: "field" | "move", id: string) {
    const raw = this.raw.get(issue + "/" + history.id);
    if (!history.author?.username) {
      // A flattened event must not silently downgrade a keyed original
      // to display-only attribution, bypassing the decision ledger.
      if (raw && (raw.actor !== "" || raw.username)) {
        if (this.mode === "strict") throw Error("Flattened event lost its raw Jira history author");
        this.dropped++;
      }
      this.unknown++;
      return;
    }
    let identity: [string, string];
    try {
      identity = this.identity(history.author.username);
    } catch (error) {
      if (this.mode === "strict") throw error;
      this.ambiguous++;
      return;
    }
    const key = sourceKey(...identity);
    const row = this.rows.get(key) ?? {
      key,
      field: 0,
      move: 0,
      missing: 0,
      conflict: 0,
      examples: [] as string[],
    };
    row[kind]++;
    const missing = !raw?.[kind] || raw.actor === "";
    const conflict =
      !missing &&
      (identity[0] !== jiraAccountSystem ||
        identity[1] !== raw.actor ||
        history.author.username !== raw.username ||
        (history.author.name ?? "") !== raw.display);
    if (missing) row.missing++;
    if (conflict) row.conflict++;
    if (this.mode === "strict" && (missing || conflict))
      throw Error("Missing or conflicting raw Jira history author. Review the private event coverage.");
    if (row.examples.length < 3) row.examples.push(id);
    this.rows.set(key, row);
  }

  report() {
    return {
      unknown: this.unknown,
      ...(this.dropped ? { dropped: this.dropped } : {}),
      ambiguous: this.ambiguous,
      accounts: [...this.rows.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    };
  }
}
