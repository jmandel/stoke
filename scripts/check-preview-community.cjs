// Read-only smoke test against the imported HL7 preview. Print no contact values.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const [, , site, build, local] = process.argv;
const origins = { woodear: "https://woodear.angler-snares.ts.net:8798", stoke: "https://stoke.exe.xyz" };
assert(Object.hasOwn(origins, site) && /^[0-9a-f]{16}$/.test(build),
  "Expected woodear|stoke and a 16-character build ID");
const origin = local || origins[site];
if (local) assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(local));

// Compare the actual profile API with the approved files for this audience.
// Send only profile IDs to the browser and keep contact values out of logs.
async function checkProfiles(page, folder, actor) {
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { isDeepStrictEqual } = require("node:util");
  const read = id => JSON.parse(readFileSync(join(folder, id + ".json"), "utf8"));
  const ids = read("_index").map(p => p.id);
  assert(ids.length && new Set(ids).size === ids.length);
  let portraits = 0, roles = 0;
  for (let i = 0; i < ids.length; i += 4) {
    const batch = ids.slice(i, i + 4);
    assert(batch.every(id => /^[a-zA-Z0-9.-]{1,64}$/.test(id)));
    const bundles = await page.evaluate(async ({batch,actor}) => Promise.all(batch.map(async id => {
      const r = await fetch("/fhir/Practitioner/$profile?id=" + encodeURIComponent(id), {
        headers: { "x-stoke-acting-as": actor }, redirect: "error"
      });
      return r.ok ? r.json() : null;
    })), {batch,actor});
    batch.forEach((id, j) => {
      // Native term declarations are fetched separately under the user's scope.
      const expected = read(id).entry.map(e => e.resource).filter(r =>
        r.resourceType === "Practitioner" || r.resourceType === "List" ||
        (r.resourceType === "PractitionerRole" && r.meta?.source));
      const actual = bundles[j]?.entry?.map(e => e.resource);
      const person = actual?.find(r => r.resourceType === "Practitioner" && r.id === id);
      const prior = expected.find(r => r.resourceType === "Practitioner");
      const values = (r, system) => (r.telecom || []).filter(c => c.system===system).map(c => c.value);
      const lists = actual?.filter(r => r.resourceType === "List") || [];
      const contacts = lists.flatMap(r=>r.entry[0].extension || []).map(e=>e.valueContactPoint).filter(Boolean);
      const actualRoles = actual?.filter(r=>r.resourceType==="PractitionerRole") || [];
      assert(person && person.name[0].text === prior.name[0].text && isDeepStrictEqual(person.photo, prior.photo) &&
        values(prior,"url").every(link=>values(person,"url").includes(link)) &&
        ["email","phone"].every(k => isDeepStrictEqual(new Set(values(prior,k)),new Set(values({telecom:contacts},k)))) &&
        expected.filter(r=>r.resourceType==="PractitionerRole").every(r=>actualRoles.some(a=>
          a.practitioner.reference==="Practitioner/"+id && a.organization.display === r.organization.display &&
          a.code[0].text===r.code[0].text && a.period?.end===r.period?.end && a.meta.source===r.meta.source)) &&
        lists.length === expected.filter(r=>r.resourceType==="List").length,
        "Profile facts differ from approved projection at entry " + (i + j));
      portraits += actual.filter(r => r.resourceType === "Practitioner" && r.photo?.length).length;
      roles += actual.filter(r => r.resourceType === "PractitionerRole").length;
    });
  }
  console.log(site, build, "verified", ids.length, "profiles,", portraits, "portraits,", roles, "directory roles");
}

async function check(browser, width, actor) {
  const page = await browser.newPage({ viewport: { width, height: 850 }, serviceWorkers: "block" });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.name));
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route("**/*", route => {
    const req = route.request();
    return req.method() === "GET" && new URL(req.url()).origin === origin ? route.continue() : route.abort();
  });
  await page.addInitScript(id => localStorage.setItem("stoke.person", id), actor);
  const directory = page.waitForResponse(origin + "/fhir/Practitioner/$directory");
  const start = origin + "/community?q=mandel";
  await page.goto(start);
  const response = await directory;
  assert.equal(response.status(), 200);
  const headers = response.headers();
  assert.equal(headers["x-stoke-engine"], "native-postgres");
  assert.equal(headers["x-stoke-build"], build);
  assert.equal(headers["x-stoke-profiles"], "1");

  if (local && actor === "cf-jmandel" && process.env.STOKE_CHECK_PROFILES)
    await checkProfiles(page, process.env.STOKE_CHECK_PROFILES, actor);

  const person = name => page.locator(".community-person").filter({
    has: page.locator(".community-identity strong").getByText(name, { exact: true })
  });
  const row = person("Josh Mandel");
  await row.getByText("SMART Health IT", { exact: true }).first().waitFor();
  assert.equal(await row.count(), 1, "One merged contributor and directory row");
  await row.locator(".community-membership").getByText("HL7 International").waitFor();
  await row.locator(".md-role").filter({ hasText: /Co-Chair.*FHIR Infrastructure/ }).waitFor();
  await row.locator(".md-contact summary").click();
  const contacts = row.locator(".md-contact");
  if (site === "stoke") {
    assert.equal(await contacts.locator("a").count(), 0, "No public contact links");
    await contacts.locator(".md-redacted").first().waitFor();
    assert(await contacts.locator(".md-redacted").evaluateAll(items =>
      items.every(item => item.textContent.includes("REDACTED"))));
  } else {
    assert.equal(await contacts.locator(".md-redacted").count(), 0);
    await contacts.locator('a[href^="mailto:"]').first().waitFor();
  }
  const link = row.locator('a[href="/people/cf-jmandel"]');
  await link.click();
  await page.waitForURL(origin + "/people/cf-jmandel");
  await page.getByRole("heading", { name: "Josh Mandel", exact: true }).waitFor();
  await page.goBack();
  await page.waitForURL(start);
  await link.waitFor();
  await page.goto(origin + "/community?q=dunscombe");
  await person("Rachel Dunscombe").locator(".community-identity a").click();
  await page.getByRole("heading", { name: "Rachel Dunscombe", exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector(".pp-identity img")?.naturalWidth > 0);
  await page.locator('.person-page a[href^="https://blog.hl7.org/"]').first().waitFor();
  await page.locator(".pp-role").filter({ hasText: "Chief Executive Officer" }).first().waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  assert.deepEqual(errors, []);
  await page.close();
  console.log(site, build, width, actor, "directory, contacts, leadership, Back, portrait and links passed");
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    for (const actor of ["cf-jmandel", "u-you", "preview-admin"]) await check(browser, actor === "u-you" ? 390 : 1366, actor);
  } finally { await browser.close(); }
})().catch(e => {
  console.error(site, e.name, e.message.split("\n")[0], e.stack.split("\n").find(s => s.includes("check-preview-community.cjs")));
  process.exitCode = 1;
});
