// GET-only browser check for a mixed-access native demo.
// node scripts/check-preview-admin.cjs "$LOOPBACK_ORIGIN" "$BUILD_ID" [--steward|--super-admin]
// On the deployed previews use woodear or stoke in place of the loopback origin.
// --super-admin requires the optional simulation account. If present it is always checked.
// --steward is loopback-only and additionally uses the disposable --contacts fixture's synthetic
// testStewardCookies array on stdin. Never pass a real session or provider key.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const [, , target, build, mode, ...extra] = process.argv;
const hosts = { woodear: "https://woodear.angler-snares.ts.net:8798", stoke: "https://stoke.exe.xyz" };
const deployed = Object.hasOwn(hosts, target);
const origin = deployed ? hosts[target] : target;
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
let step = "arguments";

async function fit(page) {
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
}

async function account(page) {
  await page.getByRole("button", { name: /· Account$/ }).click();
  const menu = page.getByRole("dialog", { name: "Account", exact: true });
  await menu.waitFor();
  return menu;
}

async function workspace(page) {
  step = "workspace account menu";
  const access = page.waitForResponse(origin + "/auth/me");
  const menu = await account(page);
  const session = await access;
  assert.equal(session.status(), 200);
  assert.equal((await session.json()).canCorrectContacts, false);
  await button(menu, "Manage spaces").waitFor();
  await button(menu, "Tracker rules").waitFor();
  assert.equal(await menu.getByText(/Private work contacts|Identity reviews/).count(), 0);
  await button(menu, "Manage spaces").click();
  step = "workspace administration";
  await page.waitForURL(origin + "/admin/spaces");
  await page.getByRole("heading", { name: "Workspace administration" }).waitFor();
  await page.locator(".sa-row").first().waitFor();
  await fit(page);
  await button(page, "Create space").click();
  const dialog = page.getByRole("dialog");
  await button(dialog, "Public").click();
  await button(dialog, "Restricted").click();
  await dialog.getByLabel("Find a person").waitFor();
  await button(dialog, "Cancel").click();
  step = "groups";
  await page.getByRole("button", { name: /^Groups \d+/ }).click();
  await button(page, "Create group").click();
  await dialog.getByLabel("Group name").waitFor();
  await button(dialog, "Cancel").click();
  step = "tracker rules from account";
  await button(await account(page), "Tracker rules").click();
  await page.waitForURL(origin + "/admin/spaces?view=rules");
  const tracker = page.getByRole("combobox", { name: "Tracker", exact: true });
  await tracker.waitFor();
  assert(await tracker.inputValue());
  await fit(page);
  // Ordinary workspace privileges never imply identity stewardship.
  for (const path of ["/admin/identity", "/admin/work-contacts"]) {
    step = "demo denial " + path;
    await page.goto(origin + path);
    await page.getByRole("alert").filter({ hasText: /identity steward/i }).waitFor();
    assert.equal(await page.locator(".contact-admin input").count(), 0);
  }
}

