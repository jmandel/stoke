// Read-only check of the public FHIR Infrastructure minutes on a restored preview.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
(async () => {
  const b = await chromium.launch({executablePath: process.env.CHROMIUM || "/usr/bin/chromium"});
  try {
    const host = new URL(process.argv[2] || "https://stoke.exe.xyz").origin;
    const p = await b.newPage({ serviceWorkers:"block", viewport:{width:1366, height:930} });
    p.setDefaultTimeout(15000);
    await p.routeWebSocket(/.*/, socket => socket.close());
    await p.route("**/*", route => {
      const req = route.request();
      return req.method() === "GET" && new URL(req.url()).origin === host ? route.continue() : route.abort();
    });
    await p.goto(host + "/pages/cf-474744313");
    const searches = ["FHIR-I Urgent", "FHIR-I Trackers", "FHIR-I Waiting for Input"];
    const urls = [];
    for (const name of [...searches, "Other Categorized", "Non-Compatible Change Requests"]) {
      const a = p.getByRole("link", { name, exact:true }).first();
      const result = await a.evaluate(link => ({
        href: link.href, marker: link.dataset.externalLink,
        title: link.title, description: link.getAttribute("aria-description"),
        glyph: getComputedStyle(link,"::after").maskImage !== "none",
      }));
      if (searches.includes(name)) {
        assert(result.href.startsWith(host + "/issues?") && !result.marker);
        urls.push([name, result.href]);
      } else {
        assert(result.glyph && result.marker?.includes("ginoc.io"));
        assert(result.title.includes(result.marker) && result.description === result.marker);
      }
    }
    await p.evaluate(async () => {
      const link = document.createElement("a");
      link.href = "https://example.org/";
      link.title = "Details";
      document.body.append(link);
      await Promise.resolve();
      if (!link.title.includes("example.org")) throw Error("Missing external link hint");
      link.href = location.origin + "/issues";
      await Promise.resolve();
      if (link.title !== "Details" || link.dataset.externalLink || link.hasAttribute("aria-description"))
        throw Error("Stale external link hint");
      link.remove();
    });
    for (const [name, target] of urls) {
      await p.goto(target);
      await p.locator("tr[data-key]").first().waitFor();
      const partial = new URL(target).searchParams.has("jiraSort");
      assert.equal(await p.getByText(/Some Jira sort fields/).isVisible(), partial);
      console.log(name, await p.locator('.iq-tools [role="status"]').first().innerText());
    }
  } finally { await b.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
