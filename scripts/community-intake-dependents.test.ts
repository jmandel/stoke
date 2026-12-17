import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intakeDependents, touches } from "./community-intake-dependents";
import { placementComparison, type PlacementRevision } from "./engine-community-preflight";
import { digest } from "./community-resources";

const owners = new Set([1, 2, 3].map(n => "Task/jira-baldef-" + n));
const ref = (reference: string) => ({ reference });
const key = (r: any) => r.resourceType + "/" + r.id;
const instant = "2026-01-01T00:00:00.000Z";

function revision(r: any, version = 1): PlacementRevision {
  return {
    key: key(r), current_version: version, version, deleted: false, scope: "public",
    body: JSON.stringify({ ...r, meta: { versionId: String(version), lastUpdated: instant } }),
  };
}

const original = [...owners].flatMap((owner, n) => {
  const qr = { resourceType: "QuestionnaireResponse", id: "form-" + n, status: "completed", subject: ref(owner) };
  const task = ref(owner + "/_history/1");
  return [
    revision({ resourceType: "Provenance", id: "proof-" + n, recorded: instant, target: [task] }),
    revision({ resourceType: "Provenance", id: "both-" + n, recorded: instant,
      target: [task, ref(key(qr) + "/_history/1")], entity: [{ role: "source", what: ref(key(qr)) }] }),
    revision(qr),
  ];
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "baldef-dependent-review-"));
  const directory = join(root, "bundles");
  mkdirSync(directory);
  function pin(rows = original) {
    const manifest = join(directory, "bundles.sha256");
    const lines = Object.entries({
      "core.public": [], "versions.public": [], "credential-fixes": [],
      provenance: rows.filter(r => r.key.startsWith("Provenance/")),
      actions: rows.filter(r => !r.key.startsWith("Provenance/")),
    }).map(([name, records]) => {
      const data = records.map(r => [r.key, r.version, instant, r.body, ""].join("\x1f") + "\n").join("");
      const zstd = Bun.spawnSync(["zstd", "-q", "-c"], { stdin: Buffer.from(data), stdout: "pipe" });
      expect(zstd.exitCode).toBe(0);
      const file = join(directory, name + ".zst");
      writeFileSync(file, zstd.stdout);
      return digest(file) + "  " + name + ".zst\n";
    });
    writeFileSync(manifest, lines.join(""));
    const manifestSHA = digest(manifest), file = join(root, "review.json");
    writeFileSync(file, JSON.stringify({
      manifest: manifestSHA, excluded: [...owners], dependents: original.map(r => r.key),
    }));
    return { directory, manifestSHA, recovery: { owners, reviewSHA: digest(file) } };
  }
  return { pin, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("the three reconstructed owners retain nine exact records and guard indirect incoming references", async () => {
  const f = fixture();
  try {
    const evidence = f.pin();
    const plain = await intakeDependents({ ...evidence, recovery: undefined }, new Set());
    expect(plain.recoveredChildren.size).toBe(0);
    expect(plain.revisions.size).toBe(0);
    const dependencies = await intakeDependents(evidence, new Set());
    expect(dependencies.recoveredChildren).toEqual(new Set(original.map(r => r.key)));
    expect(dependencies.watched).toEqual(new Set([...owners, ...dependencies.recoveredChildren]));
    const compare = (rows: PlacementRevision[]) => {
      const check = placementComparison({
        expected: new Map(), earlier: new Map(), reconstructed: owners, repairs: new Map(), sample: undefined, vacant: new Set(),
        owners: new Map(), counters: new Map(), dependencies, held: new Map(),
        dependents: new Map(), reservations: new Map(),
      });
      for (const row of rows) check.observe(row);
      return check.finish();
    };
    expect(compare([...original].reverse())).toMatchObject({ dependentRevisions: 9, blockedResources: 0 });
    for (const removed of original) {
      expect(compare(original.filter(row => row !== removed)).blockers).toEqual({ "dependent.missing": 1 });
      expect(compare(original.map(row => row === removed ? { ...row, body: row.body + " " } : row)).blockers)
        .toEqual({ "dependent.body": 1 });
    }
    const added = [
      revision({ resourceType: "Communication", id: "new", partOf: [ref("Task/jira-baldef-1")] }),
      revision({ resourceType: "Provenance", id: "new", target: [ref("QuestionnaireResponse/form-0/_history/1")] }),
      revision({ resourceType: "Provenance", id: "another", entity: [{ what: ref("Provenance/both-2") }] }),
      revision({ resourceType: "Task", id: "link", focus: ref("QuestionnaireResponse/form-1") }),
      revision({ resourceType: "Composition", id: "incoming", section: [{ entry: [ref("Provenance/proof-2")] }] }),
    ];
    expect(compare([...original, ...added])).toMatchObject({ blockedResources: 5, blockers: {
      "dependent.added": 3, "taskReference.added": 1, "recoveryReference.added": 2,
    } });
    expect(compare(original.map((row, i) => !i ? { ...row, current_version: 2, deleted: true } : row)).blockers)
      .toEqual({ "dependent.version": 1, "dependent.deleted": 1 });
    expect(touches({ about: [ref("Provenance/proof-1/_history/1")] }, dependencies.watched)).toBe(true);
    expect(touches({ about: [ref("Task/jira-baldef-10")], text: "Task/jira-baldef-1" }, dependencies.watched)).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("recovery review, owner identity, retained revisions and proof targets must all agree", async () => {
  const f = fixture();
  try {
    const e = f.pin();
    const inspect = (rows: PlacementRevision[]) => intakeDependents(f.pin(rows), new Set());
    await expect(intakeDependents({ ...e, recovery: { owners, reviewSHA: "0".repeat(64) } }, new Set()))
      .rejects.toThrow("Changed BALDEF");
    await expect(intakeDependents({ ...e, recovery: { ...e.recovery, owners: new Set(["Task/jira-baldef-7"]) } },
      new Set())).rejects.toThrow("Different BALDEF");
    await expect(inspect(original.slice(1))).rejects.toThrow("Missing retained");
    await expect(inspect(original.map((r, n) => n === 1 ?
      { ...r, body: r.body!.replace("form-0/_history/1", "form-2/_history/1") } : r)))
      .rejects.toThrow("proof target");
    await expect(inspect(original.map((r, n) => n === 2 ? revision(JSON.parse(r.body!), 2) : r)))
      .rejects.toThrow("dependent revision");
    await expect(inspect([...original, revision({ resourceType: "Communication", id: "unreviewed",
      partOf: [ref("QuestionnaireResponse/form-1")] })])).rejects.toThrow("Unreviewed BALDEF");
  } finally {
    f.cleanup();
  }
});
