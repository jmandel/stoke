import { jiraAccountSystem, jiraHandleSystem, type JiraAccounts } from "./jiraAccounts";
import { sourceKey, type Observation } from "./reconciliation";

// Evidence for adjudication, never an identity join. Work on the same issue
// can equally well indicate two colleagues. Keep issue locators, not bodies.
export function jiraEvidence(sources: Observation[], accounts: JiraAccounts, docs: Iterable<any>) {
  const collisions = new Map<string, Set<string>>();
  const byHandle = new Map<string, string>();
  for (const s of sources) {
    const [system] = JSON.parse(s.key);
    if (system !== jiraAccountSystem && system !== jiraHandleSystem) continue;
    for (const name of s.names) {
      const normalized = name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
      if (!normalized || /^(unknown|anonymous|deleted user|former user)$/.test(normalized)) continue;
      if (!collisions.has(normalized)) collisions.set(normalized, new Set());
      collisions.get(normalized)!.add(s.key);
    }
    for (const h of s.handles) byHandle.set(h.toLowerCase(), s.key);
  }
  const groups = [...collisions.values()].filter((s) => s.size > 1);
  const subjects = new Set(groups.flatMap((s) => [...s]));
  const interested = new Set([...byHandle].filter(([, key]) => subjects.has(key)).map(([h]) => h));
  function empty() {
    return {
      reports: 0,
      comments: 0,
      changes: 0,
      first: "",
      last: "",
      specifications: new Map<string, number>(),
      issues: new Set<string>(),
    };
  }
  const rows = new Map([...subjects].map((key) => [key, empty()]));
  for (const d of docs) {
    function add(u: any, kind: "reports" | "comments" | "changes", at?: string) {
      if (!u?.username || !interested.has(u.username.toLowerCase())) return;
      const row = rows.get(sourceKey(...accounts.identity(u.username)))!;
      row[kind]++;
      const when = at?.slice(0, 10);
      if (when && (!row.first || when < row.first)) row.first = when;
      if (when && when > row.last) row.last = when;
      if (row.issues.has(d.key)) return;
      row.issues.add(d.key);
      for (const spec of [d.specification].flat())
        if (typeof spec === "string" && spec)
          row.specifications.set(spec, (row.specifications.get(spec) ?? 0) + 1);
    }
    add(d.reporter, "reports", d.created_at);
    for (const c of d.comments ?? []) add(c.author, "comments", c.created_at);
    for (const h of d.changelog?.histories ?? []) add(h.author, "changes", h.created);
  }
  return groups.map((keys) => {
    const frequency = new Map<string, number>();
    const members = [...keys].map((key) => {
      const { issues, specifications, ...stats } = rows.get(key)!;
      for (const id of issues) frequency.set(id, (frequency.get(id) ?? 0) + 1);
      return {
        key,
        ...stats,
        issueCount: issues.size,
        examples: [...issues].slice(0, 5),
        specifications: [...specifications]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, 5),
      };
    });
    const common = [...frequency].filter(([, n]) => n > 1).map(([id]) => id);
    return { members, sharedCount: common.length, sharedExamples: common.slice(0, 10) };
  });
}
