// Public CDS page containing saved Jira filter 14287 in a Confluence table.
// Compare both interfaces to the local export independently of the JQL translator.
const { chromium } = require("playwright-core");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const expected = JSON.parse(
  execFileSync("bun", [
    "-e",
    `
  import {Database} from "bun:sqlite";
  import {isRestricted} from "./src/workflow/replay";
  const db = new Database((process.env.STOKE_EXPORTS || process.env.HOME + "/hobby/fhir-community-search/exports") + "/community.db",{readonly:true});
  const keys = [];
  for(const {data} of db.query("SELECT data FROM issues WHERE key LIKE 'UP-%' AND key NOT IN (SELECT key FROM restricted)").iterate()){
    const x = JSON.parse(data);
    if(isRestricted(x) || !/^Consensus[- ]Review$/i.test(x.status)) continue;
    const answer = x.osg_voter_requirement_met;
    if(!answer?.length || answer.includes("No")) keys.push(x.key);
  }
  console.log(JSON.stringify(keys.sort()));
`,
  ]),
);
assert(expected.length && expected.length <= 10, "Expected a single populated page of results in the source snapshot");
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const page = await browser.newPage();
    await page.goto("http://127.0.0.1:8798/pages/cf-441520961");
    const list = page
      .locator(".folio-list")
      .filter({ has: page.locator('a[href*="osgvoterrequirementmet"]') })
      .first();
    await list.locator("tbody tr").first().waitFor();
    const keys = await list.locator("tbody tr td:first-child").allTextContents();
    assert.deepEqual(keys.map((k) => k.trim()).sort(), expected);
    const opened = page.waitForEvent("popup");
    await list.getByRole("link", { name: "Open all" }).click();
    const tab = await opened;
    const rows = tab.locator("tr[data-key]");
    await rows.first().waitFor();
    assert.deepEqual((await rows.evaluateAll((els) => els.map((el) => el.dataset.key))).sort(), expected);
    assert.equal(await tab.locator(".iq-tools [role=status] strong").innerText(), String(expected.length));
    console.log(expected.length, "UP keys match in the export, the embedded list and the navigator");
  } finally {
    await browser.close();
  }
})();
