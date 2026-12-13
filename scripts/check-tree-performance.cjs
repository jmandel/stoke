// Production-sized UI smoke without writes. --workspace tests a freshly
// bundled client against the same read-only demo API without restarting it.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = "http://127.0.0.1:8798";
const candidate = process.argv.includes("--workspace");
const bundle =
  candidate &&
  execFileSync(
    "bun",
    [
      "-e",
      `
 const out=await Bun.build({entrypoints:["index.html"],minify:true,publicPath:"/",target:"browser",define:{"process.env.NODE_ENV":JSON.stringify("production")}});
 if(!out.success)throw new Error("build failed");
 const scripts=out.outputs.filter(o=>o.path.endsWith(".js"));
 if(scripts.length!==1)throw new Error("Expected one SPA bundle");
 await Bun.write(Bun.stdout,scripts[0]);
`,
    ],
    { maxBuffer: 16 * 1024 * 1024 },
  );
async function check(browser, width) {
  const mobile = width < 500;
  const page = await browser.newPage({ viewport: { width, height: 850 }, isMobile: mobile, hasTouch: mobile });
  const c = await page.context().newCDPSession(page);
  await c.send("Emulation.setCPUThrottlingRate", { rate: mobile ? 4 : 1 });
  page.setDefaultTimeout(12000);
  await page.route("**/*", (route) => {
    const req = route.request();
    if (!req.url().startsWith(origin + "/") || req.method() !== "GET") return route.abort();
    return bundle && req.resourceType() === "script"
      ? route.fulfill({ contentType: "application/javascript", body: bundle })
      : route.continue();
  });
  await page.addInitScript(() => {
    localStorage.setItem("stoke.person", "u-you");
    window.samples = [];
    for (const name of ["input", "click"])
      addEventListener(
        name,
        () => {
          const t = performance.now();
          requestAnimationFrame(() =>
            requestAnimationFrame(() => window.samples.push(Math.round(performance.now() - t))),
          );
        },
        true,
      );
  });
  const ticks = () =>
    page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.samples.splice(0)))),
        ),
    );
  const tree = page.locator(".directory-tree");
  const rows = tree.locator(".directory-row");
  await page.goto(origin + "/s/FHIRI/pages");
  await tree.waitFor();
  // Accumulated local state after visiting several of the largest branches.
  const expected = await page.evaluate(async () => {
    const records = (await (await fetch("/fhir/Group/cf-fhiri/$outline")).json()).filter((r) => !r.template);
    const byId = new Map(records.map((r) => [r.id, r])),
      child = new Map();
    for (const r of records) if (r.parent) child.set(r.parent, (child.get(r.parent) || 0) + 1);
    const opened = new Set();
    for (const [id] of [...child].sort((a, b) => b[1] - a[1]).slice(0, 8)) {
      for (let r = byId.get(id); r && !opened.has(r.id); r = byId.get(r.parent)) opened.add(r.id);
    }
    for (const prefix of ["directory.", "branches."])
      sessionStorage.setItem(prefix + "cf-fhiri", JSON.stringify([...opened]));
    return records
      .filter((r) => !byId.has(r.parent) || opened.has(r.parent))
      .map((r) => r.home ? "/s/FHIRI" : r.id)
      .sort();
  });
  assert(expected.length > 200, "Not enough pages in the seeded archive");
  await page.reload();
  await tree.waitFor();
  const nodes = await page.locator("*").count();
  const initial = await rows.count();
  assert(initial > 0 && initial < 100, "Expanded branches rendered the full archive");
  assert.equal(await page.locator(".rail").count(), mobile ? 0 : 1);
  const search = page.getByLabel("Search pages", { exact: true });
  await search.pressSequentially("minutes 2026", { delay: 38 });
  await search.clear();
  await tree.waitFor();
  const type = await ticks();
  assert.equal(type.length, 13);
  await rows.first().locator("a").click();
  await page.locator(".folio-ribbon").waitFor();
  await ticks();
  await page.locator(".folio-ribbon nav").getByText("Pages", { exact: true }).click();
  await tree.waitFor();
  const back = await ticks();
  assert.equal(back.length, 1);
  // Follow the entire tree. No skipped siblings or duplicate pages after appending.
  for (let steps = 0; steps < expected.length && (await rows.count()) < expected.length; steps++) {
    const count = await rows.count();
    await rows.last().evaluate((el) => el.scrollIntoView({ block: "end" }));
    await rows.nth(count).waitFor({ state: "attached" });
  }
  const paths = await rows.locator("a").evaluateAll((links) => links.map((a) => {
    if (a.pathname.startsWith("/s/")) return a.pathname;
    const key = a.pathname.split("/").pop();
    return /^\d+$/.test(key) ? "cf-" + key : key.replace(/^~/, "");
  }).sort());
  assert(paths.length === expected.length && paths.every((path, i) => expected[i] === path), "Incomplete page tree");
  if (mobile) {
    await page.locator(".nav-trigger").click();
    await page.locator(".palette .branches").waitFor();
  }
  const links = page.locator(".branches .branch a");
  const end = await links.count();
  assert(end > 0 && end < 100);
  await links.nth(end - 1).focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForFunction((n) => document.activeElement?.closest("[data-node]")?.dataset.node === String(n), end);
  assert.equal(await page.locator(".branches").evaluate((el) => el.scrollWidth <= el.clientWidth + 1), true);
  console.log(width, "px", mobile ? "4× CPU slowdown" : "native CPU", {
    nodes,
    initial,
    reachable: paths.length,
    slowestInputMs: Math.max(...type),
    returnMs: back[0],
  });
  await page.close();
}
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    for (const width of [1366, 390]) await check(browser, width);
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e.message.slice(0, 200));
  process.exitCode = 1;
});
