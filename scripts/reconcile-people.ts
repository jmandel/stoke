// Offline only. The private SQLite history outlives every replaceable export.
// Every output directory is a new immutable review packet.
import { Database } from "bun:sqlite";
import {
  readFileSync,
  writeFileSync,
  realpathSync,
  statSync,
  renameSync,
  mkdtempSync,
  existsSync,
  rmSync,
} from "node:fs";
import { resolve, join, sep } from "node:path";
import { JiraEventCoverage } from "../src/port/jiraEventCoverage";
import { attributionResolver } from "../src/port/reviewedPeople";
import { jiraEventActors } from "../src/port/jiraEventActors";
import { supplementalJira } from "../src/port/supplementalJira";
import { matcher } from "../src/port/reconciliation";
import { checkContinuityBatch } from "../src/port/communityContinuity";
import type { Observation, Decision, Recorded, Review } from "../src/port/reconciliation";
import { communityPacket } from "./community-sources";
import assert from "node:assert/strict";

export function scan(
  db: Database,
  sources: Observation[],
  targets: { id: string; name: string }[],
  decisions: Decision[] = [],
) {
  assert(new Set(targets.map((t) => t.id)).size === targets.length, "Duplicate Practitioner ID");
  const rows = new Map(sources.map((o) => [o.key, o]));
  assert(rows.size && rows.size === sources.length, "Incomplete inventory or duplicate source");
  db.exec(`create table if not exists decisions(seq integer primary key, subject text not null, event text not null);
 create table if not exists observed(subject text primary key,version text not null);
 create trigger if not exists keep_decisions before delete on decisions begin select raise(abort,'Keep decision history'); end;
 create trigger if not exists preserve_decisions before update on decisions begin select raise(abort,'Append a correction'); end;`);
  return db
    .transaction(() => {
      const history = new Map<string, Recorded[]>();
      for (const row of db
        .query<{ subject: string; event: string }, []>("select subject,event from decisions order by seq")
        .iterate()) {
        const list = history.get(row.subject) ?? [];
        list.push(JSON.parse(row.event));
        history.set(row.subject, list);
      }
      // Creating a person and linking their first alias are separate facts.
      // Losing or correcting that alias must not orphan the other aliases.
      const names = new Map(targets.map((t) => [t.id, t.name]));
      const reservations = new Map<string, string>();
      function remember(event: Recorded) {
        if (event.action !== "new") return;
        if (!event.target || !event.targetName || reservations.has(event.target))
          throw Error("Invalid Practitioner reservation");
        reservations.set(event.target, event.targetName);
        if (!names.has(event.target)) names.set(event.target, event.targetName);
      }
      for (const events of history.values()) for (const event of events) remember(event);
      const currentMatcher = () => matcher([...names].map(([id, name]) => ({ id, name })));
      const before = currentMatcher();
      const checked = checkContinuityBatch(decisions, () => {
        const packet = sources.map((source) => before.review(source, history.get(source.key) ?? []));
        // Missing and changed source rows retain their last approved link
        // until a reviewer explicitly reopens the decision.
        const claimed = new Set<string>();
        for (const events of history.values()) {
          const last = events.at(-1);
          if ((last?.action === "link" || last?.action === "new") && last.target) claimed.add(last.target);
        }
        return { packet, names, claimed };
      });
      const save = db.prepare("insert into decisions(subject,event) values(?,?)");
      for (const [index, d] of checked.entries()) {
        const source = rows.get(d.key);
        if (!source) throw Error("Missing source for review");
        const events = history.get(d.key) ?? [];
        const event = before.decide(source, events, d);
        event.version = decisions[index].version; // Preserve the submitted review stamp in the ledger.
        save.run(d.key, JSON.stringify(event));
        remember(event);
        events.push(event);
        history.set(d.key, events);
      }
      const match = decisions.some((d) => d.action === "new") ? currentMatcher() : before;
      const last = new Map(
        db
          .query<{ subject: string; version: string }, []>("select subject,version from observed")
          .all()
          .map((r) => [r.subject, r.version]),
      );
      const removed = [...last.keys()].filter((k) => !rows.has(k));
      const seen = db.prepare("insert into observed values(?,?)");
      db.exec("delete from observed");
      const held: Review[] = [],
        resolved: Review[] = [],
        pending: Review[] = [],
        delta: Review[] = [],
        bindings = [] as {
          key: string;
          target: string;
          targetName: string;
          names: string[];
          handles: string[];
        }[];
      const reserved = [] as {
        resourceType: "Practitioner";
        id: string;
        active: false;
        name: { text: string }[];
      }[];
      const counts: Record<string, number> = {};
      const known = new Set(targets.map((t) => t.id));
      for (const source of sources) {
        const item = match.review(source, history.get(source.key) ?? []);
        const { status, target, version } = item;
        counts[status] = (counts[status] ?? 0) + 1;
        seen.run(source.key, version);
        if (target) {
          resolved.push(item);
          bindings.push({
            key: source.key,
            target,
            targetName: names.get(target) ?? source.names[0],
            names: source.names,
            handles: source.handles,
          });
        } else if (status === "held") held.push(item);
        else {
          pending.push(item);
          if (last.get(source.key) !== version) delta.push(item);
        }
      }
      const grouped = new Map<string, string[]>();
      for (const { key, target } of bindings) grouped.set(target, [...(grouped.get(target) ?? []), key]);
      // Stage only the reservations still needed by this export.
      for (const id of grouped.keys()) {
        if (known.has(id)) continue;
        const name = reservations.get(id);
        if (!name) throw Error("Missing Practitioner reservation");
        reserved.push({ resourceType: "Practitioner", id, active: false, name: [{ text: name }] });
      }
      const merges = [...grouped]
        .filter(([, keys]) => keys.length > 1)
        .map(([target, keys]) => ({ target, keys }));
      const byTarget = new Map<string, string[]>();
      for (const row of pending) {
        const exact = row.candidates.filter((c) => c.signals.includes("same display name"));
        if (exact.length !== 1) continue;
        const id = exact[0].id;
        byTarget.set(id, [...(byTarget.get(id) ?? []), row.source.key]);
      }
      const mergeCandidates = [...byTarget]
        .filter(([, keys]) => keys.length > 1)
        .map(([target, keys]) => ({ target, keys }));
      return { pending, resolved, held, delta, removed, bindings, reserved, merges, mergeCandidates, counts };
    })
    .immediate();
}

