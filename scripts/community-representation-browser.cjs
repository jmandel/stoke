// Local Chromium only. Serve the actual screens against synthetic,
// intercepted responses. No workspace connection or session is needed.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtempSync, rmSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const origin = "https://workspace.invalid";
const styles = ["design.css", "shell.css", "directory.css"];
const system = "https://stoke.exe.xyz/fhir/CodeSystem/membership-capacity";
const url = "https://stoke.exe.xyz/fhir/StructureDefinition/membership-basis";
const meta = { tag: [{ system, code: "self-reported" }] };
const affiliations = [],
  roles = [],
  users = [
    { id: "holder", name: "Alex Chen" },
    { id: "viewer", name: "Test Viewer" },
  ];
for (const [id, organization, claims] of [
  [
    "a",
    "Northlake Labs",
    [
      ["key-contact", "2018-02-01", "2021-09-04"],
      ["voting-representative", "2022-01-01"],
    ],
  ],
  [
    "b",
    "West Hospital",
    [
      ["key-contact", "2024-10-01"],
      ["voting-representative", "2025-01-01"],
      ["representative", "2099-01-01"],
    ],
  ],
]) {
  const ref = { reference: "Organization/" + id };
  roles.push({ resourceType: "Organization", id, name: organization });
  affiliations.push({
    resourceType: "OrganizationAffiliation",
    id,
    meta,
    organization: { display: "Example Community" },
    participatingOrganization: ref,
    code: [{ text: "Member organization" }],
  });
  for (const [code, start, end] of claims)
    roles.push({
      resourceType: "PractitionerRole",
      id: "term" + roles.length,
      meta,
      practitioner: { reference: "Practitioner/holder" },
      organization: ref,
      extension: [{ url, valueReference: { reference: "OrganizationAffiliation/" + id } }],
      period: { start, end },
      code: [{ coding: [{ system, code }] }],
    });
}
const practitioner = { resourceType: "Practitioner", id: "holder", name: [{ text: "Alex Chen" }] };
const directoryTag = { system:"https://stoke.exe.xyz/fhir/CodeSystem/community-source", code:"directory-reported" };
const office = {
  resourceType: "PractitionerRole", id:"chair", meta:{tag:[directoryTag]},
  practitioner: { reference: "Practitioner/holder" },
  organization: { display: "Methods Group" },
  code: [{ text: "Chair" }],
};
const community = (...resources) => ({
  resourceType: "Bundle",
  type: "collection",
  entry: resources.map(resource => ({
    resource, fullUrl: origin + "/fhir/" + resource.resourceType + "/" + resource.id,
  })),
});
const directory = community({
  resourceType:"List", id:"listing", meta:{tag:[directoryTag]}, status:"current", mode:"snapshot",
  title:"Membership directory", source:{display:"Example Community"}, entry:[{item:{reference:"Practitioner/holder"}}],
}, practitioner, office);
// Retain the stale claim regression fixture. Only recorded roles may
// establish membership when the scoped role operation is available.
const preview = community(office, practitioner, {
  resourceType: "PractitionerRole", id:"old", meta,
  practitioner: { reference: origin + "/fhir/Practitioner/holder" },
  organization: { display: "Stale snapshot issuer" },
  code: [{ coding: [{ system, code: "individual" }] }],
});
const bundle = (resources) => ({
  resourceType: "Bundle",
  type: "searchset",
  entry: resources.map((resource) => ({ resource })),
});

