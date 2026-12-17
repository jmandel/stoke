// Offline rehearsal. The trial ledger, split targets and issue projections never leave memory.
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { jiraToMarkdown } from "../src/port/jira";
import { jiraAccountSystem, type JiraAccounts } from "../src/port/jiraAccounts";
import { sourceKey, type Decision, type Observation, type Review } from "../src/port/reconciliation";
import { attributionResolver, reviewedJira } from "../src/port/reviewedPeople";
import { factsOf, type JiraPerson } from "../src/workflow/replay";
import { scan } from "./reconcile-people";

type Packet = ReturnType<typeof scan>;
type Target = { id: string; name: string };
function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Jira split or merge changed unexpected attributions");
}

export function auditAliases(
  policy: Database,
  sources: Observation[],
  targets: Target[],
  baseline: Packet,
  accounts: JiraAccounts,
  docs: Iterable<any>,
  mentioned: Set<string>,
) {
  const groups = baseline.merges
    .map((m) => m.keys.filter((k) => JSON.parse(k)[0] === jiraAccountSystem))
    .filter((keys) => keys.length > 1);
  const watched = new Set(groups.flat());
  const totals = {
    groups: groups.length,
    accounts: watched.size,
    issues: 0,
    reports: 0,
    assignments: 0,
    comments: 0,
    changes: 0,
    mentions: 0,
  };
  if (!groups.length) return totals;

  // Leave one key on each reviewed destination. Move each sibling to its own
  // counterfactual namesake so ambiguous names cannot conceal an incorrect join.
  const original = new Map(baseline.bindings.map((b) => [b.key, b]));
  const split = new Map(
    groups
      .flatMap((keys) => keys.slice(1))
      .map((k, i) => [k, { id: "alias-trial-" + i, name: original.get(k)!.targetName }] as const),
  );
  const people = [...targets, ...split.values()];
  const trial = Database.deserialize(policy.serialize());
  function decide(rows: Review[], action: "link" | "reopen", separate = false) {
    const batch: Decision[] = rows
      .filter((r) => split.has(r.source.key))
      .map((r) => {
        const key = r.source.key;
        const b = original.get(key)!;
        const dest = separate ? split.get(key)! : { id: b.target, name: b.targetName };
        return {
          key,
          action,
          version: r.version,
          reviewer: "offline rehearsal",
          reason: "Test reversibility",
          ...(action === "link" && { target: dest.id, targetName: dest.name }),
        };
      });
    check(batch.length === split.size);
    return scan(trial, sources, people, batch);
  }
  try {
    const first = scan(trial, sources, people);
    check(isDeepStrictEqual(first.bindings, baseline.bindings));
    const open = decide(first.resolved, "reopen");
    check(
      isDeepStrictEqual(
        open.bindings,
        baseline.bindings.filter((b) => !split.has(b.key)),
      ),
    );
    const separate = decide(open.pending, "link", true);
    const expected = baseline.bindings.map((b) =>
      split.has(b.key) ? { ...b, target: split.get(b.key)!.id } : b,
    );
    check(isDeepStrictEqual(separate.bindings, expected));
    check(isDeepStrictEqual(scan(trial, sources, people).bindings, expected));
    const restored = decide(decide(separate.resolved, "reopen").pending, "link");
    check(isDeepStrictEqual(restored.bindings, baseline.bindings));
    const replay = scan(trial, sources, targets);
    check(isDeepStrictEqual(replay.bindings, baseline.bindings));
    check(isDeepStrictEqual(replay.reserved, baseline.reserved));
    check(isDeepStrictEqual(replay.merges, baseline.merges));

    // On refresh, a changed account handle must invalidate only that source.
    const changed = scan(
      trial,
      sources.map((s) => (split.has(s.key) ? { ...s, handles: [...s.handles, "alias-trial-changed"] } : s)),
      targets,
    );
    check(isDeepStrictEqual(changed.bindings, open.bindings));
    check(
      changed.pending.filter((r) => split.has(r.source.key) && r.status === "changed").length === split.size,
    );

    const practitioners = [
      ...people.map((p) => ({ id: p.id, name: [{ text: p.name }] })),
      ...baseline.reserved,
    ];
    const readers = [baseline, separate, replay].map((packet) =>
      reviewedJira(attributionResolver(packet.bindings, practitioners), "", accounts),
    );
    // Exercise actual importer bylines and parsed mentions. Actors outside the
    // selected groups are left unresolved in this diagnostic only.
    for (const doc of docs) {
      const key = (handle: string) => sourceKey(...accounts.identity(handle));
      const involved = (u?: JiraPerson) => u?.username && watched.has(key(u.username));
      if (
        !(
          involved(doc.reporter ?? doc.creator) ||
          involved(doc.assignee) ||
          doc.comments?.some((c: any) => involved(c.author)) ||
          doc.changelog?.histories?.some((h: any) => involved(h.author)) ||
          mentioned.has(doc.key)
        )
      )
        continue;
      function project(reader?: (typeof readers)[number], apart = false) {
        const id = (u?: JiraPerson | null) => {
          if (!u?.username || !involved(u)) return;
          const k = key(u.username);
          return reader ? reader.id(u) : (apart && split.get(k)?.id) || original.get(k)!.target;
        };
        const handle = (h: string) => {
          const k = key(h);
          if (!watched.has(k)) return h;
          if (!reader && !apart) totals.mentions++;
          return reader ? reader.handle(h) : (apart && split.get(k)?.id) || original.get(k)!.target;
        };
        return factsOf(doc, { id, handle, fallback: "" }, (text) =>
          text?.includes("[~") ? jiraToMarkdown(text, { user: handle }) : "",
        );
      }
      const before = totals.mentions;
      const facts = project();
      const comments = facts.comments.filter((c) => c.who).length;
      const changes = facts.history?.filter((h) => h.who).length ?? 0;
      if (!facts.reporter && !facts.assignee && !comments && !changes && before === totals.mentions) continue;
      totals.issues++;
      totals.reports += Number(!!facts.reporter);
      totals.assignments += Number(!!facts.assignee);
      totals.comments += comments;
      totals.changes += changes;
      check(isDeepStrictEqual(project(readers[0]), facts));
      check(isDeepStrictEqual(project(readers[1]), project(undefined, true)));
      check(isDeepStrictEqual(project(readers[2]), facts));
    }
    return totals;
  } finally {
    trial.close();
  }
}