if (import.meta.main) {
  process.umask(0o077);
  const args = process.argv.slice(2);
  const coverage = args.at(-1) === "--audit" ? new JiraEventCoverage() : undefined;
  if (coverage) args.pop();
  const audit = coverage && (await import("./community-aliases"));
  const [rootArg, snapshot, people, board, run, review] = args;
  assert(
    args.length <= 6 && run && /^[a-z0-9][a-z0-9_-]*$/i.test(run),
    "Supply private root, community.db, people.json, board snapshot or -, new run name and optional decisions.json [--audit]",
  );
  const root = realpathSync(rootArg),
    repo = realpathSync(resolve(import.meta.dir, ".."));
  assert(
    root !== repo && !root.startsWith(repo + sep) && !(statSync(root).mode & 0o077),
    "Use a private directory outside the repo",
  );
  const path = join(root, run);
  assert(!existsSync(path), "Choose a fresh run name");
  const source = new Database(snapshot, { readonly: true });
  const {
    sources: input,
    jiraReview,
    accounts,
    docs,
    mentioned,
  } = source.transaction(() => communityPacket(source, board === "-" ? undefined : board, coverage))();
  source.close();
  const out = mkdtempSync(join(root, ".review-"));
  const policy = new Database(join(root, "policy.sqlite"), { create: true, strict: true });
  const json = (f: string) => JSON.parse(readFileSync(f, "utf8"));
  try {
    const report = policy
      .transaction(() => {
        const targets = json(people);
        const result = scan(policy, input, targets, review ? json(review) : []);
        const aliases = audit?.auditAliases(
          policy,
          input,
          targets,
          result,
          accounts,
          docs(),
          mentioned,
        );
        const reports: Record<string, unknown> = { ...result, jiraReview };
        if (coverage && aliases) {
          reports.aliases = aliases;
          const people = targets.map((p: { id: string; name: string }) => ({
            id: p.id,
            name: [{ text: p.name }],
          }));
          const resolver = attributionResolver(result.bindings, [...people, ...result.reserved]);
          const actors = jiraEventActors(resolver, coverage, "diagnostic");
          const events = supplementalJira({ coverage, actors });
          for (const doc of docs()) events.collect(doc);
          const { summary, report } = events.diagnostic();
          reports.eventActors = report;
          reports.eventSummary = summary;
        }
        for (const [name, value] of Object.entries(reports))
          writeFileSync(join(out, name + ".json"), JSON.stringify(value, null, 2), {
            mode: 0o600,
            flag: "wx",
          });
        return result;
      })
      .immediate();
    renameSync(out, path);
    console.log({
      observed: input.length,
      ...report.counts,
      changedOrNew: report.delta.length,
      removed: report.removed.length,
      staged: report.reserved.length,
    });
  } finally {
    policy.close();
    rmSync(out, { force: true, recursive: true });
  }
}
