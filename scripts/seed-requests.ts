// Native trackers have no Jira keys to replay. Preserve the counter and any
// edits to a tracker on subsequent runs.
import { demoBase } from "./demo-target";
import { trackerToBasic, EXT, shortcutExt } from "../src/model";
import { BASIC } from "../src/workflow/templates";
import { fmgTracker } from "../src/workflow/fmg";

const headers = { accept: "application/fhir+json", "content-type": "application/fhir+json" };
const entries = [];
for (const tracker of [
  {
    id: "tracker-request",
    key: "REQUEST",
    name: "Form requests",
    counter: 0,
    workflow: BASIC.workflow.id,
    fieldSet: BASIC.fieldSet.id,
  },
  fmgTracker,
]) {
  const url = "Basic/" + tracker.id;
  const r = await fetch(demoBase + "/" + url, { headers, redirect: "error" });
  if (r.status === 404) entries.push({ resource: trackerToBasic(tracker), request: { method: "PUT", url } });
  else if (!r.ok) throw Error("Tracker unavailable " + r.status);
}
const url = "Group/cf-fmg";
const resp = await fetch(demoBase + "/" + url, { headers, redirect: "error" });
if (!resp.ok) throw Error("Missing FMG space");
const group: any = await resp.json();
const ext = (group.extension ??= []);
const length = ext.length;
const reference = "Basic/" + fmgTracker.id;
if (!ext.some((x: any) => x.url === EXT.spaceTracker && x.valueReference?.reference === reference))
  ext.push({ url: EXT.spaceTracker, valueReference: { reference } });
for (const shortcut of [
  { title: "FMG agenda and decisions", url: "/t/FMG" },
  { title: "IG proposals", url: "/pages/cf-66928708" },
  { title: "Approvals log", url: "/pages/cf-474742968" },
]) {
  if (!ext.some((e: any) => e.url === EXT.spaceShortcut && e.extension?.some((p: any) => p.valueUrl === shortcut.url)))
    ext.push(shortcutExt(shortcut));
}
if (ext.length !== length)
  entries.push({ resource: group, request: { method: "PUT", url, ifMatch: 'W/"' + group.meta.versionId + '"' } });
if (entries.length) {
  const saved = await fetch(demoBase, {
    headers,
    method: "POST",
    redirect: "error",
    body: JSON.stringify({ resourceType: "Bundle", type: "transaction", entry: entries }),
  });
  if (!saved.ok) throw Error("Native tracker installation failed " + saved.status);
}
console.log("Native tracker and space updates", entries.length);
