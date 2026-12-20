import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { actionExtension } from "../src/blocks/checklist";
import { SYS_ISSUE_KEY } from "../src/model";

const playwright = process.env.PLAYWRIGHT_MODULE;
test.if(!!playwright)("redline comparison changes, admin draft protection and inbox counts", async () => {
  const { chromium } = await import(playwright!);
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "SpaceAdminInboxRedline.fixture.tsx")],
    target: "browser", format: "iife",
  });
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    page.on("pageerror", (error: Error) => console.error(error));
    const show = (name: string) => page.evaluate((event: string) => window.dispatchEvent(new Event(event)), name);
    let partial = false;
    await page.route("**/*", (route: any) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      if (url.pathname === "/api/admin/spaces") {
        if (route.request().method() === "POST") return route.fulfill({ status: 412, json: { error: "Conflict" } });
        return route.fulfill({ json: { spaces: [], groups: [], chairUnits: [], restricted: true, canCreate: true } });
      }
      if (url.searchParams.has("action-owner-done")) {
        const extension = ["one", "two", "done", "other"].map((id) => actionExtension({
          id, text: id, owner: id === "other" ? "bob" : "anne", done: id === "done",
        }));
        return route.fulfill({ json: { entry: partial ? [] : [{ resource: { id: "p", extension } }] } });
      }
      if (url.pathname.endsWith("/Task") && url.searchParams.has("owner")) {
        if (partial) return route.fulfill({ status: 400, json: { error: "Unavailable" } });
        const identifier = [{ system: SYS_ISSUE_KEY, value: "A-1" }];
        return route.fulfill({ json: { total: 1, entry: [{ resource: { id: "a", identifier } }] } });
      }
      return route.fulfill({ json: { total: url.searchParams.has("recipient") ? 1 : 0, entry: [] } });
    });
    await page.goto("http://localhost/?view=groups");
    await page.addScriptTag({ content: await build.outputs[0].text() });
    await page.locator(".redline-fold").click();
    await page.locator(".redline-fold").waitFor({ state: "detached" });
    await show("compare");
    await page.locator(".redline-fold").waitFor();

    await show("admin");
    await page.getByText("Create group").click();
    const name = page.getByLabel("Group name");
    await name.fill("Draft");
    await page.keyboard.press("Escape");
    await page.getByText("Keep editing").click();
    expect(await name.inputValue()).toBe("Draft");
    await page.locator("dialog button[type=submit]").click();
    // Playwright dismisses native confirmations by default.
    await page.getByText("Reload settings").click();
    expect(await name.inputValue()).toBe("Draft");
    await page.getByText("Cancel").click();
    await page.getByText("Discard", { exact: true }).click();
    await page.locator("dialog").waitFor({ state: "detached" });

    await page.getByRole("button", { name: /Spaces/ }).click();
    await page.getByText("Create space", { exact: true }).click();
    await page.getByRole("button", { name: "Public" }).click();
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByText("Keep editing").click();
    await page.getByRole("button", { name: "Restricted" }).click();
    await page.getByText("Cancel").click();
    await page.locator("dialog").waitFor({ state: "detached" });

    await show("inbox");
    await page.getByText("one", { exact: true }).waitFor();
    await page.locator('a[href*="view=work"] .ui-badge').waitFor();
    expect(await page.locator('a[href*="view=work"] .ui-badge').textContent()).toBe("3");
    partial = true;
    await show("unfollow");
    await page.getByText("No open page actions assigned to you.").waitFor();
    await page.locator('a[href*="view=mentions"] .ui-badge').waitFor();
    expect(await page.locator('a[href*="view=work"] .ui-badge').count()).toBe(0);
    expect(page.url()).not.toContain("view=mentions");
  } finally {
    await browser.close();
  }
}, 15000);
