import { create } from "zustand";

// Browser layout only. Navigation comes from the URL, expanded branches
// belong to the tab and permissions and pins come from FHIR.
const widthKey = "stoke.rail";
const collapsedKey = "stoke.rail.collapsed";
function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Keep the in-memory preference. */ }
}
const clamp = (n: number) => Math.max(216, Math.min(460, Math.round(n)));
const saved = Number(read(widthKey));
export const useRail = create(() => ({
  width: Number.isFinite(saved) && saved > 0 ? clamp(saved) : 277,
  collapsed: read(collapsedKey) === "1",
}));

export function toggleRail() {
  const collapsed = !useRail.getState().collapsed;
  useRail.setState({collapsed});
  write(collapsedKey, collapsed ? "1" : "0");
}
export function resizeRail(n: number) {
  if (Number.isFinite(n)) useRail.setState({width: clamp(n)});
}
// The pointer may generate hundreds of intermediate sizes during one drag.
export function saveRailWidth() {
  write(widthKey, String(useRail.getState().width));
}
