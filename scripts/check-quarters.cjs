// A separate rehearsal instance only. Never attach an agent token to the shared demo.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const origin = "http://127.0.0.1:18879",
  f = origin + "/fhir/";
const get = async (path) => {
  const res = await fetch(f + path, { redirect: "error" });
  assert(res.ok, String(res.status));
  return res.json();
};
const act = { "X-Stoke-Acting-As": "u-you", "content-type": "application/json" };
const put = (r, headers = act) =>
  fetch(f + r.resourceType + "/" + r.id, {
    method: "PUT",
    redirect: "error",
    headers: {
      ...headers,
      "content-type": "application/fhir+json",
      prefer: "return=representation",
      ...(r.meta ? { "if-match": 'W/"' + r.meta.versionId + '"' } : {}),
    },
    body: JSON.stringify(r),
  });
const title = "Attendance rehearsal " + randomUUID().slice(0, 8);
function entry(q, session, mark) {
  const g = q.item.find((i) => i.linkId === session);
  const choice = g.item[0].answerOption.find((x) => x.valueCoding.code === mark);
  return { linkId: session, item: [{ linkId: session + "-mark", answer: [choice] }] };
}
function response(q) {
  const questionnaire = q.url + "|1",
    reference = "Practitioner/u-importer";
  return {
    resourceType: "QuestionnaireResponse",
    questionnaire,
    subject: { reference },
    status: "in-progress",
    id:
      "visit-" +
      createHash("sha256")
        .update(questionnaire + "|" + reference)
        .digest("hex")
        .slice(0, 48),
    item: [],
  };
}
(async () => {
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  const p = await b.newPage({ viewport: { width: process.argv.includes("--mobile") ? 320 : 1366, height: 860 } });
  const button = (name, where = p) => where.getByRole("button", { name, exact: true });
  await p.route("**/*", (r) =>
    r
      .request()
      .url()
      .startsWith(origin + "/")
      ? r.continue()
      : r.abort(),
  );
  await p.addInitScript(() => localStorage.setItem("stoke.person", sessionStorage.person || "u-you"));
  p.setDefaultTimeout(10000);
  p.on("pageerror", (e) => console.error(e.message.slice(0, 120)));
  try {
    await p.goto(origin + "/pages/new?space=FHIRI&minutes&series=" + encodeURIComponent(title) + "&day=2028-01-11");
    await button("Create draft").click();
    await p.locator(".folio-insert").click();
    const dialog = p.getByRole("dialog");
    await button("Attendance", dialog).click();
    await button("Working group meeting").click();
    await dialog.getByLabel("Meeting name").fill(title);
    await dialog.getByLabel("First day").fill("2028-01-10");
    await dialog.getByRole("button", { name: /Fri.*Q4/ }).click();
    await dialog.getByLabel("Show on this page").selectOption("2028-01-11-q2");
    await button("Insert", dialog).click();
    await p.getByTitle("Edit Working group attendance", { exact: true }).waitFor();
    await p.locator(".wgm-panel").getByText("Live attendance").waitFor();
    await button("Review changes").click();
    await button("Publish").click();
    await p.waitForURL((url) => /^\/p\/[^/]+\/minutes-[^/]+$/.test(url.pathname));
    const link = p.getByText("View or update attendance →");
    await link.waitFor();
    const minutes = p.url();
    const checkin = p.locator(".wgm-checkin");
    // Watch the same roll without reloading the minutes. Count reads by resource only.
    const observer = await b.newPage({ viewport: { width: 390, height: 800 } });
    await observer.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    const counts = new Map();
    const recordRead = (r) => {
      const url = new URL(r.url());
      if (url.origin !== origin || !url.pathname.startsWith("/fhir/") || r.method() !== "GET") return;
      const kind = url.pathname.split("/")[2];
      if (kind !== "$stream") counts.set(kind, (counts.get(kind) || 0) + 1);
    };
    observer.on("request", recordRead);
    await observer.goto(minutes);
    await observer.getByText("No marks recorded yet.").waitFor();
    await observer.waitForTimeout(1500);
    console.log(
      "Cold minutes FHIR reads",
      Array.from(counts.values()).reduce((n, m) => n + m, 0),
    );
    counts.clear();
    p.on("request", recordRead);
    const savedMark = p.waitForResponse(
      (r) => r.url().includes("/QuestionnaireResponse/visit-") && r.request().method() === "PUT" && r.ok(),
    );
    await button("Mark me present").click();
    const self = await (await savedMark).json();
    assert.equal(self.subject.reference, "Practitioner/u-you");
    assert.equal(self.author.reference, self.subject.reference);
    assert.equal(self.item.length, 1);
    assert.equal(self.item[0].linkId, "2028-01-11-q2");
    assert.equal(self.item[0].item[0].answer[0].valueCoding.code, "present");
    await observer.locator(".wgm-panel").getByText("Present", { exact: true }).waitFor({ timeout: 8000 });
    await p.locator(".wgm-panel").getByText("Present", { exact: true }).waitFor();
    p.off("request", recordRead);
    assert(!counts.has("Composition"), "Check-in should not reload the minutes");
    assert((counts.get("QuestionnaireResponse") || 0) >= 2);
    console.log("Live roll refresh across writer and observer", Object.fromEntries(counts));
    await observer.close();
    await p.reload();
    await button("Edit my attendance").waitFor();
    assert.equal(p.url(), minutes);
    assert(await checkin.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await link.click();
    const path = new URL(p.url()).pathname;
    const q = await get("Questionnaire/" + path.split("/").pop());
    assert.equal(q.item.length, 19);
    assert.equal(q.title, title);
    const secondId = "wgm-" + randomUUID();
    const second = {
      resourceType: "Questionnaire",
      id: secondId,
      url: q.url.replace(q.id, secondId),
      version: "1",
      title: title + " second",
      status: "active",
      item: q.item,
      useContext: [{ ...q.useContext[0], valueReference: { reference: "Group/cf-fmg" } }],
    };
    const spaceToken = await fetch(origin + "/auth/agent-tokens", {
      method: "POST",
      headers: act,
      body: JSON.stringify({ scope: "space:cf-fmg", label: "Meeting schedule rehearsal" }),
    }).then((r) => r.json());
    assert(spaceToken.token);
    try {
      const scheduleWriter = { authorization: "Bearer " + spaceToken.token };
      assert.equal((await put({ ...second, useContext: q.useContext }, scheduleWriter)).status, 403);
      const result = await put(
        { ...second, item: q.item.map(({ linkId, text, type }) => ({ linkId, text, type })) },
        scheduleWriter,
      );
      assert.equal(result.status, 201);
      const stored = await result.json();
      assert.equal(stored.item[0].item.length, 2);
      assert.equal((await put({ ...stored, item: stored.item.slice(1) }, scheduleWriter)).status, 409);
    } finally {
      assert(
        (await fetch(origin + "/auth/agent-tokens/" + spaceToken.id + "/revoke", { method: "POST", headers: act })).ok,
      );
    }

    const a = response(q),
      c = response(second),
      q2 = "2028-01-11-q2",
      q3 = "2028-01-11-q3";
    a.item = [entry(q, q2, "partial")];
    c.item = [entry(second, q2, "present")];
    const token = await fetch(origin + "/auth/agent-tokens", {
      method: "POST",
      headers: act,
      body: JSON.stringify({ scope: "form:" + second.url, label: "Quarter rehearsal" }),
    }).then((r) => r.json());
    assert(token.token);
    try {
      const agent = { authorization: "Bearer " + token.token };
      assert.equal((await put(a, agent)).status, 403);
      assert.equal((await put(a)).status, 201);
      const create = await put(c, agent);
      assert.equal(create.status, 201);
      const initial = await create.json();
      const duplicate = await put(c, agent);
      assert.equal(duplicate.status, 428);
      const record = "QuestionnaireResponse/" + c.id;
      for (const resource of [q, initial]) {
        const validate = await fetch(f + resource.resourceType + "/$validate", {
          method: "POST",
          headers: { "content-type": "application/fhir+json" },
          body: JSON.stringify(resource),
        });
        assert(validate.ok);
        const outcome = await validate.json();
        assert.equal(outcome.resourceType, "OperationOutcome");
        assert(!outcome.issue.some((i) => ["error", "fatal"].includes(i.severity)));
      }
      assert.equal(initial.author.reference, "Practitioner/u-you");
      assert.equal(initial.subject.reference, "Practitioner/u-importer");
      await p.evaluate(() => (sessionStorage.person = "u-importer"));
      await p.reload();
      const other = p.locator('a[href*="' + secondId + '"]');
      await other.waitFor();
      assert((await other.textContent()).includes("Q2 Present"));
      await other.click();
      const field = p.getByRole("combobox", { name: /Tue.*Q2/ });
      assert.equal(await field.inputValue(), "present");
      await field.selectOption("partial");
      await p.getByLabel(/Notes for Tue.*Q2/).fill("Left early");
      const update = { ...initial, item: [...initial.item, entry(second, q3, "present")] };
      assert.equal((await put(update, agent)).status, 200);
      assert.equal((await put(initial, agent)).status, 409);
      await Promise.all([
        p.waitForResponse((r) => r.url() === f + record && r.request().method() === "PUT" && r.ok()),
        button("Save attendance").click(),
      ]);
      await button("Discard edits").waitFor({ state: "hidden" });
      await p.reload();
      assert.equal(await field.inputValue(), "partial");
      assert.equal(await p.getByRole("combobox", { name: /Tue.*Q3/ }).inputValue(), "present");
      const after = await get(record);
      assert.equal(after.author.reference, "Practitioner/u-importer");
      assert.equal(after.item.length, 2);
      await field.selectOption("absent");
      const third = p.getByRole("combobox", { name: /Tue.*Q3/ });
      await third.selectOption("partial");
      await p.getByLabel(/Notes for Tue.*Q3/).fill("Returned at 14:15");
      const rival = { ...after, item: [entry(second, q2, "regrets"), entry(second, q3, "present")] };
      assert.equal((await put(rival, agent)).status, 200);
      await button("Save attendance").click();
      await p.getByRole("alert").filter({ hasText: "Someone else changed" }).waitFor();
      assert.equal(await field.inputValue(), "absent");
      const latest = await get(record);
      assert.equal(latest.item[0].item[0].answer[0].valueCoding.code, "regrets");
      assert(await button("Save attendance").isDisabled());
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await button("Use recorded").click();
      assert.equal(await third.inputValue(), "partial");
      await Promise.all([
        p.waitForResponse((r) => r.url() === f + record && r.request().method() === "PUT" && r.ok()),
        button("Save attendance").click(),
      ]);
      await button("Discard edits").waitFor({ state: "hidden" });
      const accepted = await get(record);
      assert.equal(accepted.item[0].item[0].answer[0].valueCoding.code, "regrets");
      assert.equal(accepted.item[1].item[1].answer[0].valueString, "Returned at 14:15");
      await field.selectOption("present");
      assert.equal(
        (await put({ ...accepted, item: [entry(second, q2, "absent"), accepted.item[1]] }, agent)).status,
        200,
      );
      await button("Save attendance").click();
      await button("Keep mine").click();
      await Promise.all([
        p.waitForResponse((r) => r.url() === f + record && r.request().method() === "PUT" && r.ok()),
        button("Save attendance").click(),
      ]);
      await button("Discard edits").waitFor({ state: "hidden" });
      const final = await get(record);
      assert.equal(final.item[0].item[0].answer[0].valueCoding.code, "present");
      assert.equal(final.item[1].item[1].answer[0].valueString, "Returned at 14:15");
      await field.selectOption("regrets");
      await button("Discard edits").click();
      await p.waitForFunction(() => [...document.querySelectorAll("select")].some((s) => s.value === "present"));
      assert.equal((await put({ ...final, subject: { reference: "Practitioner/u-you" } }, agent)).status, 403);
      assert.equal(
        (await put({ ...final, item: [entry(second, q2, "present"), entry(second, q2, "partial")] }, agent)).status,
        422,
      );
      assert.equal((await get("QuestionnaireResponse/" + a.id)).meta.versionId, "1");
      assert(JSON.stringify(await get("Provenance?target=" + record)).includes("Device/" + token.device));
      for (const width of [320, 390, 1366]) {
        await p.setViewportSize({ width, height: 840 });
        await p.waitForTimeout(150);
        assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width));
      }
      await button("Whole meeting").click();
      const matrix = p.getByRole("table", { name: "Whole meeting attendance" });
      await matrix.waitFor();
      assert.equal(await matrix.locator("tbody tr").first().locator("td").count(), 20);
      await p.setViewportSize({ width: process.argv.includes("--mobile") ? 320 : 1366, height: 860 });
      await p.goto(minutes);
      await p.locator(".wgm-panel").getByText("Partial", { exact: true }).waitFor();
      await p.goto(
        origin + "/pages/new?space=FHIRI&minutes&series=" + encodeURIComponent(title + " week") + "&day=2028-01-10",
      );
      await button("Create draft").click();
      await p.locator(".folio-insert").click();
      await button("Attendance", dialog).click();
      await button("Working group meeting").click();
      await dialog.getByLabel("Group schedule").selectOption(q.id);
      await button("Insert", dialog).click();
      await matrix.waitFor();
      await button("Review changes").click();
      await button("Publish").click();
      await p.waitForURL(/\/p\/[^/]+\/[^/]+$/);
      await p.reload();
      await matrix.waitFor();
      assert.equal(await matrix.locator("td[data-mark=partial]").count(), 1);
      assert.equal(await p.locator(".wgm-panel a").getAttribute("href"), path);
      await button("Edit my attendance").click();
      await p.getByRole("navigation", { name: "Check-in days" }).getByRole("button", { name: /Tue/ }).click();
      assert.equal(await field.inputValue(), "partial");
      await third.selectOption("present");
      await button("Save attendance").click();
      await button("Done").waitFor();
      const ownRoll = await get("QuestionnaireResponse/" + a.id);
      assert.equal(ownRoll.item.length, 2);
      assert.equal(ownRoll.item[0].item[0].answer[0].valueCoding.code, "partial");
      assert.equal(ownRoll.item[1].item[0].answer[0].valueCoding.code, "present");
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await button("Done").click();
      console.log("Single-quarter self check-in and weekly amendment from published minutes passed");
      console.log(
        "Two groups, 19 sessions, partial attendance, version conflicts, independent merge, attribution and published live roll passed.",
      );
    } finally {
      assert((await fetch(origin + "/auth/agent-tokens/" + token.id + "/revoke", { method: "POST", headers: act })).ok);
    }
  } catch (e) {
    console.error(
      new URL(p.url()).pathname,
      (await p.locator("[role=alert]").allTextContents()).map((x) => x.slice(0, 100)),
    );
    throw e;
  } finally {
    await b.close();
  }
})();
