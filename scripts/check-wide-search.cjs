// Public demo FHIR searches. No writes. Check exact paging and CSV against
// independent native branch searches without relying on HAPI next links.
const { chromium } = require("playwright-core");
const { readFileSync } = require("node:fs");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:8798";
const query = 'tracker = FHIR AND (status = Triaged OR workgroup = "Clinical Decision Support") ORDER BY updated DESC';
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const p = await browser.newPage({ viewport: { width: 1420, height: 850 } });
    p.setDefaultTimeout(60000);
    const run = async (q, offset = 0) =>
      p.goto(origin + "/issues?" + new URLSearchParams({ q, offset: String(offset) }));
    const keys = () => p.locator("tr[data-key]").evaluateAll((rows) => rows.map((r) => r.dataset.key));
    const label = p.locator(".iq-tools [role=status] strong");
    await run('tracker = FHIR AND (status = Triaged OR status = "Waiting for Input") ORDER BY updated DESC', 1000);
    await p.locator("tr[data-key]").first().waitFor();
    assert.equal((await keys()).length, 50);
    assert(!(await label.innerText()).includes("≥"));
    await run(query);
    const button = (name) => p.getByRole("button", { name, exact: true });
    await button("Count all matches").waitFor();
    const first = await keys();
    const loaded = p.waitForResponse((r) => r.url().includes("Task/$or?") && r.url().includes("_total=accurate"));
    const start = Date.now();
    await button("Count all matches").click();
    const r = await loaded;
    const b = await r.json();
    assert(r.ok(), b.issue?.[0]?.diagnostics);
    assert(b.total > 1000);
    console.log("Exact total", b.total, "after", Date.now() - start, "ms");
    await button("Count all matches").waitFor({ state: "hidden" });
    assert.deepEqual(await keys(), first);
    const url = new URL(r.url());
    const branches = url.searchParams.getAll("branch");
    const expected = new Set();
    for (const branch of branches) {
      let size;
      for (let i = 0; size === undefined || i < size; i += 500) {
        const res = await fetch(
          origin + "/fhir/" + branch + "&_elements=identifier&_sort=_id&_total=accurate&_count=500&_offset=" + i,
          { redirect: "error" },
        );
        assert(res.ok);
        const data = await res.json();
        size = data.total;
        assert.equal(data.entry.length, Math.min(500, size - i));
        for (const e of data.entry)
          expected.add(e.resource.identifier.find((v) => v.system.endsWith("/issue-key")).value);
      }
    }
    assert.equal(b.total, expected.size);
    await button("Export").click();
    const downloading = p.waitForEvent("download", { timeout: 180000 });
    await p.locator(".iq-sheet .iq-option").filter({ hasText: "All matches" }).click();
    const csv = readFileSync(await (await downloading).path(), "utf8");
    const exported = [...csv.matchAll(/^"(FHIR-\d+)","\d+",/gm)].map((m) => m[1]);
    assert.equal(exported.length, b.total);
    assert.equal(new Set(exported).size, b.total);
    assert(exported.every((k) => expected.has(k)));
    url.searchParams.set("_offset", "1000");
    const page = await (await fetch(url, { redirect: "error" })).json();
    const beyond = page.entry.map((e) => e.resource.identifier.find((v) => v.system.endsWith("/issue-key")).value);
    assert.deepEqual(beyond, exported.slice(1000, 1050));
    console.log(exported.length, "distinct CSV keys match native searches and deep paging");
  } finally {
    await browser.close();
  }
})();
