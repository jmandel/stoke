import { strict as assert } from "node:assert";
import { directoryEntry } from "../src/connectathon/directory";
import { participationId } from "../src/connectathon/questionnaires";

const base = "http://127.0.0.1:8798";
async function get(url: string) {
  assert.equal(new URL(url).origin, base);
  const res = await fetch(url, { redirect: "error" });
  assert(res.ok);
  return res;
}
const pages = await (await get(base + "/llms-full.txt?section=pages")).text();
assert(pages.includes("/$archive") && pages.includes("$restore"));
const guide = await (await get(base + "/llms-full.txt?section=connectathon")).text();
assert(guide.includes("subject Composition/<track page id>"));
const match = guide.match(/Event Composition\/(cf-498537691) .*directory GET (\S+)/);
assert(match);
const bundle = await (await get(match[2])).json();
const entries = bundle.entry.map((e: any) => directoryEntry(e.resource, match[1])).filter((r: any) => r?.imported);
assert.equal(entries.length, 26);
for (const track of entries) {
  const form = await (await get(base + "/fhir/Questionnaire/" + participationId(track.id))).json();
  assert.equal(form.resourceType, "Questionnaire");
  const responses = await (await get(base + "/fhir/QuestionnaireResponse?subject=Composition/" + track.id)).json();
  assert.equal(responses.resourceType, "Bundle");
  for (const { resource } of responses.entry ?? []) assert.equal(resource.subject.reference, "Composition/" + track.id);
}
console.log("Live guide links to 26 imported tracks, participation forms and page-scoped response searches.");
