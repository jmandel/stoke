// Offline-only. Do not load private directory observations into demo/public exports.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { communityRoles, type Listing, type Office, type RoleInput } from "../src/port/communityRoles";
import { inventory, prepareUnits, type Review } from "../src/port/communityOrganizations";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
export function rehearse(
  rootPath: string,
  path: string,
  targets: string,
  packet: string,
  unitReview: string,
  run: string,
  declarations?: string,
) {
  const out = privateOutput(rootPath, run);
  return emitRoles(out, projectRoles(path, targets, packet, unitReview, declarations));
}

function privateOutput(rootPath: string, run: string) {
  const root = realpathSync(rootPath);
  const dir = statSync(root);
  const repo = realpathSync(join(import.meta.dir, ".."));
  if (
    root === repo ||
    root.startsWith(repo + sep) ||
    !dir.isDirectory() ||
    dir.mode & 0o077 ||
    dir.uid !== process.getuid?.() ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(run)
  )
    throw Error("Expected private output directory and fresh run name");
  return join(root, run);
}

// A sites-only run needs the reviewed person, issuer and member organization
// evidence, without requiring the separate home-space routing review.
export function projectRoles(
  path: string,
  targets: string,
  packet: string,
  unitReview?: string,
  declarations?: string,
) {
  const review: Review | undefined = unitReview === undefined ? undefined : read(unitReview);
  const db = new Database(path, { readonly: true });
  const snapshot = () => {
    if (unitReview !== undefined) {
      if (!review) throw Error("Missing unit review");
      const evidence = inventory(
        db
          .query<{ path: string; name: string }, []>("select path, name from directory_units order by path")
          .all(),
        db
          .query<{ key: string; name: string }, []>(
            `select space_key as key, name from spaces where space_type='global'
          and space_status='current' and default_included=1 and excluded_reason is null
          and page_count>0 order by space_key`,
          )
          .all(),
      );
      prepareUnits(evidence, review);
    }
    const observed = db
      .query<{ observed: string }, []>(
        "select max(fetched_at) as observed from raw_items where kind='directory-source'",
      )
      .get()?.observed;
    const listings = db
      .query<Listing, []>(
        `select kind, affiliate_code, affiliate_name, source_id, given_name, family_name, organization_label
    from directory_entries order by position`,
      )
      .all();
    const offices = db
      .query<Office, []>(
        `select unit_path,contact_id,display,role,term_end from directory_roles
    order by unit_path,contact_id,role`,
      )
      .all();
    if (!observed || !listings.length || !offices.length) throw Error("Incomplete directory export");
    return { observed, listings, offices };
  };
  let source: ReturnType<typeof snapshot>;
  try {
    source = db.transaction(snapshot)();
  } finally {
    db.close();
  }
  const input: RoleInput = {
    ...source,
    units: review?.units ?? [],
    bindings: read(join(packet, "bindings.json")),
    practitioners: [
      ...read(targets).map(({ id, name }: { id: string; name: string }) => ({
        id,
        name: [{ text: name }],
      })),
      ...read(join(packet, "reserved.json")),
    ],
    declarations: declarations === undefined ? [] : read(declarations),
  };
  return { input, result: communityRoles(input) };
}

export function writeRoles(rootPath: string, run: string, projection: ReturnType<typeof projectRoles>) {
  return emitRoles(privateOutput(rootPath, run), projection);
}

function emitRoles(out: string, { input, result: { rows, held } }: ReturnType<typeof projectRoles>) {
  const ndjson = rows.map((r) => JSON.stringify(r.resource) + "\n").join("");
  const manifest = {
    observed: input.observed,
    inputHash: digest(JSON.stringify(input)),
    resourceHash: digest(ndjson),
    sources: rows.map(({ key, resource: r }) => ({ key, reference: r.resourceType + "/" + r.id })),
    held,
  };
  const resources = Object.groupBy(rows, ({ resource }) => String(resource.resourceType));
  const counts = <T>(o: Partial<Record<string, T[]>>) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v?.length]));
  const summary = {
    observed: input.observed,
    listings: input.listings.length,
    offices: input.offices.length,
    emitted: counts(resources),
    withTermEnd: rows.filter(
      (r) => r.resource.resourceType === "PractitionerRole" && r.resource.period?.end,
    ).length,
    held: counts(Object.groupBy(held, (r) => r.reason)),
    resourceHash: manifest.resourceHash,
  };
  mkdirSync(out, { mode: 0o700 });
  const write = (name: string, data: string) =>
    writeFileSync(join(out, name), data, { flag: "wx", mode: 0o600 });
  try {
    write("resources.ndjson", ndjson);
    write("private-manifest.json", JSON.stringify(manifest, null, 2) + "\n");
    write("summary.json", JSON.stringify(summary, null, 2) + "\n");
  } catch (e) {
    rmSync(out, { recursive: true, force: true });
    throw e;
  }
  return summary;
}
if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length < 6 || args.length > 7)
    throw Error("Usage: community-roles.ts PRIVATE_ROOT DB TARGETS PACKET UNIT_REVIEW RUN [DECLARATIONS]");
  try {
    console.log(JSON.stringify(rehearse(args[0], args[1], args[2], args[3], args[4], args[5], args[6])));
  } catch (e) {
    console.error(
      "Directory rehearsal failed.",
      e instanceof Error && /^[A-Za-z .-]+$/.test(e.message) ? e.message : "Check private inputs.",
    );
    process.exitCode = 1;
  }
}
