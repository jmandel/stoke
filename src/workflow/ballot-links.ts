import { NS } from "../model";

// This projection uses only Jira Link changes. No ballot position, voter,
// current association or withdrawal can be inferred from these events.
const activity = NS + "/CodeSystem/jira-link-change";
const issueKey = "https://jira.hl7.org/browse";
const changeId = "https://jira.hl7.org/changelog";
export const ballotLinkTag = { system: NS + "/CodeSystem/import-kind", code: "jira-ballot-link" };
export interface BallotLink {
  issue: string;
  history: string;
  at: string;
  key: string;
  action: "add" | "remove";
}
export function* ballotLinks(issue: any, restricted: Set<string>): Generator<BallotLink> {
  if (!/^FHIR-\d+$/.test(issue.key) || restricted.has(issue.key)) return;
  for (const change of issue.changelog?.histories || []) {
    for (const item of change.items || []) {
      if (item.field !== "Link") continue;
      for (const side of ["fromString", "toString"] as const) {
        const key = /^This issue is voted on by (BALLOT-\d+)$/.exec(item[side])?.[1];
        if (!key || restricted.has(key)) continue;
        const history = String(change.id);
        if (!/^\d+$/.test(history)) throw Error("Expected a Jira history ID");
        yield {
          issue: issue.key,
          history,
          at: new Date(change.created).toISOString(),
          key,
          action: side === "fromString" ? "remove" : "add",
        };
      }
    }
  }
}

export function linkProvenance(link: BallotLink) {
  const { issue, history, at, key, action } = link;
  return {
    resourceType: "Provenance",
    id: ["jira", issue, history, key, action].join("-").toLowerCase(),
    meta: { tag: [ballotLinkTag] },
    target: [{ reference: "Task/jira-" + issue.toLowerCase() }],
    recorded: at,
    activity: {
      coding: [{ system: activity, code: action }],
      text: "Ballot link " + (action === "add" ? "added" : "removed"),
    },
    agent: [{ who: { display: "HL7 Jira" } }],
    entity: [
      { role: "source", what: { identifier: { system: changeId, value: history } } },
      { role: "source", what: { identifier: { system: issueKey, value: key } } },
    ],
  };
}
export function readBallotLink(r: any): BallotLink | undefined {
  const action = r.activity?.coding?.find((c: any) => c.system === activity)?.code;
  if (action !== "add" && action !== "remove") return;
  const value = (system: string) =>
    r.entity?.find((e: any) => e.what?.identifier?.system === system)?.what.identifier.value;
  const key = value(issueKey),
    history = value(changeId);
  const issue = /^Task\/jira-(fhir-\d+)(?:\/_history\/\d+)?$/.exec(r.target?.[0]?.reference)?.[1].toUpperCase();
  if (!issue || !/^BALLOT-\d+$/.test(key) || !/^\d+$/.test(history) || !r.recorded) return;
  return { issue, history, at: new Date(r.recorded).toISOString(), key, action };
}
