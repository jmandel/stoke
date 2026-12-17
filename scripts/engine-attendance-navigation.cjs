// Read the disposable five-day WGM fixture, without submitting attendance.
const assert = require("node:assert/strict");
module.exports = async function attendanceNavigation(browser, root) {
  assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
  for (const width of [1366, 390]) {
    const page = await browser.newPage({
      viewport: { width, height: 850 }, isMobile: width < 500, hasTouch: width < 500, serviceWorkers: "block",
    });
    const errors = [];
    let reads = 0;
    page.setDefaultTimeout(9000);
    page.on("pageerror", e => errors.push(e.message));
    await page.route("**/*", route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== root) return route.abort();
      if (url.pathname === "/fhir/Questionnaire/wgm-fhiri") reads++;
      if (url.pathname.startsWith("/fhir/QuestionnaireResponse") && req.method() !== "GET") {
        errors.push("Unexpected attendance submission");
        return route.abort();
      }
      return route.continue();
    });
    await page.addInitScript(() => localStorage.setItem("stoke.person", "drew"));
    const button = name => page.getByRole("button", { name, exact: true });
    const days = page.getByRole("navigation", { name: "Meeting days" }).getByRole("button");
    const whole = page.getByRole("table", { name: "Whole meeting attendance" });
    const note = page.getByLabel("Notes for Specification feedback");
    const group = page.getByRole("table", { name: "Day attendance" });
    try {
      await page.goto(root + "/pages/wgm-week");
      const link = page.getByRole("link", { name: /View or update attendance/ });
      await link.waitFor();
      const minutes = page.url();
      await link.click();
      await group.waitFor();
      assert.equal(new URL(page.url()).searchParams.get("session"), "2026-11-02-q1");
      await page.getByRole("combobox", { name: "Specification feedback", exact: true }).selectOption("partial");
      await note.fill("private unsubmitted note");
      const initial = reads;
      await days.nth(2).click();
      await button("Whole meeting").click();
      await whole.waitFor();
      const bookmark = page.url();
      assert.equal(bookmark, root + "/forms/wgm-fhiri?day=2026-11-04&roll=whole");
      assert.equal(await days.nth(2).getAttribute("aria-pressed"), "true");
      await days.first().click();
      await group.waitFor();
      assert.equal(await note.inputValue(), "private unsubmitted note");
      assert.equal(reads, initial);
      await button("Discard edits").click();
      await button("Discard edits").waitFor({state:"hidden"});
      await days.nth(2).click();
      await button("Whole meeting").click();
      assert.equal(page.url(), bookmark);
      await page.goBack();
      await page.waitForURL(minutes);
      await link.waitFor();
      await page.goForward();
      await page.waitForURL(bookmark);
      await whole.waitFor();
      await page.reload();
      await whole.waitFor();
      assert.equal(await days.nth(2).getAttribute("aria-pressed"), "true");
      await page.getByLabel("Notes for Questionnaire design").waitFor();
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await button("Hide roll").click();
      await page.reload();
      await button("Show roll").waitFor();
      assert.equal(await days.nth(2).getAttribute("aria-pressed"), "true");
      await page.goto(root + "/forms/wgm-fhiri?session=2026-11-04-q99");
      await page.getByText(/Session unavailable/).waitFor();
      assert.equal(await button("Save attendance").count(), 0);
      await days.last().click();
      await page.getByLabel("Notes for Next meeting").waitFor();
      assert.equal(new URL(page.url()).searchParams.get("day"), "2026-11-06");
      assert.deepEqual(errors, []);
      console.log(width, "attendance kept day, roll, Back, Forward and unsaved edits, rejected stale session");
    } finally {
      await page.close();
    }
  }
};
