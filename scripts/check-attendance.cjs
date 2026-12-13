// Create minutes only on the disposable rehearsal instance.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
const series = "Attendance check " + crypto.randomUUID();
const button = (p, name) => p.getByRole("button", { name, exact: true });
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const p = await browser.newPage({
      hasTouch: true,
      isMobile: true,
      colorScheme: "dark",
      viewport: { width: 390, height: 840 },
    });
    await p.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
    p.setDefaultTimeout(10000);
    await p.goto(origin + "/pages/new?space=FMG&minutes&series=" + encodeURIComponent(series) + "&day=2028-01-10");
    const roll = p.getByTitle("Edit Attendance", { exact: true });
    await button(p, "Create draft").tap();
    await button(roll, "Edit attendance").tap();
    const dialog = p.getByRole("dialog");
    const add = async (name, role) => {
      await dialog.getByLabel("Participant name").fill(name);
      await dialog.getByLabel("Participant role").selectOption(role);
      await button(dialog, "Add participant").tap();
    };
    assert.equal(await dialog.getByLabel("Participant role").inputValue(), "guest");
    await dialog.getByLabel("Participant name").fill("Pending name");
    await button(dialog, "Update").tap();
    await dialog.getByRole("alert").waitFor();
    await add("Test chair", "chair");
    assert.equal(await dialog.getByLabel("Participant role").inputValue(), "guest");
    await add("Test member", "member");
    await add("Visitor", "guest");
    await button(dialog, "Present · Test chair").tap();
    await dialog.getByLabel("Attendance · Test member").selectOption("regrets");
    await dialog.getByLabel("Attendance · Visitor").selectOption("partial");
    await button(dialog, "Details · Visitor").tap();
    await dialog.getByLabel("Time or notes").fill("Left early");
    await button(dialog, "Details · Visitor").tap();
    await dialog.locator("summary").tap();
    await dialog.getByLabel("Rule for this meeting series").fill("Chair + 4");
    await dialog.getByLabel("Recorded quorum").selectOption("unmet");
    await dialog.locator("summary").tap();
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await button(dialog, "Update").tap();
    await roll.getByText("Present 1 · Partial 1 · Regrets 1", { exact: true }).waitFor();
    const inline = roll.getByLabel("Attendance · Test member");
    await inline.selectOption("present");
    await roll.getByText("Present 2 · Partial 1", { exact: true }).waitFor();
    await inline.selectOption("regrets");
    await roll.getByText("Present 1 · Partial 1 · Regrets 1", { exact: true }).waitFor();
    assert(await roll.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    await button(p, "Review changes").tap();
    await button(p, "Publish").tap();
    // The draft and reader use the same roll. Wait for publication before reading the snapshot.
    await p.waitForURL((url) => /^\/p\/[^/]+\/minutes-[^/]+$/.test(url.pathname));
    const read = p.locator(".roll-read");
    await read.getByText("Left early").waitFor();
    const pageId = new URL(p.url()).pathname.split("/")[3];
    const act = { "X-Stoke-Acting-As": "u-importer", "content-type": "application/json" };
    const token = await fetch(origin + "/auth/agent-tokens", {
      method: "POST",
      headers: act,
      body: JSON.stringify({ scope: "draft:" + pageId, label: "Attendance rehearsal" }),
    }).then((r) => r.json());
    assert(token.token);
    try {
      const get = async (path) => {
        const res = await fetch(origin + "/fhir/" + path);
        assert(res.ok, path);
        return res.json();
      };
      const response = async (suffix) => {
        const sheet = await get("Composition/" + pageId + suffix);
        const entry = sheet.section
          .flatMap((s) => s.entry ?? [])
          .find((e) => e.reference.startsWith("QuestionnaireResponse/roll-"));
        assert(entry, "attendance section entry");
        return get(entry.reference);
      };
      const snapshot = await response("");
      const qr = await response("-draft");
      assert.notEqual(snapshot.id, qr.id);
      assert.equal(snapshot.status, "completed");
      assert.equal(qr.status, "in-progress");
      const put = async (q, auth = { authorization: "Bearer " + token.token }) =>
        fetch(origin + "/fhir/QuestionnaireResponse/" + q.id, {
          method: "PUT",
          headers: { ...auth, "content-type": "application/fhir+json", "if-match": 'W/"' + q.meta.versionId + '"' },
          body: JSON.stringify(q),
        });
      assert.equal((await put(snapshot, act)).status, 403);
      assert.equal((await put(snapshot)).status, 403);
      const formToken = await fetch(origin + "/auth/agent-tokens", {
        method: "POST",
        headers: act,
        body: JSON.stringify({ scope: "form:" + qr.questionnaire.split("|")[0], label: "Form only" }),
      }).then((r) => r.json());
      assert(formToken.token);
      try {
        assert.equal((await put(qr, { authorization: "Bearer " + formToken.token })).status, 403);
      } finally {
        assert(
          (await fetch(origin + "/auth/agent-tokens/" + formToken.id + "/revoke", { method: "POST", headers: act })).ok,
        );
      }
      const editor = await browser.newPage();
      await editor.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
      editor.setDefaultTimeout(12000);
      await editor.route("**/*", (r) =>
        r
          .request()
          .url()
          .startsWith(origin + "/")
          ? r.continue()
          : r.abort(),
      );
      await editor.goto(origin + "/pages/" + pageId + "/edit");
      const active = editor.getByTitle("Edit Attendance", { exact: true });
      await active.getByText(/Present 1/).waitFor();
      await button(active, "Edit attendance").click();
      const openRoll = editor.getByRole("dialog");
      await openRoll.getByLabel("Attendance · Test member").selectOption("present");
      const participant = qr.item.find((i) => i.linkId === "participant");
      participant.item.find((i) => i.linkId === "mark").answer[0].valueCoding.code = "partial";
      participant.item.push({ linkId: "detail", answer: [{ valueString: "Joined 10:15" }] });
      const res = await put(qr);
      if (!res.ok) console.log(res.status, (await res.json()).issue?.[0]?.diagnostics?.slice(0, 170));
      assert(res.ok);
      assert.equal((await put(qr)).status, 409);
      assert.equal((await response("")).meta.versionId, snapshot.meta.versionId);
      assert.equal(JSON.stringify(await response("")).includes("Joined 10:15"), false);
      assert(JSON.stringify(await response("-draft")).includes("Joined 10:15"));
      await active.getByText(/Partial 2/).waitFor();
      await active.locator(".roll-person").filter({ hasText: "Test chair" }).getByText("Joined 10:15").waitFor();
      await button(openRoll, "Update").click();
      await openRoll.waitFor({ state: "hidden" });
      await active.getByText(/Present 1 · Partial 2/).waitFor();
      await active.locator(".roll-person").filter({ hasText: "Test chair" }).getByText("Joined 10:15").waitFor();
      await button(editor, "Review changes").click();
      await button(editor, "Publish").click();
      await editor.waitForURL(origin + "/p/*/" + pageId);
      const final = await response("");
      assert.equal(final.status, "completed");
      assert(JSON.stringify(final).includes("Joined 10:15"));
      const participants = final.item.filter((i) => i.linkId === "participant");
      assert.deepEqual(
        participants.map((person) => person.item.find((i) => i.linkId === "mark").answer[0].valueCoding.code),
        ["partial", "present", "partial"],
      );
      await editor.close();
      const prov = await get("Provenance?target=QuestionnaireResponse/" + qr.id);
      assert(JSON.stringify(prov).includes("Device/" + token.device));
      console.log("Draft-scoped response update, conflict, Provenance and immutable publication verified");
    } finally {
      assert((await fetch(origin + "/auth/agent-tokens/" + token.id + "/revoke", { method: "POST", headers: act })).ok);
    }
    const revoked = await fetch(origin + "/fhir/Composition/" + pageId + "-draft").then((r) => r.json());
    const ref = revoked.section
      .flatMap((s) => s.entry ?? [])
      .find((e) => e.reference.startsWith("QuestionnaireResponse/roll-")).reference;
    const current = await fetch(origin + "/fhir/" + ref).then((r) => r.json());
    const denied = await fetch(origin + "/fhir/" + ref, {
      method: "PUT",
      headers: {
        authorization: "Bearer " + token.token,
        "content-type": "application/fhir+json",
        "if-match": 'W/"' + current.meta.versionId + '"',
      },
      body: JSON.stringify(current),
    });
    assert.equal(denied.status, 401);
    assert.equal((await fetch(origin + "/fhir/" + ref).then((r) => r.json())).meta.versionId, current.meta.versionId);
    console.log("Concurrent person and agent changes published together, revoked token refused");
    await p.reload();
    await read.getByText("Quorum · Not met").waitFor();
    for (const width of [320, 390, 768, 1366]) {
      await p.setViewportSize({ width, height: 840 });
      assert(
        await read.evaluate(
          (el) => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth,
        ),
      );
    }
    const next = p.getByRole("link", { name: "Create next week’s minutes" });

    await next.click();
    await button(p, "Create draft").tap();
    await roll.getByText("Unmarked 2", { exact: true }).waitFor();
    await button(roll, "Edit attendance").tap();
    await dialog.getByText("Quorum · Not recorded", { exact: true }).waitFor();
    await dialog.locator("summary").click();
    assert.equal(await dialog.getByLabel("Rule for this meeting series").inputValue(), "Chair + 4");
    assert.equal(await dialog.getByLabel("Attendance · Test chair").inputValue(), "unmarked");
    assert.equal(await dialog.getByLabel("Attendance · Visitor").count(), 0);
    // Both editors start from the same revision. Applying an older open
    // dialog must not erase the other editor's attendance marks.
    const second = await browser.newPage({ viewport: { width: 1366, height: 830 } });
    second.setDefaultTimeout(12000);
    await second.route("**/*", (r) =>
      r
        .request()
        .url()
        .startsWith(origin + "/")
        ? r.continue()
        : r.abort(),
    );
    await second.addInitScript(() => localStorage.setItem("stoke.person", "u-importer"));
    await second.goto(p.url());
    const secondRoll = second.getByTitle("Edit Attendance", { exact: true });
    await secondRoll.getByLabel("Attendance · Test chair").selectOption("present");
    await roll.getByText("Present 1 · Unmarked 1", { exact: true }).waitFor({ state: "attached" });
    await dialog.getByLabel("Attendance · Test chair").selectOption("absent");
    await button(dialog, "Update").tap();
    await dialog
      .getByRole("alert")
      .filter({ hasText: /roster changed/ })
      .waitFor();
    await button(dialog, "Cancel").tap();
    await button(roll, "Edit attendance").tap();
    assert.equal(await dialog.getByLabel("Attendance · Test chair").inputValue(), "present");
    console.log("Concurrent roll change protected");
    await second.goto(origin + "/pages/new?space=FMG");
    await second.getByPlaceholder("Give the page a name").fill(series + " notes");
    await button(second, "Create draft").click();
    await second.locator(".folio-insert").click();
    await button(second, "Attendance").click();
    const insert = second.getByRole("dialog");
    await insert.getByLabel("Participant name").fill("Another attendee");
    await button(insert, "Add participant").click();
    await button(insert, "Insert").click();
    await secondRoll.getByText("Unmarked 1", { exact: true }).waitFor();
    await button(second, "Preview").click();
    await second.locator(".roll-read:not([title])").getByText("Another attendee").waitFor();
    console.log("Insert and preview on a standalone page passed");
    console.log("Mobile roll call, partial attendance, publish, reload, four widths, next-week roster reset passed");
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
