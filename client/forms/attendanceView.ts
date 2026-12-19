import type { Session } from "../../src/wiki/quarters";
import { filterPath } from "../filterParams";

// A week can open through the schedule or an individual response. Keep
// the editor and its reads stable while changing only its attendance view.
export function formRouteKey(href: string) {
  if (/^\/forms\/collections\/[^/?]+/.test(href)) return href.split("?")[0];
  if (/^\/s\/[^/]+\/forms\/?(?:\?|$)/.test(href)) return href.split("?")[0].replace(/\/$/, "");
  if (/^\/forms\/?(?:\?|$)/.test(href)) return "/forms";
  if (/^\/forms\/[^/?]+\?/.test(href)) href = filterPath(href, { q: "" });
  if (/^\/(?:forms\/wgm-|responses\/)/.test(href))
    href = filterPath(href, { session: "", day: "", roll: "" });
  return href.replace(/^(\/forms\/[^/?]+)\/responses$/, "$1");
}

export function attendanceView(params: URLSearchParams, sessions: Session[], today: string) {
  const days = [...new Set(sessions.map(s => s.id.slice(0, 10)))].sort();
  const focus = params.get("session") ?? "";
  const day = params.get("day") ?? (focus ? focus.slice(0, 10) : days.includes(today) ? today : days[0]);
  // A stale or conflicting link must never select a different check-in.
  const valid = days.includes(day) && params.getAll("day").length <= 1 && params.getAll("session").length <= 1 &&
    (!params.has("session") || (focus.startsWith(day) && sessions.some(s => s.id === focus)));
  const roll = params.get("roll");
  const whole = roll === "whole";
  const review = whole || roll === "day" || (roll !== "hidden" && !!focus);
  return { days, focus, day: valid ? day : "", review, whole };
}
