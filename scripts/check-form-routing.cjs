// For the disposable local fixture from scripts/engine-check.sh --workspace --mixed --serve.
// node scripts/check-form-routing.cjs http://127.0.0.1:PORT
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { chromium } = require("playwright-core");
const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const actor = "drew";
const guidance = /Forms collect responses only/;
const mapping = "https://stoke.exe.xyz/fhir/StructureDefinition/form-creates-issue";

async function fhir(method, path, resource, status) {
  const response = await fetch(origin + "/fhir/" + path, {
    method,
    redirect: "error",
    headers: {
      "x-stoke-acting-as": actor,
      "content-type": "application/fhir+json",
      accept: "application/fhir+json",
      ...(resource?.meta?.versionId ? { "if-match": 'W/"' + resource.meta.versionId + '"' } : {}),
    },
    body: JSON.stringify(resource),
  });
  const result = await response.json();
  assert.equal(response.status, status, method + " " + path + " " + JSON.stringify(result).slice(0, 400));
  return result;
}

async function check() {
  const id = "route-" + randomUUID();
  const path = "Questionnaire/" + id;
  const draft = await fhir("PUT", path, {
    resourceType: "Questionnaire", id, url: "urn:uuid:" + randomUUID(), version: "1",
    title: "Routing", name: "Routing", status: "draft",
    item: [{ linkId: "answer", text: "Answer", type: "string" }],
    extension: [{ url: mapping, extension: [
      { url: "field", extension: [{ url: "target", valueCode: "summary" }, { url: "linkId", valueString: "answer" }] },
    ] }],
  }, 201);
  const failed = await fhir("PUT", path, { ...draft, status: "active" }, 422);
  assert.match(JSON.stringify(failed), guidance);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.addInitScript(actor => localStorage.setItem("stoke.person", actor), actor);
    await page.goto(origin + "/forms/new?space=FHIR");
    await page.getByText(guidance).waitFor();
    assert.equal(await page.getByRole("checkbox", { name: /Create an issue/ }).count(), 0);
    await page.goto(origin + "/forms/" + id + "/edit");
    const publish = page.getByRole("button", { name: "Publish form" });
    await publish.click();
    await page.getByRole("alert").filter({ hasText: guidance }).waitFor();
    await page.getByRole("button", { name: "Remove automatic issue creation" }).click();
    const saved = page.waitForResponse(r => r.url().endsWith("/fhir/" + path) && r.request().method() === "PUT");
    await publish.click();
    assert.equal((await saved).status(), 200);
  } finally {
    await browser.close();
  }
  const active = await fhir("GET", path, undefined, 200);
  assert.equal(active.status, "active");
  assert.equal(active.item[0].linkId, "answer");
  assert(!active.extension?.some(e => e.url === mapping));
  const response = await fhir("POST", "QuestionnaireResponse", {
    resourceType: "QuestionnaireResponse", status: "in-progress", questionnaire: active.url + "|1",
    item: [{ linkId: "answer", answer: [{ valueString: "Test" }] }],
  }, 201);
  await fhir("PUT", path, { ...active, status: "retired" }, 200);
  await fhir("PUT", "QuestionnaireResponse/" + response.id, { ...response, status: "completed" }, 403);
  console.log("Form routing passed, including scoped publish rejection, recovery and retired form completion.");
}
check().catch(e => { console.error(e); process.exitCode = 1; });
