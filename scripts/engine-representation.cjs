// Runs only under the disposable contacts journey. Browser sessions and all
// FHIR reads use the same real host. No contact records enter the profile.
const assert = require("node:assert/strict");

module.exports = async function representation({ browser, base, open, steward, checkPage }) {
  const filer = await open(browser, 1366, steward);
  const api = base + "/fhir/OrganizationAffiliation/";
  async function term(org, capacity, start, prior) {
    const basis = await filer.request.get(api + org);
    assert.equal(basis.status(), 200);
    const parameter = [
      { name: "practitioner", valueReference: { reference: "Practitioner/drew" } },
      { name: "reason", valueString: "Synthetic dated report" },
      ...(prior
        ? [
            { name: "action", valueCode: "end" },
            { name: "end", valueDate: "2020-12-31" },
            { name: "role", valueReference: { reference: "PractitionerRole/" + prior.id + "/_history/1" } },
          ]
        : [
            { name: "action", valueCode: "record" },
            { name: "capacity", valueCode: capacity },
            { name: "period", valuePeriod: { start } },
          ]),
    ];
    const result = await filer.request.post(api + org + "/$representative", {
      headers: {
        "content-type": "application/fhir+json",
        "if-match": basis.headers().etag,
        "idempotency-key": crypto.randomUUID(),
      },
      data: { resourceType: "Parameters", parameter },
    });
    assert.equal(result.status(), prior ? 200 : 201);
    return result.json();
  }
  const key = await term("lakeview", "key-contact", "2016-01-01");
  await term("lakeview", "voting-representative", "2017-01-01");
  await term("northstar", "voting-representative", "2019-02-01");
  await term("northstar", "key-contact", "2021-01-01");
  await term("northstar", "representative", "2099-01-01");
  const path = base + "/people/drew";
  const rows = (page) => page.getByRole("region", { name: "Membership", exact: true }).locator(".pp-role");
  await filer.goto(path);
  await rows(filer).first().waitFor();
  assert.equal(await rows(filer).filter({ hasText: "Current" }).count(), 4);
  const ended = await term("lakeview", undefined, undefined, key);
  assert.equal(ended.meta.versionId, "2");
  await filer.close();

  for (const width of [1366, 390]) {
    const page = await open(browser, width, steward, width === 390 ? "" : "gh-admin");
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.name));
    await page.goto(base + "/community");
    const select = page.getByLabel("Reported representation");
    await select.selectOption("voting-representative");
    const terms = page.locator(".community-terms>div");
    await terms.filter({ hasText: "Lakeview Health" }).waitFor();
    assert.equal(await terms.count(), 2);
    await select.selectOption("key-contact");
    await terms.filter({ hasText: "Northstar Clinic" }).waitFor();
    assert.equal(await terms.count(), 1);
    await page.getByLabel("Representation period").selectOption("past");
    const from = base + "/community?capacity=key-contact&when=past";
    await page.waitForURL(from);
    const past = terms.filter({ hasText: "Lakeview Health" });
    await past.waitFor();
    await page.reload();
    await past.waitFor();
    assert.equal(await select.inputValue(), "key-contact");
    assert.equal(await page.getByLabel("Representation period").inputValue(), "past");
    assert.match(await past.innerText(), /Former.*Dec 31, 2020/);
    await checkPage(page, "reported-list-" + width);
    await page.getByRole("link", { name: "Drew Vale" }).click();
    await page.waitForURL(path);
    await rows(page).first().waitFor();
    assert.equal(await rows(page).count(), 5);
    assert.equal(await rows(page).filter({ hasText: "Current" }).count(), 3);
    assert.equal(await rows(page).filter({ hasText: "Upcoming" }).count(), 1);
    const former = rows(page).filter({ hasText: "Former" });
    assert.equal(await former.locator("strong").innerText(), "Lakeview Health");
    assert.match(await former.innerText(), /Key contact · Recognition Council/);
    assert.equal(await page.locator('a[href^="mailto:"], a[href^="tel:"]').count(), 0);
    await checkPage(page, "reported-profile-" + width);
    await page.goBack();
    await page.waitForURL(from);
    await past.waitFor();
    assert.deepEqual(errors, []);
    await page.close();

    const outsider = await open(browser, width, undefined, "sam");
    await outsider.goto(from);
    await outsider.getByText(/No matches. Try a different name/).waitFor();
    assert.equal(await outsider.locator(".community-terms").count(), 0);
    const denied = outsider.waitForResponse((r) => new URL(r.url()).pathname === "/fhir/PractitionerRole");
    await outsider.goto(path);
    assert.equal(((await (await denied).json()).entry ?? []).length, 0);
    await outsider.locator(".pp-identity h1").waitFor();
    assert.equal(await rows(outsider).count(), 0);
    assert.doesNotMatch(await outsider.locator("main").innerText(), /Recognition Council|example.invalid/);
    await outsider.close();
  }
  console.log(
    "Membership roles passed five private terms, ending one role, People filters, bookmark, Back and viewer isolation at 1366px and 390px."
  );
};
