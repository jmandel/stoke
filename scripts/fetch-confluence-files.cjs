// Read only the private manifests from stage-confluence-images.ts. No cookie export,
// redirects or original filenames in output. Nothing here authorizes publishing.
const fs = require("node:fs");
const { join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { createHash } = require("node:crypto");
const [snapshot, inventory, out] = process.argv.slice(2);
const origin = "https://confluence.hl7.org";

function pathFor(item, row) {
  if (
    !row ||
    !/^[1-9]\d*$/.test(item.page) ||
    !/^[1-9]\d*$/.test(item.id) ||
    item.key !== "cf-att-" + item.id + "-v" + item.version ||
    row.version_number !== item.version ||
    !(item.version > 0) ||
    row.file_size !== item.size ||
    item.size < 1 ||
    item.size > 5242880 ||
    row.media_type !== item.type ||
    String(row.page_id) !== item.page
  )
    return;
  if (typeof row.download_path !== "string") return;
  const url = new URL(row.download_path, origin);
  if (
    url.origin !== origin ||
    url.username ||
    url.password ||
    !url.pathname.startsWith("/download/attachments/" + item.page + "/") ||
    url.searchParams.getAll("version").length !== 1 ||
    url.searchParams.get("version") !== String(item.version)
  )
    return;
  return url.pathname + url.search;
}

async function run() {
  process.umask(0o077);
  const { chromium } = require("playwright-core");
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(snapshot, { readOnly: true });
  const lookup = db.prepare(
    "SELECT page_id,version_number,media_type,file_size,download_path FROM attachments WHERE id=?"
  );
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  const browser = await chromium.connectOverCDP("http://127.0.0.1:9222");
  const tab = await browser.contexts()[0].newPage();
  try {
    await tab.goto(origin + "/rest/api/content/40743450", { waitUntil: "domcontentloaded" });
    if (new URL(tab.url()).origin !== origin) throw Error("Unexpected origin");
    let next = 0,
      errors = 0;
    const confirmed = new Map();
    const journal = join(out, "results.jsonl");
    if (fs.existsSync(journal))
      for (const line of fs.readFileSync(journal, "utf8").trim().split("\n").filter(Boolean)) {
        const entry = JSON.parse(line);
        if (entry.sha256) confirmed.set(entry.key, entry.sha256);
      }
    for (const manifest of ["sample", "wanted"]) {
      const items = JSON.parse(fs.readFileSync(join(inventory, manifest + ".json"), "utf8"));
      const dir = join(out, manifest);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      let completed = 0,
        missed = 0;
      for (const item of items) {
        const path = pathFor(item, lookup.get(item.id));
        if (!path) {
          missed++;
          continue;
        }
        const file = join(dir, item.key);
        if (
          fs.existsSync(file) &&
          fs.lstatSync(file).isFile() &&
          fs.statSync(file).size === item.size &&
          createHash("sha256").update(fs.readFileSync(file)).digest("hex") === confirmed.get(item.key)
        ) {
          completed++;
          continue;
        }
        const disk = fs.statfsSync(out);
        if (disk.bavail * disk.bsize < 3e9) throw Error("Low disk");
        await wait(Math.max(0, next - Date.now()));
        next = Date.now() + 1500;
        const result = await tab.evaluate(
          async ({ path, size }) => {
            const r = await fetch(path, {
              credentials: "same-origin",
              cache: "no-store",
              redirect: "manual",
              signal: AbortSignal.timeout(30000),
            });
            if (r.status !== 200) return { status: r.status };
            if (Number(r.headers.get("content-length")) > size) return { status: "oversize" };
            const blob = await r.blob();
            if (blob.size !== size || blob.type.startsWith("text/html")) return { status: "mismatch" };
            const data = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result.split(",")[1]);
              reader.onerror = reject;
              reader.readAsDataURL(blob);
            });
            return { status: 200, data };
          },
          { path, size: item.size }
        );
        const record = { key: item.key, status: result.status };
        if (result.data) {
          const bytes = Buffer.from(result.data, "base64");
          if (bytes.length !== item.size) throw Error("Transfer mismatch");
          record.sha256 = createHash("sha256").update(bytes).digest("hex");
          fs.writeFileSync(file + "." + process.pid + ".part", bytes, { flag: "wx" });
          fs.renameSync(file + "." + process.pid + ".part", file);
          completed++;
          errors = 0;
        } else {
          missed++;
          errors++;
        }
        fs.appendFileSync(join(out, "results.jsonl"), JSON.stringify(record) + "\n");
        if ([401, 403, 405, 429].includes(result.status) || result.status >= 500 || errors >= 10)
          throw Error("Paused after HTTP " + result.status);
        if ((completed + missed) % 100 === 0) console.log(manifest, { completed, missed });
      }
      console.log(manifest, { completed, missed, total: items.length });
    }
  } finally {
    await tab.close();
    await browser.close();
    db.close();
  }
}
module.exports = { pathFor };
if (require.main === module)
  run().catch((e) => {
    console.error(/^(Paused after HTTP|Unexpected origin|Low disk)/.test(e.message) ? e.message : e.name);
    process.exitCode = 1;
  });
