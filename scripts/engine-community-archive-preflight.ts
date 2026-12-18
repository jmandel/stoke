// Check the proposed issue migration against a sealed workspace cut while
// the destination is rebuilding. This reads no server configuration or DB.
// A later comparison on the populated target is still required before writes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { format, queueFormat, records, type Manifest } from "../src/engine/archive/streams";
import { generation } from "../src/engine/metadata";

// Historical generation-5 archive digest retained for verifying sealed pre-upgrade cuts.
export const release5 = "9edfaecec600b5097fac363fb8a4b1b8528628b7ed0caf0f9224391e2dee3dba";

async function pinned(path: string, digest: string) {
  const bytes = await readFile(path);
  assert(createHash("sha256").update(bytes).digest("hex") === digest, "Archive checksum mismatch");
  return bytes;
}

type Observation = {
  key: string; scope: string; current_version: number; deleted: boolean; version: number; body: string | null;
};

// Both streams are ordered by ASCII FHIR key. Consume both to EOF so that
// the archive reader checks counts and digests even for unrelated resources.
// The caller may publish its aggregate only after this function succeeds.
export async function compareArchive(
  root: string, sha: string, observe: (row: Observation) => void, progress?: (heads: number) => void,
) {
  const cut = JSON.parse((await pinned(join(root, "manifest.json"), sha)).toString("utf8"));
  assert(cut.format === "stoke-workspace-backup-v1", "Expected a workspace archive");
  await pinned(join(root, "definitions.json"), cut.definitions);
  const db = join(root, "database");
  const meta: Manifest = JSON.parse((await pinned(join(db, "manifest.json"), cut.database)).toString("utf8"));
  assert(!("selection" in meta) && [release5, generation].includes(meta.generation) &&
    [format, queueFormat].includes(meta.format), "Expected a full supported database archive");

  const pages = records(db, "resource", meta.files.resource);
  let batch: any[] = [], offset = 0, head: any, version = 0, heads = 0, revisions = 0;
  try {
    for await (const page of records(db, "revision", meta.files.revision)) {
      for (const row of page) {
        if (!head || version === head.current_version) {
          if (offset === batch.length) {
            const next = await pages.next();
            assert(!next.done, "Revision lacks a resource");
            batch = next.value;
            offset = 0;
          }
          const next = batch[offset++];
          assert(!head || next.key > head.key, "Resource keys must be unique and ordered");
          head = next;
          heads++;
          version = 0;
          if (heads % 100000 === 0) progress?.(heads);
        }
        assert(row.key === head.key && row.version === ++version, "Missing or unordered revision");
        if (version === head.current_version)
          assert(head.deleted === (row.body === null), "Head and last revision disagree");
        observe({ key: head.key, scope: head.scope, current_version: head.current_version,
          deleted: head.deleted, version, body: row.body });
        revisions++;
      }
    }
    assert(head && version === head.current_version && offset === batch.length && (await pages.next()).done,
      "Incomplete or empty resource history");
    return { heads, revisions };
  } finally {
    await pages.return(undefined);
  }
}

if (import.meta.main) {
  process.umask(0o077);
  let stage = "approved source replay";
  try {
    const [root, sha, ...args] = process.argv.slice(2);
    assert(root && /^[a-f0-9]{64}$/.test(sha), "Expected a directory and trusted workspace SHA-256");
    const { preparePlacement, placementComparison } = await import("./engine-community-preflight");
    const comparison = placementComparison(await preparePlacement(args));
    stage = "archive comparison";
    console.error(JSON.stringify({ stage }));
    const checked = await compareArchive(root, sha, comparison.observe,
      heads => console.error(JSON.stringify({ stage, heads })));
    const report = comparison.finish();
    console.log(JSON.stringify({ ...checked, ...report }));
    if (report.blockedResources) process.exitCode = 2;
  } catch {
    console.error("Community archive check failed during " + stage);
    process.exitCode = 1;
  }
}
