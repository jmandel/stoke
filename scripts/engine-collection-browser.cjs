// Use only with the disposable local workspace fixture.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.argv[2];
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  const errors = [];
  async function open(person) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, serviceWorkers: "block" });
    await page.addInitScript((id) => localStorage.setItem("stoke.person", id), person);
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === root ? route.continue() : route.abort(),
    );
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("response", (r) => {
      if (
        r.status() >= 400 &&
        !([409, 412].includes(r.status()) && r.url().endsWith("/QuestionnaireResponse")) &&
        r.url().includes("/fhir/") &&
        !r.url().includes("/Basic/pref-")
      )
        void r
          .text()
          .then((text) => console.error(r.status(), r.url(), text.slice(0, 270)))
          .catch(() => {});
    });
    page.setDefaultTimeout(8000);
    return page;
  }
  const p = await open("drew");
  const link = (name, page = p) => page.getByRole("link", { name, exact: true });
  const button = (name, page = p) => page.getByRole("button", { name, exact: true });
  const status = async (value) =>
    p
      .locator(".fc-status")
      .getByText(value, { exact: true })
      .or(p.locator(".fc-status").filter({ hasText: value }))
      .first()
      .waitFor();
  const heading = async (name) => p.getByRole("heading", { name, exact: true }).waitFor();
  const shoot = async (name) => {
    if (process.env.FORM_SHOTS) await p.screenshot({ path: process.env.FORM_SHOTS + "/collection-" + name + ".png" });
  };
  try {
    await p.goto(root + "/forms");
    await link("Templates").click();
    await link("New template").first().click();
    await p.getByLabel("Title", { exact: true }).fill("Planning topics");
    await p.getByLabel("Question or heading", { exact: true }).fill("Proposed topic");
    await p.getByLabel("Required", { exact: true }).check();
    await button("Publish form").click();
    await link("Collect responses").waitFor();
    const template = p.url();
    await link("Collect responses").click();
    await p.getByLabel("Collection name").fill("January topics");
    await p.getByPlaceholder("Find a published page by title").fill("FHIR Infrastructure WGM minutes");
    await p.locator(".fc-choices button").filter({ hasText: "FHIR Infrastructure WGM minutes" }).click();
    assert.equal(await p.getByLabel("Who can read responses?").inputValue(), "readers");
    await p.getByLabel("Who can read responses?").selectOption("private");
    await p.getByLabel("Schedule", { exact: true }).check();
    await p.getByLabel("Close at (optional)").fill("2000-01-01T00:00");
    assert.ok(await button("Review collection").isDisabled());
    await p.getByLabel("Close at (optional)").fill("");
    await shoot("setup");
    await button("Review collection").click();
    await button("Create collection").click();
    await status("scheduled");
    const january = p.url();
    assert.equal(await link("Fill out").count(), 0);
    await link("Settings").click();
    await p.getByLabel("Open now", { exact: true }).check();
    await button("Save settings").click();
    await button("Confirm save settings").click();
    await status("open");
    await link("Responses").click();
    const other = await open("sam");
    await other.goto(january);
    await link("Fill out", other).click();
    await button("Submit response", other).click();
    await other
      .getByRole("alert")
      .filter({ hasText: /is required/ })
      .waitFor();
    await other.getByLabel("Proposed topic", { exact: true }).fill("Interoperability");
    await link("Settings").click();
    await p.getByLabel("Who can read responses?").selectOption("readers");
    await button("Save settings").click();
    await button("Confirm save settings").click();
    await p.getByLabel("Who can read responses?").waitFor();
    const conflict = other.waitForResponse((r) => r.url().endsWith("/QuestionnaireResponse") && r.status() === 412, {
      timeout: 7000,
    });
    await button("Submit response", other).click();
    await conflict;
    await other.getByText(/All readers of the owning space can read your answers/).waitFor();
    assert.ok(await button("Submit response", other).isDisabled());
    await button("Use these settings", other).click();
    assert.equal(await other.getByLabel("Proposed topic", { exact: true }).inputValue(), "Interoperability");
    await button("Submit response", other).click();
    await other.waitForURL(root + "/responses/*");
    await link("January topics", other).waitFor();
    await p.goto(january);
    await heading("1 response");
    assert.equal(await link("Amend").count(), 0);
    await p.getByRole("searchbox", { name: "Search responses" }).fill("Interop");
    const download = p.waitForEvent("download");
    await button("Export CSV").click();
    const csv = require("node:fs").readFileSync(await (await download).path(), "utf8");
    assert.match(csv, /Interoperability/);
    await link("Summary").click();
    await p.getByText(/1 answered/).waitFor();
    await link("Where used").click();
    await p.getByText(/no visible placements/).waitFor();
    await link("Settings").click();
    await button("Close now").click();
    await button("Confirm close now").click();
    await status("closed");
    await button("Archive").click();
    await button("Confirm archive").click();
    await status("archived");
    await button("Restore").click();
    await button("Confirm restore").click();
    await status("closed");
    await link("Start another").click();
    await p.getByLabel("Collection name").fill("May topics");
    await p.getByLabel("Who can read responses?").selectOption("private");
    await button("Review collection").click();
    await button("Create collection").click();
    await heading("0 responses");
    const may = p.url();
    assert.notEqual(january, may);
    await p.goto(template);
    await p
      .locator(".fm-row")
      .filter({ hasText: "January topics" })
      .getByText(/1 responses?/)
      .waitFor();
    await link("New version").click();
    await p.getByLabel("Question or heading", { exact: true }).fill("New topic");
    await button("Publish form").click();
    await link("Collect responses").waitFor();
    await p.goto(may);
    await link("Update available").click();
    await button("Use new version").click();
    await button("Confirm use new version").click();
    await link("Planning topics · v2").waitFor();
    const published = await link("Planning topics · v2").getAttribute("href");
    await other.goto(may);
    await link("Fill out", other).click();
    const unsent = other.getByLabel("New topic", { exact: true });
    await unsent.fill("Preserve this topic");
    await button("Close now").click();
    await button("Confirm close now").click();
    await status("closed");
    await button("Submit response", other).click();
    await other.getByRole("alert").filter({ hasText: "still here" }).waitFor();
    assert.equal(await unsent.inputValue(), "Preserve this topic");
    await p.getByLabel("Open now", { exact: true }).check();
    await button("Reopen").click();
    await button("Confirm reopen").click();
    await status("open");
    await link("Responses").click();
    await heading("0 responses");
    await button("Check again", other).click();
    await button("Use these settings", other).click();
    await button("Submit response", other).click();
    await other.waitForURL(root + "/responses/*");
    await p.reload();
    await heading("1 response");
    const guest = await open("guest");
    await guest.goto(may);
    await guest.getByRole("heading", { name: "0 responses", exact: true }).waitFor();
    assert.equal(await button("Export CSV", guest).count(), 0);
    await p.goto(root + "/forms?tab=collections");
    await p.getByRole("searchbox", { name: "Find forms" }).fill("January");
    const row = p.locator(".fc-entry").filter({ hasText: "January topics" });
    await row.getByText("1 response", { exact: true }).waitFor();
    assert.doesNotMatch(await row.innerText(), /Home unavailable/);
    await row.click();
    await link("Planning topics · v1").waitFor();
    await p.goBack();
    await p.locator(".fc-entry").first().waitFor();
    assert.equal(await p.getByRole("searchbox", { name: "Find forms" }).inputValue(), "January");
    await shoot("list");
    await p.setViewportSize({ width: 855, height: 810 });
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await p.setViewportSize({ width: 390, height: 810 });
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await shoot("mobile");
    await p.goto(root + "/responses/cfm-response");
    await p.locator("summary").filter({ hasText: "Where used" }).click();
    const placement = p.locator("details").getByRole("link", { name: "Archived workshop", exact: true });
    await placement.click();
    await p.locator(".page-form" + new URL(p.url()).hash).waitFor();

    // The same required question can be left blank in a shared register.
    await p.setViewportSize({ width: 1280, height: 860 });
    await p.goto(root + published);
    await link("Collect responses").click();
    await p.getByLabel("Collection name").fill("Shared planning");
    await p.getByPlaceholder("Find a published page by title").fill("FHIR Infrastructure WGM minutes");
    await p.locator(".fc-choices button").filter({ hasText: "FHIR Infrastructure WGM minutes" }).click();

    await p.getByLabel("How should people work?").selectOption("shared");
    await button("Review collection").click();
    await button("Create collection").click();
    await heading("0 entries");
    const list = p.url();
    await link("Add entry").click();
    await button("Save changes").click();
    await button("Edit document").waitFor();
    const url = p.url();

    await other.goto(url);
    await button("Edit document", other).click();
    await button("Edit document").click();
    const mine = p.getByLabel("New topic", { exact: true }),
      theirs = other.getByLabel("New topic", { exact: true });
    await mine.fill("Draft by Drew");
    await theirs.fill("Draft by Sam");
    await button("Save changes", other).click();
    await other.getByText("Draft by Sam", { exact: true }).waitFor();
    await button("Save changes").click();
    await button("Review combined changes").waitFor();
    assert.ok(await button("Review combined changes").isDisabled());
    await p.getByLabel(/Keep my answer/).check();
    await button("Review combined changes").click();
    assert.equal(await mine.inputValue(), "Draft by Drew");
    await button("Save changes").click();
    await p.getByText("Draft by Drew", { exact: true }).waitFor();
    await p.goto(list);
    await heading("1 entry");
    await link("Edit entry").waitFor();
    await link("Settings").click();
    assert.ok(await p.getByLabel("How should people work?").isDisabled());

    await p.getByLabel("Signed-in readers can add entries").uncheck();
    await button("Save settings").click();
    await button("Confirm save settings").click();
    await p.getByLabel("How should people work?").waitFor();
    for (const path of ["/forms?tab=collections", published]) {
      await p.goto(root + path);
      const direct = p
        .locator("article.fm a")
        .filter({ hasText: "Shared planning" })
        .filter({ hasText: "FHIR Infrastructure WGM minutes" });
      assert.equal(await direct.getAttribute("href"), new URL(url).pathname);
      await direct.click();
      await button("Edit document").waitFor();
      await link("Settings").waitFor();
    }
    console.log("Blank saved, conflict reviewed, user chose correct side, entry list and access lock passed");

    assert.deepEqual(errors, []);
    console.log("Collections, scheduling, response authority, CSV, archive, restore, versions and Back passed");
  } catch (error) {
    console.error(
      p.url(),
      (
        await p
          .locator("article.fm")
          .innerText({ timeout: 800 })
          .catch(() => "")
      ).slice(0, 680),
    );
    throw error;
  } finally {
    await browser.close();
  }
})();
