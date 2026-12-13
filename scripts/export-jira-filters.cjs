// Read numeric dependencies from a reviewed dry run. No JQL or identities in logs.
// Keep signed-in definitions private and separate from globally shared filters.
const fs = require("node:fs");
const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");

function references(query) {
  return [...query.matchAll(/\bfilter\s*=\s*["']?([1-9]\d{0,12})\b/gi)].map((m) => m[1]);
}
function definitions(initial, records, queue, includePrivate) {
  const additions = Object.entries(records).filter(
    ([id, r]) =>
      queue.has(id) && !initial[id] && r.status === 200 && r.jql && (includePrivate || r.shared === true)
  );
  return { ...initial, ...Object.fromEntries(additions.map(([id, r]) => [id, r.jql])) };
}
async function run() {
  process.umask(0o077);
  const { chromium } = require("playwright-core");
  const [report, original, out] = process.argv.slice(2);
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
  const initial = read(original);
  const queue = new Set(read(report).jira.untranslated.flatMap(({ jql }) => references(jql)));
  const log = join(out, "dependencies.json");
  const records = fs.existsSync(log) ? read(log) : {};
  const save = (file, data) => {
    fs.writeFileSync(file + ".tmp", JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
  };
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const tab = await browser.contexts()[0].newPage();
  try {
    for (const id of queue) {
      if (initial[id]) continue;
      if (!records[id]) {
        await wait(550);
        const url = "https://jira.hl7.org/rest/api/2/filter/" + id;
        const response = await tab.goto(url, { waitUntil: "domcontentloaded" });
        if (
          !response ||
          response.url() !== url ||
          !response.headers()["content-type"]?.startsWith("application/json")
        )
          throw Error("Check Jira session");
        const status = response.status();
        const data = await response.json();
        if (status === 200 && String(data.id) === id && typeof data.jql === "string") {
          const shared = data.sharePermissions?.some((p) => p.type === "global") === true;
          records[id] = { status, shared, jql: data.jql };
        } else if ([400, 403, 404].includes(status)) records[id] = { status };
        else throw Error("Paused at HTTP " + status);
        save(log, records);
      }
      for (const nested of references(records[id].jql || "")) queue.add(nested);
    }
  } finally {
    await tab.close();
    await browser.close();
    for (const scope of ["public", "private"]) {
      const result = definitions(initial, records, queue, scope === "private");
      save(join(out, scope + ".json"), result);
      console.log(scope, "additional definitions", Object.keys(result).length - Object.keys(initial).length);
    }
  }
}
module.exports = { references, definitions };
if (require.main === module)
  run().catch((e) => {
    console.error(e.name);
    process.exitCode = 1;
  });
