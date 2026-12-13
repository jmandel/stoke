import { AsyncDuckDB, VoidLogger } from "@duckdb/duckdb-wasm";
const base = "/analytics/engine-v1/";
export async function open(parquet: string, name: string, signal: AbortSignal) {
  if (!/^\/analytics\/files\/\d+-[a-f0-9]+\/[a-z_0-9]+\.parquet$/.test(parquet) || !/^\w+$/.test(name))
    throw Error("Invalid dataset");
  signal.throwIfAborted();
  const worker = new Worker(base + "worker.js");
  const db = new AsyncDuckDB(new VoidLogger(), worker);
  signal.addEventListener("abort", () => worker.terminate(), { once: true });
  try {
    const [, data] = await Promise.all([
      db.instantiate(location.origin + base + "duckdb.wasm"),
      fetch(parquet, { signal }).then(async (r) => {
        if (!r.ok) throw Error("Snapshot expired. Reload to use the latest data.");
        return new Uint8Array(await r.arrayBuffer());
      }),
    ]);
    signal.throwIfAborted();
    await db.registerFileBuffer("snapshot.parquet", data);
    const conn = await db.connect();
    await conn.query("SET custom_extension_repository='" + location.origin + base.slice(0, -1) + "'");
    await conn.query("SET autoinstall_extension_repository='" + location.origin + base.slice(0, -1) + "'");
    await conn.query("SET memory_limit='192MB'");
    await conn.query(`CREATE VIEW "${name}" AS SELECT * FROM read_parquet('snapshot.parquet')`);
    await conn.query("SET allowed_paths=['snapshot.parquet']");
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
    const fields = (await query(`DESCRIBE "${name}"`)).map((r) => String(r.column_name));
    return { fields, query };
  } catch (e) {
    worker.terminate();
    throw e;
  }
}
