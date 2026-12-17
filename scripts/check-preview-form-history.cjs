// Read-only browser and FHIR checks of the installed projection.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const origin = new URL(process.argv[2]).origin;
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  try {
    for (const width of [1366, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: 875 },
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(15000);
      const failures = [];
      page.on("pageerror", (e) => {
        console.log(e.message);
        failures.push(e.message);
      });
      page.on("response", (r) => {
        if (r.status() >= 400 && r.url().startsWith(origin + "/fhir/"))
          failures.push([r.status(), r.url().split("?")[0]]);
      });
      await page.route("**/*", (r) =>
        r.request().method() === "GET" &&
        new URL(r.request().url()).origin === origin
          ? r.continue()
          : r.abort()
      );
      const fits = async () =>
        assert(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1
          )
        );
      await page.goto(
        origin + "/forms/collections/cf-form-177a59c18f938352b38f706d152b6bfb"
      );
      const saves = page.locator(".form-history li");
      await saves.first().waitFor();
      assert.match(page.url(), /\/51226733\?activity=history/);
      assert.equal(await saves.count(), 6);
      await fits();
      await saves.first().getByRole("button").click();
      await page
        .getByRole("dialog", { name: "Changes to the form" })
        .locator("h3")
        .first()
        .waitFor();
      await page.keyboard.press("Escape");
      await saves.last().locator("a").click();
      await page.getByText("Original response", { exact: true }).waitFor();
      await page.locator(".structured-document").waitFor();
      const version = new URL(page.url()).searchParams.get("version");
      const result = await page.request.get(
        origin + "/fhir/Composition/cf-51226733/_history/" + version
      );
      const raw = await result.json();
      assert.equal(raw.date, "2019-08-19T15:25:13.482Z");
      assert(raw.contained[0].item.some((i) => i.linkId === "projectid"));
      await fits();
      console.log(width, "CARIN history, comparison and version", version);
      for (const [id, count] of [
        [498537691, 127],
        [504662088, 10],
        [510234559, 127],
      ]) {
        await page.goto(origin + "/p/page/" + id + "?sessions=1#sessions");
        const entries = page.locator(".ct-agenda-list article");
        await entries.first().waitFor();
        assert.equal(await entries.count(), count);
        await fits();
        if (id === 498537691) {
          await page.locator(".ct-days button").nth(1).click();
          await page.waitForFunction(
            (n) =>
              document.querySelectorAll(".ct-agenda-list article").length < n,
            count
          );
          const filtered = await entries.count();
          assert(filtered > 0);
          await page.reload();
          await entries.first().waitFor();
          assert.equal(await entries.count(), filtered);
          const [file] = await Promise.all([
            page.waitForEvent("download"),
            page.locator(".ct-agenda-info button").click(),
          ]);
          const text = require("node:fs").readFileSync(
            await file.path(),
            "utf8"
          );
          assert.equal(filtered, 68);
          await page.getByText(/One session lacks a valid time slot/).waitFor();
          assert.equal(text.split("BEGIN:VEVENT").length - 1, 67);
        }
      }
      assert.deepEqual(failures, []);
      console.log(
        width,
        "event, day filter, calendar, track and capture passed"
      );
      await page.close();
    }
  } finally {
    await browser.close();
  }
})();
