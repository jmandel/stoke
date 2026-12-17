// Experiment only. Coalesce independent requests started in the same turn
// of one action. No cross-user sharing, memoization or added timer.
export function groupReads(get: (url: string) => Promise<any>, post: (bundle: unknown) => Promise<any>) {
  type Entry = { url: string; resolve: (v: any) => void; reject: (e: unknown) => void };
  const pending: Entry[] = [];
  async function flush() {
    const entries = pending.splice(0);
    try {
      if (entries.length === 1) return entries[0].resolve(await get(entries[0].url));
      const reply = await post({
        resourceType: "Bundle",
        type: "batch",
        entry: entries.map(({ url }) => ({ request: { method: "GET", url } })),
      });
      if (reply?.type !== "batch-response" || reply.entry?.length !== entries.length)
        throw Error("Incomplete batch response");
      for (const [i, item] of entries.entries()) {
        const result = reply.entry[i];
        if (result?.response?.status === "200 OK" && result.resource) item.resolve(result.resource);
        else item.reject(Error("Batch entry " + i + " status " + result?.response?.status));
      }
    } catch (error) {
      for (const item of entries) item.reject(error);
    }
  }
  return (url: string) =>
    new Promise<any>((resolve, reject) => {
      if (!pending.length) queueMicrotask(flush);
      pending.push({ url, resolve, reject });
    });
}
