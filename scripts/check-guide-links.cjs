// Run against the assembled demo. A SPA can return 200 for a missing screen.
const {chromium} = require("playwright-core");
const assert = require("node:assert/strict");
const origin = new URL(process.env.STOKE_ORIGIN || "http://127.0.0.1:8798").origin;

async function guide(path) {
  const res = await fetch(origin + path, {redirect:"error"});
  assert.equal(res.status, 200, path);
  assert.match(res.headers.get("content-type") || "", /^text\/plain/, path);
  return res.text();
}

(async () => {
  const full = await guide("/llms-full.txt");
  const short = await guide("/llms.txt");
  const ids = [...full.matchAll(/^## .*?\[section=([\w-]+)\]$/gm)].map(m => m[1]);
  assert(ids.length && new Set(ids).size === ids.length);
  for (const id of ids) {
    const body = await guide("/llms-full.txt?section=" + id);
    assert(body.startsWith("# Stoke guide:") && body.includes("Full guide:"), id);
  }
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || "/usr/bin/chromium"});
  try {
    const page = await browser.newPage();
    const paths = new Set();
    for (const match of (short + "\n" + full).matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
      if (!match[0].startsWith(origin + "/")) continue;
      const url = new URL(match[0].replace(/[.,)]+$/, ""));
      if (url.origin !== origin || url.pathname.endsWith("/") || url.pathname.startsWith("/fhir") ||
          url.pathname.startsWith("/llms") || url.pathname === "/analytics/query") continue;
      if (url.pathname.startsWith("/api/calendar")) {
        if (url.pathname === "/api/calendar") {
          const res=await fetch(url);
          assert(res.ok && Array.isArray((await res.json()).calls),url.pathname);
        } else assert(["/api/calendar/manage","/api/calendar/preferences"].includes(url.pathname),url.pathname);
        continue;
      }
      paths.add(url.pathname);
    }
    assert(paths.has("/agents"), "guide must link to the agent access screen");
    for (const path of paths) {
      if (path.endsWith(".json") || path === "/analytics/guide") {
        const res = await fetch(origin + path);
        assert(res.ok, path);
        if (path.endsWith(".json")) await res.json();
        else assert.match(await res.text(), /^# Analytics/);
        continue;
      }
      console.log("Checking",path);
      await page.goto(origin + path);
      if (path === "/reference") {
        await page.getByRole("searchbox", {name:"Find definitions"}).waitFor();
        continue;
      }
      // The issue desk and editor intentionally hide the footer.
      await page.locator(".site-footer").waitFor({state:"attached"});
      const main = page.locator(".surface > main");
      const title = await main.locator("h1").first().innerText({timeout:10000});
      assert(title.trim() && title !== "Page unavailable", path);
      if (path === "/agents") assert.equal(title, "Agent access");
    }
    console.log("Checked", ids.length, "served sections and", [...paths].join(", "));
  } finally { await browser.close(); }
})().catch(e => {console.error(e);process.exitCode=1});