async function check(browser, dist, width) {
  const page = await browser.newPage({
    viewport: { width, height: 960 },
    locale: "en-US",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(10000);
  let state = "ok",
    requests = 0,
    release;
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", async (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== origin) return route.abort();
    const reply = (json, status = 200, headers = {}) => route.fulfill({ json, status, headers });
    if (u.pathname === "/community-representation-fixture.js" || styles.includes(u.pathname.slice(1)))
      return route.fulfill({ path: join(dist, u.pathname.endsWith(".js") ? "scripts" : "client", u.pathname) });
    if (route.request().isNavigationRequest())
      return route.fulfill({
        contentType: "text/html",
        body:
          "<html><head>" +
          styles.map((css) => '<link rel="stylesheet" href="/' + css + '">').join("") +
          '</head><body><div id="app"></div><script type="module" src="/community-representation-fixture.js"></script></body></html>',
      });
    if (u.pathname === "/auth/me") return reply({ user: { practitioner: "viewer" } });
    if (u.pathname === "/fhir/Practitioner/$directory")
      return reply(users, 200, {
        "x-stoke-profiles": "1",
        ...(state === "static"
          ? {}
          : { "x-stoke-scoped": "1", "x-stoke-profile-roles": "1", "x-stoke-engine": "native-postgres" }),
      });
    if (u.pathname === "/fhir/Practitioner/$community" || u.pathname === "/fhir/Practitioner/$profile") {
      const actor = route.request().headers()["x-stoke-acting-as"];
      const session = new URL(page.url()).searchParams.has("session");
      if (!session && actor !== "viewer") return reply({}, 403);
      if (u.pathname.endsWith("$community")) return reply(directory);
      return u.searchParams.get("id") === "holder" ? reply(preview) : reply({},404);
    }
    if (u.pathname === "/fhir/PractitionerRole") {
      requests++;
      assert.doesNotMatch(u.searchParams.get("_elements"), /telecom|address|contact/);
      if (state === "pending") await new Promise((res) => (release = res));
      return reply(
        bundle(state === "ok" ? roles : []),
        state === "denied" ? 403 : state === "failed" ? 503 : 200
      );
    }
    if (u.pathname === "/fhir/OrganizationAffiliation") return reply(bundle(affiliations));
    return reply(bundle([]));
  });
  async function layout() {
    const extra = await page.evaluate(
      () => Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - innerWidth
    );
    assert(extra <= 0, "horizontal overflow " + extra);
    assert.deepEqual(errors, []);
    assert.equal(await page.locator('a[href^="mailto:"],a[href^="tel:"]').count(), 0);
  }
  const heading = page.getByRole("heading", { name: "Membership", exact: true });
  const snapshot = page.getByText("Stale snapshot issuer");
  const rows = page.locator("#profile-memberships + .pp-roles");
  const current = rows.locator("[data-state=Current]");
  const select = page.getByLabel("Reported representation");
  await page.goto(origin + "/community");
  await select.waitFor();
  assert.equal(requests, 0);
  await select.selectOption("voting-representative");
  await page.getByText("Northlake Labs").waitFor();
  assert.equal(await page.locator(".community-terms>div").count(), 2);
  await select.selectOption("key-contact");
  await page.getByLabel("Representation period").selectOption("past");
  await page.getByText("Northlake Labs").waitFor();
  assert.equal(await page.locator(".community-terms>div").count(), 1);
  assert.equal(requests, 1);
  await layout();
  const listUrl = page.url();
  await page.getByRole("link", { name: "Alex Chen" }).click();
  await heading.waitFor();
  assert.deepEqual(await current.locator("strong").allTextContents(), [
    "West Hospital",
    "West Hospital",
    "Northlake Labs",
  ]);
  assert.equal(await rows.locator("[data-state=Upcoming]").count(), 1);
  assert.equal(await rows.locator("[data-state=Former]").count(), 1);
  assert.equal(await snapshot.count(), 0);
  assert.equal(await rows.locator("a").count(), 0);
  await layout();
  await page.goBack();
  await page.getByText("Northlake Labs").waitFor();
  assert.equal(page.url(), listUrl);
  for (state of ["denied", "empty", "failed", "pending"]) {
    const started = page.waitForRequest((r) => new URL(r.url()).pathname === "/fhir/PractitionerRole");
    await page.goto(origin + "/people/holder");
    const request = await started;
    await page.getByText("Methods Group", { exact: true }).waitFor();
    if (state !== "pending") await (await request.response()).finished();
    if (state === "failed") await page.getByText("Couldn’t load recorded roles.").waitFor();
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    );
    assert.equal(await snapshot.count(), 0);
    assert.equal(await heading.count(), 0);
    if (state === "pending") release();
  }
  await layout();
  state = "ok";
  await page.goto(origin + "/people/holder?session=1");
  await heading.waitFor();
  assert.equal(await current.count(), 3);
  await page.goto(origin + "/community?capacity=key-contact&session=1");
  await page.getByText("West Hospital").waitFor();
  await layout();
  state = "static";
  const count = requests;
  await page.goto(origin + "/people/holder");
  await snapshot.waitFor();
  assert.equal(requests, count);
  await page.close();
  console.log("Community representation passed at " + width + "px");
}

async function run() {
  const dist = mkdtempSync(join(tmpdir(), "stoke-representation-"));
  let browser;
  try {
    execFileSync("bun", [
      "build",
      join(__dirname, "community-representation-fixture.tsx"),
      ...styles.map((css) => join(__dirname, "../client", css)),
      "--outdir",
      dist,
      "--target=browser",
      '--define=process.env.NODE_ENV="production"',
      "--minify",
    ]);
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
    for (const width of [1366, 390]) await check(browser, dist, width);
  } finally {
    await browser?.close();
    rmSync(dist, { recursive: true, force: true });
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
