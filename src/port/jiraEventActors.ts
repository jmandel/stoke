import { authMethodExtension, CS_AUTH_METHOD, EXT_AUTH_METHOD } from "../agent/model";
import { participantSystem } from "../provenance";
import { JiraAccounts } from "./jiraAccounts";
import { sourceKey } from "./reconciliation";
import { reviewedJira } from "./reviewedPeople";
import type { attributionResolver } from "./reviewedPeople";

type Author = { username?: string | null; name?: string | null };
const totals = () => ({ linked: 0, displayOnly: 0, unknown: 0, blocked: 0 });

// Only replace the one source agent on newly constructed supplemental records.
// The issue, source event ID, audience, time and historical value are unchanged.
export function jiraEventActors(
  resolve: ReturnType<typeof attributionResolver>,
  accounts: JiraAccounts,
  mode: "strict" | "diagnostic"
) {
  const people = reviewedJira(resolve, "jira-unknown", accounts);
  const counts = { field: totals(), move: totals() };
  const blockers = { unreviewed: 0, ambiguous: 0, invalidBinding: 0 };
  const pending = new Set<string>();
  const identities = new Map<string, Set<string>>();
  function attribute(kind: keyof typeof counts, resource: any, author?: Author | null) {
    const name = author?.name?.trim();
    // Never publish usernames or infer a binding from the source's display alone.
    const display =
      name && name.toLowerCase() !== author?.username?.trim().toLowerCase() && !/@|%40/.test(name)
        ? name
        : undefined;
    const t = counts[kind];
    if (!author?.username) {
      if (display) t.displayOnly++;
      else t.unknown++;
      resource.agent = [{ who: { display: display || "HL7 Jira" } }];
      return;
    }
    let id: string | undefined;
    let identity: [string, string] | undefined;
    try {
      identity = accounts.identity(author.username);
      id = people.author(author);
      if (!id || !/^[a-zA-Z0-9.-]{1,64}$/.test(id) || /^(?:u-|sim-|jira-unknown$)/.test(id))
        throw Error("Invalid reviewed Practitioner for Jira event");
    } catch (error) {
      // Only the offline diagnostic may continue past a blocked attribution.
      if (mode === "strict") throw error;
      t.blocked++;
      if (!identity) blockers.ambiguous++;
      else if (resolve.hasSource(...identity)) blockers.invalidBinding++;
      else {
        blockers.unreviewed++;
        pending.add(sourceKey(...identity));
      }
      return;
    }
    const key = sourceKey(...identity);
    if (!identities.has(id)) identities.set(id, new Set());
    identities.get(id)!.add(key);
    t.linked++;
    resource.agent = [
      {
        extension: [authMethodExtension("import")],
        type: { coding: [{ system: participantSystem, code: "author", display: "Author" }] },
        who: { reference: "Practitioner/" + id, display: display || "Jira account" },
      },
    ];
  }
  function report() {
    const sources = [...identities.values()];
    return {
      ...counts,
      blockers,
      unreviewedAccounts: pending.size,
      practitioners: identities.size,
      accounts: sources.reduce((n, s) => n + s.size, 0),
      mergedPractitioners: sources.filter((s) => s.size > 1).length,
    };
  }
  return { attribute, report };
}

// Compare attribution separately from the historic field/move readers. Neither
// a changed binding nor a missing import marker can silently pass a refresh.
export function sameEventActor(stored: any, expected: any) {
  if (stored?.agent?.length !== 1 || expected?.agent?.length !== 1) return false;
  const [a] = stored.agent,
    [b] = expected.agent;
  if (!a?.who || a.who.reference !== b.who.reference || a.who.display !== b.who.display) return false;
  if (!b.who.reference) return !a.who.identifier;
  return (
    !a.who.identifier &&
    a.type?.coding?.some((c: any) => c.system === participantSystem && c.code === "author") === true &&
    a.extension?.some(
      (e: any) =>
        e.url === EXT_AUTH_METHOD &&
        e.valueCoding?.system === CS_AUTH_METHOD &&
        e.valueCoding?.code === "import"
    ) === true
  );
}
