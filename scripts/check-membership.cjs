// Exercise local editable terms on the disposable rehearsal instance only.
const { chromium } = require("playwright-core"),
  assert = require("node:assert/strict");
const origin = "http://127.0.0.1:18879",
  f = origin + "/fhir/";
const path = "Group/roster-cf-fmg",
  act = { "X-Stoke-Acting-As": "u-you", "content-type": "application/json" };
async function read(ref) {
  const r = await fetch(f + ref, { redirect: "error" });
  if (r.status === 404) return;
  assert(r.ok);
  return r.json();
}
const put = (g, headers) =>
  fetch(f + path, {
    method: "PUT",
    headers: {
      ...headers,
      "content-type": "application/fhir+json",
      "If-Match": 'W/"' + g.meta.versionId + '"',
      prefer: "return=representation",
    },
    body: JSON.stringify(g),
  });
async function token(scope) {
  const r = await fetch(origin + "/auth/agent-tokens", {
    method: "POST",
    headers: act,
    body: JSON.stringify({ scope, label: "Membership rehearsal" }),
  });
  const t = await r.json();
  assert(t.token);
  return t;
}
async function revoke(t) {
  assert((await fetch(origin + "/auth/agent-tokens/" + t.id + "/revoke", { method: "POST", headers: act })).ok);
}
async function checkMembership(onRoll) {
  const before = await read(path);
  assert(!before?.member?.length, "Use a rehearsal with an empty FMG roster.");
  const group = await read("Group/cf-fmg");
  const b = await chromium.launch({ executablePath: "/usr/bin/chromium", args: ["--no-sandbox"] });
  const p = await b.newPage({ viewport: { width: 390, height: 844 }, colorScheme: "dark" });
  const button = (name, s = p) => s.getByRole("button", { name, exact: true });
  p.setDefaultTimeout(12000);
  await p.route("**/*", (r) =>
    r
      .request()
      .url()
      .startsWith(origin + "/")
      ? r.continue()
      : r.abort(),
  );
  await p.addInitScript(() => localStorage.setItem("stoke.person", "u-you"));
  try {
    await p.goto(origin + "/s/FMG/pages");
    await button("Members & terms").click();
    const dialog = p.getByRole("dialog");
    await dialog.getByText("Review names from minutes").click();
    await dialog.getByLabel("Minutes URL or page ID").fill("cf-506665068");
    await button("Find names").click();
    await dialog.locator("details .folio-jump").first().waitFor();
    assert.equal(await dialog.locator("details .folio-jump").count(), 10);
    assert(!(await read(path))?.member?.length);
    await button("Add term").click();
    await dialog.getByPlaceholder("Find by name or account").fill("u-importer");
    await dialog
      .locator(".terms-matches button")
      .filter({ hasText: /u-importer$/ })
      .click();
    await dialog.getByLabel("Role").selectOption("cochair");
    await dialog.getByLabel("First day").fill("2038-01-01");
    await dialog.getByLabel("Last day").fill("2038-01-31");
    await button("Save term").click();
    await dialog.getByText(/1 people? with recorded terms|1 person with/).waitFor();
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    const saved = await read(path);
    assert.equal(saved.member[0].entity.reference, "Practitioner/u-importer");
    assert.equal(saved.member[0].period.end, "2038-01-31");
    const validation = await fetch(f + "Group/$validate", {
      method: "POST",
      headers: { "content-type": "application/fhir+json" },
      body: JSON.stringify(saved),
    }).then((r) => r.json());
    assert(!validation.issue.some((i) => ["fatal", "error"].includes(i.severity)));
    const foreign = await token("space:cf-fhiri");
    try {
      assert.equal((await put(saved, { authorization: "Bearer " + foreign.token })).status, 403);
    } finally {
      await revoke(foreign);
    }
    const auth = await token("space:cf-fmg");
    try {
      const actor = { authorization: "Bearer " + auth.token };
      const next = structuredClone(saved.member[0]);
      next.period = { start: "2038-02-01" };
      next.extension[0].valueCode = "member";
      assert.equal((await put({ ...saved, member: [saved.member[0], saved.member[0]] }, actor)).status, 422);
      const updated = await put({ ...saved, member: [saved.member[0], next] }, actor);
      assert.equal(updated.status, 200);
      assert.equal((await put(saved, actor)).status, 409);
      assert(JSON.stringify(await read("Provenance?target=" + path)).includes("Device/" + auth.device));
    } finally {
      await revoke(auth);
    }
    assert.equal((await read("Group/cf-fmg")).meta.versionId, group.meta.versionId);
    for (const [day, label] of [
      ["2038-01-31", "Co-chair"],
      ["2038-02-01", "Member"],
    ]) {
      await p.goto(origin + "/pages/new?space=FMG&minutes&day=" + day + "&series=" + crypto.randomUUID());
      await p.getByText("Start the roll from group terms", { exact: false }).waitFor();
      await button("Create draft").click();
      const roll = p.getByTitle("Edit Attendance", { exact: true });
      await roll.getByText(label, { exact: true }).waitFor();
      assert.equal(await roll.locator(".roll-person").count(), 1);
      assert.equal(await roll.locator("select").first().inputValue(), "unmarked");
      await onRoll?.(day);
    }
    console.log(
      "Reviewed 10 FMG roles without granting membership. Verified two dated terms, agenda rolls, HAPI validation, scope, conflicts, attribution, unchanged space permissions.",
    );
  } catch (e) {
    console.error(
      "Alerts",
      (await p.getByRole("alert").allTextContents()).map((s) => s.slice(0, 90)),
    );
    throw e;
  } finally {
    await b.close();
    const after = await read(path);
    if (
      after?.member?.length &&
      after.member.every((m) => m.entity.reference === "Practitioner/u-importer" && m.period.start.startsWith("2038-"))
    )
      assert((await put({ ...after, member: [] }, act)).ok);
  }
}
module.exports = checkMembership;
if (require.main === module) checkMembership();
