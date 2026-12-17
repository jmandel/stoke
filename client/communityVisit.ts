import { create } from "zustand";
import { go, useWorkspace } from "./workspace";

type Visit = { text: string; anchor?: { profile: string; group?: string; top: number } };

// Only the return position and private search text need per-tab state.
// Keep those behind an opaque key and recheck access on every visit.
const visits = create(() => new Map<string, Visit>());
useWorkspace.subscribe((next, prev) => {
  if (next.me !== prev.me) visits.setState(new Map(), true);
});

export function useCommunityVisit() {
  return visits((v) => v.get(history.state?.communityVisit));
}

export function rememberCommunity(visit: Visit) {
  const key = history.state?.communityVisit ?? crypto.randomUUID();
  if (!history.state?.communityVisit) history.replaceState({ ...history.state, communityVisit: key }, "");
  const next = new Map(visits.getState());
  next.delete(key);
  next.set(key, visit);
  if (next.size > 30) next.delete(next.keys().next().value!);
  visits.setState(next, true);
  return key;
}

function plainClick(e: React.MouseEvent) {
  return !(e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey);
}

export function openCommunityProfile(
  e: React.MouseEvent<HTMLAnchorElement>,
  text: string,
  profile: string,
  group?: string,
) {
  if (!plainClick(e)) return;
  e.preventDefault();
  const top = e.currentTarget.getBoundingClientRect().top;
  const fromCommunity = rememberCommunity({ text, anchor: { profile, group, top } });
  go(e.currentTarget.href);
  history.replaceState({ ...history.state, fromCommunity }, "");
}

export function returnToCommunity(e: React.MouseEvent) {
  if (!plainClick(e) || !visits.getState().has(history.state?.fromCommunity)) return;
  e.preventDefault();
  history.back();
}
