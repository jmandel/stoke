// Read-only Chromium audit of the local FHIR rehearsal, including a mobile
// CPU slowdown. Use --workspace to test current JS/CSS without a restart.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = "http://127.0.0.1:8798";
const bundle =
  process.argv.includes("--workspace") &&
  JSON.parse(
    execFileSync(
      "bun",
      [
        "-e",
        `
const out=await Bun.build({entrypoints:["index.html"],minify:true,publicPath:"/",target:"browser",define:{"process.env.NODE_ENV":JSON.stringify("production")}});
if(!out.success)throw new Error("build failed");
const get=async ext=>{
 const chunks=out.outputs.filter(f=>f.path.endsWith(ext))
 if(chunks.length!==1)throw new Error("Expected one SPA bundle for "+ext);
 return chunks[0].text()
};
console.log(JSON.stringify({script:await get(".js"),stylesheet:await get(".css")}))
`,
      ],
      { maxBuffer: 24 * 1024 * 1024 },
    ),
  );

async function check(browser, width, colorScheme) {
  const mobile = width < 500;
  const page = await browser.newPage({
    viewport: { width, height: width === 320 ? 640 : 850 },
    colorScheme,
    hasTouch: mobile,
    isMobile: mobile,
    serviceWorkers: "block",
  });
  const session = await page.context().newCDPSession(page);
  await session.send("Emulation.setCPUThrottlingRate", { rate: mobile ? 4 : 1 });
  page.setDefaultTimeout(15000);
  await page.route("**/*", (r) => {
    const req = r.request();
    if (!req.url().startsWith(origin + "/") || req.method() !== "GET") return r.abort();
    const type = req.resourceType();
    return bundle && bundle[type]
      ? r.fulfill({ body: bundle[type], contentType: type === "script" ? "application/javascript" : "text/css" })
      : r.continue();
  });
  await page.routeWebSocket("**/*", (ws) => ws.close());
  await page.addInitScript(() => {
    localStorage.setItem("stoke.person", "u-you");
    window.delays = [];
    addEventListener(
      "keydown",
      () => {
        const t = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => window.delays.push(Math.round(performance.now() - t))));
      },
      true,
    );
  });
  const press = (key) => page.keyboard.press(key);
  const button = (name) => page.getByRole("button", { name, exact: true }).first();
  const focus = (selector) => page.waitForFunction((s) => document.activeElement.matches(s), selector);
  const fit = async () => {
    const clipped = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll(
          "body,.iq-preview,.iq-story,.iq-sheet-body,.iq-filter,.iq-preview-bar,.iq-complete,.iq-flow",
        ),
      )
        .filter((e) => e.scrollWidth > e.clientWidth + 2)
        .map((e) => e.className || "body"),
    );
    assert.deepEqual(clipped, []);
  };
  await page.goto(origin + "/t/FHIR");
  const rows = page.locator(".iq-desk tr[data-key]");
  await rows.nth(2).waitFor();
  await press("j");
  await focus("tr[data-key]");
  await page.waitForTimeout(250);
  await page.evaluate(() => (window.delays = []));
  await press("Enter");
  await focus(".iq-preview-bar button:first-child");
  await page.waitForFunction(() => window.delays.length > 0);
  const firstPaint = await page.evaluate(() => window.delays[0]);
  await page.locator(".iq-preview .iq-story h3").first().waitFor();
  await page.locator(".iq-preview .iq-story [aria-busy=true]").waitFor({ state: "detached" });
  await fit();
  const next = button("Next result");
  await next.click();
  await focus("[title='Next result']");
  await press("Enter");
  await page.waitForFunction(() => document.querySelectorAll("tr[data-key]")[2].classList.contains("iq-current"));
  await focus("[title='Next result']");
  await press("Alt+ArrowUp");
  await page.waitForFunction(() => document.querySelectorAll("tr[data-key]")[1].classList.contains("iq-current"));
  await press("Escape");
  await focus("tr[data-key]");
  assert(await rows.nth(1).evaluate((e) => e === document.activeElement));
  await press("Enter");
  await focus(".iq-preview-bar button:first-child");
  await page.goBack();
  await focus("tr[data-key]");
  const add = button("Add filter");
  await add.click();
  await focus("input[aria-label='Filter fields']");
  await page.keyboard.type("status");
  await press("Enter");
  await page.locator("dialog .iq-list").first().waitFor();
  await fit();
  await press("Escape");
  await page.locator("dialog").waitFor({ state: "detached" });
  assert(await add.evaluate((e) => document.activeElement === e));
  await button("Query").click();
  const query = page.getByLabel("Issue query");
  await query.fill("tracker = FHIR ORDER BY updated DE");
  await page.locator(".iq-complete [role=option][aria-selected=true]").waitFor();
  assert(
    await query.evaluate(
      (el) =>
        document.getElementById(el.getAttribute("aria-activedescendant"))?.getAttribute("aria-selected") === "true",
    ),
  );
  await fit();
  await press("Enter");
  assert((await query.inputValue()).trim().endsWith("DESC"));
  await query.fill("tracker = FHIR ORDER BY updated AS");
  const firstOption = page.locator(".iq-complete [role=option]").first();
  if (mobile) await firstOption.tap();
  else await firstOption.click();
  assert((await query.inputValue()).trim().endsWith("ASC"));
  if (mobile) {
    const row = page.locator("tr[data-key]").nth(17);
    await row.evaluate(r => r.scrollIntoView({block:"center"}));
    const bottom = el => el.getBoundingClientRect().bottom;
    const before = await row.evaluate(bottom);
    assert(await page.locator(".iq-tools").evaluate(bottom) < 0, "Filters scrolled away");
    await row.click();
    await page.locator(".iq-preview-bar button").first().click();
    await row.waitFor();
    assert(Math.abs(await row.evaluate(bottom)-before)<4, "Returning from preview preserves the row position");
  }
  await page.goto(origin + "/browse/FHIR-60118");
  await page.locator(".iq-map-button").click();
  const dialog = page.locator(".iq-workflow");
  const box = await dialog.boundingBox();
  await button("Matrix").click();
  await fit();
  assert.deepEqual(await dialog.boundingBox(), box);
  await page.locator(".iq-matrix td button").first().click();
  await page.locator(".iq-map-rows").waitFor();
  await press("Escape");
  await focus(".iq-map-button");
  await page.goto(origin + "/inbox");
  await page.locator(".iq-embed").first().waitFor();
  assert.equal(await page.locator(".iq-embed:has(p.muted) .iq-more").count(), 0);
  console.log({ width, colorScheme, firstPaintMs: firstPaint });
  await page.close();
}
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  try {
    for (const [width, theme] of [
      [1366, "light"],
      [390, "dark"],
      [320, "light"],
      [1024, "dark"],
    ])
      await check(browser, width, theme);
  } finally {
    await browser.close();
  }
})();
