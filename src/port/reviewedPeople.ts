// Private, offline import input. Never read from an application request.
import { readFileSync } from "node:fs";
import { JiraAccounts, jiraAccountSystem, jiraHandleSystem } from "./jiraAccounts";
import { sourceKey } from "./reconciliation";
import { packetCredits, type Credits } from "./sourceCredits";
export type Binding = { key: string; target: string; targetName: string; names: string[]; handles: string[] };
const norm = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
export function attributionResolver(rows: Binding[], practitioners: any[], credits?: Credits) {
  const accounts = new Map(practitioners.map((p) => [p.id, p]));
  if (credits?.size && accounts.size !== practitioners.length) throw Error("Duplicate staged Practitioner");
  const refs = new Map<string, Binding>();
  const jiraHandles = new Map<string, [string, string]>();
  for (const row of rows) {
    if (refs.has(row.key)) throw Error("Duplicate source binding");
    refs.set(row.key, row);
    const [system, key] = JSON.parse(row.key);
    if (system === jiraAccountSystem || system === jiraHandleSystem) {
      for (const handle of row.handles) {
        const old = jiraHandles.get(handle.toLowerCase());
        if (old && sourceKey(...old) !== row.key) throw Error("Ambiguous reviewed Jira username");
        jiraHandles.set(handle.toLowerCase(), [system, key]);
      }
    }
  }
  function resolve(system: string, key: string, name?: string, handle?: string) {
    const row = refs.get(sourceKey(system, key));
    if (!row) throw Error("Unreviewed source identity. Refresh the private review packet before importing.");
    const person = accounts.get(row.target);
    if (!person || norm(person.name?.[0]?.text ?? "") !== norm(row.targetName))
      throw Error("Missing or changed Practitioner. Stage reserved identities first.");
    if (
      (name && !row.names.some((n) => norm(name) === norm(n))) ||
      (handle && !row.handles.some((h) => norm(handle) === norm(h)))
    )
      throw Error("Source account changed since review");
    return person;
  }
  function author(system: string, key: string, name?: string, handle?: string) {
    const original = resolve(system, key, name, handle);
    const credit = credits?.get(sourceKey(system, key));
    if (!credit) return original;
    const target = accounts.get(credit.to);
    if (credit.from !== original.id || !target || norm(target.name?.[0]?.text ?? "") !== norm(credit.name))
      throw Error("Missing or changed Practitioner for historical credit");
    return target;
  }
  // Confluence JQL references usernames without supplying a Jira account key.
  return Object.assign(resolve, {
    author,
    hasRepairs: credits !== undefined,
    hasSource(system: string, key: string) {
      return refs.has(sourceKey(system, key));
    },
    jiraMention(handle: string) {
      const id = jiraHandles.get(handle.toLowerCase());
      if (!id) throw Error("Unreviewed Jira mention");
      return resolve(...id, undefined, handle).id;
    },
  });
}
export function reviewedPeople(practitioners: any[]) {
  const path = process.env.STOKE_REVIEWED_PEOPLE;
  if (!path) return;
  if (process.env.STOKE_SPACES === "public")
    throw Error("Private identity bindings cannot be used for public exports");
  const bindings = JSON.parse(readFileSync(path, "utf8"));
  return attributionResolver(bindings, practitioners, packetCredits(path, bindings));
}

// Both historical authors and current actors pass through this adapter.
// A display-only attribution cannot claim a same-named login.
export function reviewedJira(
  resolve: ReturnType<typeof attributionResolver>,
  fallback: string,
  accounts = new JiraAccounts(),
) {
  return {
    fallback,
    id(user?: { username?: string | null; name?: string | null } | null): string | undefined {
      return user?.username
        ? resolve(...accounts.identity(user.username), user.name ?? undefined, user.username).id
        : undefined;
    },
    author(user?: { username?: string | null; name?: string | null } | null): string | undefined {
      return user?.username
        ? resolve.author(...accounts.identity(user.username), user.name ?? undefined, user.username).id
        : undefined;
    },
    comment(user: { username?: string | null; name?: string | null }, rawKey?: string): string | undefined {
      if (!user?.username) return;
      const [system,key] = accounts.identity(user.username);
      const original = resolve(system,key,user.name ?? undefined,user.username);
      const credited = resolve.author(system,key,user.name ?? undefined,user.username);
      if (credited.id !== original.id && (system !== jiraAccountSystem || rawKey !== key))
        throw Error("Source account changed since review: missing exact Jira comment key");
      return credited.id;
    },
    handle(username: string): string {
      const id = accounts.identity(username);
      return id[0] === jiraAccountSystem
        ? resolve(...id, undefined, username).id
        : resolve.jiraMention(username);
    },
  };
}
