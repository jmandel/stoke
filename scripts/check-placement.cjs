// Exercise a private pair of browser contexts against a disposable local wiki page.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const origin = "http://127.0.0.1:18879",
  owner = "u-you";
const id = "tree-" + crypto.randomUUID();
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
  if (!res.ok && res.status !== 409) console.log((await res.clone().json()).issue?.[0]?.diagnostics?.slice(0, 160));
  assert(res.ok, method + " " + u.pathname + " " + res.status);
  return res.status === 204 ? undefined : res.json().catch(() => undefined);
}
const reservation = id + "-R";
const title = id.slice(0, 12);
const [a, b, c, d, e, f] = ["A", "B", "C", "D", "E", "F"].map((x) => id + "-" + x);
const ref = (x) => "Composition/" + x;
const parent = (x) => x.extension?.find((e) => e.url.endsWith("/parent-page"))?.valueReference.reference;
const move = (x, to, v) =>
  fetch(origin + "/fhir/" + ref(x) + "/$move", {
    method: "POST",
    headers: { "x-stoke-acting-as": owner, "content-type": "application/fhir+json", "if-match": 'W/"' + v + '"' },
    body: JSON.stringify({
      resourceType: "Parameters",
      parameter: [{ name: "parent", valueReference: { reference: ref(to) } }],
    }),
  });
