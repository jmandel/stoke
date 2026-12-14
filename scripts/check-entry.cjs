// Browser entry points should not fetch every outline to populate navigation.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const origin = "http://127.0.0.1:8798";
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    for (const path of ["/", "/spaces"]) {
      const p = await b.newPage({ viewport: { width: 1366, height: 860 } });
      await p.addInitScript(() =>
        localStorage.setItem("stoke.person", "u-you")
      );
      const outlines = [];
      await p.route("**/*", (r) => {
        const q = r.request();
        if (q.method() !== "GET" || !q.url().startsWith(origin + "/"))
          return r.abort();
        if (q.url().endsWith("/$outline")) outlines.push(q);
        return r.continue();
      });
      await p.goto(origin + path);
      await p
        .locator(path === "/" ? ".home-space" : ".space-row b")
        .first()
        .waitFor();
      await p.evaluate(() => document.fonts.ready);
      await p.waitForTimeout(900);
      let bytes = 0;
      if (process.argv.includes("--measure")) {
        for (const q of outlines) {
          const response = await q.response();
          if (response) bytes += (await response.body()).length;
        }
      } else assert.equal(outlines.length, 0);
      console.log({ path, outlines: outlines.length, bytes });
      if (path === "/spaces" && !process.argv.includes("--measure")) {
        await p.getByTitle("Switch space").click();
        await p.locator(".space-options a").filter({hasText:"FHIR Infrastructure"}).first().click();
        await p.waitForURL("**/s/FHIRI");
        await p.locator(".folio-article").waitFor();
        for (const width of [1366, 390, 320]) {
          await p.setViewportSize({width,height:820});
          if(width<=840)await p.getByTitle("Switch area").click();
          else await p.locator(".rail .space-nav").waitFor();
          for (const label of ["Pages in FHIRI", "Issues in FHIRI", "Calendar in FHIRI"]) {
            const box=await p.getByRole("link",{name:label,exact:true}).boundingBox();
            assert(box && box.width >= 36 && box.x + box.width <= width,label+" at "+width);
          }
          if(width===390)await p.keyboard.press("Escape");
        }
        await p.getByLabel("Pages in FHIRI",{exact:true}).click();
        await p.locator(".page-index").waitFor();
        assert.equal(outlines.length, 1);
      }
      if (path === "/" && !process.argv.includes("--measure")) {
        const focused = () => p.evaluate(() => document.activeElement.id);
        await p.locator(".create-trigger").click();
        assert.equal(await focused(), "palette-0");
        await p.keyboard.press("ArrowDown");
        assert.equal(await focused(), "palette-1");
        await p.keyboard.press("Escape");
        await p.locator(".create-trigger:focus").waitFor({ timeout: 2000 });
        await p.locator(".person-trigger").click();
        await p.keyboard.press("ArrowDown");
        await p.keyboard.press("Enter");
        const box = p.locator(".palette [role=combobox]:focus");
        await box.waitFor({ timeout: 2000 });
        await p.keyboard.press("ArrowDown");
        assert.equal(
          await box.getAttribute("aria-activedescendant"),
          "palette-1"
        );
        await box.fill("no-such-user-00000000");
        await p.locator(".palette [role=status]").waitFor({ timeout: 2000 });
        assert.equal(await box.getAttribute("aria-activedescendant"), null);
        await p.keyboard.press("Escape");
      }
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
