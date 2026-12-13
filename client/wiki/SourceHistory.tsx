import React, { useEffect, useState } from "react";

type Inventory = { latest: number; confirmed: number; missing: number; versions: string };
export function SourceHistory({ id, hint }: { id: string; hint?: string }) {
  const [row, set] = useState<Inventory | null>();
  useEffect(() => {
    if (!/^cf-[0-9]+$/.test(id)) return;
    const c = new AbortController();
    // Aggregate consecutive ranges before applying the interactive row limit.
    const sql = `WITH numbered AS (
    SELECT CAST(source_version AS INTEGER) AS n FROM source_revisions
    WHERE target='Composition/${id}' AND edited IS NOT NULL
  ), runs AS (
    SELECT n,n-row_number() OVER (ORDER BY n) AS part FROM numbered
  ), ranges AS (
    SELECT min(n) AS lo,max(n) AS hi,count(*) AS total FROM runs GROUP BY part
  )
  SELECT max(hi) AS latest,sum(total) AS confirmed,
    (SELECT count(*) FROM source_revisions WHERE target='Composition/${id}' AND availability='missing') AS missing,
    string_agg(CASE WHEN lo=hi THEN CAST(lo AS VARCHAR) ELSE concat(lo,'–',hi) END, ', ' ORDER BY lo) AS versions
  FROM ranges`;
    fetch("/analytics/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql, limit: 1 }),
      signal: c.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((x) => {
        if (!c.signal.aborted) set(x?.[0]?.latest ? x[0] : null);
      })
      .catch(() => {
        if (!c.signal.aborted) set(null);
      });
    return () => c.abort();
  }, [id]);
  const pending = row ? row.latest - row.confirmed - row.missing : 0;
  return (
    <section className="source-revisions">
      <strong>
        Confluence {row ? "· " + row.confirmed + " of " + row.latest + " confirmed" : hint ? "· version " + hint : ""}
      </strong>
      {row ? (
        <>
          <div>Recorded versions {row.versions}</div>
          <div className="muted">
            {[row.missing > 0 && row.missing + " unavailable", pending > 0 && pending + " pending"]
              .filter(Boolean)
              .join(" · ")}
          </div>
          <div>Confluence export at v{row.latest}. This index shows dates only.</div>
        </>
      ) : (
        <div>{row === undefined ? "Checking revision history…" : "Earlier revision details are unavailable."}</div>
      )}
    </section>
  );
}
