// Offline, protected migration preview. Never connects to a Stoke service.
import { Database } from "bun:sqlite";
import { FHIR_STATES } from "../src/workflow/hl7";
import { isDeepStrictEqual as same } from "node:util";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { JiraAccounts } from "../src/port/jiraAccounts";
import { jiraSelection } from "../src/port/jiraExport";
import { checkedRevision } from "../src/port/communityRefresh";
import { slug } from "../src/workflow/replay";
import { inventory, prepareUnits, projects, reviewHash, type Review } from "../src/port/communityOrganizations";

// jiraSelection invokes observe only on raw search rows from the same
// snapshot, key and modification time. Only retain requested raw witnesses
// in memory. Conflicting histories cannot be resolved by input order.
export class IssueIds extends JiraAccounts {
  private byKey = new Map<string, string | null>();
  private byId = new Map<string, string | null>();
  private matches = new Map<string, any>();
  constructor(private wanted?: ReadonlySet<string>) { super(); }
  override observe(raw: any) {
    const { key, id } = raw;
    if (this.wanted?.has(key)) {
      const prior = this.matches.get(key);
      this.matches.set(key, prior === undefined || same(prior, raw) ? raw : null);
    }
    if (typeof id !== "string" || !/^[0-9]+$/.test(id)) {
      this.byKey.set(key, null);
      return;
    }
    this.byKey.set(key, !this.byKey.has(key) || this.byKey.get(key) === id ? id : null);
    this.byId.set(id, !this.byId.has(id) || this.byId.get(id) === key ? key : null);
  }
  get(key: string) {
    const id = this.byKey.get(key);
    return id && this.byId.get(id) === key ? id : undefined;
  }
  witness(key: string) {
    return this.get(key) && this.matches.get(key);
  }
}

// Exceptional assignments and dispositions must still be supported by the
// same unrestricted source revision. They never alter the workflow itself.
function verifyReviewedIssues(db: Database, review: Review,
  ids: IssueIds, selected: Map<string, any>, plan: ReturnType<typeof prepareUnits>) {
  const read = db.query<{ data: string }, [string]>("select data from issues where key=?");
  const finals = review.historyOnly?.issues.flatMap(i => i.finalStatus ? [{ ...i, ...i.finalStatus }] : []) ?? [];
  for (const decision of [...finals, ...review.issueRoutes ?? []]) {
    const { key, jiraId, updated, code, state } = decision;
    const label = "unit" in decision ? "issue route" : "final status";
    const raw = ids.witness(key);
    const row = selected.get(key);
    if (!raw || !row || ids.get(key) !== jiraId || row.updated_at !== updated ||
        !same(row.work_group, [code]) || reviewHash(raw) !== decision.rawSHA256)
      throw Error("Invalid or stale " + label + " evidence");
    const doc = JSON.parse(read.get(key)!.data);
    const { fields, history } = checkedRevision({ doc, raw }, plan.issue(row, jiraId));
    const last = history.flatMap(h => h.items).findLast(i => i.field?.toLowerCase() === "status");
    const expected = FHIR_STATES.find(s => s.code === state)!;
    if (reviewHash(doc) !== decision.docSHA256 || !same(fields.customfield_11400, [code]) ||
        fields.status?.statusCategory?.key !== expected.category || doc.status_category !== expected.category ||
        fields.status.name !== doc.status || last?.toString !== doc.status || doc.status !== expected.name ||
        (fields.resolution?.name ?? null) !== (doc.resolution ?? null) ||
        (doc.resolution == null ? null : slug(doc.resolution)) !== decision.resolution)
      throw Error("Invalid or inconsistent " + label + " evidence");
  }
}

// Names and space keys can remain unchanged after a merger. When a
// review cites wiki evidence, require every claimed home and each supporting
// page to be the same included revision in this very export.
function verifyPages(db: Database, review: Review) {
  if (review.sources === undefined) return; // older name-only rehearsal packets
  if (!Array.isArray(review.sources)) throw Error("Invalid or missing wiki evidence");
  const homes = new Set(review.units.flatMap((u) => (u.home ? [u.home] : [])));
  const seen = new Set<string>();
  const lookup = db.query(
    `select 1 from pages p join spaces s on s.space_key = p.space_key
     where p.id=? and p.space_key=? and p.version_number=? and p.content_hash=?
       and (p.id=s.homepage_id)=? and p.is_deleted=0
       and s.space_type='global' and s.space_status='current'
       and s.default_included=1 and s.excluded_reason is null and s.page_count>0`
  );
  for (const item of review.sources) {
    if (
      !item ||
      typeof item.page !== "string" ||
      !/^[1-9][0-9]*$/.test(item.page) ||
      seen.has(item.page) ||
      typeof item.space !== "string" ||
      !Number.isSafeInteger(item.version) ||
      item.version < 1 ||
      typeof item.hash !== "string" ||
      !/^[0-9a-f]{64}$/.test(item.hash) ||
      typeof item.isHome !== "boolean" ||
      !lookup.get(item.page, item.space, item.version, item.hash, Number(item.isHome))
    )
      throw Error("Invalid or stale wiki evidence");
    seen.add(item.page);
    if (item.isHome) homes.delete(item.space);
  }
  if (homes.size) throw Error("Invalid or missing home evidence");
}

