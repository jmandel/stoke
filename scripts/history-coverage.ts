// Quantify missing prefixes separately from holes and unattempted work.
// Neither titles nor historical content leave the local database.
import { Database } from "bun:sqlite";

export function coverage(
  pages: { id: number; version_number: number }[],
  path: string
) {
  const db = new Database(path, { readonly: true });
  const versions = db.query(
    "SELECT version,status FROM revisions WHERE page=? AND version>=1 AND version<? ORDER BY version"
  );
  const totals = {
    pages: pages.length,
    earlier: 0,
    pending: 0,
    verified: 0,
    unavailable: 0,
    other: 0,
    completedWithHistory: 0,
    fullyRecovered: 0,
    missingPrefixOnly: 0,
    allEarlierUnavailable: 0,
    otherGaps: 0,
    otherStatuses: 0,
  };
  db.transaction(() => {
    for (const { id, version_number: max } of pages) {
      if (!Number.isSafeInteger(max) || max < 1)
        throw Error("Invalid current version");
      if (max === 1) continue;
      const rows = versions.all(id, max) as {
        version: number;
        status: number;
      }[];
      totals.earlier += max - 1;
      totals.pending += max - 1 - rows.length;
      let good = 0,
        missing = 0,
        gap = false;
      for (const { status } of rows) {
        if (status === 200) good++;
        else if (status === 404 || status === 204) {
          missing++;
          if (good) gap = true;
        } else totals.other++;
      }
      totals.verified += good;
      totals.unavailable += missing;
      if (rows.length !== max - 1) continue;
      totals.completedWithHistory++;
      if (good + missing !== rows.length) totals.otherStatuses++;
      else if (!good) totals.allEarlierUnavailable++;
      else if (!missing) totals.fullyRecovered++;
      else if (gap) totals.otherGaps++;
      else totals.missingPrefixOnly++;
    }
  })();
  db.close();
  return totals;
}
