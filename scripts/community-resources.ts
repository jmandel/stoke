// Replay a reviewed packet against its frozen export before joining it to
// public resource heads. No database credentials, FHIR client or write path.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, openSync, readSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { stageResources, type Head } from "../src/port/communityResources";
import { preview } from "./community-organizations";

function* chunks(path: string) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      yield buffer.subarray(0, n);
    }
  } finally {
    closeSync(fd);
  }
}

export function digest(path: string) {
  const hash = createHash("sha256");
  for (const bytes of chunks(path)) hash.update(bytes);
  return hash.digest("hex");
}

export function* records(path: string) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  for (const bytes of chunks(path)) {
    const lines = (pending + decoder.decode(bytes, { stream: true })).split("\n");
    pending = lines.pop()!;
    for (const line of lines) yield JSON.parse(line);
  }
  pending += decoder.decode();
  if (pending) yield JSON.parse(pending);
}

export function sink(path: string) {
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  let buffer = "";
  function flush() {
    if (buffer) appendFileSync(path, buffer);
    buffer = "";
  }
  return {
    add(row: unknown) {
      buffer += JSON.stringify(row) + "\n";
      if (buffer.length >= 1024 * 1024) flush();
    },
    finish() {
      flush();
      return digest(path);
    },
  };
}

export function rehearse(rootPath: string, db: string, packet: string, snapshot: string, run: string, additionalPath?: string) {
  const root = realpathSync(rootPath);
  const stat = statSync(root);
  const repo = realpathSync(join(import.meta.dir, ".."));
  if (
    root === repo ||
    root.startsWith(repo + sep) ||
    !stat.isDirectory() ||
    stat.mode & 0o077 ||
    stat.uid !== process.getuid?.() ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(run)
  )
    throw Error("Expected a private output directory and fresh run name");
  const out = join(root, run);
  mkdirSync(out, { mode: 0o700 });
  try {
    const read = (name: string) => JSON.parse(readFileSync(join(out, "check", name + ".json"), "utf8"));
    const reviewPath = join(packet, "review.json");
    if (!JSON.parse(readFileSync(reviewPath, "utf8")).sources?.length)
      throw Error("Required wiki evidence missing");
    const original = ["review.json", "inventory.json", "issues.ndjson", "units.json", "summary.json"];
    const hashes = Object.fromEntries(original.map((name) => [name, digest(join(packet, name))]));
    preview(out, db, "check", reviewPath);
    if (original.some((name) => hashes[name] !== digest(join(out, "check", name))))
      throw Error("Source packet changed");
    const proposals = sink(join(out, "proposals.ndjson"));
    const conflicts = sink(join(out, "conflicts.ndjson"));
    const inputs = sink(join(out, "inputs.ndjson"));
    const outside = sink(join(out, "outside-snapshot.ndjson"));
    let outsideSnapshot = 0;
    const proposed: Record<string, number> = {};
    const held: Record<string, number> = {};
    const review = read("review");
    const additional: Head[] = [];
    const homeHash = additionalPath ? digest(additionalPath) : undefined;
    if (additionalPath) {
      for (const row of records(additionalPath)) {
        if (additional.length >= review.units.length) throw Error("Expected only reviewed supplemental home Groups");
        additional.push(row);
      }
      if (!additional.length || homeHash !== digest(additionalPath))
        throw Error("Snapshot changed or empty supplemental home file");
    }
    const receipts = stageResources(
      read("inventory"), review, (): Iterable<Head> => records(snapshot),
      records(join(out, "check", "issues.ndjson")), {
        outsideSnapshot(subject) {
          outsideSnapshot++;
          outside.add({ subject });
        },
        propose(row) {
          const type = row.key.split("/")[0];
          proposed[type] = (proposed[type] ?? 0) + 1;
          proposals.add(row);
        },
        hold(row) {
          held[row.reason] = (held[row.reason] ?? 0) + 1;
          conflicts.add(row);
        },
      }, additional
    );
    let heads = 0;
    for (const receipt of receipts) {
      inputs.add(receipt);
      heads++;
    }
    rmSync(join(out, "check"), { recursive: true });
    const files = {
      "proposals.ndjson": proposals.finish(),
      "conflicts.ndjson": conflicts.finish(),
      "inputs.ndjson": inputs.finish(),
      "outside-snapshot.ndjson": outside.finish(),
    };
    const totals = {
      purpose: "Offline proposals only. No approval, assignment or access changes.",
      heads,
      outsideSnapshot,
      ...(homeHash && { supplementalHomes: { count: additional.length, sha256: homeHash } }),
      proposed,
      conflicts: held,
    };
    writeFileSync(
      join(out, "summary.json"),
      JSON.stringify({ ...totals, packet: hashes, files }, null, 2) + "\n",
      { flag: "wx", mode: 0o600 }
    );
    return totals;
  } catch (error) {
    rmSync(out, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  process.umask(0o077);
  const [, , root, db, packet, heads, run, ...extra] = process.argv;
  if (!root || !db || !packet || !heads || !run || (extra.length && (extra.length !== 2 || extra[0] !== "--additional-homes" || !extra[1])))
    throw Error(
      "Expected private root, frozen community.db, reviewed packet directory, heads.ndjson and a fresh run name, optionally --additional-homes groups.ndjson"
    );
  try {
    console.log(JSON.stringify(rehearse(root, db, packet, heads, run, extra[1]), null, 2));
  } catch (error) {
    console.error(
      error instanceof Error &&
        /^(Expected a private|Expected unique|Expected only reviewed|Snapshot changed|Source packet changed|Required wiki|Ambiguous or invalid)/.test(
          error.message
        )
        ? error.message
        : "Rehearsal failed. Check source evidence, snapshot and output directory."
    );
    process.exitCode = 1;
  }
}
