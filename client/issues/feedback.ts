import { useMemo } from "react";
import type { Answer } from "../../src/forms/model";
import { answerText } from "../../src/forms/model";
import type { FeedbackOption, FeedbackSet } from "../../src/workflow/feedback";
import { familySetFor, optionSystem } from "../../src/workflow/feedback";
import { read, all } from "../api";
import { useSnapshot } from "../useData";

// Suggestions only. A missing catalogue or retired key cannot replace a
// supplied value or prevent reporting feedback on an older publication.
function useFamily(enabled: boolean, trackerKey?: string) {
  const id = familySetFor(trackerKey);
  const { data: family } = useSnapshot(enabled ? id : "", (signal) =>
    read<FeedbackSet>("ValueSet/" + id, signal)
  );
  return family?.expansion?.contains ?? [];
}

function useDetails(ids: string[]) {
  const { data } = useSnapshot(ids.join(","), async (signal) => {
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

// A retired value can still be a useful search term.
export function useSearchChoices(field: string, specs: Set<string>, trackerKey?: string) {
  const key = field === "appliedforversion" ? "raisedinversion" : field;
  const scoped = ["raisedinversion", "relatedpages", "relatedartifacts"].includes(key);
  const family = useFamily(scoped || key === "specification", trackerKey);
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

export function useFeedbackOptions(enabled: boolean, specs: Answer[] | undefined, trackerKey?: string) {
  const names = new Set(specs?.map(answerText));
  const available = useFamily(enabled, trackerKey);
  const loaded = useDetails(available.filter((r) => names.has(r.code)).map((r) => "jira-" + r.code));
  return (field: string, typed: string) => {
    if (!enabled) return [];
    const list = field === "specification" ? available : loaded ?? [];
    const system = optionSystem(field),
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
