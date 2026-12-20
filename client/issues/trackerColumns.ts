import type { Tracker } from "../../src/model";
import { queryFields, type Node } from "../../src/query";
import { defaultFields, openQuery } from "./query";

export function trackerColumns(tracker?: Tracker) {
  if (!tracker) return defaultFields;
  // Keep the register compact and avoid long-form content in list cells.
  const custom = [...queryFields([tracker]).values()]
    .filter(field => field.type !== "markdown")
    .slice(0, 2)
    .map(field => "field:" + field.key);
  return custom.length ? ["key", "summary", "status", ...custom, "updated"] : defaultFields;
}

export function initialQuery(params: URLSearchParams, saved?: string) {
  // An explicit empty query is the all-issues view, including within a space.
  return saved ?? params.get("q") ?? openQuery;
}

// Each top-level term has one removable chip. The fixed space scope has none.
export function activeFilterCount(terms: Node[], fixedField?: string) {
  return terms.length - (fixedField && terms.length ? 1 : 0);
}

export function navigatorLayout(mobile: boolean, selecting: boolean) {
  return {
    showCheckboxes: !mobile || selecting,
    overflow: mobile ? [
      ["select", "navigation", "workflow", "pin", "link", "save", "agent"],
      ["status", "refresh", "columns", "export", "plan"],
      ["pageSize", "count"],
    ] as const : [],
  };
}

/** Whether the selected issues stay when the window crosses the mobile width: while a batch of them is open. */
export const keepsSelection = (panel: string) => panel === "bulk";
