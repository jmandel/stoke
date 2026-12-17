// Read only frozen public inputs. A name collision is a review queue, never a binding.
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { directoryIndex, emptyFilters, type Data } from "../client/communityDirectory";
import { SYS_ISSUE_KEY, type User } from "../src/model";
import type { Head } from "../src/port/communityResources";
import { digest, records } from "./community-resources";

const compact = (s: string) =>
  s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
const id = /^[A-Za-z0-9.-]{1,64}$/;
const empty = () => ({ reports: 0, messages: 0, pages: 0, assigned: 0, agents: 0 });
type Metric = keyof ReturnType<typeof empty>;
const activity = () => ({ ...empty(), examples: {} as Partial<Record<Metric, string>> });
const contributed = (a: ReturnType<typeof empty>) => a.reports + a.messages + a.pages;

// Evidence to inspect first, not confidence that any two identities match.
const tiers = [
  "office", "multipleContributors", "directory", "workspace", "officeOnly", "agentOnly", "assignmentOnly", "quiet",
];
function priority(row: { contributors: number; offices: number; directory: boolean; agents: number; assigned: number }) {
  if (row.contributors && row.offices) return "office";
  if (row.contributors > 1) return "multipleContributors";
  if (row.contributors) return row.directory ? "directory" : "workspace";
  if (row.offices) return "officeOnly";
  if (row.agents) return "agentOnly";
  return row.assigned ? "assignmentOnly" : "quiet";
}

