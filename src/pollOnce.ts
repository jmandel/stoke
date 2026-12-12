// Polls that must not pile up (src/store.ts pollSpace): one run per key at a time; asks that arrive
// while it runs fold into one more run after it.

/** `run(key, fn)`: fn now if nothing runs for key, else once more after the current run (however many ask). */
export function coalescer() {
  const running = new Map<string, { run: Promise<void>; again: boolean }>();
  return (key: string, fn: () => Promise<void>): Promise<void> => {
    const cur = running.get(key);
    if (cur) { cur.again = true; return cur.run; }
    const entry = { run: Promise.resolve(), again: false };
    running.set(key, entry);
    entry.run = (async () => {
      try { do { entry.again = false; await fn(); } while (entry.again); } finally { running.delete(key); }
    })();
    return entry.run;
  };
}

/** The newest time among FHIR history entries (a version's lastUpdated; a delete's response time). */
export const newestOf = (entries: any[], prev?: string): string | undefined =>
  entries.reduce((m: string | undefined, e: any) => { const t = e?.resource?.meta?.lastUpdated ?? e?.response?.lastModified; return t && (!m || t > m) ? t : m; }, prev);
