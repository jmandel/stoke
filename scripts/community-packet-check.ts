// Offline only. Pin the reviewed conversion summary out of band. It binds
// both the reviewed source files and the conversion output. The source
// directory's own summary contains counts only and cannot serve as this pin.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { inventory, prepareUnits } from "../src/port/communityOrganizations";
import type { Review } from "../src/port/communityOrganizations";
import { stageResources, type EarlierPlacements } from "../src/port/communityResources";
import { digest, records } from "./community-resources";

const reviewFiles = ["inventory.json", "review.json", "units.json", "issues.ndjson", "summary.json"];
const outputs = ["inputs.ndjson", "proposals.ndjson", "conflicts.ndjson", "outside-snapshot.ndjson"];

function hashes(dir: string, names: string[]) {
  return Object.fromEntries(names.map((name) => [name, digest(join(dir, name))]));
}

// Compare the exact writer format, including key order, all sidecars, raw
// decimal strings inside resource bodies, and the final newline. Keep only
// the running digests instead of a second copy of the conversion.
function stream() {
  const hash = createHash("sha256");
  let count = 0;
  return {
    add(row: unknown) {
      hash.update(JSON.stringify(row) + "\n");
      count++;
    },
    get count() {
      return count;
    },
    finish: () => hash.digest("hex"),
  };
}

function count(counts: Record<string, number>, key: string) {
  counts[key] = (counts[key] ?? 0) + 1;
}

export function checkPacket(
  heads: string, packet: string, reviewDir: string, reviewedSummarySHA256: string,
  earlier?: EarlierPlacements,
  intake?: Parameters<typeof stageResources>[4]["outsideSnapshot"]
) {
  const path = join(packet, "summary.json");
  const bytes = readFileSync(path);
  if (createHash("sha256").update(bytes).digest("hex") !== reviewedSummarySHA256)
    throw Error("Unexpected conversion summary digest");
  const summary = JSON.parse(bytes.toString("utf8"));
  if ("supplementalHomes" in summary || !Number.isSafeInteger(summary.heads) || summary.heads <= 0)
    throw Error("Expected the original public snapshot");
  function checkFiles() {
    if (
      digest(path) !== reviewedSummarySHA256 ||
      !same(hashes(reviewDir, reviewFiles), summary.packet) ||
      !same(hashes(packet, outputs), summary.files)
    )
      throw Error("Changed review or conversion files");
  }
  checkFiles();
  const read = (name: string) => JSON.parse(readFileSync(join(reviewDir, name), "utf8"));
  const source: ReturnType<typeof inventory> = read("inventory.json");
  const review: Review = read("review.json");
  const totals = read("summary.json");
  const rebuilt = inventory(
    source.units.map(({ path, name }) => ({ path, name })),
    source.spaces
  );
  const { issue, ...units } = prepareUnits(rebuilt, review);
  if (
    !review.sources?.length ||
    !same(JSON.parse(JSON.stringify(rebuilt)), source) ||
    !same(read("units.json"), units) ||
    totals.reviewedOrganizations !== units.organizations.length ||
    totals.reviewedHomes !== units.homes.length ||
    totals.pendingPaths !== units.pendingPaths.length ||
    totals.directoryUnits !== source.units.length ||
    totals.spaces !== source.spaces.length ||
    totals.codes !== source.codes.length
  )
    throw Error("Reviewed unit inventory mismatch");

  let issues = 0;
  const statuses = {},
    perProject = {};
  function* mappings() {
    for (const row of records(join(reviewDir, "issues.ndjson"))) {
      const project = row.key.split("-")[0];
      const expected = issue(
        { key: row.key, project, work_group: row.values, updated_at: row.updated },
        row.jiraId
      );
      if (JSON.stringify(expected) !== JSON.stringify(row)) throw Error("Reviewed issue mapping mismatch");
      count(statuses, row.status);
      count(perProject, project);
      issues++;
      yield row;
    }
  }
  const inputs = stream(),
    proposals = stream(),
    conflicts = stream(),
    outside = stream();
  const proposed: Record<string, number> = {},
    held = {};
  const receipts = stageResources(source, review, () => records(heads), mappings(), {
    earlier,
    propose(row) {
      proposals.add(row);
      count(proposed, row.key.split("/")[0]);
    },
    hold(row) {
      conflicts.add(row);
      count(held, row.reason);
    },
    outsideSnapshot(subject, row, reason) {
      intake?.(subject, row, reason);
      outside.add({ subject });
    },
  });
  for (const receipt of receipts) inputs.add(receipt);
  if (
    issues !== totals.issues ||
    !same(statuses, totals.statuses) ||
    !same(perProject, totals.perProject) ||
    inputs.count !== summary.heads ||
    outside.count !== summary.outsideSnapshot ||
    !same(held, summary.conflicts) ||
    !same(proposed, summary.proposed)
  )
    throw Error("Conversion counts differ from replay");
  const files: Record<string, string> = {
    "inputs.ndjson": inputs.finish(),
    "proposals.ndjson": proposals.finish(),
    "conflicts.ndjson": conflicts.finish(),
    "outside-snapshot.ndjson": outside.finish(),
  };
  if (!same(files, summary.files)) throw Error("Conversion records differ from replay");
  checkFiles();
  // Pass the replayed values directly to the loader. Never reopen summary.json
  // to decide which hashes to trust after verification.
  return { heads: inputs.count, proposed, files };
}
