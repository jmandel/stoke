// Writes test issues on a disposable loopback preview with explicit test grants.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const [, , origin, build, option] = process.argv;
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && /^[0-9a-f]{16}$/.test(build));
const reviewed = option === "--reviewed";
const grants = reviewed ? JSON.parse(require("node:fs").readFileSync(0, "utf8")).entry.map(e => e.resource) : [];
// Select two different offices for each tracker. The chair doing triage
// must be able to select another group, without gaining its editing rights.
function actors(key) {
  if (!reviewed) return { unit: option };
  const policy = grants.find(b => b.subject?.reference === "Basic/tracker-" + key.toLowerCase() &&
    b.code.coding[0].code === "triage");
  const units = new Set(policy.extension.filter(e => e.url.endsWith("/decision-eligible")).map(e => e.valueReference.reference));
  const today = new Date().toISOString().slice(0,10);
  const chairs = grants.filter(r => r.resourceType === "PractitionerRole" && r.active &&
    r.period.start <= today && today <= r.period.end && units.has(r.organization.reference));
  const actor = r => r.practitioner.reference.slice("Practitioner/".length);
  const first = chairs[0];
  const other = chairs.find(r => !chairs.some(o => actor(o) === actor(first) && o.organization.reference === r.organization.reference));
  assert(first && other, "Need two current groups for cross-group triage");
  return { unit: other.organization.reference, chair: actor(first), editor: actor(other), units, chairs };
}
const group = task => task.extension.filter(e => e.url.endsWith("/responsible-unit")).map(e => e.valueReference.reference);

async function reviewRules(page, key, units, chairs) {
  const loaded = page.waitForResponse(origin + "/fhir/Basic/$tracker-rules");
  await page.goto(origin + "/admin/spaces?view=rules&tracker=" + key + "&action=triage");
  const response = await loaded;
  assert.equal(response.status(), 200);
  const data = await response.json();
  const tracker = data.parameter.find(p => p.name === "tracker" && p.part.some(f => f.name === "key" && f.valueString === key));
  const refs = name => new Set(tracker.part.filter(p => p.name === name)
    .map(p => p.part.find(q => q.name === "target").valueReference.reference));
  assert.deepEqual(refs("firstAssignment"), units);
  assert.deepEqual(refs("firstChair"), new Set(chairs.map(c => c.practitioner.reference)));
  const rows = page.locator(".tr-group");
  await rows.first().waitFor();
  assert.equal(await rows.count(), units.size);
  assert.equal(await rows.locator("time").count(), chairs.length);
  const missing = units.size - new Set(chairs.map(c => c.organization.reference)).size;
  const filter = page.getByRole("checkbox", { name: /No verified chair/ });
  if (missing) {
    await filter.check();
    assert.equal(await rows.count(), missing);
    await filter.uncheck();
  }
  if (process.env.STOKE_RULE_SCREENSHOTS) {
    for (const width of [1366,390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.screenshot({ path: process.env.STOKE_RULE_SCREENSHOTS + "/" + key + "-" + width + ".png" });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await page.setViewportSize({ width: 1366, height: 900 });
  }
  console.log(key, "admin rules match", chairs.length, "appointments and", missing, "groups without a verified chair");
}

async function run() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    for (const superAdmin of reviewed && process.argv.includes("--super-admin") ? [false, true] : [false]) for (const key of ["FHIR", "CDA"]) {
      const { unit, chair, editor, units, chairs } = actors(key);
      assert(/^Organization\/[a-zA-Z0-9.-]{1,64}$/.test(unit));
      const page = await browser.newPage({ serviceWorkers: "block" });
      const errors = [];
      page.on("pageerror", e => errors.push(e.name));
      page.setDefaultTimeout(15000);
      await page.addInitScript(() => {
        if (!localStorage.getItem("stoke.person")) localStorage.setItem("stoke.person", "u-you");
      });
      async function as(id) {
        await page.evaluate(value => localStorage.setItem("stoke.person", value), id);
        await page.reload();
        await page.locator(".iq-responsible").waitFor();
      }
      await page.routeWebSocket(/.*/, socket => socket.close());
      await page.route("**/*", route => {
        const req = route.request(), url = new URL(req.url());
        const write = req.method() === "POST" && /^\/fhir\/Task\/(\$create|[\w.-]+\/\$(validate-transition|transition))$/.test(url.pathname);
        return url.origin === origin && (req.method() === "GET" || write) ? route.continue() : route.abort();
      });
      if (reviewed && !superAdmin) await reviewRules(page, key, units, chairs);
      const accounts = page.waitForResponse(origin + "/fhir/Practitioner/$directory");
      await page.goto(origin + "/issues/new?tracker=" + key);
      assert.equal((await accounts).headers()["x-stoke-build"], build);
      const form = page.locator("form.iq-form");
      await form.locator('[data-field="summary"] input').fill("Preview " + key + " triage check");
      await form.locator('[data-field="specification"] input').fill(key === "FHIR" ? "FHIR-core" : "C-CDA");
      await form.locator('[data-field="description"] textarea').fill("Disposable preview verification");
      const [create] = await Promise.all([page.waitForResponse(origin + "/fhir/Task/$create"),
        form.getByRole("button", { name: "Create issue", exact: true }).click()]);
      assert.equal(create.status(), 200, key + " filing");
      const task = (await create.json()).entry.find(e => e.resource?.resourceType === "Task").resource;
      assert.deepEqual(group(task), []);
      assert.equal(task.owner, undefined);
      const issue = task.identifier.find(i => i.system.endsWith("/issue-key")).value;
      assert.ok(issue.startsWith(key + "-"));
      await page.waitForURL(origin + "/browse/" + issue);
      if (reviewed) await as(superAdmin ? "preview-admin" : chair);
      await page.getByRole("button", { name: "Triage", exact: true }).click();
      const choice = form.getByRole("combobox", { name: "Responsible group" });
      await choice.selectOption(unit);
      if (reviewed) {
        const options = await choice.locator("option").evaluateAll(opts => opts.map(o => o.value).filter(Boolean));
        assert.deepEqual(new Set(options), units);
      }
      const name = await choice.locator("option:checked").innerText();
      assert.ok(name.trim());
      const [save] = await Promise.all([page.waitForResponse(origin + "/fhir/Task/" + task.id + "/$transition"),
        form.getByRole("button", { name: "Triage", exact: true }).click()]);
      assert.equal(save.status(), 200, key + " triage");
      const result = await save.json();
      assert.deepEqual(group(result), [unit]);
      assert.equal(result.businessStatus.coding[0].code, "triaged");
      for (const field of ["id", "identifier", "owner", "requester", "description"])
        assert.deepEqual(result[field], task[field]);
      await page.reload();
      await page.locator(".iq-responsible").getByText(name, { exact: true }).waitFor();
      if (reviewed) {
        const edit = page.getByRole("button", { name: "Edit", exact: true });
        if (!superAdmin) {
          assert.equal(await edit.count(), 0);
          await as(editor);
        }
        await edit.click();
        assert.equal(await page.getByLabel("Summary", { exact: true }).inputValue(), "Preview " + key + " triage check");
        console.log(key, units.size, superAdmin ? "destinations, super admin triage and edit" : "destinations, cross-group triage, destination chair edit");
      }
      assert.deepEqual(errors, []);
      console.log(key, "filed without a group and assigned on triage");
      await page.close();
    }
  } finally { await browser.close(); }
}
run().catch(e => {
  console.error(e.name, e.message.split("\n")[0], e.stack.split("\n").find(s => s.includes("check-preview-triage.cjs")));
  process.exitCode = 1;
});
