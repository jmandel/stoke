// Use a disposable --workspace --mixed --admin --serve fixture. Only GET
// requests reach the test site. Faults affect individual lookups in Chromium.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const root = process.env.STOKE_ORIGIN;
assert.match(root, /^http:\/\/127\.0\.0\.1:\d+$/);
const ns = "https://stoke.exe.xyz/fhir";
const author = { reference: "Practitioner/u-you" };
const q = {
  resourceType: "Questionnaire",
  id: "review-form",
  version: "1",
  status: "active",
  title: "Review form",
  url: ns + "/Questionnaire/review-form",
  extension: [{ url: ns + "/StructureDefinition/form-owner", valueReference: author }],
  item: [{ type: "string", linkId: "reason", text: "What changed?" }],
};
const draft = {
  resourceType: "QuestionnaireResponse",
  id: "draft",
  status: "in-progress",
  author,
  questionnaire: q.url + "|1",
  authored: "2026-12-16",
  item: [{ linkId: "reason", answer: [{ valueString: "Existing answer" }] }],
};
const bundle = (...resources) => ({
  resourceType: "Bundle",
  type: "searchset",
  entry: resources.map((resource) => ({ resource })),
});

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox", "--disable-gpu"],
  });
  try {
    const p = await browser.newPage({
      viewport: { width: 390, height: 800 },
      isMobile: true,
      hasTouch: true,
      colorScheme: "dark",
    });
    p.setDefaultTimeout(5500);
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    const failed = new Set(["drafts", "published", "saved", "resume", "results", "access"]);
    const reads = {};
    let allowed = true,
      posts = 0;
    await p.route("**/*", (r) => {
      const req = r.request(),
        url = new URL(req.url());
      if (url.origin !== root) return r.abort();
      if (req.method() !== "GET") {
        if (url.pathname === "/fhir/QuestionnaireResponse") posts++;
        return r.abort();
      }
      const resource = url.pathname.slice(6),
        params = url.searchParams;
      const answer = (lookup, json) => {
        reads[lookup] = (reads[lookup] || 0) + 1;
        return failed.has(lookup)
          ? r.fulfill({ status: 503, json: { error: "Test outage" } })
          : r.fulfill({ json });
      };
      if (resource === "Composition" && params.get("status") === "preliminary")
        return answer(
          "drafts",
          bundle({ id: "draft", title: "My recovered draft", meta: { lastUpdated: "2026-10-01" } })
        );
      if (resource === "Composition" && params.get("type") === "wiki-page" && params.get("_count") === "9")
        return answer(
          "published",
          bundle({ id: "published", title: "My recovered page", date: "2026-10-01" })
        );
      if (resource === "Basic" && params.get("code")?.endsWith("|filter"))
        return answer(
          "saved",
          bundle({
            resourceType: "Basic",
            id: "recovered",
            code: {
              text: "My recovered filter",
              coding: [{ system: ns + "/CodeSystem/kind", code: "filter" }],
            },
            author,
            extension: [{ url: ns + "/StructureDefinition/query", valueString: "done = false" }],
          })
        );
      if (resource === "Questionnaire/" + q.id) return answer("form", q);
      if (resource === "Questionnaire" && params.get("url") === q.url) return answer("versions", bundle(q));
      if (resource === "QuestionnaireResponse" && params.get("questionnaire") === draft.questionnaire)
        return params.get("status") === "in-progress"
          ? answer("resume", bundle(draft))
          : answer("results", bundle());
      if (resource === "QuestionnaireResponse/draft") return answer("draft", draft);
      if (url.pathname === "/api/admin/spaces" && params.has("capability"))
        return answer("access", { allowed, trackerRules: allowed });
      return r.continue();
    });
    const retry = async (text, key) => {
      const notice = p.getByRole("alert").filter({ hasText: text });
      await notice.waitFor();
      const expected = { ...reads, [key]: reads[key] + 1 };
      failed.delete(key);
      await Promise.all([
        p.waitForResponse(() => reads[key] === expected[key]),
        notice.getByRole("button", { name: "Retry" }).click(),
      ]);
      await notice.waitFor({ state: "hidden" });
      assert.deepEqual(reads, expected);
    };
    const home = [
      ["recently published", "published", "My recovered page"],
      ["load drafts", "drafts", "My recovered draft"],
      ["saved searches", "saved", "My recovered filter"],
    ];
    await p.goto(root + "/");
    for (const [text] of home) await p.getByRole("alert").filter({ hasText: text }).waitFor();
    for (const [text, key, label] of home) {
      await retry(text, key);
      await p.getByRole("link", { name: new RegExp(label) }).waitFor();
    }
    console.log("Home sections recovered independently");
    await p.goto(root + "/forms/review-form");
    const field = p.locator(".iq-form fieldset input").first();
    await field.fill("Preserve this answer");
    await retry("check for saved drafts", "resume");
    await p.getByRole("link", { name: /Resume draft/ }).waitFor();
    assert.equal(await field.inputValue(), "Preserve this answer");
    await p.getByRole("link", { name: "Responses", exact: true }).click();
    await retry("load responses", "results");
    await p.getByRole("link", { name: "Form", exact: true }).click();
    assert.equal(await field.inputValue(), "Preserve this answer");
    q.extension.push({
      url: ns + "/StructureDefinition/form-creates-issue",
      extension: [{ url: "space", valueIdentifier: { value: "FHIR" } }],
    });
    await p.reload();
    await p.getByText(/This version routes responses/).waitFor();
    await p.getByRole("link", { name: /Resume draft/ }).click();
    await field.waitFor();
    assert.equal(await field.inputValue(), "Existing answer");
    assert.ok(await p.getByRole("button", { name: "Submit response", exact: true }).isDisabled());
    assert.ok(await p.getByRole("button", { name: "Save draft", exact: true }).isEnabled());
    await field.press("Enter");
    assert.equal(posts, 0);
    console.log("Draft and results recovered without replacing answers, mapped response stayed draft-only");

    await p.goto(root + "/spaces");
    const search = p.getByPlaceholder("Filter spaces");
    await search.fill("test");
    const manage = p.getByRole("link", { name: "Manage spaces", exact: true });
    assert.equal(await manage.count(), 0);
    await retry("space management access", "access");
    await manage.waitFor();
    assert.equal(await search.inputValue(), "test");
    failed.add("access");
    allowed = false;
    await p.locator(".person-trigger").click();
    await retry("check admin access", "access");
    const menu = p.getByRole("dialog");
    assert.equal(await menu.getByText(/Manage spaces|Tracker rules/).count(), 0);
    await p.keyboard.press("Escape");
    failed.add("access");
    allowed = true;
    await p.locator(".person-trigger").click();
    await retry("check admin access", "access");
    await menu.getByText("Manage spaces", { exact: true }).waitFor();
    await menu.getByText("Tracker rules", { exact: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log("Space filter and account menu survived capability retries and denial");
  } finally {
    await browser.close();
  }
})();
