import type { Call, Owner } from "../src/calendar/types";

export type DemoLink = {
  id: number;
  owner: string;
  start: string;
  join?: string;
  invites?: { owner: string; list: string }[];
};
type Source = { id: number; group_id: number; start_et: string };
// Signed-in HTML, credentials and notes never enter the HAPI importer. Only
// two fields may supplement a date already verified against the public grid.
export function approvedLinks(
  rows: Source[],
  approved: Set<number>,
  links: DemoLink[]
) {
  const candidates = new Map<number, DemoLink>();
  for (const link of links) {
    if (!approved.has(link.id)) continue;
    if (candidates.has(link.id)) throw Error("Duplicate calendar detail");
    candidates.set(link.id, link);
  }
  const result = new Map<number, Pick<Call, "join" | "invites">>();
  for (const row of rows) {
    const entry = candidates.get(row.id);
    if (
      !entry ||
      entry.owner !== String(row.group_id) ||
      entry.start !== row.start_et
    )
      continue;
    const join =
      entry.join &&
      /^https:\/\/(?:[a-z0-9-]+\.)*zoom\.us\/j\/\d{9,11}$/.test(entry.join)
        ? entry.join
        : undefined;
    const invites: NonNullable<Call["invites"]> = [];
    for (const i of entry.invites ?? []) {
      if (
        !/^\d+$/.test(i.owner) ||
        i.owner === entry.owner ||
        !i.list ||
        i.list.length > 256 ||
        /(?:https?:|www\.|@|\b(?:password|passcode|pwd|pin)\b|\d{7,}|[<>\r\n])/i.test(
          i.list
        )
      )
        continue;
      if (!invites.some((x) => x.owner === i.owner && x.list === i.list))
        invites.push({ owner: i.owner, list: i.list });
    }
    if (join || invites.length)
      result.set(row.id, {
        join,
        invites: invites.length ? invites : undefined,
      });
  }
  return result;
}

export function includeListLabels(
  owners: Map<string, Owner>,
  links: ReturnType<typeof approvedLinks>
) {
  for (const entry of links.values())
    for (const pair of entry.invites ?? []) {
      const owner = owners.get(pair.owner);
      if (owner && !owner.lists?.includes(pair.list))
        (owner.lists ??= []).push(pair.list);
    }
}
