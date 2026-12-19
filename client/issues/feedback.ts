import { useMemo } from "react";
import type { Tracker } from "../../src/model";
import type { FeedbackOption, FeedbackSet } from "../../src/workflow/feedback";
import { familySetFor, optionSystem } from "../../src/workflow/feedback";
import { read, all } from "../api";
import { useSnapshot } from "../useData";

// Suggestions only. A missing catalogue or retired key cannot replace a
// supplied value or prevent reporting feedback on an older publication.
function useFamily(id?: string) {
  const { data: family } = useSnapshot(id ? "ValueSet/" + id : "", (signal) =>
    read<FeedbackSet>("ValueSet/" + id, signal)
  );
  return family?.expansion?.contains ?? [];
}

function useDetails(ids: string[]) {
  const { data } = useSnapshot(ids.length ? "feedback-details/" + ids.join(",") : "", async (signal) => {
    const choices: FeedbackOption[] = [];
    for (let i = 0; i < ids.length; i += 40) {
      const path =
        "ValueSet?_id=" + encodeURIComponent(ids.slice(i, i + 40).join(",")) + "&_count=40&_elements=expansion";
      const sets = await all<FeedbackSet>(path, signal);
      for (const s of sets) choices.push(...(s.expansion?.contains ?? []));
    }
    return choices;
  });
  return data;
}

function catalogueId(tracker: Tracker | undefined, field: string) {
  const id = tracker?.fields.find(f => f.key === field)?.valueSet?.replace("{tracker}", tracker.key);
  return id && /^[A-Za-z0-9.-]{1,64}$/.test(id) && id !== "." && id !== ".." ? id : undefined;
}

const optionKey = (field: string) => field === "appliedforversion" ? "raisedinversion" : field;

// A retired value can still be a useful search term.
export function useSearchChoices(field: string, specs: Set<string>, tracker?: Tracker) {
  const key = optionKey(field);
  const scoped = ["raisedinversion", "relatedpages", "relatedartifacts"].includes(key);
  const family = useFamily(tracker ? catalogueId(tracker, field) : scoped || key === "specification" ? familySetFor() : undefined);
  const ids = scoped
    ? family.filter((r) => !specs.size || specs.has(r.code.toLowerCase())).map((r) => "jira-" + r.code)
    : [];
  const details = useDetails(ids);
  const source = scoped ? details : family;
  return useMemo(() => {
    const found = new Map<string, string>();
    for (const x of source ?? []) if (x.system === optionSystem(key)) found.set(x.code, x.display);
    return Array.from(found);
  }, [source, key]);
}

export function useFeedbackOptions(tracker: Tracker | undefined, specs: string[] | undefined) {
  const names = new Set(specs);
  const available = useFamily(catalogueId(tracker, "specification"));
  const loaded = useDetails(available.filter((r) => names.has(r.code)).map((r) => "jira-" + r.code));
  return (field: string, typed: string) => {
    if (!catalogueId(tracker, field)) return [];
    const list = field === "specification" ? available : loaded ?? [];
    const system = optionSystem(optionKey(field)),
      query = typed.toLowerCase().trim();
    const found = new Map<string, string>();
    for (const x of list) {
      if (x.system !== system || x.inactive || !(x.code + " " + x.display).toLowerCase().includes(query)) continue;
      found.set(x.code, x.display);
      if (found.size === 50) break;
    }
    return Array.from(found);
  };
}
