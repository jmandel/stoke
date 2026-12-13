// Exercise real preference writes only on the resettable rehearsal server.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage({ hasTouch: true, colorScheme: "dark", viewport: { width: 390, height: 840 } });
    await page.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    page.setDefaultTimeout(10000);
    const code = "FHIR-3002",
      path = "/browse/" + code;
    const user = async (id) => {
      await page.goto(origin + "/llms.txt");
      await page.evaluate((id) => localStorage.setItem("stoke.person", id), id);
      const loaded = page.waitForResponse((r) => r.url().includes("/Basic/pref-") && r.request().method() === "GET");
      await page.goto(origin + path);
      const response = await loaded;
      assert.ok(response.ok() || response.status() === 404);
      await response.finished();
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    };
    await user("u-you");
    const follow = page.getByRole("button", { name: "Follow issue in Inbox", exact: true });
    const unfollow = page.getByRole("button", { name: "Unfollow issue", exact: true });
    const toggle = async (button) => {
      const writing = page.waitForResponse((r) => r.url().includes("/Basic/pref-") && r.request().method() === "PUT");
      await button.tap();
      const res = await writing;
      assert.ok(res.ok(), "preference PUT " + res.status());
    };
    if (!(await unfollow.isVisible())) await toggle(follow);
    await unfollow.waitFor();
    await page.goto(origin + "/inbox");
    const section = page.locator("section").filter({ hasText: "Issues I follow" });
    await section.locator('a[href="' + path + '"]').tap();
    await unfollow.waitFor();
    await user("u-importer");
    await follow.waitFor();
    await page.goto(origin + "/inbox");
    await section.getByText(/Use the eye/).waitFor();
    await user("u-you");
    await toggle(unfollow);
    await follow.waitFor();
    await page.goto(origin + "/inbox");
    await section.getByText(/Use the eye/).waitFor();
    console.log("Follow, Inbox, reopen, separate account and unfollow passed");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
