// node scripts/check-community-workflow.cjs
// Intercept every request. Exercise the application and a real FHIR feedback
// definition without a deployment, credentials or writes.
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const origin = "http://127.0.0.1:19006";
const { assets, users, task, basics, person, forms, proposed } = JSON.parse(execFileSync("bun", ["-e", `
  import { decisionFixtures } from "./src/engine/decisions";
  import { EXT, COMMUNITY, CS_RESOLUTION, workspaceAccounts } from "./src/model";
  import { workflowServer } from "./src/workflow/server";
  const compiled = await Bun.build({ entrypoints: ["index.html"], minify: true, splitting: true,
    publicPath: "/", target: "browser", define: { "process.env.NODE_ENV": '"production"' } });
  if (!compiled.success) throw Error(JSON.stringify(compiled.logs));
  const assets = {};
  for (const out of compiled.outputs)
    assets["/" + out.path.split("/").pop()] = { contentType: out.type, body: Buffer.from(await out.arrayBuffer()).toString("base64") };
  const { seed } = await decisionFixtures();
  const pick = type => seed.filter(r => r.resourceType === type);
  const task = pick("Task")[0];
  task.extension = task.extension.filter(e => e.url !== EXT.issueSpace && e.url !== EXT.issueField);
  task.extension.push({ url: COMMUNITY.responsibleUnit, valueReference: { reference: "Organization/pc" } });
  const read = async path => {
    if (path.startsWith("QuestionnaireResponse?")) return { entry: [] };
    if (path.startsWith("Questionnaire?")) {
      const url = new URLSearchParams(path.split("?")[1]).get("url");
      return { entry: seed.filter(r => r.url === url).map(resource => ({ resource })) };
    }
    return seed.find(r => r.resourceType + "/" + r.id === path);
  };
  const workflow = workflowServer({ read, readCached: read, authorizeCommunityDecision: async () => {},
    practitionerName: async () => "Drew", deny: (status, msg) => Error(msg) });
  const forms = {};
  for (const transition of ["resolve-change","propose","request-input"])
    forms[transition] = await (await workflow.populate(task.id, {transition}, {practitioner:"drew",method:"picked"})).json();
  const proposed = {...task, statusReason: {coding:[{system:CS_RESOLUTION,code:"persuasive"}]}};
  const people = pick("Practitioner");
  console.log(JSON.stringify({ assets, task, users: workspaceAccounts(people), basics: pick("Basic"), person: people[0], forms, proposed }));
`], { maxBuffer: 24 * 1024 * 1024 }));

