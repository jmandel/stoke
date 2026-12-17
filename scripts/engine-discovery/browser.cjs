// Measure actual Stoke palette frames on a populated loopback rehearsal.
// Only write human-review material when given a new private output path.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const protocol = require("./queries.json");
const [origin, output] = process.argv.slice(2);
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const freeze = process.argv.includes("--protocol-clock");
const cases = [
  ...protocol.queries.map(({id,query,space}) => [id, (space ? "space:" + space + " " : "") + query]),
  ["global", "minutes"],
  ["body", "epic"],
  ["alias","FHIR-I minutes"],
  ["code","FHIRI minutes"],
  ["fullname","FHIR Infrastructure minutes"],
  ["oo","OO minutes"],
  ["ooScope","space:OO minutes"],
  ["fmg","FMG minutes"],
  ["multi","space:FMG,FHIR-I minutes"],
  ["dated","FHIR Infrastructure Minutes CC 2026-11-30"],
  ["paste", "December 14, 2026 - 2nd Monday Co-Chair Meeting Minutes"],
];
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM || "/usr/bin/chromium"});
  try {
    const page = await browser.newPage({ viewport: {width: 1440, height: 900}, serviceWorkers:"block", timezoneId:protocol.timezone });
    if (freeze) await page.clock.setFixedTime(new Date(protocol.now));
    await page.route("**/*", route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    page.setDefaultTimeout(10000);
    const reviews = [];
    await page.goto(origin + "/spaces");
    await page.locator(".space-row a").first().waitFor();
    for (const [id, query] of cases) {
      const input = page.locator("#global-find");
      await page.keyboard.press("Control+k");
      await page.waitForSelector("#matches");
      await input.evaluate(el => el.addEventListener("input", () => {
        window.start = performance.now();
      }, {once:true}));
      await input.fill(query);
      const result = await page.evaluate(() => new Promise((resolve, reject) => {
        let lead, first, stable, changes = 0, pending = false;
        const frame = () => {
          const ms = Math.round(performance.now() - window.start);
          if (!Number.isFinite(ms) || ms > 10000) return reject(Error("Search did not settle"));
          const list = document.querySelector("#matches");
          if (list?.getAttribute("aria-busy") === "true") pending = true;
          const primary = list?.querySelector('[aria-label="Pages"] a, [aria-label="Issues"] a');
          if (primary && primary.href !== lead) {
            if (lead) changes++;
            lead = primary.href;
            first ??= ms;
            stable = ms;
          }
          if (!pending || list?.getAttribute("aria-busy") !== "false") return requestAnimationFrame(frame);
          const groups = Array.from(list.querySelectorAll('[role="group"]'), group => ({
            label:group.getAttribute("aria-label"),
            hits:Array.from(group.querySelectorAll("a"), a => ({text:a.innerText,path:a.getAttribute("href")})),
          }));
          resolve({first,stable,changes,ms,groups,failed:!!document.querySelector(".jump-error")});
        };
        requestAnimationFrame(frame);
      }));
      const {groups, ...times} = result;
      console.log(JSON.stringify({id, ...times, counts:Object.fromEntries(groups.map(g => [g.label,g.hits.length]))}));
      assert(!times.failed, "Incomplete search " + id);
      reviews.push({id,query,groups});
      await page.keyboard.press("Escape");
      await page.waitForSelector("#matches", { state:"detached" });
    }
    if (output) writeFileSync(output, JSON.stringify(reviews), {mode:0o600, flag:"wx"});
  } finally {
    await browser.close();
  }
})();
