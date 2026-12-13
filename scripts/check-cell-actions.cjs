// Exercise a private pair of browser contexts against a disposable local wiki page.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = process.argv.includes("--rehearsal") ? "http://127.0.0.1:18879" : "http://127.0.0.1:8798",
  owner = "u-you";
const id = "cells-" + crypto.randomUUID();
async function api(path, method = "GET", body, version) {
  const u = new URL(path, origin + "/fhir/");
  assert.equal(u.origin, origin);
  assert(u.pathname.startsWith("/fhir/"));
  const res = await fetch(u, {
    method,
    redirect: "error",
    headers: {
      "x-stoke-acting-as": owner,
      accept: "application/fhir+json",
      "content-type": "application/fhir+json",
      ...(version ? { "if-match": 'W/"' + version + '"' } : {}),
    },
    body: body && JSON.stringify(body),
  });
  assert(res.ok, method + " " + u.pathname + " " + res.status);
  return res.status === 204 ? undefined : res.json().catch(() => undefined);
}
const ref = "Composition/" + id;
const url = origin + "/pages/" + id + "/edit";
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    const directory = await api("Practitioner/$directory");
    const assignee = directory.slice(2000).find((p) => /^[a-z0-9][a-z0-9-]{0,37}$/i.test(p.id))?.id;
    assert(assignee, "Expected a seeded directory with more than 2,000 practitioners");
    const page = JSON.parse(
      execFileSync(
        "bun",
        [
          "-e",
          'import {pageComposition} from "./src/wiki/model";console.log(JSON.stringify(pageComposition(JSON.parse(await Bun.stdin.text()))))',
        ],
        {
          input: JSON.stringify({
            id,
            author: owner,
            space: "cf-fhiri",
            title: id,
            sections: [
              {
                markdown: `| Topic | Work |\n| --- | --- |\n| Minutes | [ ] @${assignee} Send notes by 2027-01-07<br>☑ Book room |`,
              },
            ],
          }),
        },
      ),
    );
    await api(ref, "PUT", page);
    async function open(edit) {
      const p = await browser.newPage();
      await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
      p.setDefaultTimeout(12000);
      p.on("pageerror", (e) => console.log(e.message));
      await p.goto(edit ? url : origin + "/pages/" + id);
      return p;
    }
    const a = await open(true),
      b = await open(false);
    const topic = a.getByLabel("Row 2, column 1", { exact: true });
    await topic.fill("Revised minutes");
    const work = a.getByLabel("Row 2, column 2", { exact: true });
    assert.equal(await work.inputValue(), `@${assignee} Send notes by 2027-01-07`);
    await a.waitForFunction(() => document.querySelector(".folio-saved")?.textContent === "Draft saved");
    const box = b.locator(".folio-article td input[type=checkbox]");
    assert.equal(await b.locator(".folio-article tr").count(), 2);
    const done = b.waitForResponse((r) => r.url().endsWith("/$tick") && r.request().method() === "POST");
    await box.click();
    const response = await done;
    assert(response.ok(), String(response.status()));
    assert.equal(response.headers()["x-stoke-tick-draft"], "ticked");
    const indexed = await api(`Composition?action-owner=Practitioner/${assignee}&action-done=true&_id=` + id);
    assert.equal(indexed.entry?.[0].resource.id, id);
    await a.waitForFunction(() => document.querySelector(".wr-grid td input[type=checkbox]:not([hidden])")?.checked);
    assert.equal(await topic.inputValue(), "Revised minutes");
    await topic.focus();
    await a.getByRole("button", { name: "Checkbox", exact: true }).click();
    await a.getByRole("checkbox", { name: "Revised minutes" }).click();
    await topic.press("End");
    await topic.press("Shift+Enter");
    const second = a.getByLabel("Row 2, column 1, line 2", { exact: true });
    assert(await second.evaluate((el) => document.activeElement === el));
    await a.keyboard.type("Send follow-up");
    assert.equal(await second.inputValue(), "Send follow-up");
    await second.press("Home");
    await second.press("Backspace");
    assert.equal(await topic.inputValue(), "Revised minutesSend follow-up");
    await topic.fill("Revised minutes");
    await a.getByRole("button", { name: "Review changes" }).click();
    await a.getByRole("button", { name: "Publish", exact: true }).click();
    await a.waitForURL(origin + "/p/*/" + id);
    const current = await api(ref);
    assert(
      JSON.stringify(current).includes(
        `| [x] Revised minutes | [x] @${assignee} Send notes by 2027-01-07<br>☑ Book room |`,
      ),
    );
    console.log(
      "Published action tick reached shared draft and FHIR action index. Adjacent edits and both cell lines survived publish.",
    );
  } finally {
    await browser.close();
    for (const path of [ref + "-draft", ref]) {
      const res = await fetch(origin + "/fhir/" + path);
      if (res.ok) await api(path, "DELETE", undefined, (await res.json()).meta.versionId);
      else assert([404, 410].includes(res.status));
    }
  }
})();
