// Only the disposable rehearsal instance. A real response is retained with its Task.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
const id = "request-" + crypto.randomUUID();
const form = {
  resourceType: "Questionnaire",
  id,
  url: "urn:uuid:" + crypto.randomUUID(),
  version: "1",
  name: "ReviewRequest",
  title: id,
  status: "active",
  useContext: [
    {
      code: { system: "http://terminology.hl7.org/CodeSystem/usage-context-type", code: "workflow" },
      valueReference: { reference: "Group/cf-fhiri" },
    },
  ],
  item: [{ linkId: "answer", text: "Response", type: "string", required: true }],
};
async function api(method, path, body, status) {
  const res = await fetch(origin + "/fhir/" + path, {
    method,
    redirect: "error",
    headers: { "X-Stoke-Acting-As": "u-you", "Content-Type": "application/fhir+json", accept: "application/fhir+json" },
    body: body && JSON.stringify(body),
  });
  assert.equal(res.status, status, method + " " + path + " " + res.status);
  return res.json();
}
(async () => {
  await api("PUT", "Questionnaire/" + id, form, 201);
  await api("POST", "Task/$request-form", { form: id, assignee: "u-importer", due: "2028-02-30" }, 422);
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const open = async (user, path, width) => {
      const p = await browser.newPage({ hasTouch: true, viewport: { width, height: 840 }, colorScheme: "dark" });
      p.setDefaultTimeout(10000);
      await p.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(origin + "/")
          ? r.continue()
          : r.abort(),
      );
      await p.addInitScript((user) => localStorage.setItem("stoke.person", user), user);
      await p.goto(origin + path);
      return p;
    };
    const inbox = "/inbox?view=requests";
    const a = await open("u-you", "/forms/" + id, 1366);
    const b = await open("u-importer", inbox, 320);
    await a.getByText("Request a response", { exact: true }).click();
    await a.getByLabel("Requested person").fill("Import Bot · u-importer");
    await a.getByLabel("Due date (optional)").fill("2028-12-21");
    await a.getByRole("button", { name: "Send request", exact: true }).click();
    await a.waitForURL("**/browse/REQUEST-*");
    const path = new URL(a.url()).pathname;
    const row = (p) => p.locator('.request-row[href="' + path + '"]');
    await row(b).getByText("Due 2028-12-21").waitFor();
    assert(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await a.goto(origin + inbox + "&scope=sent");
    await row(a).waitFor();
    await row(b).tap();
    await b.getByRole("link", { name: "Complete " + id }).tap();
    await b.locator(".iq-form input").first().fill("Rehearsal confirmation");
    await b.getByRole("button", { name: "Submit response", exact: true }).tap();
    await b.waitForURL("**/responses/*");
    await row(a).waitFor({ state: "detached" });
    await a.getByLabel("Include completed").check();
    await row(a).tap();
    await a.getByRole("link", { name: "Submitted response" }).click();
    await a.waitForURL(b.url());
    await a.getByText("Rehearsal confirmation", { exact: true }).first().waitFor();
    console.log("Personal request, date validation, live receipt and completion, linked response passed");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
