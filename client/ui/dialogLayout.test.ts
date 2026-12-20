import { expect, test } from "bun:test";
import { resolve } from "node:path";

const playwright = process.env.PLAYWRIGHT_MODULE;
test.if(!!playwright)("mobile forms, busy confirmation, issue controls and workspace empty states", async () => {
  const { chromium } = await import(playwright!);
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "dialogFixture.tsx")],
    target: "browser", format: "iife",
  });
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 600 } });
    page.setDefaultTimeout(3000);
    page.on("pageerror", (error: Error) => console.error(error));
    await page.route("http://localhost/", (route: any) => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
    await page.goto("http://localhost/");
    for (const path of ["../design.css", "ui.css", "../calendar/calendar.css"]) {
      const css = await Bun.build({ entrypoints: [resolve(import.meta.dir, path)], target: "browser" });
      await page.addStyleTag({ content: await css.outputs.find((o) => o.path.endsWith(".css"))!.text() });
    }
    await page.addScriptTag({ content: await build.outputs[0].text() });
    const children = page.getByLabel("child", { exact: true });
    await children.first().waitFor({ timeout: 3000 });
    expect(await children.count()).toBe(2);
    expect(await page.locator(".iq-question").first().evaluate((el: HTMLElement) => getComputedStyle(el).display)).toBe("grid");
    expect(await page.locator("fieldset").evaluate((el: HTMLElement) => getComputedStyle(el).borderTopWidth)).toBe("0px");
    await children.nth(1).fill("updated");
    await page.getByLabel("Remove answer").first().click();
    expect(await children.count()).toBe(1);
    expect(await children.inputValue()).toBe("updated");
    await page.getByText("Submit", { exact: true }).click();
    expect(JSON.parse(await page.title())[0].answer).toEqual([
      { valueString: "B", item: [{ linkId: "child", answer: [{ valueString: "updated" }] }] },
    ]);
    await page.getByText("Cancel").click();
    await page.getByText("Keep editing").waitFor();
    expect(await page.locator(".cal-body").evaluate((el: HTMLElement) =>
      el.inert && el.clientHeight > 0 && el.scrollHeight > el.clientHeight)).toBeTrue();
    expect(await page.locator("dialog > footer").evaluate((el: HTMLElement) =>
      el.inert && el.getBoundingClientRect().bottom <= innerHeight)).toBeTrue();
    await page.evaluate(() => window.dispatchEvent(new Event("busy")));
    await page.waitForSelector(".ui-danger-btn:disabled");
    await page.keyboard.press("Escape");
    expect(await page.locator("dialog").isVisible()).toBeTrue();
    const issues = await Bun.build({ entrypoints: [resolve(import.meta.dir, "../issues/issues.css")] });
    await page.addStyleTag({ content: await issues.outputs[0].text() });
    await page.evaluate(() => window.dispatchEvent(new Event("workflow")));
    await page.getByText("Sign in to record a resolution.").waitFor({ timeout: 2000 });
    expect(await page.locator(".iq-proposal").textContent()).not.toContain("resolution form");
    for (const label of ["View workflow", "More actions"]) {
      const button = page.getByRole("button", { name: label, exact: true });
      await button.waitFor({ timeout: 2000 });
      const state = await page.locator(".iq-workflow-state .iq-state").boundingBox();
      const control = await button.boundingBox();
      expect(control.height).toBeGreaterThanOrEqual(44);
      expect(Math.abs(state.y + state.height / 2 - control.y - control.height / 2)).toBeLessThan(1);
      if (label === "View workflow") await page.evaluate(() => window.dispatchEvent(new Event("signin")));
    }
    let attempts = 0;
    await page.route("**/analytics/catalog.json", (route: any) => route.fulfill({
      status: 503, json: { error: ++attempts === 1 ? "Temporarily unavailable" : "Analytics is not configured on this server." },
    }));
    await page.evaluate(() => window.dispatchEvent(new Event("analytics")));
    await page.getByText("Retry").click();
    await page.getByText(/Analytics isn’t set up/).waitFor();
    expect(await page.getByText("Retry").count()).toBe(0);
    await page.route("**/Practitioner/$community", (route: any) => route.fulfill({
      json: { resourceType: "Bundle", type: "collection" },
    }));
    await page.evaluate(() => window.dispatchEvent(new Event("directory")));
    await page.getByText(/no directory listings/).waitFor();
    expect(await page.getByRole("alert").count()).toBe(0);
  } finally {
    await browser.close();
  }
}, 15000);
