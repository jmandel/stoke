// Read only. Exercise the historical imports on their wiki pages, including paged collections.
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");
const { sites } = require("../deploy/ingestion.json");
const origin = new URL(process.argv[2]).origin;
const site = process.env.STOKE_SITE || Object.keys(sites).find((key) => sites[key].origin === origin);
assert(Object.hasOwn(sites, site), "For a local forward, set STOKE_SITE=woodear or STOKE_SITE=stoke");
const redacted = sites[site].forms.redact === "public-archive";
const examples = [
  [489848871, ["unavailable"]],
  [91998078, ["answer", "answer"]],
  [51218242, ["answer"], "Gender Harmony Project"],
  [281282863, ["table", "definition"]],
  [515408651, ["answer"], "THO UTG"],
  [413053205, ["answer"], "QI-Core STU 6"],
  [482412873, ["answer"], "Common CQL Artifacts for FHIR"],
  [473235734, ["answer"], "Arden Syntax"],
  [210075696, ["unavailable"]],
  [48237064, ["definition", "register"]],
  [40737665, ["list", "register"]],
  [58656235, ["list", "register"]],
  [66920675, ["register", "table"]],
];
const shared = new Set([48237064, 40737665, 58656235, 66920675]);
const field = (r, key) => r.extension.find((e) => e.url.endsWith("/" + key));
const reference = (r, key) => field(r, key).valueReference.reference;
let sharedTarget;