async function picker(page, users) {
  step = "demo picker default and description";
  assert.deepEqual(users.filter(u => u.demoDefault).map(u => u.id), ["u-you"]);
  const marked = users.filter(u => u.demoAdmin);
  if (mode === "--super-admin" || users.some(u => u.id === "preview-admin"))
    assert.equal(marked.length, 1);
  await button(await account(page), "Switch account").click();
  const picker = page.getByRole("dialog", { name: "Choose a demo account" });
  const options = picker.getByRole("option");
  const search = picker.getByRole("combobox");
  await search.waitFor();
  assert.match(await options.first().innerText(), /Demo User/);
  assert.equal(await options.first().getAttribute("aria-selected"), "true");
  assert.equal(await options.first().locator(".account-hint").count(), 0);
  if (!marked.length) {
    assert.equal(await picker.locator(".account-hint").count(), 0);
    await button(picker, "Close").click();
    return;
  }
  assert.deepEqual(marked.map(u => u.id), ["preview-admin"]);
  const admin = picker.getByRole("option", { name: /Demo Super Admin/ });
  assert.equal(await admin.getAttribute("id"), await options.nth(1).getAttribute("id"));
  assert.match(await admin.innerText(), /spaces.*Community.*Triage FHIR and CDA/);
  assert(await picker.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  for (const q of ["Community", "triage", "super admin"]) {
    await search.fill(q);
    await picker.getByRole("option", { name: /Demo Super Admin/, selected: true }).waitFor();
  }
  step = "pick super admin and open stewardship";
  const before = page.url();
  const directory = page.waitForResponse(origin + "/fhir/Practitioner/$directory");
  await search.press("Enter");
  assert.equal((await directory).request().headers()["x-stoke-acting-as"], "preview-admin");
  await page.getByRole("button", { name: /Demo Super Admin · Account$/ }).waitFor();
  assert.equal(page.url(), before);
  // workspace() left Demo User on the denied work-contacts screen.
  await page.getByLabel("Find a person by name or account ID").waitFor();
  const menu = await account(page);
  await button(menu, "Manage spaces").waitFor();
  await button(menu, "Tracker rules").waitFor();
  await menu.getByText("Private work contacts", { exact: true }).waitFor();
  await menu.getByText("Identity reviews", { exact: true }).click();
  await button(page, "New review").click();
  await button(page, "Review a merge").waitFor();
  await fit(page);
  step = "switch back to Demo User";
  await button(await account(page), "Switch account").click();
  await options.first().click();
  await page.getByRole("button", { name: /Demo User · Account$/ }).waitFor();
  await page.getByRole("alert").filter({ hasText: /identity steward/i }).waitFor();
  assert.equal(await button(page, "New review").count(), 0);
}

async function identity(page) {
  step = "steward account menu";
  const menu = await account(page);
  await menu.getByText("Signed in with GitHub", { exact: true }).waitFor();
  await menu.getByText("Private work contacts", { exact: true }).click();
  await page.waitForURL(origin + "/admin/work-contacts");
  await page.getByLabel("Find a person by name or account ID").waitFor();
  await fit(page);
  step = "identity review queue";
  await (await account(page)).getByText("Identity reviews", { exact: true }).click();
  await page.waitForURL(origin + "/admin/identity");
  await page.locator(".identity-queue button:enabled").first().waitFor();
  assert.equal(await page.locator(".identity-queue [role=alert]").count(), 0);
  await button(page, "New review").click();
  await button(page, "Review a merge").waitFor();
  await button(page, "Review a split").waitFor();
  await fit(page);
}

async function check(browser, width, steward) {
  step = "workspace directory";
  const page = await browser.newPage({ viewport: { width, height: 844 }, serviceWorkers: "block" });
  page.setDefaultTimeout(30000);
  let errors = 0, privateReads = 0;
  page.on("pageerror", () => errors++);
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route("**/*", route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin || req.method() !== "GET") return route.abort();
    if (/\/\$(identity|work-contacts)/.test(url.pathname)) privateReads++;
    return route.continue();
  });
  if (steward) await page.context().addCookies([{ name: "stoke_session", value: steward, url: origin, httpOnly: true }]);
  else await page.addInitScript(() => {
    if (!localStorage.getItem("stoke.person")) localStorage.setItem("stoke.person", "u-you");
  });
  const directory = page.waitForResponse(origin + "/fhir/Practitioner/$directory");
  await page.goto(origin + "/spaces");
  const response = await directory;
  assert.equal(response.status(), 200);
  const headers = response.headers();
  assert.equal(headers["x-stoke-build"], build);
  assert.equal(headers["x-stoke-engine"], "native-postgres");
  assert.equal(headers["x-stoke-scoped"], "1");
  const users = await response.json();
  step = "Community navigation";
  if (width === 390) {
    await button(page, "Navigation").click();
    await page.getByRole("dialog").getByText("Community", { exact: true }).click();
  } else {
    await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "Community" }).click();
  }
  await page.waitForURL(origin + "/community");
  await button(page, "Organizations").click();
  await button(page, "People").click();
  await fit(page);
  if (steward) await identity(page);
  else {
    await workspace(page);
    assert.equal(privateReads, 0);
    await picker(page, users);
  }
  assert.equal(errors, 0);
  await page.close();
  console.log(build, width, steward ? "signed test steward contacts and identity reviews passed"
    : "Community, space and group dialogs, tracker rules, demo picker and identity checks passed");
}

(async () => {
  if (deployed) assert(mode === undefined || mode === "--super-admin", "Only the read-only demo check runs on preview hosts");
  else assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && new URL(origin).origin === origin);
  assert(/^[0-9a-f]{16}$/.test(build) && !extra.length && (!mode || mode === "--steward" || mode === "--super-admin"));
  let steward;
  if (mode === "--steward") {
    const fixture = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    assert(Array.isArray(fixture) && typeof fixture[0] === "string" && fixture[0]);
    steward = fixture[0];
  }
  step = "Chromium startup";
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    for (const width of [1366, 390]) {
      await check(browser, width);
      if (steward) await check(browser, width, steward);
    }
  } finally { await browser.close(); }
})().catch(error => {
  // Playwright's detailed diagnostics can include names and contact data.
  console.error("Admin check failed during", step, error.name);
  process.exitCode = 1;
});
