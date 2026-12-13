// Run from the worktree root. The only writable target is the disposable rehearsal app.
// Reuse the two-editor recovery test for its offline merge and rich clipboard coverage.
const { chromium } = require("playwright-core");
const { execFileSync } = require("node:child_process");
const assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879";
const modelFn = `
import {pageComposition, compositionToPage} from './src/wiki/model';
import {toText} from './src/wiki/draft';
const {data,serialize} = JSON.parse(await Bun.stdin.text());
console.log(JSON.stringify(serialize ? pageComposition(data) : toText(compositionToPage(data))));
`;
const report = (data) => console.log(JSON.stringify({ at: new Date().toISOString(), ...data }));
const canvas = ".folio-canvas .cm-content";
const owner = "u-you";
const seed = (id, n) => ({
  id,
  author: owner,
  space: "cf-fhiri",
  title: id,
  sections: [
    { markdown: ["Agenda", ...Array.from({ length: n }, (_, i) => "Topic " + (i + 1)), "Decision"].join("\n\n") },
  ],
});
function model(input, serialize) {
  return JSON.parse(
    execFileSync("bun", ["-e", modelFn], { input: JSON.stringify({ data: input, serialize }), encoding: "utf8" }),
  );
}
async function api(path, method = "GET", body, version) {
  const url = new URL("/fhir/" + path, origin);
  assert.equal(url.origin, origin);
  assert(method === "GET" || /^Composition\/lab-[a-f0-9-]+(?:-draft)?$/.test(path));
  const r = await fetch(url, {
    method,
    signal: AbortSignal.timeout(12000),
    redirect: "error",
    headers: {
      "X-Stoke-Acting-As": owner,
      accept: "application/fhir+json",
      "content-type": "application/fhir+json",
      ...(version ? { "if-match": 'W/"' + version + '"' } : {}),
    },
    body: body && JSON.stringify(body),
  });
  if ([404, 410].includes(r.status) && method === "GET") return;
  assert(r.ok, method + " " + r.status);
  if (r.status !== 204) return r.json();
}
async function session(browser, url, who) {
  const p = await browser.newPage({ viewport: { width: 1366, height: 950 }, serviceWorkers: "block" });
  p.setDefaultTimeout(15000);
  await p.route("**/*", (r) =>
    r
      .request()
      .url()
      .startsWith(origin + "/")
      ? r.continue()
      : r.abort(),
  );
  if (who) await p.addInitScript((id) => localStorage.setItem("stoke.person", id), who);
  await p.goto(url);
  return p;
}
async function waitLabels(p, others) {
  await p.waitForFunction(
    (expected) => {
      const labels = [...document.querySelectorAll(".cm-ySelectionInfo")];
      const positions = labels.map((label) => label.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      if (positions.some((box, i) => i && box.top < positions[i - 1].bottom)) return false;
      const avatars = [...document.querySelectorAll(".folio-people [data-state=editing] .avatar")];
      return (
        avatars.length === Math.min(4, expected.length) &&
        avatars.every((el) => el.offsetHeight === el.offsetWidth && el.offsetWidth >= 24) &&
        expected.every((name) =>
          labels.some((el) => {
            const box = el.getBoundingClientRect();
            return (
              el.textContent === name &&
              getComputedStyle(el).opacity === "1" &&
              box.width > 0 &&
              box.left >= 0 &&
              box.right <= innerWidth &&
              box.top >= 0 &&
              box.bottom <= innerHeight
            );
          }),
        )
      );
    },
    others,
    { timeout: 15000 },
  );
}
// Collect every editor's first DOM observation at the next animation frame, using
// the same machine's browser clocks. No server clocks or round-trip polling.
async function arm(p, tokens) {
  await p.evaluate(
    ({ canvas, tokens }) => {
      const node = document.querySelector(canvas);
      const seen = (window.__loadSeen = {});
      function frame() {
        const lines = [...node.querySelectorAll(".cm-line")].map((l) => {
          const line = l.cloneNode(true);
          line.querySelectorAll(".cm-ySelectionCaret").forEach((x) => x.remove());
          return line.textContent;
        });
        const now = performance.timeOrigin + performance.now();
        const text = lines.join("\n");
        for (const token of tokens) if (!(token in seen) && text.includes(token)) seen[token] = now;
        if (tokens.every((t) => t in seen)) window.__loadResult = { text, seen };
        else requestAnimationFrame(frame);
      }
      window.__loadResult = null;
      frame();
    },
    { canvas, tokens },
  );
}
function percentiles(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const p = (n) => Math.round(sorted[Math.ceil(sorted.length * n) - 1]);
  return { count: samples.length, p50: p(0.5), p95: p(0.95), max: p(1) };
}
async function burst(pages, round) {
  const tokens = pages.map((_, i) => "X" + round + "Z" + i + "Q");
  await Promise.all(pages.map((p) => arm(p, tokens)));
  const start = performance.now();
  await Promise.all(pages.map((p, i) => p.keyboard.insertText(tokens[i])));
  const states = await Promise.all(
    pages.map(async (p) => {
      await p.waitForFunction(() => !!window.__loadResult);
      return p.evaluate(() => window.__loadResult);
    }),
  );
  const elapsed = Math.round(performance.now() - start);
  const expected = states[0].text;
  assert(states.every((s) => s.text === expected));
  for (const token of tokens) assert.equal(expected.split(token).length, 2);
  const lag = [],
    self = states.map((s, i) => s.seen[tokens[i]]);
  for (const [i, s] of states.entries())
    for (const [k, t] of tokens.entries()) if (k !== i) lag.push(s.seen[t] - self[k]);
  report({
    editors: pages.length,
    phase: round ? "same-position" : "separate-lines",
    allPeersMs: elapsed,
    localFrameSpreadMs: Math.round(Math.max(...self) - Math.min(...self)),
    peerMs: percentiles(lag),
  });
  return { start, expected };
}
async function run(browser, users) {
  const n = users.length;
  const id = "lab-" + crypto.randomUUID(),
    ref = "Composition/" + id,
    url = origin + "/pages/" + id;
  const pages = [],
    transport = [];
  const epoch = performance.now();
  const record = (event) => transport.push({ ms: Math.round(performance.now() - epoch), ...event });
  let phase = "fixture";
  try {
    await api(ref, "PUT", model(seed(id, n), true));
    phase = "join";
    const join = performance.now();
    await Promise.all(
      users.map(async (u, i) => {
        const p = (pages[i] = await session(browser, url + "/edit", u.id));
        p.on("framenavigated", (f) => {
          if (f === p.mainFrame())
            record({
              editor: i + 1,
              route: f.url() === url ? "read" : f.url() === url + "/edit" ? "edit" : "other",
              phase,
            });
        });
        p.on("pageerror", () => record({ editor: i + 1, route: "client-error", phase }));
        p.on("response", (r) => {
          const path = new URL(r.url()).pathname;
          const method = r.request().method();
          if (!path.startsWith("/fhir/") || method === "GET" || method === "DELETE") return;
          const route = path.endsWith("-draft") ? "draft" : path.endsWith("$publish") ? "publish" : "live";
          if (route !== "live" || !r.ok()) record({ editor: i + 1, route, status: r.status(), phase });
        });
        await p.locator(canvas).waitFor();
        await p.getByText(n + " editing", { exact: true }).waitFor();
      }),
    );
    const joinMs = Math.round(performance.now() - join);
    phase = "position";
    await Promise.all(
      pages.map(async (p, i) => {
        await p
          .locator(canvas + " .cm-line")
          .filter({ hasText: "Topic " + (i + 1) })
          .first()
          .click();
        await p.keyboard.press("End");
      }),
    );
    phase = "labels";
    await Promise.all(
      pages.map((p, i) =>
        waitLabels(
          p,
          users.filter((_, j) => i !== j).map((x) => x.name),
        ),
      ),
    );
    report({
      editors: n,
      phase,
      joinMs,
      labelsMs: Math.round(performance.now() - join) - joinMs,
      verified: n * (n - 1),
    });
    phase = "first burst";
    const initial = await burst(pages, 0);
    const expectedFirst = seed(id, n).sections[0].markdown.replace(
      /Topic (\d+)/g,
      (line, j) => line + "X0Z" + (Number(j) - 1) + "Q",
    );
    assert.equal(initial.expected.trim(), expectedFirst);
    phase = "second burst";
    await Promise.all(pages.map((p) => p.keyboard.press("Control+End")));
    const { start, expected } = await burst(pages, 1);
    assert(expected.startsWith(initial.expected));
    assert.equal(expected.length, initial.expected.length + n * 5);
    phase = "checkpoint";
    await Promise.all(pages.map((p) => p.getByText("Draft saved", { exact: true }).waitFor({ timeout: 30000 })));
    const draft = await api(ref + "-draft");
    const checkpointMs = Math.round(performance.now() - start);
    report({ editors: n, phase, checkpointMs });
    assert.equal(draft.status, "preliminary");
    assert.equal(model(draft, false).trim(), expected.trim());
    assert.equal(model(await api(ref), false).trim(), seed(id, n).sections[0].markdown);
    phase = "publish";
    const pub = performance.now();
    await pages[0].getByRole("button", { name: "Review changes", exact: true }).click();
    await pages[0].getByRole("button", { name: "Publish", exact: true }).click();
    phase = "publish navigation";
    await pages[0].waitForURL(url);
    const publishMs = Math.round(performance.now() - pub);
    phase = "readback";
    const published = await api(ref);
    assert(["final", "amended"].includes(published.status));
    assert.equal(model(published, false).trim(), expected.trim());
    const reader = await session(browser, url);
    pages.push(reader);
    await reader.locator(".folio-article").waitFor();
    const normalize = (text) => text.replace(/\s+/g, " ").trim();
    assert(normalize(await reader.locator(".folio-article").innerText()).includes(normalize(expected)));
    report({
      editors: n,
      phase,
      checkpointMs,
      publishMs,
      verifiedMs: Math.round(performance.now() - pub),
      transport,
      version: published.meta.versionId,
    });
  } catch (e) {
    report({ editors: n, transport });
    report({ editors: n, phase, failed: e.name, line: /load-collab.cjs:(\d+)/.exec(e.stack)?.[1] });
    throw e;
  } finally {
    await Promise.allSettled(pages.filter(Boolean).map((p) => p.context().close()));
    for (const path of [ref + "-draft", ref]) {
      const current = await api(path);
      if (current) await api(path, "DELETE", undefined, current.meta.versionId);
      assert.equal(await api(path), undefined);
    }
    report({ editors: n, phase: "cleaned" });
  }
}
(async () => {
  const profile = process.argv[2] ?? "ramp";
  assert(["pair", "ramp", "suite"].includes(profile) && process.argv.length <= 3);
  if (profile === "suite")
    execFileSync(process.execPath, ["scripts/check-coedit.cjs", "--rehearsal"], { stdio: "inherit" });
  const all = await api("Practitioner/$directory");
  const users = [owner, "u-importer"].map((id) => all.find((x) => x.id === id));
  for (const x of all)
    if (
      users.length < 8 &&
      x.id.startsWith("jira-") &&
      x.name?.length >= 5 &&
      x.name.length <= 16 &&
      !users.some((u) => u.name === x.name)
    )
      users.push(x);
  const sizes = profile === "pair" ? [2] : [2, 4, 8];
  assert(users.length >= sizes.at(-1));
  const browser = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    for (const size of sizes) await run(browser, users.slice(0, size));
  } finally {
    await browser.close();
  }
})().catch(() => {
  console.error("Collaboration rehearsal failed. Review the last phase.");
  process.exitCode = 1;
});