const prepared = JSON.parse(
  execFileSync(
    "bun",
    [
      "-e",
      `import {pageComposition} from "./src/wiki/model";console.log(JSON.stringify(JSON.parse(await Bun.stdin.text()).map(pageComposition)))`,
    ],
    {
      input: JSON.stringify(
        [[a], [b], [c, a], [d, b], [e], [f]].map(([x, parent]) => ({
          id: x,
          title: title + x.slice(-1),
          parent,
          space: "cf-fhiri",
          author: owner,
          sections: [
            { markdown: x === c ? "Published content [[" + title + "A]] and [[" + title + "E]]" : "Published content" },
          ],
        })),
      ),
    },
  ),
);
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  const ids = [];
  try {
    for (const r of prepared) {
      await api(ref(r.id), "PUT", r);
      ids.push(r.id);
    }
    const editor = await browser.newPage(),
      p = await browser.newPage({ viewport: { width: 1366, height: 800 } });
    for (const w of [editor, p]) {
      await w.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
      w.setDefaultTimeout(15000);
      w.on("pageerror", (error) => console.log(error.message));
    }
    await editor.goto(origin + "/pages/" + a + "/edit");
    await editor.locator(".cm-content").focus();
    await editor.keyboard.press("Control+End");
    await editor.keyboard.insertText("Unpublished addition");
    await editor.getByText("Draft saved", { exact: true }).waitFor();
    await p.goto(origin + "/pages/" + a);
    const open = p.getByRole("button", { name: "Move, copy or archive page" });
    await open.click();
    const dlg = p.getByRole("dialog", { name: "Organize page" });
    const field = dlg.getByPlaceholder("Filter page titles");
    await field.fill(title);
    const results = dlg.locator(".organize-results");
    await results
      .getByText(title + "B", { exact: false })
      .first()
      .waitFor();
    assert(!(await results.getByText(title + "C", { exact: false }).count()));
    await results.getByRole("button", { name: new RegExp("^" + title + "B") }).click();
    await dlg.getByLabel("Position").selectOption("before:" + d);
    const pending = p.waitForResponse((r) => r.url().endsWith("/$move"));
    await dlg.getByRole("button", { name: "Move page", exact: true }).click();
    const response = await pending;
    if (!response.ok()) console.log(response.status(), (await response.json()).issue?.[0].diagnostics?.slice(0, 135));
    assert(response.ok());
    await dlg.waitFor({ state: "hidden" });
    const updated = await api(ref(a));
    assert.equal(parent(updated), ref(b));
    assert.equal(parent(await api(ref(a + "-draft"))), ref(b));
    assert.equal(parent(await api(ref(c))), ref(a));
    assert(!JSON.stringify(updated).includes("Unpublished addition"));
    assert.equal((await move(a, c, "1")).status, 409);
    assert.equal((await move(a, c, updated.meta.versionId)).status, 422);
    console.log("Branch, unpublished draft, stale version and cycle checks passed");
    await editor.locator(".cm-content").focus();
    await editor.keyboard.press("Control+End");
    await editor.keyboard.insertText(" after move");
    await editor.getByRole("button", { name: "Review changes" }).click();
    await editor.getByRole("button", { name: "Publish", exact: true }).click();
    await editor.waitForURL(origin + "/pages/" + a);
    const published = await api(ref(a));
    assert.equal(parent(published), ref(b));
    assert(JSON.stringify(published).includes("Unpublished addition after move"));
    const rank = (page) => page.extension?.find((ext) => ext.url.endsWith("/page-order"))?.valueDecimal;
    assert.equal(rank(published), 0);
    await p.reload();
    await open.click();
    await dlg.getByLabel("Position").selectOption("last");
    await dlg.getByText(/sets positions on 1 sibling/).waitFor();
    const reordered = p.waitForResponse((r) => r.url().endsWith("/$move"));
    await dlg.getByRole("button", { name: "Move page", exact: true }).click();
    assert((await reordered).ok());
    await dlg.waitFor({ state: "hidden" });
    const after = await api(ref(a));
    assert(rank(after) > rank(await api(ref(d))));
    assert.equal(rank(after), rank(await api(ref(a + "-draft"))));
    assert.equal(after.date, published.date);
    assert.deepEqual(after.author, published.author);
    const denied = await fetch(origin + "/fhir/" + ref(b), {
      method: "DELETE",
      headers: { "x-stoke-acting-as": owner },
    });
    assert.equal(denied.status, 409);
    console.log("Explicit sibling order persisted without changing authorship. Parent deletion refused.");
    await p.setViewportSize({ width: 390, height: 844 });
    await p.reload();
    await open.click();
    await dlg.getByRole("button", { name: "Copy page" }).click();
    await dlg.getByLabel("Destination space").selectOption("cf-fmg");
    await dlg.getByLabel("Draft title").fill(title + " Copy");
    assert(await dlg.evaluate((d) => d.scrollWidth <= d.clientWidth));
    await dlg.getByRole("button", { name: "Create copy as draft" }).click();
    await p.waitForURL(/\/pages\/[^/]+\/edit$/);
    const copy = p.url().split("/").at(-2);
    assert(copy !== a);
    ids.push(copy);
    const duplicate = await api(ref(copy));
    assert.equal(duplicate.status, "preliminary");
    assert.equal(duplicate.subject.reference, "Group/cf-fmg");
    assert(JSON.stringify(await api(ref(copy + "-draft"))).includes("after move"));
    console.log("Open editor kept placement through publish. Cross-space copy created as draft at phone width.");
    const archive = async (x, count, op = "archive") =>
      api(
        ref(x) + "/$" + op,
        "POST",
        {
          resourceType: "Parameters",
          parameter: [{ name: "count", valueInteger: count }],
        },
        (await api(ref(x))).meta.versionId,
      );
    const active = async () =>
      (await api("Group/cf-fhiri/$outline")).filter((r) => ids.includes(r.id)).map((r) => r.id);
    await assert.rejects(archive(b, 1), /409/);
    await archive(d, 1);
    await p.goto(origin + "/pages/" + b);
    await open.click();
    await dlg.getByRole("button", { name: "Archive", exact: true }).click();
    await dlg.getByText("Archive 3 pages?").waitFor();
    const result = p.waitForResponse((r) => r.url().endsWith("/$archive"));
    await dlg.getByRole("button", { name: "Archive branch" }).click();
    const archived = await result;
    if (!archived.ok()) console.log(await archived.text());
    assert(archived.ok());
    assert.deepEqual((await active()).sort(), [e, f]);
    const search = await api(
      "Composition?type=wiki-page&status=amended,final&category:not=archived&_id=" + [a, b, c, d].join(","),
    );
    assert(!search.entry?.length);
    const previous = await api(ref(a));
    assert.equal(previous.date, after.date);
    assert.deepEqual(previous.author, after.author);
    assert.equal(parent(previous), ref(b));
    assert(JSON.stringify(await api(ref(a + "-draft"))).includes("after move"));
    await assert.rejects(archive(d, 1, "restore"), /409/);
    await editor.goto(origin + "/pages/" + c + "/edit");
    await editor.locator(".cm-content").focus();
    await editor.keyboard.press("Control+End");
    await editor.keyboard.insertText(" edit during archive");
    await editor.getByText("Draft saved", { exact: true }).waitFor();
    await editor.getByRole("button", { name: "Review changes" }).click();
    await editor.getByText(/Restore the archived branch/).waitFor();
    assert(await editor.getByRole("button", { name: "Publish", exact: true }).isDisabled());
    assert(JSON.stringify(await api(ref(c + "-draft"))).includes("edit during archive"));
    await assert.rejects(api(ref(c) + "/$publish", "POST"), /409/);
    await p.goto(origin + "/s/FHIRI/pages");
    await p.getByRole("button", { name: "Archived pages" }).click();
    await p.getByRole("link", { name: title + "C", exact: true }).click();
    await p.getByRole("link", { name: "View archived branch" }).click();
    await p.getByRole("button", { name: "Restore 3 pages" }).click();
    await open.waitFor();
    assert.deepEqual((await active()).sort(), [a, b, c, e, f]);
    assert(JSON.stringify(await api(ref(c + "-draft"))).includes("edit during archive"));
    await archive(d, 1, "restore");
    assert.deepEqual((await active()).sort(), [a, b, c, d, e, f]);
    console.log("Archive, space browser, links, draft, search, independent child restore and ordering passed");
    await archive(d, 1);
    await api(ref(reservation), "PUT", {
      ...prepared[2],
      id: reservation,
      status: "preliminary",
      section: undefined,
      title: title + "R",
    });
    ids.push(reservation);
    const fromVersion = (await api(ref(b))).meta.versionId;
    const args = [
      { name: "root", valueBoolean: true },
      { name: "space", valueReference: { reference: "Group/cf-fmg" } },
    ];
    const moveBody = (param) => ({ resourceType: "Parameters", parameter: [...args, param] });
    const before = await api(ref(b) + "/$move", "POST", moveBody({ name: "preview", valueBoolean: true }), fromVersion);
    const accepted = moveBody(before.parameter.find((p) => p.name === "review"));
    const headers = { "x-stoke-acting-as": owner, "content-type": "application/json" };
    const endpoint = origin + "/auth/agent-tokens";
    for (const scope of ["space:cf-fhiri", "space:cf-fmg"]) {
      const minted = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ label: "Temporary branch transfer", scope, expiresInDays: 1 / 24 }),
      });
      assert.equal(minted.status, 201);
      const grant = await minted.json();
      try {
        const denied = await fetch(origin + "/fhir/" + ref(b) + "/$move", {
          method: "POST",
          headers: {
            authorization: "Bearer " + grant.token,
            "content-type": "application/fhir+json",
            "if-match": 'W/"' + fromVersion + '"',
          },
          body: JSON.stringify(accepted),
        });
        assert.equal(denied.status, 403);
      } finally {
        const revoked = await fetch(endpoint + "/" + grant.id + "/revoke", { method: "POST", headers, body: "{}" });
        assert(revoked.ok);
      }
    }
    await p.goto(origin + "/pages/" + b);
    await open.click();
    await dlg.getByLabel("Destination space").selectOption("cf-fmg");
    await dlg.getByRole("button", { name: "Review move" }).click();
    const commit = dlg.getByRole("button", { name: "Move branch to FMG" });
    await commit.waitFor();
    await dlg
      .getByText(new RegExp(title + "E · no local match"))
      .first()
      .waitFor();
    await dlg.getByText(/5 pages · 2 shared drafts · 1 archived · 1 unpublished/).waitFor();
    assert(await dlg.evaluate((d) => d.scrollWidth <= d.clientWidth));
    await archive(d, 1, "restore");
    await commit.click();
    await dlg
      .getByRole("alert")
      .filter({ hasText: /Review the latest/ })
      .waitFor();
    assert.equal((await api(ref(b))).subject.reference, "Group/cf-fhiri");
    await archive(d, 1);
    await dlg.getByRole("button", { name: "Review move" }).click();
    const moved = p.waitForResponse((r) => r.url().endsWith("/$move") && r.request().postData().includes('"review"'));
    await commit.click();
    const res = await moved;
    if (!res.ok()) console.log((await res.json()).issue?.[0]?.diagnostics?.slice(0, 180));
    assert(res.ok());
    await dlg.waitFor({ state: "hidden" });
    for (const x of [a, b, c, d, reservation, a + "-draft", c + "-draft"])
      assert.equal((await api(ref(x))).subject.reference, "Group/cf-fmg");
    assert.deepEqual((await active()).sort(), [e, f]);
    const dest = async () =>
      (await api("Group/cf-fmg/$outline"))
        .filter((r) => ids.includes(r.id))
        .map((r) => r.id)
        .sort();
    assert.deepEqual(await dest(), [a, b, c]);
    assert.equal(parent(await api(ref(c))), ref(a));
    assert.equal((await api(ref(a))).date, after.date);
    assert.equal((await api(ref(b) + "/_history/" + fromVersion)).subject.reference, "Group/cf-fhiri");
    await archive(d, 1, "restore");
    assert.deepEqual(await dest(), [a, b, c, d]);
    await editor.getByRole("button", { name: "Keep editing" }).click();
    await editor.locator(".folio-space").filter({ hasText: "FMG" }).waitFor();
    await editor.locator(".cm-content").focus();
    await editor.keyboard.press("Control+End");
    await editor.keyboard.insertText(" after transfer");
    await editor.getByRole("button", { name: "Review changes" }).click();
    await editor.getByRole("button", { name: "Publish", exact: true }).click();
    await editor.waitForURL(origin + "/pages/" + c);
    const saved = await api(ref(c));
    assert.equal(saved.subject.reference, "Group/cf-fmg");
    assert.equal(parent(saved), ref(a));
    assert(JSON.stringify(saved).includes("edit during archive after transfer"));
    await editor.locator('.folio-article a[href="/pages/' + a + '"]').waitFor();
    console.log(
      "Cross-space transfer, stale review, scope checks, archives, pending children, drafts and history passed.",
    );
    const pair = await Promise.all([move(e, f, "1"), move(f, e, "1")]);
    assert.deepEqual(pair.map((x) => x.status).sort(), [200, 422]);
    console.log("Conflicting simultaneous moves serialized");
  } finally {
    await browser.close();
    for (let pass = 0; pass < 6 && ids.length; pass++) {
      for (const x of [...ids].reverse()) {
        if (x === e && (ids.includes(c) || ids.includes(reservation))) continue; // C links to E.
        const page = await api(ref(x));
        if ((await Promise.all(ids.map((q) => api(ref(q))))).some((child) => parent(child) === ref(x))) continue;
        const draft = await fetch(origin + "/fhir/" + ref(x + "-draft"));
        if (draft.ok) await api(ref(x + "-draft"), "DELETE", undefined, (await draft.json()).meta.versionId);
        await api(ref(x), "DELETE", undefined, page.meta.versionId);
        ids.splice(ids.indexOf(x), 1);
      }
    }
    assert.equal(ids.length, 0);
  }
})();
