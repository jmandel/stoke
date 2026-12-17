// Non-mutating preview checks. The browser journey in engine-session-browser
// exercises actual submissions, new page publication and a cancellation race.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const mappings = require("./confiforms/session-pages.json");
const origin = new URL(process.argv[2]).origin;
(async () => {
  const b = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  try {
    for (const width of [1366, 390]) {
      const p = await b.newPage({ viewport: { width, height: 820 }, serviceWorkers: "block" });
      p.setDefaultTimeout(17000);
      await p.route("**/*", (r) =>
        r.request().method() === "GET" && new URL(r.request().url()).origin === origin
          ? r.continue()
          : r.abort(),
      );
      await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
      const errors = [];
      p.on("pageerror", (e) => errors.push(e.message));
      p.on("response", (r) => {
        if (r.status() === 404 && r.url().startsWith(origin + "/fhir/Basic/pref-")) return;
        if (r.status() >= 400 && r.url().startsWith(origin + "/fhir/")) errors.push(r.url());
      });
      const fits = async () =>
        assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), p.url());
      for (const e of Object.values(mappings)) {
        const ids = new Set([...Object.values(e.tracks), ...e.additional, ...e.cancelled]);
        await p.goto(origin + "/p/page/" + e.event);
        await p.locator(".ct-explore").waitFor();
        assert.equal(await p.locator(".ct-directory,.ct-agenda").count(), 0);
        await p
          .locator(".ct-navigation")
          .getByRole("link", { name: /Tracks/ })
          .click();
        await p.locator(".ct-line").first().waitFor();
        const links = await p
          .locator(".ct-directory .ct-line")
          .evaluateAll((els) => els.map((a) => Number(a.pathname.split("/").pop())));
        for (const id of ids) assert(links.includes(id), "Missing track " + id);
        assert.equal(
          await p.locator(".ct-directory .ct-line").filter({ hasText: "Cancelled ·" }).count(),
          e.cancelled.length,
        );
        await fits();
        console.log(width, e.number, links.length, "tracks", e.cancelled.length, "cancelled");
        if (e.number === "44") {
          const search = p.getByRole("searchbox", { name: "Find a track" });
          await search.fill("Questionnaires");
          await p.waitForURL((url) => url.searchParams.get("track") === "Questionnaires");
          const filtered = p.url();
          await p.locator(".ct-directory .ct-line").filter({ hasText: "Questionnaires" }).first().click();
          await p.getByRole("navigation", { name: "Track", exact: true }).waitFor();
          await p.goBack();
          await p.locator(".ct-directory .ct-line").first().waitFor();
          assert.equal(p.url(), filtered);
          assert.equal(await search.inputValue(), "Questionnaires");
        }
        await p
          .locator(".ct-navigation")
          .getByRole("link", { name: /Schedule/ })
          .click();
        await p.locator(".ct-agenda").first().waitFor();
        await fits();
        if (e.number === "44") {
          await p.getByText("Propose a session", { exact: true }).first().click();
          await p.getByRole("checkbox", { name: "Questionnaires", exact: true }).waitFor();
          assert.equal(await p.getByRole("checkbox", { name: /Physical Activity/ }).count(), 0);
          assert.equal(await p.getByRole("checkbox").count(), links.length - e.cancelled.length);
          await fits();
          await p.goto(origin + "/pages/cf-498545271?sessions=1");
          await p.getByText("Track cancelled", { exact: true }).first().waitFor();
          await p.locator(".ct-agenda").first().waitFor();
          assert.equal(await p.getByText("Propose a session", { exact: true }).count(), 0);
        }
      }
      await p.goto(origin + "/pages/cf-288074788?sessions=1");
      await p.locator(".ct-agenda").first().waitFor();
      assert.equal(await p.locator(".ct-agenda-list article").count(), 0);
      assert.deepEqual(errors, []);
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
