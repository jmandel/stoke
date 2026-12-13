import { revisionList, prefix } from "../src/analytics/revisions";
const port =
  process.argv.includes("--rehearsal") || process.env.STOKE_REHEARSAL === "1"
    ? 8197
    : 8196;
const root = "http://127.0.0.1:" + port + "/fhir/List/";
export async function loadIndex(
  rows: any[][],
  request: (url: string, options?: RequestInit) => Promise<Response> = fetch
) {
  if (!Array.isArray(rows) || !rows.length) throw Error("Empty inventory");
  // Preserve existing List order directly from HAPI on refresh. Never depend
  // on a previous local export, and reject mismatches before the first write.
  const pending = new Map(rows.map((r: any[]) => [r[0] + "/" + r[1], r]));
  if (pending.size !== rows.length) throw Error("Duplicate revision");
  const prior = [];
  const existing = new Map<string, { count: number; version: string }>();
  for (let i = 0; ; i++) {
    const id = prefix + i;
    const result = await request(root + id);
    if (result.status === 404) break;
    if (!result.ok) throw Error("Cannot read source inventory");
    const list = await result.json();
    if (
      list.id !== id ||
      !list.meta?.versionId ||
      !list.entry?.length ||
      list.entry.length > 500
    )
      throw Error("Invalid source inventory batch");
    existing.set(id, {
      count: list.entry.length,
      version: list.meta.versionId,
    });
    for (const e of list.entry) {
      const key =
        e.item.reference.replace("Composition/cf-", "") +
        "/" +
        e.extension[0].valuePositiveInt;
      const row = pending.get(key);
      if (
        !row ||
        row[2] !== e.flag.coding[0].code ||
        (row[3] ? Date.parse(row[3]) : null) !==
          (e.date ? Date.parse(e.date) : null)
      )
        throw Error("Revision inventory conflict");
      pending.delete(key);
      prior.push(row);
    }
    if (list.entry.length < 500) break;
  }
  const ordered = prior.concat([...pending.values()]);
  const batches = [];
  for (let i = 0; i < ordered.length; i += 500)
    batches.push(revisionList(i / 500, ordered.slice(i, i + 500)));
  let written = 0;
  for (const list of batches) {
    const old = existing.get(list.id);
    if (old?.count === list.entry.length) continue;
    const response = await request(root + list.id, {
      method: "PUT",
      headers: {
        "content-type": "application/fhir+json",
        Prefer: "return=minimal",
        ...(old ? { "If-Match": 'W/"' + old.version + '"' } : {}),
      },
      body: JSON.stringify(list),
    });
    await response.arrayBuffer();
    if (!response.ok) throw Error("List write failed " + response.status);
    written++;
  }
  return written;
}
if (import.meta.main) {
  const rows = await Bun.stdin.json();
  const written = await loadIndex(rows);
  console.log(
    rows.length,
    "revision records verified,",
    written,
    "changed batches"
  );
}
