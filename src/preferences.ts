import { useEffect, useSyncExternalStore } from "react";
import { fhir, fhirRequest } from "./fhir";
import { getState, requireAccount, toast, useStore } from "./store";
import { pinsOf, preferenceId, pinResource, validPin } from "./preferenceModel";

const none = {pins: [] as string[]};
const records = new Map<string, typeof none>();
const subscribers = new Set<() => void>();
function subscribe(fn: () => void) { subscribers.add(fn); return () => {subscribers.delete(fn)}; }
function update(owner: string, pins: string[]) {
  records.set(owner, {pins});
  subscribers.forEach(fn => fn());
}
const pending = new Map<string, Promise<void>>();
function load(owner: string) {
  if (!owner || pending.has(owner)) return;
  const job = preferenceId(owner).then(id => fhirRequest("GET", "Basic/" + id, undefined, {}, true)).then(r => {
    if (r.ok || r.status === 404) update(owner, pinsOf(r.json));
  }).catch(() => {}).finally(() => pending.delete(owner));
  pending.set(owner, job);
}
export function usePreferences() {
  const me = useStore(s => s.me);
  useEffect(() => {
    if (!records.has(me)) load(me);
    const refresh = () => load(me);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [me]);
  return useSyncExternalStore(subscribe, () => records.get(me) ?? none);
}
let mutations = Promise.resolve();
export async function togglePin(pin: string) {
  if (!validPin(pin) || !await requireAccount()) return;
  const owner = getState().me;
  mutations = mutations.then(async () => {
    await pending.get(owner);
    const id = await preferenceId(owner), url = "Basic/" + id;
    const r = await fhirRequest("GET", url);
    if (!r.ok && r.status !== 404) throw new Error("Could not load your pins");
    const pins = pinsOf(r.json), next = pins.includes(pin) ? pins.filter(x=>x!==pin) : [pin, ...pins];
    if (getState().me !== owner) return;
    await fhir("PUT", url, pinResource(id, owner, next), r.ok ? {"If-Match": 'W/"'+r.json.meta.versionId+'"'} : {});
    update(owner, next);
  }).catch(e => {toast("Pin not saved. "+e.message, "error"); load(owner)});
  return mutations;
}