export function auditDuplicates(people: User[], data: Data, heads: Iterable<Head>) {
  const users = new Map(people.map((p) => [p.id, p]));
  if (
    !users.size ||
    users.size !== people.length ||
    people.some((p) => typeof p.id !== "string" || !id.test(p.id) || !p.name?.trim())
  )
    throw Error("Expected unique named accounts");
  const linked = new Map<string, string>();
  for (const r of [...data.entries, ...data.roles]) {
    if ("phone" in r || "email" in r || !r.id) throw Error("Expected public directory rows");
    if (!r.profile) continue;
    if (
      ("kind" in r && r.kind !== "Person") ||
      !id.test(r.profile) ||
      (!users.has(r.profile) && !r.profile.startsWith("leader-")) ||
      (linked.has(r.id) && linked.get(r.id) !== r.profile)
    )
      throw Error("Conflicting or missing public profile");
    linked.set(r.id, r.profile);
  }
  // Count every recorded actor in the private audit, even when a reviewed
  // profile link combines their rows in the public directory view.
  const { visible, groups } = directoryIndex(users, {entries:data.entries, roles:data.roles}).search("", emptyFilters);
  const counts = new Map(people.map((p) => [p.id, activity()]));
  const status = new Map<string, "active" | "inactive" | "unspecified">();
  const seen = new Set<string>();
  const coverage = { resources: empty(), matched: empty(), outsideDirectory: empty(), missingOrOther: empty() };
  for (const row of heads) {
    const resource = JSON.parse(row.body);
    if (
      row.scope !== "public" ||
      !Number.isSafeInteger(row.version) ||
      row.version < 1 ||
      typeof resource.id !== "string" ||
      !id.test(resource.id) ||
      resource.resourceType + "/" + resource.id !== row.key ||
      seen.has(row.key)
    )
      throw Error("Expected unique public current heads");
    seen.add(row.key);
    const record = (metric: Metric, refs: any[]) => {
      coverage.resources[metric]++;
      const ids = new Set<string>();
      for (const ref of refs) {
        const account = /^Practitioner\/([A-Za-z0-9.-]{1,64})$/.exec(ref?.reference)?.[1];
        if (account) ids.add(account);
      }
      if (!ids.size) coverage.missingOrOther[metric]++;
      for (const account of ids) {
        const tally = counts.get(account);
        if (!tally) {
          coverage.outsideDirectory[metric]++;
          continue;
        }
        coverage.matched[metric]++;
        tally[metric]++;
        const prior = tally.examples[metric];
        if (!prior || row.key < prior) tally.examples[metric] = row.key;
      }
    };
    switch (resource.resourceType) {
      case "Practitioner":
        status.set(
          resource.id,
          resource.active === false ? "inactive" : resource.active === true ? "active" : "unspecified",
        );
        break;
      case "Provenance":
        record(
          "agents",
          (resource.agent ?? []).map((a: any) => a.who),
        );
        break;
      case "Task":
        if (!resource.identifier?.some((i: any) => i.system === SYS_ISSUE_KEY && i.value)) break;
        record("reports", [resource.requester]);
        record("assigned", [resource.owner]);
        break;
      case "Composition":
        record("pages", resource.author ?? []);
        break;
      case "Communication":
        record("messages", [resource.sender]);
        break;
      default:
        throw Error("Unexpected resource type");
    }
  }
  if (
    !coverage.resources.reports ||
    !coverage.resources.pages ||
    !coverage.resources.messages ||
    !coverage.resources.agents
  )
    throw Error("Expected issues, pages, communications and provenance");
  if (people.some((p) => !status.has(p.id))) throw Error("Directory account absent from frozen heads");

  const members = visible.map((p) => ({
    key: p.key,
    listings: p.listings.length,
    offices: p.roles.length,
    account: !!p.user,
    state: p.user ? status.get(p.user.id) : undefined,
    display: p.name.toLowerCase(),
    ...((p.user && counts.get(p.user.id)) || activity()),
  }));
  type Member = (typeof members)[number];
  const order = (a: Omit<Member, "display">, b: Omit<Member, "display">) =>
    contributed(b) - contributed(a) ||
    b.agents - a.agents ||
    b.assigned - a.assigned ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  // The private reviewer can look up the participant key in the exact supplied
  // snapshot. Avoid duplicating names, office details and resource bodies.
  const details = ({ display, ...rest }: Member) => rest;
  const buckets = new Map<string, Member[]>();
  const unknown: Member[] = [];
  for (const person of members) {
    if (person.display === "unknown") {
      unknown.push(person);
      continue;
    }
    const key = compact(person.display);
    if (!key || person.display === "name unavailable") continue;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(person);
  }
  const duplicates = [...buckets.values()]
    .filter((rows) => rows.length > 1)
    .map((rows) => {
      const accounts = rows.filter((r) => r.account).length;
      const contributors = rows.filter((r) => contributed(r)).length;
      const offices = rows.filter((r) => r.offices).length;
      const contributions = rows.reduce((n, r) => n + contributed(r), 0);
      const agents = rows.reduce((n, r) => n + r.agents, 0);
      const assigned = rows.reduce((n, r) => n + r.assigned, 0);
      const directory = rows.some((r) => r.listings || r.offices);
      const tier = priority({ contributors, offices, directory, agents, assigned });
      const labels = new Set(rows.map((r) => r.display));
      const exactGroups = [...labels].filter((label) => rows.filter((r) => r.display === label).length > 1).length;
      return {
        tier,
        accounts,
        contributors,
        offices,
        contributions,
        agents,
        assigned,
        exactGroups,
        exactExtras: rows.length - labels.size,
        members: rows.sort(order).map(details),
      };
    });
  duplicates.sort(
    (a, b) =>
      tiers.indexOf(a.tier) - tiers.indexOf(b.tier) ||
      b.contributions - a.contributions ||
      b.agents - a.agents ||
      b.assigned - a.assigned ||
      order(a.members[0], b.members[0]),
  );
  const summary = {
    people: members.length,
    accounts: users.size,
    practitioners: status.size,
    organizations: groups.length,
    coverage,
    unknown: {
      rows: unknown.length,
      accounts: unknown.filter((r) => r.account).length,
      contributors: unknown.filter((r) => contributed(r)).length,
      inactive: unknown.filter((r) => r.state === "inactive").length,
      agentOnly: unknown.filter((r) => !contributed(r) && r.agents).length,
      assignmentOnly: unknown.filter((r) => !contributed(r) && !r.agents && r.assigned).length,
      quiet: unknown.filter((r) => !contributed(r) && !r.agents && !r.assigned).length,
      counts: unknown.reduce((a, p) => {
        for (const field of Object.keys(a) as Metric[]) a[field] += p[field];
        return a;
      }, empty()),
    },
    duplicateGroups: duplicates.length,
    exactGroups: duplicates.reduce((n, row) => n + row.exactGroups, 0),
    singleAccountPair: duplicates.filter((r) => r.accounts === 1 && r.members.length === 2).length,
    alreadyLinked: duplicates.filter((r) => r.members.some((p) => p.account && (p.listings || p.offices))).length,
    multipleContributors: duplicates.filter((r) => r.contributors > 1).length,
    multipleContributorsWithOffice: duplicates.filter((r) => r.contributors > 1 && r.offices).length,
    exactExtras: duplicates.reduce((n, row) => n + row.exactExtras, 0),
    compactExtras: duplicates.reduce((n, row) => n + row.members.length - 1, 0),
    tiers: Object.fromEntries(
      tiers.map((tier) => {
        const rows = duplicates.filter((r) => r.tier === tier);
        return [
          tier,
          {
            groups: rows.length,
            members: rows.reduce((n, r) => n + r.members.length, 0),
            contributions: rows.reduce((n, r) => n + r.contributions, 0),
            agentReferences: rows.reduce((n, r) => n + r.agents, 0),
            assignments: rows.reduce((n, r) => n + r.assigned, 0),
          },
        ];
      }),
    ),
  };
  return { summary, duplicates, unknown: unknown.sort(order).map(details) };
}

export function run(rootPath: string, people: string, directory: string, heads: string, stem: string) {
  const root = realpathSync(rootPath);
  const repo = realpathSync(join(import.meta.dir, ".."));
  const stat = statSync(root);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    root === repo ||
    root.startsWith(repo + sep) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(stem)
  )
    throw Error("Expected a fresh name in a private directory outside the repository");
  const fingerprint = () => ({ people: digest(people), directory: digest(directory), heads: digest(heads) });
  const inputs = fingerprint();
  const report = auditDuplicates(
    JSON.parse(readFileSync(people, "utf8")),
    JSON.parse(readFileSync(directory, "utf8")),
    records(heads),
  );
  if (JSON.stringify(inputs) !== JSON.stringify(fingerprint())) throw Error("Inputs changed");
  writeFileSync(join(root, stem + ".json"), JSON.stringify({ inputs, ...report }, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  return report.summary;
}

if (import.meta.main) {
  process.umask(0o077);
  if (process.argv.length !== 7)
    throw Error("Expected private root, people.json, directory.json, heads.ndjson and a fresh stem");
  try {
    console.log(JSON.stringify(run(...(process.argv.slice(2) as Parameters<typeof run>)), null, 2));
  } catch {
    console.error("Could not audit public inputs. Check snapshots and private output path.");
    process.exitCode = 1;
  }
}
