// Run with playwright-core, Chromium and axe-core against the local seeded demo.
const { chromium } = require("playwright-core");
const origin = "http://127.0.0.1:8798";
const paths = {
  issue: "/browse/FHIR-3002",
  workbench: "/t/FHIR",
  reader: "/pages/cf-498545302",
  home: "/",
  spaces: "/spaces",
  inbox: "/inbox",
  agents: "/agents",
  tree: "/s/FHIRI/pages",
  event: "/pages/cf-498537691",
  find: "/find?q=minutes",
  ballot: "/t/BALLOT",
  fmg: "/t/FMG",
  error: "/unavailable",
};
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium" });
  try {
    for (const [width, colorScheme] of [
      [390, "dark"],
      [1366, "light"],
      [320, "light"],
      [1366, "dark"],
    ]) {
      const p = await b.newPage({
        viewport: { width, height: 820 },
        colorScheme,
        hasTouch: width < 500,
        isMobile: width < 500,
      });
      p.setDefaultTimeout(10000);
      let crashes = 0;
      p.on("pageerror", () => crashes++);
      await p.addInitScript(() =>
        localStorage.setItem("stoke.person", "u-you")
      );
      await p.route("**/*", (route) => {
        const r = route.request();
        if (r.method() !== "GET" || !r.url().startsWith(origin + "/"))
          return route.abort();
        return route.continue();
      });
      for (const [name, path] of Object.entries(paths)) {
        try {
          await p.goto(origin + path);
          await p.locator("main h1").first().waitFor();
          await p.evaluate(() => document.fonts.ready);
          await p.waitForTimeout(700);
          await p.addScriptTag({ content: require("axe-core").source });
          const report = await p.evaluate(async () => {
            const a = await axe.run({
              runOnly: {
                type: "tag",
                values: [
                  "wcag2a",
                  "wcag2aa",
                  "wcag21a",
                  "wcag21aa",
                  "wcag22aa",
                ],
              },
            });
            const issues = a.violations.map((v) => [
              v.id,
              v.nodes.length,
              [
                ...new Set(
                  v.nodes.map((n) => {
                    const x = document.querySelector(n.target[0]);
                    return [
                      x?.tagName,
                      x?.className?.baseVal || x?.className,
                      x?.parentElement?.className,
                    ].join(".");
                  })
                ),
              ].slice(0, 4),
            ]);
            return {
              overflow: document.documentElement.scrollWidth - innerWidth,
              issues,
            };
          });
          if (crashes || report.overflow > 0 || report.issues.length)
            process.exitCode = 1;
          console.log(
            JSON.stringify({ name, width, colorScheme, ...report, crashes })
          );
        } catch (e) {
          process.exitCode = 1;
          console.log(JSON.stringify({ name, width, error: e.name }));
        }
      }
      await p.close();
    }
  } finally {
    await b.close();
  }
})();
