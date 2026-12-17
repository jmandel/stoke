// Offline check for a sealed review packet and private, keyed historical reads.
// Run with: bun --no-env-file --smol scripts/community-pairs.ts <run> [expected fingerprint]
// Print counts only. Simulated corrections never touch the approved policy.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { isDeepStrictEqual as same } from "node:util";
import { jiraToMarkdown } from "../src/port/jira";
import { JiraAccounts, jiraAccountSystem } from "../src/port/jiraAccounts";
import { jiraEventActors, sameEventActor } from "../src/port/jiraEventActors";
import { sourceKey, type Observation, type Review } from "../src/port/reconciliation";
import { attributionResolver, reviewedJira } from "../src/port/reviewedPeople";
import { scan } from "./reconcile-people";

import { pairInputs, wikiSystem, type Coverage, type Reads, type PairManifest } from "./community-pair-reads";

type Packet = ReturnType<typeof scan>;

export function auditPairs(
  ledger: Uint8Array,
  sources: Observation[],
  targets: { id: string; name: string }[],
  approved: Packet["bindings"],
  coverage: Coverage[],
  reads: Reads,
) {
  const db = Database.deserialize(ledger);
  try {
    const baseline = scan(db, sources, targets);
    assert(same(baseline.bindings, approved), "Approved bindings changed");
    const byKey = new Map(approved.map(b => [b.key, b]));
    const split = new Map<string, string>();
    const wiki = new Set<string>();
    let groups = 0;
    for (const group of baseline.merges) {
      const keys = (system: string) => group.keys.filter(k => JSON.parse(k)[0] === system);
      const jira = keys(jiraAccountSystem), pages = keys(wikiSystem);
      if (!jira.length || !pages.length) continue;
      groups++;
      for (const key of pages) wiki.add(key);
      for (const key of jira) split.set(key, "trial-jira-" + split.size);
    }
    assert(groups, "No reviewed cross-source pairs");
    const accounts = new JiraAccounts();
    for (const { key, handles } of sources) {
      const [system, id] = JSON.parse(key);
      if (system === jiraAccountSystem)
        for (const name of handles) accounts.observe({ fields: { reporter: { key: id, name } } });
    }
    const keyOf = (handle: string) => sourceKey(...accounts.identity(handle));
    const originals = new Map(approved.map(b => [b.key, b.target]));
    const witnesses = new Set<string>();
    const seen = new Map<string, string>();
    const counts = new Map<string, { field: number; move: number }>();
    for (const { key, page, role } of reads.wiki) {
      assert(wiki.has(key) && Number.isSafeInteger(page) && ["author", "creator", "last-edit", "comment"].includes(role),
        "Unexpected wiki witness");
      witnesses.add(key);
    }
    assert(witnesses.size, "Missing wiki witnesses");
    for (const { key, id, kind, username, record } of reads.events) {
      assert(split.has(key) && keyOf(username) === key && id && !seen.has(id) && (kind === "field" || kind === "move") &&
        record.resourceType === "Provenance" && record.id === id && id.includes("-" + kind + "-"),
        "Unexpected or duplicate Jira witness");
      seen.set(id, key);
      const count = counts.get(key) ?? { field: 0, move: 0 };
      count[kind]++;
      counts.set(key, count);
    }
    for (const r of coverage.filter(r => split.has(r.key))) {
      assert(!r.missing && !r.conflict && r.examples.every(id => seen.get(id) === r.key) &&
        same(counts.get(r.key), { field: r.field, move: r.move }),
        "Incomplete Jira event witnesses");
      counts.delete(r.key);
    }
    assert(!counts.size, "Event outside reviewed coverage");

    // A namesake forces both importers to respect keys. Changing the Jira
    // side must leave every Confluence credit and other source untouched.
    const namesakes = [...split].map(([k, id]) => ({ id, name: byKey.get(k)!.targetName }));
    const people = [...targets, ...namesakes];
    const practitioners = [
      ...people.map(p => ({ id: p.id, name: [{ text: p.name }] })),
      ...baseline.reserved,
    ];
    const initial = new Map<string, any>();
    function verify(packet: Packet, apart: boolean) {
      const resolve = attributionResolver(packet.bindings, practitioners);
      const reader = reviewedJira(resolve, "", accounts);
      const actors = jiraEventActors(resolve, accounts, "strict");
      const expected = (key: string) => (apart && split.get(key)) || originals.get(key)!;
      for (const { key, name, username } of reads.wiki)
        assert(resolve(wikiSystem, JSON.parse(key)[1], name, username).id === originals.get(key), "Wiki credit changed");
      // Exercise even the keys with no actual supplemental events. These
      // synthetic probes are deliberately separate from the witness counts.
      for (const key of wiki) {
        const { names, handles } = byKey.get(key)!;
        assert(resolve(wikiSystem, JSON.parse(key)[1], names[0], handles[0]).id === originals.get(key));
      }
      for (const key of split.keys()) {
        const { names, handles } = byKey.get(key)!;
        assert(handles.length, "Missing Jira handle");
        for (const username of handles)
          assert(reader.id({ username, name: names[0] }) === expected(key) &&
            resolve.jiraMention(username) === expected(key), "Account lookup changed");
      }
      for (const { key, name, username, kind, id, record } of reads.events) {
        const event = structuredClone(record);
        actors.attribute(kind, event, { name, username });
        if (packet === baseline) initial.set(id, event);
        const prior = initial.get(id);
        assert(sameEventActor(event, { agent: [{ who: {
          reference: "Practitioner/" + expected(key), display: prior.agent[0].who.display,
        } }] }), "Wrong event attribution or missing import marker");
        const normalized = structuredClone(event);
        normalized.agent[0].who.reference = prior.agent[0].who.reference;
        assert(same(normalized, prior), "Unexpected historical record change");
      }
      let mentions = 0;
      for (const text of reads.markup) {
        const render = (test: boolean) => jiraToMarkdown(text, { user(handle) {
          const key = keyOf(handle);
          if (!split.has(key)) return handle;
          if (!test) { mentions++; return expected(key); }
          return reader.handle(handle);
        } });
        assert(render(false) === render(true), "Parsed mention drift");
      }
      return mentions;
    }
    const mentions = verify(baseline, false);
    function change(rows: Review[], action: "link" | "reopen", apart = false, inventory = sources) {
      const batch = rows.filter(r => split.has(r.source.key)).map(r => {
        const key = r.source.key, old = byKey.get(key)!;
        return {
          key, version: r.version, action, reviewer: "offline audit", reason: "Paired source replay",
          ...(action === "link" && { target: apart ? split.get(key) : old.target, targetName: old.targetName }),
        };
      });
      assert(batch.length === split.size, "Missing correction source");
      return scan(db, inventory, people, batch);
    }
    const stable = approved.filter(b => !split.has(b.key));
    const trial = scan(db, sources, people);
    const open = change(trial.resolved, "reopen");
    assert(same(open.bindings, stable), "Reopening changed other sources");
    const apart = change(open.pending, "link", true);
    const expected = approved.map(b => ({ ...b, target: split.get(b.key) ?? b.target }));
    assert(same(apart.bindings, expected) && same(scan(db, sources, people).bindings, expected), "Split drift");
    assert(verify(apart, true) === mentions, "Split mention count changed");
    change(change(apart.resolved, "reopen").pending, "link");
    const restored = scan(db, sources, targets);
    assert(same(restored.bindings, approved) && same(restored.merges, baseline.merges) &&
      same(restored.held, baseline.held) && same(restored.reserved, baseline.reserved), "Re-merge drift");
    assert(verify(restored, false) === mentions, "Restored mention count changed");

    // Drift on just the last key must roll back earlier decisions in a stale batch.
    const changed = (s: Observation) => ({ ...s, handles: [...s.handles, "changed-after-review"] });
    const last = trial.resolved.filter(r => split.has(r.source.key)).at(-1)!.source.key;
    const stale = sources.map(s => s.key === last ? changed(s) : s);
    const before = scan(db, sources, people);
    assert.throws(() => change(before.resolved, "reopen", false, stale), /Stale review/);
    assert(same(scan(db, sources, targets).bindings, approved), "Stale correction leaked");

    const drift = scan(db, sources.map(s => split.has(s.key) ? changed(s) : s), targets);
    assert(same(drift.bindings, stable) &&
      drift.pending.filter(r => split.has(r.source.key) && r.status === "changed").length === split.size,
      "New evidence failed to isolate the changed account");
    const remaining = attributionResolver(drift.bindings, practitioners);
    for (const key of split.keys()) {
      const [system, id] = JSON.parse(key);
      assert.throws(() => remaining(system, id), /Unreviewed/);
    }
    assert(same(scan(db, sources, targets).bindings, approved), "Original evidence did not recover");
    return {
      groups, jira: split.size, wiki: wiki.size, retained: stable.length,
      wikiWitnesses: witnesses.size, wikiReads: reads.wiki.length, eventActors: new Set(seen.values()).size, events: seen.size, mentions,
    };
  } finally {
    db.close();
  }
}

// Run before the release manifest is sealed. Bind the recorded counts to
// the same policy, review packet and input digests as the site projections.
export function auditBuildPairs(run: string, draft: PairManifest) {
  const packet = pairInputs(run, undefined, draft);
  if (!packet) return { groups: 0 };
  const { ledger, sources, targets, bindings, coverage, reads, issues } = packet;
  return { issues, ...auditPairs(ledger, sources, targets, bindings, coverage, reads) };
}

if (import.meta.main) {
  try {
    const [run, pin, ...extra] = process.argv.slice(2);
    assert(run && !extra.length);
    const { ledger, sources, targets, bindings, coverage, reads, issues, fingerprint } = pairInputs(run, pin)!;
    const result = auditPairs(ledger, sources, targets, bindings, coverage, reads);
    console.log({ fingerprint, issues, ...result });
  } catch {
    console.error("Private paired source audit failed. Check the sealed run, approved inputs and witness pin.");
    process.exitCode = 1;
  }
}
