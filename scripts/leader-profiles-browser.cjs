// Read-only board coverage on the private preview. The complete source-to-
// profile comparison lives in check-preview-community.cjs. Log counts only.
const { chromium } = require("playwright-core");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const [, , base, snapshot, participant] = process.argv;
assert(
  /^(?:https:\/\/[\w.-]+\.ts\.net|http:\/\/127\.0\.0\.1):\d+$/.test(base) &&
    snapshot &&
    /^[a-zA-Z0-9.-]{1,64}$/.test(participant ?? "") &&
    !["u-you", "preview-admin"].includes(participant),
  "Supply tailnet or loopback origin, profiles directory and a regular demo participant ID"
);
const board = JSON.parse(readFileSync(join(snapshot, "_index.json"), "utf8")).filter((p) => p.board);
assert(board.length && board.every((p) => /^[a-zA-Z0-9.-]{1,64}$/.test(p.id)));
const linked = board.find((p) => !p.id.startsWith("leader-"));
const unlinked = board.find((p) => p.id.startsWith("leader-"));

async function check() {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  try {
    const page = await browser.newPage({ viewport: { width: 375, height: 850 }, serviceWorkers: "block" });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.name));
    await page.routeWebSocket(/.*/, (socket) => socket.close());
    await page.route("**/*", (route) => {
      const req = route.request();
      return req.method() === "GET" && new URL(req.url()).origin === base ? route.continue() : route.abort();
    });
    const boardURL = base + "/community?leadership=1&q=Board%20of%20Directors";
    const community = base + "/fhir/Practitioner/$community";
    const profile = (id) => base + "/fhir/Practitioner/$profile?id=" + encodeURIComponent(id);
    const first = linked || board[0];
    // A fresh, anonymous context cannot see the directory. A picked account
    // can, without switching to a privileged administrator.
    const [denied] = await Promise.all([page.waitForResponse(community), page.goto(boardURL)]);
    assert.equal(denied.status(), 403);
    await page.getByRole("button", { name: "Choose an account to view Community" }).waitFor();
    assert.equal(
      await page.evaluate(async (url) => (await fetch(url, { redirect: "error" })).status, profile(first.id)),
      403
    );
    await page.evaluate((id) => localStorage.setItem("stoke.person", id), participant);
    const [opened] = await Promise.all([page.waitForResponse(community), page.reload()]);
    function scoped(response, actor) {
      assert.equal(response.status(), 200);
      assert.equal(response.request().headers()["x-stoke-acting-as"], actor);
      assert(response.headers()["cache-control"]?.includes("no-store"));
    }
    scoped(opened, participant);
    const boardLink = (id) => page.locator('.md-office .community-identity a[href="/people/' + id + '"]');
    await Promise.all(board.map((p) => boardLink(p.id).waitFor()));
    const [detail] = await Promise.all([page.waitForResponse(profile(first.id)), boardLink(first.id).click()]);
    scoped(detail, participant);
    await page.getByRole("heading", { name: first.name, exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelector(".pp-identity img")?.naturalWidth > 0);
    if (linked) await page.getByText("Assigned issues", { exact: true }).waitFor();
    for (const width of [375, 1366]) {
      await page.setViewportSize({ width, height: 850 });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "profile width");
    }
    const photos = await page.evaluate(
      async ({ ids, actor }) => {
        let count = 0;
        for (const id of ids) {
          const response = await fetch("/fhir/Practitioner/$profile?id=" + encodeURIComponent(id), {
            headers: { "x-stoke-acting-as": actor },
            redirect: "error",
          });
          if (!response.ok || !response.headers.get("cache-control")?.includes("no-store"))
            throw Error("Profile unavailable");
          const people = (await response.json()).entry.filter(
            (e) => e.resource.resourceType === "Practitioner" && e.resource.id === id
          );
          const image = new Image();
          const photo =
            people.length === 1 && people[0].resource.photo?.find((p) => p.contentType === "image/png");
          if (!photo?.data) throw Error("Missing board portrait");
          image.src = "data:image/png;base64," + photo.data;
          await image.decode();
          if (image.naturalWidth < 80) throw Error("Portrait too small");
          count++;
        }
        return count;
      },
      { ids: board.map((p) => p.id), actor: participant }
    );
    assert.equal(photos, board.length);
    const other = unlinked || first;
    await page.evaluate(() => localStorage.setItem("stoke.person", "u-you"));
    const [reloaded] = await Promise.all([
      page.waitForResponse(profile(other.id)),
      page.goto(base + "/people/" + other.id),
    ]);
    scoped(reloaded, "u-you");
    await page.getByRole("heading", { name: other.name, exact: true }).waitFor();
    await page.locator(".pp-role").first().waitFor();
    assert.deepEqual(errors, []);
    console.log({ board: board.length, photos, participantReads: true, anonymousDenied: true });
  } finally {
    await browser.close();
  }
}
check().catch((error) => {
  console.error(
    error.name,
    error.stack?.split("\n").find((s) => s.includes("leader-profiles-browser.cjs:"))
  );
  process.exitCode = 1;
});
