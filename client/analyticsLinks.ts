import { useSyncExternalStore } from "react";
import { useWorkspace, notify } from "./workspace";

// Stoke uses pushState for navigation. Keep interactive view state out of the
// route key so dragging a brush never remounts a workbench or runs its SQL.
function subscribe(fn: () => void) {
  const off = useWorkspace.subscribe(fn);
  window.addEventListener("hashchange", fn);
  window.addEventListener("analytics-state", fn);
  return () => {
    off();
    window.removeEventListener("hashchange", fn);
    window.removeEventListener("analytics-state", fn);
  };
}
export function useFragment() {
  return useSyncExternalStore(subscribe, () => location.hash.slice(1));
}
export function replaceFragment(values: URLSearchParams) {
  const next = values.toString();
  if (location.hash.slice(1) === next) return;
  history.replaceState(history.state, "", location.pathname + location.search + (next ? "#" + next : ""));
  window.dispatchEvent(new Event("analytics-state"));
}
export async function copyView() {
  try {
    await navigator.clipboard.writeText(location.href);
    notify("View link copied");
  } catch {
    notify("Copy the address from your browser.", "error");
  }
}
export function chartArgs() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (!params.has("dashboard") && !params.has("chart") && new URLSearchParams(location.search).get("chart") === "1")
    params.set("chart", "1");
  return params;
}
export function setChart(value: number) {
  const args = chartArgs();
  for (const name of [...args.keys()]) if (name.startsWith("p.") || name === "tab") args.delete(name);
  if (!args.has("dashboard")) args.set("chart", String(value));
  replaceFragment(args);
}
