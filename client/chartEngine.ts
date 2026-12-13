import { AsyncDuckDB, VoidLogger } from "@duckdb/duckdb-wasm";
const base = "/analytics/engine-v1/";
type Input = { name: string; parquet: string; bytes?: number };
export type Progress = { phase: string; received: number; complete: number };
export function open(parquet: string, name: string, signal: AbortSignal) {
  return openFiles([{ parquet, name }], signal);
}
export async function openFiles(files: Input[], signal: AbortSignal, report?: (p: Progress) => void) {
  for (const { name, parquet } of files)
    if (!/^\/analytics\/files\/\d+-[a-f0-9]+\/[a-z_0-9]+\.parquet$/.test(parquet) || !/^\w+$/.test(name))
      throw Error("Invalid dataset");
  signal.throwIfAborted();
  const worker = new Worker(base + "worker.js");
  const db = new AsyncDuckDB(new VoidLogger(), worker);
  signal.addEventListener("abort", () => worker.terminate(), { once: true });
  let phase = "Starting DuckDB",
    received = 0,
    complete = 0,
    last = -Infinity;
  function update(next?: string) {
    if (next) phase = next;
    if (!signal.aborted && (next || performance.now() - last > 80)) {
      last = performance.now();
      report?.({ phase, received, complete });
    }
  }
  async function load({ name, parquet, bytes }: Input) {
    const r = await fetch(parquet, { signal, priority: "low" });
    if (!r.ok || !r.body) throw Error("Could not open the snapshot. Reload to retry.");
    let buffer: Uint8Array;
    if (bytes && report) {
      buffer = new Uint8Array(bytes);
      const stream = r.body.getReader();
      let pos = 0;
      while (true) {
        const { done, value } = await stream.read();
        if (done) break;
        buffer.set(value, pos);
        received += value.length;
        pos += value.length;
        update();
      }
      if (pos !== bytes) throw Error("Incomplete Parquet download. Reload to retry.");
    } else {
      buffer = new Uint8Array(await r.arrayBuffer());
      received += buffer.length;
    }
    complete++;
    update(phase);
    return { name, buffer };
  }
  async function start() {
    update(phase);
    await db.instantiate(location.origin + base + "duckdb.wasm");
    update("Starting the Parquet reader");
    const conn = await db.connect();
    await conn.query("SET custom_extension_repository='" + location.origin + base.slice(0, -1) + "'");
    await conn.query("SET autoinstall_extension_repository='" + location.origin + base.slice(0, -1) + "'");
    await conn.query("SET memory_limit='192MB'");
    await conn.query("LOAD parquet");
    update("Reading the snapshot");
    return conn;
  }
  try {
    const [conn, loaded] = await Promise.all([start(), Promise.all(files.map(load))]);
    signal.throwIfAborted();
    for (const { name, buffer } of loaded) await db.registerFileBuffer(name + ".parquet", buffer);
    for (const { name } of files)
      await conn.query(`CREATE VIEW "${name}" AS SELECT * FROM read_parquet('${name}.parquet')`);
    await conn.query("SET allowed_paths=[" + files.map((x) => "'" + x.name + ".parquet'").join(",") + "]");
    await conn.query("SET enable_external_access=false");
    await conn.query("SET lock_configuration=true");
    const query = async (sql: string) => {
      const result = await conn.query(sql);
      // Arrow decimals use a typed word array whose JSON form includes extra quotes.
      const decimals = result.schema.fields.filter((f) => f.type.typeId === 7).map((f) => f.name);
      return result.toArray().map((r) => {
        const row = r.toJSON();
        for (const key of decimals) if (row[key] != null) row[key] = Number(row[key].toString());
        return row;
      });
    };
    const fields = (await query(`DESCRIBE "${files[0].name}"`)).map((r) => String(r.column_name));
    return { fields, query };
  } catch (e) {
    worker.terminate();
    throw e;
  }
}