async function check(p, id, views, expected) {
  const source = await p.request.get(origin + "/fhir/Composition/cf-" + id, { maxRedirects: 0 });
  assert.equal(source.status(), 200);
  const composition = await source.json();
  assert.equal(composition.id, "cf-" + id);
  // A single completed document becomes editable page content. Preserve
  // both answers on ambiguous pages.
  const document = views.filter((v) => v === "answer").length === 1;
  const sourceRef = composition.extension?.find((e) => e.url.endsWith("/structured-source"))?.valueReference?.reference;
  assert.equal(!!sourceRef, document);
  if (document) {
    assert.match(sourceRef, /^QuestionnaireResponse\/cfm-[0-9a-f]{32}$/);
    const original = await p.request.get(origin + "/fhir/" + sourceRef, { maxRedirects: 0 });
    assert.equal(original.status(), 200);
    const qr = await original.json();
    assert.equal(qr.resourceType + "/" + qr.id, sourceRef);
    assert.equal(qr.subject.reference, "Composition/cf-" + id);
    assert.equal(qr.status, "completed");
    if (redacted) assert(!qr.author && qr.identifier.value === qr.id);
    const working = composition.contained.filter(
      (r) => r.resourceType === "QuestionnaireResponse" && r.id === "page-answers",
    );
    assert.equal(working.length, 1);
    assert.equal(working[0].questionnaire, qr.questionnaire);
    const answers = (r) => new Map(r.item.filter((x) => x.answer?.length).map((x) => [x.linkId, x.answer]));
    assert.deepEqual(answers(working[0]), answers(qr), "Run the import check before editing the promoted document.");
    assert(JSON.stringify(qr.item).includes(expected), "Unexpected archived answer");
    views = views.filter((view) => view !== "answer");
  }
  const sections = (c) => (c.section || []).flatMap((section) => [section, ...sections(section)]);
  const blocks = sections(composition).flatMap((s) =>
    (s.extension || []).flatMap((e) =>
      Array.from((e.valueMarkdown || "").matchAll(/```page-form\r?\n([^\r\n]+)\r?\n```/g), (m) => JSON.parse(m[1])),
    ),
  );
  assert.deepEqual(
    blocks.map((b) => b.view),
    views,
  );

  const home = "cf-" + (shared.has(id) ? 48237064 : id);
  const expectedCounts = { answer: 1, history: 29, table: shared.has(id) ? 31 : 111, list: 31 };
  const templates = new Map();
  const homes = new Map();
  const targets = new Map();
  for (const block of blocks) {
    if (block.view === "answer") {
      assert(block.response && !block.collection);
      const res = await p.request.get(origin + "/fhir/" + block.response);
      assert.equal(res.status(), 200);
      const qr = await res.json();
      assert.equal(qr.subject.reference, "Composition/cf-" + id);
      assert(qr.subject.display);
      targets.set(block.response, reference(qr, "form-collection"));
      block.collection = targets.get(block.response);
    }
    assert.match(block.collection, /^Basic\/cf-form-[0-9a-f]{32}$/);
    assert(!block.canonical && !block.form);
    if (shared.has(id)) {
      sharedTarget ??= block.collection;
      assert.equal(block.collection, sharedTarget, "Cross-page control points at another collection");
    }
    if (block.view === "unavailable" || templates.has(block.collection)) continue;
    const basic = await p.request.get(origin + "/fhir/" + block.collection, { maxRedirects: 0 });
    assert.equal(basic.status(), 200);
    const c = await basic.json();
    assert.equal(c.resourceType + "/" + c.id, block.collection);
    assert.equal(c.code.coding[0].code, "form-collection");
    assert.match(c.code.coding[0].system, /\/CodeSystem\/kind$/);
    const owner = block.response ? "cf-5996924" : home;
    assert.equal(reference(c, "collection-home"), "Composition/" + owner);
    homes.set(block.collection, owner);
    assert.equal(field(c, "collection-status").valueCode, "closed");
    assert.equal(field(c, "collection-submit").valueCode, "disabled");
    assert.equal(field(c, "collection-amend").valueCode, "disabled");
    assert.equal(field(c, "collection-visibility").valueCode, "readers");
    templates.set(block.collection, field(c, "collection-questionnaire").valueCanonical);
  }

  // The application can request the history and main answers concurrently.
  // Collect every response page, including next links that carry only a cursor.
  const searches = [];
  const capture = (r) => {
    if (new URL(r.url()).pathname === "/fhir/QuestionnaireResponse" || targets.has(new URL(r.url()).pathname.slice(6)))
      searches.push(r);
  };
  p.on("response", capture);
  const article = p.locator(".folio-article");
  const forms = article.locator(".page-form");
  try {
    await p.goto(origin + "/pages/cf-" + id);
    if (document) {
      const rendered = p.locator(".structured-document .folio-article");
      await rendered.first().waitFor();
      assert((await rendered.allInnerTexts()).join("\n").includes(expected), "Missing document content " + expected);
    }
    for (const [i, view] of views.entries()) {
      const form = forms.nth(i);
      if (view !== "unavailable") {
        const path = "/forms/collections/" + blocks[i].collection.split("/")[1];
        const linked = form.locator('a[href^="' + path + '"]');
        await linked.waitFor();
        assert.equal(new URL(await linked.getAttribute("href"), origin).pathname, path);
        await form.locator('a[href="/pages/' + homes.get(blocks[i].collection) + '"]').waitFor();
        assert.equal(await form.getByText("Fill out", { exact: true }).count(), 0);
      }
      if (view === "unavailable") {
        await form.getByText(/responses are unavailable/i).waitFor();
        assert.equal(await form.locator("a,button,table,dd").count(), 0);
      } else if (view === "definition") {
        await form.getByText("View form", { exact: true }).waitFor();
      } else if (view === "register") {
        await form.getByText("closed", { exact: true }).waitFor();
      } else if (view === "table") {
        await form.locator("tbody tr").first().waitFor();
      } else {
        if (view === "history") await form.locator("summary").click();
        await form.locator("dd").first().waitFor();
      }
      assert(await form.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), view + " overflows");
    }
    assert.equal(await forms.count(), views.length);
    assert(!(await article.innerText()).includes("was not ported"));
  } finally {
    p.off("response", capture);
  }

  const queried = new Set(searches.map((r) => new URL(r.url()).searchParams.get("collection")).filter(Boolean));
  assert.deepEqual(
    queried,
    new Set(blocks.filter((b) => !b.response && expectedCounts[b.view]).map((b) => b.collection)),
  );
  const all = [];
  for (const result of searches) {
    assert.equal(result.status(), 200);
    const bundle = await result.json();
    const direct = bundle.resourceType === "QuestionnaireResponse";
    if (!direct) assert.equal(bundle.resourceType, "Bundle");
    for (const entry of direct ? [{ resource: bundle }] : bundle.entry || []) {
      const r = entry.resource;
      assert.equal(r.resourceType, "QuestionnaireResponse");
      if (direct) assert.equal(r.subject.reference, "Composition/cf-" + id);
      else assert(!r.subject);
      assert.equal(r.questionnaire, templates.get(reference(r, "form-collection")));
      assert(["completed", "amended"].includes(r.status));
      if (redacted) {
        assert(!r.author && r.identifier.value === r.id, "Public response retains source identity");
        assert(!/[\w.+-]+(?:@|%40)[\w.-]+\.[a-z]{2,}/i.test(JSON.stringify(r)), "Public response contains email");
      } else assert.notEqual(r.identifier.value, r.id, "Expected source identifier on Woodear");
      all.push(r);
    }
  }
  assert.equal(new Set(all.map((r) => r.id)).size, all.length, "Duplicate results across FHIR pages");
  for (const [i, block] of blocks.entries()) {
    const view = block.view;
    if (!expectedCounts[view]) continue;
    const rows = all.filter((r) =>
      block.response
        ? "QuestionnaireResponse/" + r.id === block.response
        : reference(r, "form-collection") === block.collection,
    );
    assert.equal(rows.length, expectedCounts[view], view + " FHIR count");
    // Two records in the shared topics list have no recorded author in the source.
    if (!redacted) assert.equal(rows.filter((r) => r.author).length, shared.has(id) ? 29 : rows.length);
    const form = forms.nth(i);
    if (view === "table" && !shared.has(id)) {
      const cells = await form.locator("tbody tr td:first-child").allTextContents();
      assert.equal(cells.length, rows.length);
      assert.equal(block.columns[0], "question");
      const names = rows.map((r) => r.item.find((item) => item.linkId === "question")?.answer[0].valueString || "—");
      const labels = await p.evaluate(
        (names) =>
          names.map((name) => {
            if (!/^\s*<a\s+href="[^"]*"(?:\s+title="[^"]*")?\s*>[^<>]*<\/a>\s*$/i.test(name)) return name;
            const a = new DOMParser().parseFromString(name, "text/html").querySelector("a");
            return a.textContent.trim() || a.getAttribute("href").trim() || "—";
          }),
        names,
      );
      assert(
        cells.every((text, index) => text === labels[index]),
        "Tooling catalog differs from FHIR",
      );
    } else if (expected) {
      const records = await form.locator(".page-form-record").allInnerTexts();
      assert.equal(records.length, rows.length);
      assert(
        records.every((text) => text.includes(expected)),
        view + " missing " + expected,
      );
      assert(
        rows.every((r) => JSON.stringify(r.item).includes(expected)),
        view + " FHIR content mismatch",
      );
    }
    // Verify each visible row links to the corresponding response in this collection.
    const links = await form.locator('a[href*="/responses/"]').evaluateAll((links) => links.map((a) => a.pathname));

    assert.deepEqual(
      links,
      rows.map((r) => "/responses/" + r.id),
    );
  }
  console.log(p.viewportSize().width, p.url(), views.join("+"), all.length, "responses");
}

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  try {
    for (const width of [1366, 390]) {
      const p = await browser.newPage({ viewport: { width, height: 950 }, serviceWorkers: "block" });
      p.setDefaultTimeout(10000);
      await p.route("**/*", (route) => {
        const req = route.request();
        return new URL(req.url()).origin === origin && req.method() === "GET" ? route.continue() : route.abort();
      });
      for (const [id, views, expected] of examples) {
        try {
          await check(p, id, views, expected);
          if (process.env.FORM_SHOTS)
            await p.screenshot({ path: process.env.FORM_SHOTS + "/" + width + "-" + id + ".png" });
        } catch (e) {
          console.error(width, id, p.url());
          throw e;
        }
      }
      await p.close();
    }
  } finally {
    await browser.close();
  }
})();
