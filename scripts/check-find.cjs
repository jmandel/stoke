// Time from input to a visible suggestion, including the debounce and paint.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:8798";
const stats = (values) => {
  values.sort((a, b) => a - b);
  return {
    samples: values.length,
    p50: values[Math.floor(values.length * 0.5)],
    p95: values[Math.ceil(values.length * 0.95) - 1],
  };
};
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const p = await browser.newPage({ viewport: { width: 1366, height: 840 } });
    await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    await p.goto(origin + "/s/FHIRI");
    await p.locator(".branch").first().waitFor();
    const input = p.locator("#global-find");
    await input.click();
    await input.focus();
    const local = [],
      remote = [],
      typing = [];
    for (let i = 0; i < 5; i++) {
      for (const q of ["minutes", "2026", "jmand", "FHIR-60118", "infrastructure"]) {
        const sample = await p.evaluate(async (q) => {
          const el = document.querySelector("#global-find");
          const frame = () => new Promise((done) => requestAnimationFrame(done));
          el.value = "";
          el.dispatchEvent(new InputEvent("input", { bubbles: true }));
          await frame();
          await frame();
          const start = performance.now();
          el.value = q;
          el.dispatchEvent(new InputEvent("input", { bubbles: true, data: q }));
          await frame();
          await frame();
          const key = performance.now() - start;
          const wait = async (test) => {
            while (!test() && performance.now() - start < 6000) await frame();
            return Math.round(performance.now() - start);
          };
          const first = await wait(() => document.querySelector(".jump-options [role=option]"));
          const settled = await wait(() => !document.querySelector(".jump-options [role=status]"));
          return {
            first,
            settled,
            key: Math.round(key),
            focus: el === document.activeElement,
            href: document.querySelector(".jump-options [role=option]")?.getAttribute("href"),
          };
        }, q);
        assert(sample.focus && sample.href, q + " focus or match missing");
        if (q === "FHIR-60118") assert.equal(sample.href, "/browse/FHIR-60118");
        if (q === "minutes") assert(sample.href.startsWith("/p/"));
        local.push(sample.first);
        remote.push(sample.settled);
        typing.push(sample.key);
        if (i === 0) console.log(q, sample.first, sample.settled);
      }
    }
    console.log("Input to two frames", stats(typing), "First suggestion", stats(local), "Settled", stats(remote));
    await p.route("**/fhir/**", async (route) => {
      if (route.request().url().includes("summary:contains")) await new Promise((done) => setTimeout(done, 450));
      await route.continue();
    });
    await input.fill("");
    await input.pressSequentially("minutes", { delay: 25 });
    const second = p.locator("#find-match-1");
    await second.waitFor();
    const target = await second.getAttribute("href");
    await input.press("ArrowDown");
    await p.waitForTimeout(700);
    assert.equal(await input.getAttribute("aria-activedescendant"), "find-match-1");
    assert.equal(await second.getAttribute("href"), target);
    await input.press("Enter");
    await p.waitForURL(origin + target);
    await input.click();
    await input.fill("minutes");
    await input.press("Escape");
    assert.equal(await input.getAttribute("aria-expanded"), "false");
    await p.setViewportSize({width:390,height:820});
    let fail = true;
    await p.route("**/fhir/**", (route) => {
      const url = new URL(route.request().url());
      if (fail && url.searchParams.has("summary:contains"))
        return route.fulfill({ status: 503, json: { resourceType: "OperationOutcome" } });
      return route.fallback();
    });
    await input.focus();
    await input.fill("minutes");
    const warning = p.locator(".jump-error");
    await warning.waitFor({ timeout: 5000 });
    assert(await warning.locator("span").isVisible(), "Retry needs a visible explanation on phones");
    assert.match(await warning.innerText(), /search issues/);
    assert((await p.locator("#matches [role=option]").count()) > 0);
    assert.equal(await p.locator("#matches").getByText("No matches").count(), 0);
    fail = false;
    const restored = p.waitForResponse((r) => new URL(r.url()).searchParams.has("summary:contains") && r.ok());
    await warning.getByRole("button", { name: "Retry" }).click();
    await restored;
    await p.locator(".jump-options [role=status]").waitFor({ state: "hidden" });
    assert(await input.evaluate((el) => el === document.activeElement));
    console.log("Partial failure surfaced, suggestions kept, retry recovered");
    console.log("Keyboard selection stable, Enter and Escape passed");
  } finally {
    await browser.close();
  }
})();
