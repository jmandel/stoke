// Run from the repository root with node scripts/check-review-access.cjs.
// Chromium runs the workspace bundle. All requests are intercepted.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { chromium } = require("playwright-core");
const origin = "http://127.0.0.1:19006";
const assets = JSON.parse(
  execFileSync(
    "bun",
    [
      "-e",
      `
  const compiled = await Bun.build({ entrypoints: ["index.html"], minify: true, splitting: true,
    publicPath: "/", target: "browser", define: { "process.env.NODE_ENV": '"production"' } });
  if (!compiled.success) throw Error(JSON.stringify(compiled.logs));
  const assets = {};
  for (const out of compiled.outputs)
    assets["/" + out.path.split("/").pop()] = { contentType: out.type, body: Buffer.from(await out.arrayBuffer()).toString("base64") };
  console.log(JSON.stringify(assets));
`,
    ],
    { maxBuffer: 24 * 1024 * 1024 }
  )
);
const empty = { resourceType: "Bundle", type: "searchset", total: 0, entry: [] };
const fixture = JSON.parse(
  execFileSync("bun", [
    "-e",
    `
import {PSS} from "./src/workflow/hl7";
import {joinTracker, taskToIssue, spaceToGroup, issueToTask, workflowToBasic, fieldSetToBasic, trackerToBasic} from "./src/model";
const tr = {id:"tracker-pss", key:"PSS", name:"PSS", counter:0, workflow:PSS.workflow.id,fieldSet:PSS.fieldSet.id};
const approval=issueToTask({id:"a", key:"PSS-2836", summary:"Team review", description:"", type:"pss-approval", status:"review",
  tracker:tr.id, space:"", placement:{}, assignee:"p-b", reporter:"p-a", done:false, priority:"urgent",
  labels:[], links:[], fields:{}, created:"2026-01-01", updated:"2026-01-01"},joinTracker(tr,PSS.workflow,PSS.fieldSet));
approval.meta={versionId:"1"};
const group=spaceToGroup({id:"review-team",key:"RT",name:"Review team",members:["p-a"],trackers:[tr.id]});
const direct=issueToTask({...taskToIssue(approval),id:"b",key:"PSS-2",space:"review-team",placement:undefined},joinTracker(tr,PSS.workflow,PSS.fieldSet));
console.log(JSON.stringify({approval,group,direct,definitions:[workflowToBasic(PSS.workflow),fieldSetToBasic(PSS.fieldSet),trackerToBasic(tr)]}));
`,
  ])
);
function bundle(items) {
  return { ...empty, total: items.length, entry: items.map((resource) => ({ resource, search: { mode: "match" } })) };
}
(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  const page = await browser.newPage({ serviceWorkers: "block" });
  try {
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.addInitScript(() => localStorage.setItem("stoke.person", "p-a"));
    await page.routeWebSocket("**/*", (ws) => ws.close());
    await page.route("**/*", (route) => {
      const req = route.request(),
        url = new URL(req.url());
      if (req.method() !== "GET" || url.origin !== origin) return route.abort();
      const asset = assets[req.resourceType() === "document" ? "/index.html" : url.pathname];
      if (asset) return route.fulfill({ ...asset, body: Buffer.from(asset.body, "base64") });
      if (url.pathname === "/fhir/Basic") return route.fulfill({ json: bundle(fixture.definitions) });
      if (url.pathname === "/fhir/Practitioner/$directory")
        return route.fulfill({ json: ["p-a", "p-b"].map((id) => ({ id, name: "Alex Lee", login: "alex" })) });
      if (url.pathname === "/fhir/Group") return route.fulfill({ json: bundle([fixture.group]) });
      if (url.pathname === "/fhir/Task") {
        let tasks = url.searchParams.has("identifier") ? [fixture.approval] : [fixture.approval, fixture.direct];
        const fields = url.searchParams.get("_elements")?.split(",");
        if (fields)
          tasks = tasks.map((t) =>
            Object.fromEntries(
              Object.entries(t).filter(([key]) => fields.includes(key) || ["resourceType", "id", "meta"].includes(key))
            )
          );
        return route.fulfill({ json: bundle(tasks) });
      }
      if (url.pathname.startsWith("/fhir/Task/")) return route.fulfill({ json: {}, status: 403 });
      return route.fulfill({ json: empty });
    });
    for (const [path, selector] of [
      ["/reviews", ".pc-recipient"],
      ["/inbox?view=requests&scope=groups", ".request-row"],
      ["/browse/PSS-2836", ".iq-reviewed-scope"],
    ]) {
      await page.goto(origin + path);
      const text = await page.locator(selector).first().innerText();
      assert.match(text, /Read only/);
      assert.match(text, /No confirmed receiving group/);
      if (!path.startsWith("/browse")) {
        const direct = await page.locator(selector).nth(1).innerText();
        assert.match(direct, /Review team/);
        assert.match(direct, /Review requested/);
      }
      console.log(path, "OK");
    }
    await page.goto(origin + "/issues");
    await page.locator(".iq-short").filter({ hasText: "Assignee" }).click();
    await page.getByPlaceholder("Find or type a value…").fill("Alex Lee");
    await page.locator(".iq-list .iq-option").filter({ hasText: "p-b" }).click();
    await page.getByText("Apply filter", { exact: true }).click();
    await page.waitForURL((u) => u.searchParams.get("q")?.includes("p-b"));
    await page.locator(".iq-mode").getByText("Query", { exact: true }).click();
    const text = page.getByLabel("Issue query", { exact: true });
    await text.fill('reporter = "Alex Lee"');
    await text.press("Control+Enter");
    await page.getByText(/Multiple accounts match/).waitFor();
    await text.fill('reporter = "Alex Le');
    await page.locator(".iq-complete .iq-option").filter({ hasText: "p-a" }).click();
    await text.press("Control+Enter");
    await page.waitForURL((u) => u.searchParams.get("q")?.includes("p-a"));
    assert.deepEqual(errors, []);
    console.log("Filter, ambiguous query and explicit account selection OK");
  } catch (e) {
    console.log((await page.locator("body").innerText()).slice(0, 1100));
    throw e;
  } finally {
    await browser.close();
  }
})();
