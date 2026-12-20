export type RouteStyleKey =
  | "meetings"
  | "calendar"
  | "directory"
  | "space"
  | "issues"
  | "forms"
  | "guide"
  | "full";

/** Map a normalized SPA path to its production route-split CSS bundle key. */
export function routeStyleKey(path: string): RouteStyleKey {
  if (/^\/meetings(?:\/|$)/.test(path)) return "meetings";
  if (/^\/(?:s\/[^/]+\/)?calendar\/?$/.test(path)) return "calendar";
  if (/^\/(?:community|directory|people)\/?$/.test(path)) return "directory";
  if (/^\/(?:issues|t|browse)(?:\/|$)/.test(path) || /^\/s\/[^/]+\/issues\/?$/.test(path)) return "issues";
  if (/^\/(?:forms|responses)(?:\/|$)/.test(path) || /^\/s\/[^/]+\/forms(?:\/|$)/.test(path)) return "forms";
  if (/^\/(?:s|pages)\//.test(path)) return "space";
  if (/^\/(?:guide|help)\/?$/.test(path)) return "guide";
  return "full";
}
