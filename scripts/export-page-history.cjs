// Node 24+, playwright-core. Private, resumable staging archive, never served.
const { chromium } = require("playwright-core");
const { DatabaseSync } = require("node:sqlite");
const { readFileSync, statfsSync } = require("node:fs");
const { zstdCompressSync } = require("node:zlib");
const { setTimeout: pause } = require("node:timers/promises");
process.umask(0o077);
const [manifest, output] = process.argv.slice(2);
const pages = JSON.parse(readFileSync(manifest, "utf8"));
const db = new DatabaseSync(output);
db.exec("PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL");
db.exec(
  "CREATE TABLE IF NOT EXISTS revisions(page INTEGER,version INTEGER,status INTEGER,data BLOB, PRIMARY KEY(page,version)) WITHOUT ROWID"
);
const known = db.prepare("SELECT status FROM revisions WHERE page=? AND version=?");
const put = db.prepare("INSERT INTO revisions VALUES(?,?,?,?)");
const origin = "https://confluence.hl7.org";
async function run() {
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const tab = await browser.contexts()[0].newPage();
  let n = 0,
    missing = 0,
    last = 0;
  try {
    for (const { id, version_number: max, space_key: space } of pages) {
      if (!Number.isSafeInteger(id) || !Number.isSafeInteger(max)) throw Error("Invalid manifest");
      for (let v = max - 1; v > 0; v--) {
        if (known.get(id, v)) continue;
        if (n % 100 === 0) {
          const fs = statfsSync(output);
          if (fs.bavail * fs.bsize < 3e9) throw Error("Low disk");
          console.log("Run progress", n, "missing", missing);
        }
        const url =
          origin + "/rest/api/content/" + id + "?status=historical&version=" + v + "&expand=body.storage,version,space";
        let result;
        for (let attempt = 0; attempt < 5; attempt++) {
          await pause(Math.max(0, 1000 + last - Date.now()));
          last = Date.now();
          if (n % 900 === 0 && attempt === 0) {
            const response = await tab.goto(url, { waitUntil: "domcontentloaded" });
            if (new URL(tab.url()).origin !== origin) throw Error("Sign-in required");
            result = { status: response.status(), text: await response.text() };
          } else {
            result = await tab.evaluate(async (url) => {
              const r = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: "error" });
              return { status: r.status, text: await r.text(), delay: Number(r.headers.get("retry-after")) };
            }, url);
          }
          if (result.status !== 429 && result.status < 500) break;
          await pause(Math.max(30 * 2 ** attempt, result.delay || 0) * 1000);
        }
        if (result.status === 404 && result.text.trim().startsWith("{")) {
          put.run(id, v, 404, null);
          missing++;
        } else {
          if (result.status !== 200) throw Error("Unexpected HTTP status " + result.status);
          const r = JSON.parse(result.text);
          if (
            String(r.id) !== String(id) ||
            r.type !== "page" ||
            r.version?.number !== v ||
            typeof r.body?.storage?.value !== "string"
          )
            throw Error("Unexpected version response");
          if (r.space?.key !== space) {
            put.run(id, v, 409, null);
            missing++;
          } else
            put.run(
              id,
              v,
              200,
              zstdCompressSync(
                Buffer.from(JSON.stringify({ id, title: r.title, space, version: r.version, body: r.body.storage }))
              )
            );
        }
        n++;
      }
    }
    console.log("Completed", n, "missing", missing);
  } finally {
    await tab.close();
    await browser.close();
  }
}
run().catch((e) => {
  console.error(
    "Paused",
    e.name,
    /^(Unexpected|Invalid manifest|Low disk|Sign-in required)/.test(e.message)
      ? e.message
      : e.message.match(
          /Execution context was destroyed|Failed to fetch|closed|Timeout|SQLite|locked|Protocol error|Invalid URL/i
        )?.[0] ?? "Check session or network"
  );
  process.exit(1);
});
