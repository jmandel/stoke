// Compare actual on-screen keys, agent instructions, CSV and an ordinary FHIR-I page.
// The only writes are a uniquely named view and page in the local disposable demo.
const { chromium } = require("playwright-core");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const origin = process.argv.includes("--rehearsal") ? "http://127.0.0.1:18879" : "http://127.0.0.1:8798",
  owner = "u-you";
const id = "search-" + crypto.randomUUID();
const base = 'tracker = FHIR AND (status = Triaged OR (status = "Waiting for Input" AND type = "Change Request")) ORDER BY updated DESC';
const same = (a, b, where) =>
  assert(
    a.length === b.length && a.every((k, i) => k === b[i]),
    where + " mismatch (" + a.length + " vs " + b.length + ")",
  );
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
async function keys(url) {
  const ids = [],
    seen = new Set();
  let total;
  while (url) {
    assert(!seen.has(url));
    seen.add(url);
    const b = await api(url);
    total ??= b.total;
    for (const { resource: r } of b.entry || [])
      ids.push(r.identifier.find((i) => i.system.endsWith("/issue-key")).value);
    url = b.link?.find((l) => l.relation === "next")?.url;
  }
  assert.equal(ids.length, total);
  assert.equal(new Set(ids).size, total);
  return ids;
}
(async () => {
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  const p = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await p.addInitScript((user) => localStorage.setItem("stoke.person", user), owner);
  p.setDefaultTimeout(18000);
  const button = (name) => p.getByRole("button", { name, exact: true });
  const listKeys = () => p.locator("tr[data-key]").evaluateAll((rows) => rows.map((r) => r.dataset.key));
  const ref = "Composition/" + id;
  const created = [];
  try {
    await p.goto(origin + "/issues?q=" + encodeURIComponent(base));
    await button("Add filter").click();
    await p.getByPlaceholder("Filter fields…").fill("Work Group");
    await p
      .locator(".iq-filter-sheet .iq-option")
      .filter({ hasText: /work group/i })
      .first()
      .click();
    await p.getByPlaceholder("Find or type a value…").fill("FHIR Infrastructure");
    await button("Apply filter").click();
    await p.waitForURL((u) => u.searchParams.get("q")?.includes("Infrastructure"));
    const query = new URL(p.url()).searchParams.get("q");
    assert(query.includes(" OR ") && query.includes("workgroup"));
    await p.locator("tr[data-key]").first().waitFor();
    await button("Save view").click();
    await p.getByLabel("View name").fill(id);
    const saving = p.waitForResponse((r) => r.url().endsWith("/fhir/Basic") && r.request().method() === "POST");
    await p.locator(".iq-sheet button.primary").click();
    const view = await (await saving).json();
    assert.equal(view.code.text, id);
    created.push("Basic/" + view.id);
    await p.goto(origin + "/issues");
    await p.getByRole("link", { name: id, exact: true }).first().click();
    await p.locator(".iq-tools [role=status] strong").waitFor();
    assert.equal(new URL(p.url()).searchParams.get("view"), view.id);
    await button("Agent").click();
    await p.locator(".handoff summary").click();
    const prompt = await p.locator(".handoff pre").innerText();
    const url = prompt.match(/^GET (\S+\/Task\/\$or\?\S+)/m)?.[1];
    assert(url, "No executable union in prompt");
    const branches = new URL(url).searchParams.getAll("branch");
    assert.equal(branches.length, 2);
    const agent = await keys(url);
    const direct = new Set();
    for (const branch of branches)
      for (const k of await keys(branch + "&_count=500&_sort=_id&_total=accurate")) direct.add(k);
    same([...agent].sort(), [...direct].sort(), "branch union");
    assert(agent.length > 200);
    await p.keyboard.press("Escape");
    const rows = await listKeys();
    same(rows, agent.slice(0, rows.length), "navigator");
    await button("Export").click();
    const downloading = p.waitForEvent("download");
    await p.locator(".iq-sheet .iq-option").filter({ hasText: "All matches" }).click();
    const download = await downloading;
    const csv = readFileSync(await download.path(), "utf8");
    same(
      [...csv.matchAll(/^"(FHIR-\d+)","\d+",/gm)].map((m) => m[1]),
      agent,
      "CSV",
    );
    const page = JSON.parse(
      execFileSync(
        "bun",
        [
          "-e",
          `import {pageComposition} from "./src/wiki/model";console.log(JSON.stringify(pageComposition(JSON.parse(await Bun.stdin.text()))))`,
        ],
        {
          input: JSON.stringify({
            id,
            author: owner,
            space: "cf-fhiri",
            title: id,
            sections: [
              {
                markdown: [
                  "\x60\x60\x60issues",
                  query.replace(" ORDER BY ", "\nORDER BY "),
                  "show key, status",
                  "limit 100",
                  "\x60\x60\x60",
                  "",
                  "\x60\x60\x60issues",
                  "follow Basic/" + view.id,
                  "show key, status",
                  "\x60\x60\x60",
                ].join("\n"),
              },
            ],
          }),
        },
      ),
    );
    await api(ref, "PUT", page);
    created.push(ref);
    const render = await api(ref + "/$render");
    const parts = render.parameter.find((x) => x.name === "embed").part;
    assert(!parts.some((x) => x.name === "error"));
    assert.equal(parts.find((x) => x.name === "total").valueInteger, agent.length);
    assert(parts.find((x) => x.name === "truncated").valueBoolean);
    const rendered = parts
      .filter((x) => x.name === "row")
      .map((x) =>
        x.part
          .find((y) => y.name === "link")
          .valueString.split("/")
          .pop(),
      );
    same(rendered, agent.slice(0, 200), "FHIR render");
    await p.goto(origin + "/pages/" + id);
    const list = p.locator(".folio-list").first();
    const followed = p.locator(".folio-list").nth(1);
    await followed.getByRole("link", {name: "Following " + id}).waitFor();
    const linked = render.parameter.filter(x => x.name === "embed")[1].part;
    assert.equal(linked.find(x => x.name === "view").valueReference.reference, "Basic/" + view.id + "/_history/1");
    assert.equal(linked.find(x => x.name === "total").valueInteger, agent.length);
    await list.locator("tbody tr").first().waitFor();
    const screen = () => list.locator("tbody tr td:first-child").allTextContents();
    const wiki = await screen();
    await list.getByLabel("Next rows").click();
    wiki.push(...(await screen()));
    same(
      wiki.map((k) => k.trim()),
      rendered,
      "wiki",
    );
    const opened = p.waitForEvent("popup");
    await list.getByRole("link", { name: "Open all" }).click();
    const tab = await opened;
    await tab.locator("tr[data-key]").first().waitFor();
    same(await tab.locator("tr[data-key]").evaluateAll((rows) => rows.map((r) => r.dataset.key)), rows, "Open all");
    const viewURL = origin + "/issues?view=" + view.id;
    const editURL = origin + "/issues?" + new URLSearchParams({ q: "key = " + rows[0], fromView: view.id, base: "1" });
    await tab.goto(editURL);
    await tab.getByRole("button", { name: "Save changes" }).click();
    await tab.getByRole("note").filter({ hasText: "following" }).waitFor();
    await tab.getByRole("button", { name: "Update shared view" }).click();
    await tab.waitForURL(viewURL);
    await tab.locator("tr[data-key]").first().waitFor();
    assert.equal(await tab.locator("tr[data-key]").count(), 1);
    await p.reload();
    await followed.locator("tbody tr").first().waitFor();
    assert.equal(await followed.locator("tbody tr").count(), 1);
    await list.locator("tbody tr").first().waitFor();
    assert.equal(await list.locator("tbody tr").count(), 100);
    const results = async () => (await api(ref + "/$render")).parameter.filter(x => x.name === "embed")
      .map(x => Object.fromEntries(x.part.map(y => [y.name, y.valueString ?? y.valueInteger])));
    const [copy, live] = await results();
    assert.equal(copy.total, agent.length);
    assert.equal(live.total, 1);
    await tab.goto(editURL);
    await tab.getByRole("button", { name: "Save a copy" }).click();
    await tab.getByRole("alert").filter({ hasText: "shared view changed" }).waitFor();
    await tab.keyboard.press("Escape");
    await tab.getByTitle("Browse views").click();
    tab.once("dialog", d => d.accept());
    await tab.locator(".iq-saved").filter({hasText:id}).getByTitle("Retire shared view").click();
    await tab.locator(".iq-saved").filter({hasText:id}).waitFor({state:"detached"});
    await tab.goto(viewURL);
    await tab.getByRole("alert").filter({hasText:"retired"}).waitFor();
    assert.equal(await tab.locator("tr[data-key]").count(), 0);
    const [unchanged, retired] = await results();
    assert.equal(unchanged.total, agent.length);
    assert.match(retired.error, /retired/);
    console.log("Named and copied searches diverged on edit. Stale updates and retired links guarded.");
    console.log(
      "Saved OR search + work group facet",
      agent.length,
      "unique matches in FHIR, agent and CSV.",
      wiki.length,
      "wiki rows verified against $render and Open all.",
    );
  } finally {
    await browser.close();
    for (const path of created.reverse()) {
      const r = await api(path);
      assert.equal(r.title || r.code.text, id);
      await api(path, "DELETE", undefined, r.meta.versionId);
    }
  }
})();
