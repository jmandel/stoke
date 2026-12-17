// The authoritative source is the reviewed public history, including its
// corrected bytes. Never use timestamps or display text to infer ownership.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundleReader } from "./community-dependents";
import { digest } from "./community-resources";
import { createHash } from "node:crypto";

export type Evidence = {
  directory: string;
  manifestSHA: string;
  recovery?: { reviewSHA: string; owners: ReadonlySet<string> };
};
const child = /^(Communication|QuestionnaireResponse)\//;
const dependent = /^(Communication|QuestionnaireResponse|Provenance)\//;
const address = /^(Task|Communication|QuestionnaireResponse|Provenance)\/[a-zA-Z0-9.-]+$/;

// Follow structural references only. Include version-pinned forms, inverse
// links on another Task, nested answers, comments and proof entities.
export function touches(value: any, watched: ReadonlySet<string>): boolean {
  if (!value || typeof value !== "object") return false;
  if (typeof value.reference === "string") {
    const key = value.reference.replace(/\/_history\/[1-9]\d*$/, "");
    if (address.test(key) && watched.has(key)) return true;
  }
  for (const field in value) if (touches(value[field], watched)) return true;
  return false;
}

// These owners are absent from the original public cut. Bind the explicit
// recovery decision to this bundle inventory before accepting their records.
function approvedChildren({ directory, manifestSHA, recovery }: Evidence) {
  if (!recovery) return new Set<string>();
  const bytes = readFileSync(join(directory, "../review.json"));
  assert(createHash("sha256").update(bytes).digest("hex") === recovery.reviewSHA,
    "Changed BALDEF recovery review");
  const { excluded, dependents, manifest } = JSON.parse(bytes.toString("utf8"));
  const { owners } = recovery;
  assert(manifest === manifestSHA && Array.isArray(excluded) && owners.size > 0 &&
    excluded.length === owners.size && new Set(excluded).size === owners.size &&
    excluded.every(key => owners.has(key) && /^Task\/jira-baldef-\d+$/.test(key)),
    "Different BALDEF recovery evidence");
  assert(Array.isArray(dependents) && dependents.length === 3 * owners.size &&
    new Set(dependents).size === dependents.length && dependents.every(key =>
      /^(QuestionnaireResponse|Provenance)\/[A-Za-z0-9.-]{1,64}$/.test(key)), "Invalid BALDEF dependent list");
  return new Set<string>(dependents);
}

// The source reconstruction replay checked the actor, timestamps and form.
// Independently verify coverage and ownership in the corrected retained bytes.
function checkRecovery(owners: ReadonlySet<string>, retained: Map<string, any>) {
  assert(retained.size === owners.size * 3, "Missing retained BALDEF record");
  const records = [...retained.values()];
  for (const owner of owners) {
    const responses = records.filter(r => r.resourceType === "QuestionnaireResponse" && r.subject?.reference === owner);
    const proofs = records.filter(r => r.resourceType === "Provenance" &&
      r.target?.[0]?.reference === owner + "/_history/1");
    assert(responses.length === 1 && proofs.length === 2, "BALDEF dependent ownership mismatch");
    const form = "QuestionnaireResponse/" + responses[0].id;
    assert(proofs.some(p => p.target.length === 1) && proofs.some(p => p.target.length === 2 &&
      p.target[1].reference === form + "/_history/1"), "BALDEF proof target mismatch");
    for (const proof of proofs) for (const entity of proof.entity ?? [])
      if (entity.what?.reference) assert([form, form + "/_history/1"].includes(entity.what.reference),
        "BALDEF proof source mismatch");
  }
}

export async function intakeDependents(evidence: Evidence, roots: Set<string>) {
  const { directory, manifestSHA, recovery } = evidence;
  const recoveredChildren = approvedChildren(evidence);
  const restored = new Set([...(recovery?.owners ?? []), ...recoveredChildren]);
  const retained = new Map<string, any>();
  const manifest = join(directory, "bundles.sha256");
  const files = readFileSync(manifest, "utf8").trim().split("\n").map(line => {
    const name = /^[0-9a-f]{64}  ([a-z0-9.-]+)\.zst$/.exec(line)?.[1];
    assert(name, "Invalid public history inventory");
    return name;
  });
  assert(digest(manifest) === manifestSHA && new Set(files).size === files.length &&
    ["credential-fixes", "core.public", "versions.public"].every(name => files.includes(name)));
  const scan = bundleReader(directory, manifestSHA);
  await scan("credential-fixes", () => false, () => {});
  const watched = new Set([...roots, ...restored]);
  const revisions = new Map<string, { digest: string; head: boolean }>();
  const filesWithChildren = new Set<string>();
  // Discover comments and form responses first so proof order is immaterial.
  // Revisit only partitions containing potential dependents.
  for (const name of files) if (name !== "credential-fixes") {
    await scan(name, key => {
      if (dependent.test(key)) filesWithChildren.add(name);
      return child.test(key);
    }, r => {
      if (touches(r, roots)) watched.add(r.resourceType + "/" + r.id);
    });
  }
  for (const name of filesWithChildren) {
    await scan(name, (key, body) => {
      if (!dependent.test(key)) return false;
      const r = JSON.parse(body);
      if (!watched.has(key) && !touches(r, watched)) return false;
      if (recoveredChildren.has(key)) {
        assert(name !== "versions.public" && r.meta.versionId === "1" && !retained.has(key),
          "Unexpected BALDEF dependent revision");
        retained.set(key, r);
      } else if (recovery) {
        assert(!touches(r, restored), "Unreviewed BALDEF dependent in source history");
      }
      const id = key + "@" + r.meta.versionId;
      assert(!roots.has(key) && !revisions.has(id), "Historical intake dependent collision");
      revisions.set(id, {
        digest: createHash("sha256").update(body).digest("hex"),
        head: name !== "versions.public",
      });
      return true;
    }, () => {});
  }
  if (recovery) checkRecovery(recovery.owners, retained);
  return { watched, revisions, recoveredChildren };
}
