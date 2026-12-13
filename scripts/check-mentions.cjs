// Exercise a private pair of browser contexts against a disposable local wiki page.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = "http://127.0.0.1:18879",
  owner = "u-you";
const id = "mention-" + crypto.randomUUID();
async function api(path, method = "GET", body, version, who = owner) {
  const u = new URL(path, origin + "/fhir/");
  assert.equal(u.origin, origin);
  assert(u.pathname.startsWith("/fhir/"));
  const res = await fetch(u, {
    method,
    redirect: "error",
    headers: {
      "x-stoke-acting-as": who,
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
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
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
            sections: [{ markdown: "Please review @u-importer." }],
          }),
        },
      ),
    );
    const open = async (user, path, width) => {
      const p = await browser.newPage({
        hasTouch: true,
        isMobile: true,
        viewport: { width, height: 840 },
        colorScheme: "dark",
      });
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
    const inbox = "/inbox?view=mentions";
    const b = await open("u-importer", inbox, 320);
    const a = await open(owner, "/browse/FHIR-3002", 390);
    const button = (p, name) => p.getByRole("button", { name, exact: true });
    const draft = a.getByLabel("Add a comment", { exact: true });
    const match = b.locator(".mention-row").filter({ hasText: id });
    await draft.fill(id + " @u-imp");
    await a.getByRole("option").filter({ hasText: "@u-importer" }).waitFor();
    await draft.press("Enter");
    assert.equal(await draft.inputValue(), id + " @u-importer ");
    await button(a, "Post comment").tap();
    const row = a.locator(".iq-notes section").filter({ hasText: id });
    await row.waitFor();
    await match.waitFor();
    const direct = await match.getAttribute("href");
    assert.equal(direct, "/browse/FHIR-3002?comment=" + (await row.getAttribute("id")).slice(8));
    await match.tap();
    await b.locator(".iq-emphasis").filter({ hasText: id }).waitFor();
    await b.goto(origin + inbox);
    await match.waitFor();
    await button(row, "Edit").tap();
    await a.getByLabel("Edit comment", { exact: true }).fill(id + " `@u-importer`");
    await button(a, "Save edit").tap();
    await button(row, "Edited").waitFor();
    await match.waitFor({ state: "detached" });
    const reloaded = b.waitForResponse((r) => r.url().includes("Communication?recipient="));
    await b.reload();
    await reloaded;
    await b.locator(".pulse").first().locator(".spinner").waitFor({ state: "hidden" });
    assert.equal(await match.count(), 0);
    await api(ref, "PUT", page);
    await match.waitFor();
    assert.equal((await match.getAttribute("href")).split("/").at(-1), id);
    await a.goto(origin + "/pages/" + id);
    await button(a, /^Comments(, \d+)?$/).tap();
    const comment = a.getByLabel("New comment");
    await comment.fill("Page note @u-imp");
    await a.getByRole("option").filter({ hasText: "@u-importer" }).tap();
    assert.equal(await comment.inputValue(), "Page note @u-importer ");
    await button(a, "Post comment").tap();
    const note = b.locator(".mention-row").filter({ hasText: "Page note" }).filter({ hasText: id });
    await note.waitFor();
    assert.equal(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await note.tap();
    await b.locator('a[href="/people/u-importer"]').first().waitFor();
    console.log("Issue and page comments, touch and keyboard, page mention, live removal and direct links passed");
  } finally {
    await browser.close();
    for (const parent of [ref, "Task/jira-fhir-3002"]) {
      const comments = await api("Communication?part-of=" + parent + "&_count=100");
      for (const { resource: c } of comments.entry ?? []) {
        if (
          c.sender?.reference === "Practitioner/" + owner &&
          (parent === ref || c.payload?.[0]?.contentString?.startsWith(id + " "))
        )
          await api("Communication/" + c.id, "DELETE", undefined, c.meta.versionId);
      }
    }
    const res = await fetch(origin + "/fhir/" + ref);
    if (res.ok) await api(ref, "DELETE", undefined, (await res.json()).meta.versionId);
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
