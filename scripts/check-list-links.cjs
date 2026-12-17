// Read-only browser checks against the signed-in demo. Optional local bundle
// override is confined to static files, leaving API and FHIR reads unchanged.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { readdirSync } = require("node:fs");
const { join } = require("node:path");
const [, , base, bundle] = process.argv.filter((arg) => arg !== "--wiki");
assert(
  base === require("../deploy/ingestion.json").sites.stoke.origin ||
    /^https:\/\/[\w.-]+\.ts\.net:\d+$|^http:\/\/127\.0\.0\.1:\d+$/.test(base),
  "Supply a demo origin without a trailing slash",
);
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    const page = await browser.newPage({ serviceWorkers: "block" });
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.name));
    await page.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    const files = bundle && new Set(readdirSync(bundle));
    console.log(files ? "Local UI override with served data" : "Served UI and data");
    let build;
    page.on("response", (response) => {
      if (response.url() !== base + "/fhir/Practitioner/$directory") return;
      const id = response.headers()["x-stoke-build"];
      if (!/^[0-9a-f]{16}$/.test(id)) return;
      if (!build) console.log("Server build", id);
      else if (build !== id) errors.push("Server build changed during check");
      build = id;
    });
    // Block automatic session writes and outside requests as well as form submissions.
    await page.routeWebSocket(/.*/, (socket) => socket.close());
    await page.route("**/*", (route) => {
      const request = route.request();
      if (request.method() !== "GET" || new URL(request.url()).origin !== base) return route.abort();
      if (files) {
        const file =
          request.resourceType() === "document" ? "index.html" : new URL(request.url()).pathname.slice(1);
        if (files.has(file)) return route.fulfill({ path: join(bundle, file) });
      }
      return route.continue();
    });
    const length = () => page.evaluate(() => history.length);
    const param = (k) => new URL(page.url()).searchParams.get(k);
    const label = (name) => page.getByLabel(name, { exact: true });
    async function refine(path, apply, verify) {
      await page.goto(base + path);
      const count = await length();
      await apply();
      await verify();
      assert.equal(await length(), count, "Refinements added history at " + path);
      await page.reload();
      await verify();
      console.log("Restored", path);
    }
    await refine(
      "/forms?tab=templates",
      async () => {
        const field = label("Find forms");
        await field.pressSequentially("test");
        assert(await field.evaluate((el) => document.activeElement === el));
        await label("My templates").check();
      },
      async () => {
        assert.equal(await label("Find forms").inputValue(), "test");
        assert(await label("My templates").isChecked());
      },
    );
    await refine(
      "/inbox?view=requests",
      async () => {
        await label("Filter requests").fill("FHIR-60100");
        await label("Include completed").check();
        await page.getByRole("link", { name: "Sent by me" }).click();
      },
      async () => {
        assert.equal(await label("Filter requests").inputValue(), "FHIR-60100");
        assert.equal(param("scope"), "sent");
        assert(await label("Include completed").isChecked());
      },
    );
    await label("Filter requests").fill("user@example.org");
    await page.waitForURL((url) => !url.searchParams.has("q"));
    assert.equal(await label("Filter requests").inputValue(), "user@example.org");
    assert.equal(param("q"), null);
    await page.getByRole("link", { name: "Work groups", exact: true }).click();
    await label("Receiving group").selectOption("unknown");
    assert.equal(param("group"), "unknown");
    assert.equal(param("completed"), null);
    await refine(
      "/admin/spaces",
      async () => {
        await page.locator(".sa-tools input").fill("FHIR");
      },
      async () => assert.equal(await page.locator(".sa-tools input").inputValue(), "FHIR"),
    );
    // The release can still be serving schedules written before the pool
    // limit was removed. Verify the public operation used by this UI too.
    const schedules = await page.request.get(base + "/fhir/Basic/$cycles", { maxRedirects: 0 });
    assert.equal(schedules.status(), 200);
    const rounds = (await schedules.json()).cycles.flatMap(cycle => cycle.ballots);
    assert(rounds.length && rounds.every(round => !Object.hasOwn(round, "seats")),
      "Ballot schedules must omit the obsolete signup cap");
    console.log("Checked", rounds.length, "rounds without a signup cap");
    await refine(
      "/ballots",
      async () => {
        await label("Search ballots").pressSequentially("access");
        await page.getByRole("button", { name: "Accepting signups", exact: true }).click();
      },
      async () => {
        assert.equal(await label("Search ballots").inputValue(), "access");
        assert.equal(param("view"), "open");
        assert(param("cycle"));
      },
    );
    const destination = page.locator('.ballot-screen strong a[href*="round="]').first();
    if (await destination.count()) {
      const url = page.url();
      await destination.click();
      assert(param("round"));
      await page.goBack();
      assert.equal(await label("Search ballots").inputValue(), "access");
      assert.equal(page.url(), url);
      console.log("Ballot detail Back passed");
    }
    await refine(
      "/analytics/definitions",
      async () => {
        await label("Find a view or column").fill("task");
        await label("Resource type").selectOption("Task");
      },
      async () => {
        assert.equal(await label("Find a view or column").inputValue(), "task");
        assert.equal(await label("Resource type").inputValue(), "Task");
      },
    );
    await refine(
      "/",
      async () => {
        await page.getByRole("button", { name: "Reported by me", exact: true }).click();
      },
      async () =>
        assert.equal(
          await page
            .getByRole("button", { name: "Reported by me", exact: true })
            .getAttribute("aria-pressed"),
          "true",
        ),
    );
    // The full import has a track directory and a CDS page with two live issue lists.
    if (process.argv.includes("--wiki")) {
      const firstList = page.locator(".folio-list").first();
      const secondList = page.locator(".folio-list").nth(1);
      const button = (list, name) => list.getByRole("button", { name, exact: true });
      const track = label("Find a track");
      const firstTrack = page.locator(".ct-directory .ct-line").first();
      for (const width of [1366, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await page.goto(base + "/pages/cf-498537691#tracks");
        await track.waitFor();
        const initial = await length();
        const root = await page.locator(".ct-directory").elementHandle();
        await track.pressSequentially("fhir");
        assert(await track.evaluate((el) => document.activeElement === el));
        await firstTrack.waitFor();
        assert.equal(param("track"), "fhir");
        assert.equal(new URL(page.url()).hash, "#tracks");
        assert.equal(await length(), initial);
        assert(await root.evaluate((el) => el.isConnected), "Reader remounted");
        const address = page.url();
        await firstTrack.click();
        await page.getByRole("button", { name: "Sign up", exact: true }).waitFor();
        // The return link can initially contain the placeholder “Event”.
        await page.locator('.ct-panel .ct-actions a[href*="498537691"]').filter({ hasText: /Connectathon/i }).waitFor();
        await page.goBack();
        assert.equal(await track.inputValue(), "fhir");

        assert.equal(page.url(), address);
        await page.goForward();
        await page.getByRole("button", { name: "Sign up", exact: true }).waitFor();
        await page.goBack();
        await track.fill("reader@example.org");
        await page.waitForURL((url) => !url.searchParams.has("track"));
        assert.equal(await track.inputValue(), "reader@example.org");
        assert(!page.url().includes("reader"));
        assert.equal(param("track"), null);
        await track.fill("fhir");
        await firstTrack.waitFor();
        // Role filters are user-facing values. A stale link remains clearable
        // even when no visible system advertises that role today.
        const roster = new URL(await firstTrack.getAttribute("href"), base);
        roster.searchParams.set("trackRole", "Former role");
        await page.goto(roster.href);
        const role = label("Filter by role");
        assert.equal(await role.inputValue(), "Former role");
        await role.selectOption("");
        await page.waitForURL((url) => !url.searchParams.has("trackRole"));
        await page.goto(base + "/pages/cf-441520961");
        const first = firstList.locator("tbody tr td a").first();
        const key = (await first.innerText()).trim();
        assert(/^[A-Z]+-\d+$/.test(key));
        const before = await length();
        await page.getByTitle("Comments", { exact: true }).first().click();
        await label("New comment").fill("unsent");
        await label("Filter threads").selectOption("open");
        await label("Close panel").click();
        await button(firstList, "Filter").click();
        const condition = label("Additional issue condition");
        await condition.fill("key = " + key);
        assert.equal(param("list1"), null);
        await button(secondList, "Summary").click();
        assert.equal(await condition.inputValue(), "key = " + key);
        await button(firstList, "Apply").click();
        // The old first row can still be visible before the new request starts.
        await firstList.locator("tbody tr:only-child td a").first().waitFor();
        assert.equal((await first.innerText()).trim(), key);
        assert.equal(param("list1"), "key = " + key);
        assert.equal(param("list2Sort"), "2");
        await page.getByTitle("Comments", { exact: true }).first().click();
        assert.equal(await label("New comment").inputValue(), "unsent");
        assert.equal(await length(), before);
        await page.reload();
        assert.equal(await label("Filter threads").inputValue(), "open");
        await label("Close panel").click();
        assert.equal((await first.innerText()).trim(), key);
        assert.equal(await firstList.locator("tbody tr").count(), 1);
        await button(firstList, "Clear").click();
        assert.equal(param("list1"), null);
        assert.equal(param("list2Sort"), "2");
        await button(firstList, "Filter").click();
        await condition.fill("reporter = reader@example.org");
        await button(firstList, "Apply").click();
        assert.equal(param("list1"), null);
        assert(!page.url().includes("reader"));
        assert.equal(await firstList.getByRole("link", { name: "Open all" }).count(), 0);
        await page.goto(base + "/pages/cf-441520961?list1=follow+Basic%2Funtrusted");
        await firstList.getByText("Enter a single issue condition.", { exact: true }).waitFor();
        console.log("Restored track and independent live lists at", width);
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
})();