export function preview(rootPath: string, path: string, run: string, reviewPath?: string) {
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
    throw Error("Use a new run name and a private directory outside the repository");
  const output = join(root, run);
  const write = (name: string, data: unknown) =>
    writeFileSync(join(output, name + ".json"), JSON.stringify(data, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  const review = reviewPath ? JSON.parse(readFileSync(reviewPath, "utf8")) : undefined;
  const db = new Database(path, { readonly: true });
  try {
    mkdirSync(output, { mode: 0o700 });
    try {
      return db.transaction(() => {
        const source = inventory(
          db
            .query<{ path: string; name: string }, []>("select path, name from directory_units order by path")
            .all(),
          db
            .query<{ key: string; name: string }, []>(
              `select space_key as key, name from spaces where space_type='global'
             and space_status='current' and default_included=1 and excluded_reason is null
             and page_count>0 order by space_key`
            )
            .all()
        );
        if (!source.units.length || !source.spaces.length) throw Error("Incomplete unit or space export");
        const plan = prepareUnits(source, review);
        if (review) verifyPages(db, review);
        const { issue, ...records } = plan;
        write("inventory", source);
        write("units", records);
        if (review !== undefined) write("review", review);
        const evidence = new Set((review as Review | undefined)?.historyOnly?.issues.filter(i => i.finalStatus).map(i => i.key));
        for (const route of review?.issueRoutes ?? []) evidence.add(route.key);
        const ids = new IssueIds(evidence.size ? evidence : undefined);
        const jira = jiraSelection(ids, "placement");
        // Legacy exports missing restriction evidence are unsuitable here.
        db.query("select key from restricted limit 1").get();
        if (!db.query("select 1 from raw where kind='search' limit 1").get())
          throw Error("Missing raw search evidence");
        jira.include(db, new Set(projects));
        if (evidence.size) verifyReviewedIssues(db, review, ids, jira.byKey, plan);
        const statuses: Record<string, number> = {};
        const perProject: Record<string, number> = {};
        const routes: Record<string, number> = {};
        let homeCandidates = 0;
        const codes = new Map(source.codes.map((c) => [c.code, c]));
        const fd = openSync(join(output, "issues.ndjson"), "wx", 0o600);
        try {
          for (const [key, d] of jira.byKey) {
            const row = issue(d, ids.get(key));
            statuses[row.status] = (statuses[row.status] ?? 0) + 1;
            perProject[d.project] = (perProject[d.project] ?? 0) + 1;
            const candidate = row.values.length === 1 && codes.get(row.values[0]);
            if (candidate) {
              const route = d.project + "/" + candidate.code;
              routes[route] = (routes[route] ?? 0) + 1;
              if (candidate.home) homeCandidates++;
            }
            writeFileSync(fd, JSON.stringify(row) + "\n");
          }
        } finally {
          closeSync(fd);
        }
        write("routeCounts", routes);
        const totals = {
          directoryUnits: source.units.length,
          spaces: source.spaces.length,
          codes: source.codes.length,
          codesWithDirectoryMatch: source.codes.filter((c) => c.paths.length).length,
          codesWithHomeCandidate: source.codes.filter((c) => c.home).length,
          reviewedOrganizations: records.organizations.length,
          reviewedHomes: records.homes.length,
          pendingPaths: records.pendingPaths.length,
          issues: jira.byKey.size,
          excludedKeys: jira.excluded.size,
          issuesWithHomeCandidate: homeCandidates,
          perProject,
          statuses,
        };
        // A packet is complete only when this final receipt exists.
        write("summary", totals);
        return totals;
      })();
    } catch (error) {
      rmSync(output, { recursive: true, force: true });
      throw error;
    }
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  process.umask(0o077);
  const [, , root, db, run, review, ...extra] = process.argv;
  if (!root || !db || !run || extra.length)
    throw Error("Expected private root, community.db, fresh run name and optional review.json");
  try {
    console.log(JSON.stringify(preview(root, db, run, review), null, 2));
  } catch (error) {
    // Never print source JSON, identifiers or paths from a parsing or I/O error.
    const message = error instanceof Error && error.message;
    console.error(
      message &&
        /^(Invalid or |Duplicate or |Unknown, |Required home |Missing or cyclic |Use a new run |Incomplete unit |Missing raw search )/.test(
          message
        )
        ? message
        : "Preview failed. Check private inputs, export schema and output directory."
    );
    process.exitCode = 1;
  }
}
