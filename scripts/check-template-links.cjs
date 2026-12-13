// This authors and publishes pages on the disposable rehearsal instance.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
const template = "cf-tpl-41386035";
const button = (p, name) => p.getByRole("button", { name, exact: true });
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    for (const width of [1366, 390]) {
      const id = crypto.randomUUID().slice(0, 8);
      const p = await browser.newPage({
        hasTouch: width < 500,
        isMobile: width < 500,
        colorScheme: width < 500 ? "dark" : "light",
        viewport: { width, height: 840 },
      });
      await p.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(origin + "/")
          ? r.continue()
          : r.abort(),
      );
      await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
      p.setDefaultTimeout(8000);
      const title = p.getByPlaceholder("Give the page a name");
      if (process.argv.includes("--imported")) {
        await p.goto(origin + "/pages/cf-108070589");
        const restored = p.locator('a.create-child[href*="template=' + template + '"]');
        await restored.click();
        await title.waitFor();
        assert.equal(new URL(p.url()).searchParams.get("parent"), "cf-108070589");
        assert.ok(/\d{4}-\d{2}-\d{2}/.test(await title.inputValue()));
        console.log(width, "px FHIRI imported template link and date passed");
      }
      await p.goto(origin + "/pages/new?space=FHIRI");
      await title.fill("Template check " + id);
      await button(p, "Create draft").click();
      await p.locator(".folio-insert").click();
      await button(p, "Template link").click();
      const dialog = p.getByRole("dialog");
      await dialog.getByLabel("Link label").fill("Add notes");
      await dialog.locator('select[name="template"]').selectOption(template);
      const pattern = "@currentDate @spaceKey " + id;
      await dialog.getByLabel("Suggested page title (optional)").fill(pattern);
      assert.ok(await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
      await button(dialog, "Insert").click();
      await p.getByTitle("Edit Template link", { exact: true }).click();
      assert.equal(await dialog.getByLabel("Suggested page title (optional)").inputValue(), pattern);
      await dialog.getByLabel("Link label").fill("Add minutes");
      await button(dialog, "Update").click();
      await button(p, "Review changes").click();
      await button(p, "Publish").click();
      const link = p.locator("a.create-child", { hasText: "Add minutes" });
      const query = new URL(await link.getAttribute("href"), origin).searchParams;
      const parent = new URL(p.url()).pathname.split("/")[2];
      assert.equal(query.get("parent"), parent);
      assert.equal(query.get("template"), template);
      await link.click();
      await title.waitFor();
      assert.match(await title.inputValue(), new RegExp("^\\d{4}-\\d{2}-\\d{2} FHIRI " + id + "$"));
      await title.fill("Revised " + id);
      await button(p, "Create draft").click();
      await p.locator(".folio-insert").waitFor();
      const child = new URL(p.url()).pathname.split("/")[2];
      const composition = await p.evaluate(async (child) => (await fetch("/fhir/Composition/" + child)).json(), child);
      const ext = (name) => composition.extension.find((e) => e.url.endsWith("/" + name));
      assert.equal(composition.title, "Revised " + id);
      assert.equal(ext("parent-page").valueReference.reference, "Composition/" + parent);
      assert.match(ext("from-template").valueUri, new RegExp("^Composition/" + template + "/_history/[0-9]+$"));
      console.log(width, "px template link insert, edit, publish, open, customize and FHIR references passed");
      await p.close();
    }
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
