// Proposals have no action or reviewer. Never pass this output to a decision writer.
import { Database } from "bun:sqlite";
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { overlap } from "../src/port/communityOverlap";
import type { Listing } from "../src/port/communityOverlap";
import type { Review } from "../src/port/reconciliation";

export function propose(rootPath: string, snapshot: string, people: string, packet: string, output: string) {
  const root = realpathSync(rootPath);
  const repo = realpathSync(join(import.meta.dir, ".."));
  const privatePath = (path: string) => {
    const stat = statSync(path);
    if (stat.uid !== process.getuid?.() || stat.mode & 0o077) throw Error("Private path required");
  };
  if (
    root === repo ||
    root.startsWith(repo + sep) ||
    ![packet, output].every((s) => /^[a-z0-9][a-z0-9_-]*$/i.test(s))
  )
    throw Error("Invalid run path");
  privatePath(root);
  const input = join(root, packet);
  if (realpathSync(input) !== input) throw Error("Unexpected packet path");
  privatePath(input);
  const read = (name: string) => JSON.parse(readFileSync(join(input, name + ".json"), "utf8"));
  const counts = read("counts");
  const rows: Review[] = [...read("pending"), ...read("held"), ...read("resolved")];
  const statuses = new Map<string, number>();
  for (const r of rows) statuses.set(r.status, (statuses.get(r.status) ?? 0) + 1);
  if (Object.keys(counts).length !== statuses.size || [...statuses].some(([k, v]) => counts[k] !== v))
    throw Error("Incomplete packet");
  const targets = JSON.parse(readFileSync(people, "utf8"));
  const db = new Database(snapshot, { readonly: true });
  let listings: Listing[];
  try {
    listings = db
      .query<Listing, []>(
        `select e.kind,e.affiliate_code affiliate,e.source_id id,
        trim(coalesce(e.given_name,'')||' '||coalesce(e.family_name,'')) name,c.email
      from directory_entries e left join directory_contacts c using(position)`
      )
      .all();
  } finally {
    db.close();
  }
  const proposals = overlap(targets, rows, listings);
  writeFileSync(join(root, output + ".json"), JSON.stringify({ proposals }, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  const sources = proposals.flatMap((p) => p.sources);
  return {
    people: proposals.length,
    sources: sources.length,
    explicit: sources.filter((s) => s.explicit).length,
    weakAlternatives: sources.filter((s) => s.weakAlternative).length,
  };
}

if (import.meta.main) {
  process.umask(0o077);
  const [, , root, snapshot, people, packet, output, ...extra] = process.argv;
  if (!root || !snapshot || !people || !packet || !output || extra.length)
    throw Error("Expected private root, community.db, people.json, packet name and new output stem");
  try {
    console.log(JSON.stringify(propose(root, snapshot, people, packet, output)));
  } catch {
    console.error(
      "Proposal failed. Check the private directory, matching snapshot and packet, and unused output name."
    );
    process.exitCode = 1;
  }
}