const bundle = (items = []) => ({resourceType: "Bundle", type: "searchset", total: items.length, entry: items.map(resource => ({ resource }))});
async function check(browser, width) {
  const page = await browser.newPage({viewport: {width, height: 850}, serviceWorkers: "block"});
  page.setDefaultTimeout(6000);
  const errors = [], requests = [];
  let current = task, readOnly = false;
  page.on("pageerror", e => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem("stoke.person", "drew"));
  await page.routeWebSocket("**/*", ws => ws.close());
  await page.route("**/*", route => {
    const req = route.request(), url = new URL(req.url());
    if (req.method() !== "GET" || url.origin !== origin) return route.abort();
    const asset = assets[req.resourceType() === "document" ? "/index.html" : url.pathname];
    if (asset) return route.fulfill({ ...asset, body: Buffer.from(asset.body, "base64") });
    switch (url.pathname) {
      case "/fhir/Practitioner/$directory": return route.fulfill({json: users, headers: {"x-stoke-scoped": "1", "x-stoke-engine": "native-postgres"}});
      case "/fhir/Practitioner/drew": return route.fulfill({json: person});
      case "/fhir/Basic": return route.fulfill({json: bundle(basics)});
      case "/fhir/Task": return route.fulfill({json: bundle(url.searchParams.has("identifier") ? [current] : [])});
      case "/fhir/Task/feedback/$populate": {
        const code = url.searchParams.get("transition");
        requests.push(code);
        return !readOnly && forms[code] ? route.fulfill({json: forms[code]}) : route.fulfill({status:code === "apply" ? 409 : 403, json:{}});
      }
      default: return route.fulfill({json: bundle()});
    }
  });
  await page.goto(origin + "/browse/FHIR-1");
  const button = (scope, name) => scope.getByRole("button", {name, exact: true});
  const action = "Resolve: change required";
  const bar = page.locator(".iq-placement[aria-busy=false]");
  await button(bar, "Propose disposition").waitFor();
  assert.equal(await button(bar, action).count(), 0);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button(bar, "More actions").click();
  const menu = bar.getByRole("menu");
  assert.equal(await menu.getByRole("menuitem", {name:"Resolve: no change"}).count(), 0);
  assert.equal(await menu.getByRole("menuitem", {name:"Apply"}).count(), 0);
  await menu.getByRole("menuitem", {name:action}).click();
  await page.locator(".iq-form-sheet form.iq-form").waitFor();
  await button(page.locator(".iq-form-sheet"), "Close").click();
  await button(bar, "View workflow").click();
  const dialog = page.locator(".iq-workflow");
  const rows = dialog.locator(".iq-map-rows");
  await rows.getByText("Unavailable", { exact: true }).first().waitFor();
  assert.equal(await rows.getByRole("button").count(), 6); // Three actions and their forms.
  assert.equal(await button(rows, "Resolve: no change").count(), 0);
  await rows.getByTitle("Inspect " + action + " form").click();
  await page.locator(".iq-inspect h3").waitFor();
  await button(page.locator(".iq-inspect"), "Close").click();
  await button(dialog, "Matrix").click();
  const matrix = page.getByRole("table", {name:"Transitions by source and destination"});
  await matrix.getByRole("button", {name:/^Submitted → Resolved.*change required/i}).first().click();
  assert.equal(await button(rows, action).count(), 0);
  await button(dialog, "Matrix").click();
  await matrix.getByRole("button", {name:/^Triaged → Resolved.*change required/i}).first().click();
  await button(rows, action).click();
  await page.locator(".iq-form-sheet form.iq-form").waitFor();
  assert.equal(await dialog.count(), 0);
  assert.equal(requests.filter(code => code === "resolve-change").length, 1);
  assert(requests.includes("apply"), "Server decides whether a workflow edge can run");
  current = proposed;
  await page.reload();
  const card = page.locator('[data-disposition="proposed"]');
  await button(card, "Edit proposal").waitFor();
  await button(card, action).waitFor();
  await card.getByText(/record the work group/).waitFor();
  assert.equal(await button(bar, "Propose disposition").count(), 0);
  await button(card, "Edit proposal").click();
  await page.getByLabel("Proposed disposition", {exact:true}).waitFor();
  current = task;
  readOnly = true;
  await page.reload();
  await button(bar, "View workflow").click();
  await rows.getByText("Unavailable", {exact:true}).first().waitFor();
  assert.equal(await rows.getByRole("button").count(), 0);
  await button(dialog, "Diagram").click();
  await dialog.locator(".iq-path").first().waitFor();
  await button(dialog, "Matrix").click();
  await matrix.waitFor();
  const before = requests.length;
  await page.goto(origin + "/t/FHIR");
  await button(page.locator(".iq-head"), "View workflow").click();
  await dialog.locator(".iq-path").first().waitFor();
  await dialog.locator(".iq-path button").first().click();
  await rows.getByRole("columnheader", {name:"Issue types"}).waitFor();
  assert.equal(await rows.getByRole("button").count(), 0);
  await button(dialog, "Matrix").click();
  await matrix.waitFor();
  assert.equal(requests.length, before, "Inspecting a tracker should never request a transition");
  assert.deepEqual(errors, []);
  await page.close();
  console.log(width, "px Community workflow passed");
}
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || "/usr/bin/chromium"});
  try { for (const width of [1366, 390]) await check(browser, width); }
  finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
