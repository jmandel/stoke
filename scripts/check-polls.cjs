const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = process.argv.includes("--demo") ? "http://127.0.0.1:8798" : "http://127.0.0.1:18879";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    for (const width of [390, 1366, 320]) {
      const p = await browser.newPage({
        viewport: { width, height: 900 },
        isMobile: width < 600,
        hasTouch: width < 600,
        colorScheme: width < 600 ? "dark" : "light",
      });
      p.setDefaultTimeout(9000);
      await p.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(origin + "/")
          ? r.continue()
          : r.abort(),
      );
      await p.goto(origin + "/pages/cf-510234652");
      await p.locator(".poll-archive").waitFor();
      const sheet = p.locator(".poll-sheet");
      await sheet.waitFor();
      assert.equal(await sheet.locator("li").count(), 4);
      assert.equal(await sheet.locator("button,input,select").count(), 0);
      assert(
        await sheet.evaluate(
          (s) => s.scrollWidth <= s.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth,
        ),
      );
      const path = await p.locator(".poll-archive a").getAttribute("href");
      assert.equal(path, "/fhir/Questionnaire/cf-poll-510234652");
      const q = await fetch(origin + path, { redirect: "error" }).then((r) => r.json());
      assert.equal(q.status, "retired");
      assert.equal(await sheet.locator('a[href="/browse/PSS-2829"]').count(), 1);
      assert.equal(q.item.length, 4);
      for (const [n, g] of q.item.entries()) {
        const row = sheet.locator("li").nth(n);
        assert.equal((await row.locator(".poll-question").innerText()).trim(), g.text);
        assert.equal(g.type, "group");
        assert.equal(g.item[0].answerOption.length, 4);
        assert.equal(g.item[1].type, "text");
        assert(
          (await sheet.innerText()).includes(g.item[0].answerOption.map((a) => a.valueCoding.display).join(" · ")),
        );
      }
      if (process.env.TMPDIR?.startsWith(process.env.HOME + "/hobby/.agent-scratch/"))
        await p.locator(".folio-article").screenshot({ path: process.env.TMPDIR + "/poll-" + width + ".png" });
      console.log(width, "archived voting sheet and FHIR choices agree");
      await p.close();
    }
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
