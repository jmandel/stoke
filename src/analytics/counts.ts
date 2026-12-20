import { NS } from "../model";
import type { View } from "./catalog";
export const measure = NS + "/Measure/content-views";
export const countsView: View = {
  name: "view_counts",
  title: "Anonymous views",
  resource: "MeasureReport",
  description: "Observed opens by UTC hour and target. Sum views across batches.",
  where: `status='complete' and measure='${measure}' and type='summary'`,
  columns: { batch: "id", hour: "period.start" },
  forEach: "group",
  child: { target: "code.coding.first().code", views: "population.first().count" },
};

// Only snapshot targets can become group codes. Discard the request before
// aggregation. A retry uses the same immutable batch and FHIR logical id.
export function counter(save: (batch: any) => Promise<void>) {
  let pending = new Map<string, Map<string, number>>();
  let retry: any;
  let busy: Promise<void> | undefined;
  return {
    record(target: string, time = Date.now()) {
      const hour = new Date(Math.floor(time / 3600000) * 3600000).toISOString();
      if (!pending.has(hour) && pending.size >= 24) return;
      const bucket = pending.get(hour) ?? new Map<string, number>();
      if (!bucket.has(target) && bucket.size >= 10000) return;
      bucket.set(target, Math.min(2147483647, (bucket.get(target) ?? 0) + 1));
      pending.set(hour, bucket);
    },
    async flush() {
      if (busy) return busy;
      busy = (async () => {
        while (retry || pending.size) {
          if (!retry) {
            const [start, bucket] = pending.entries().next().value!;
            const group = [];
            for (const [code, count] of bucket) {
              group.push({
                code: { coding: [{ system: NS + "/sid/activity-target", code }] },
                population: [{ count }],
              });
              bucket.delete(code);
              if (group.length === 500) break;
            }
            if (!bucket.size) pending.delete(start);
            retry = {
              resourceType: "MeasureReport",
              id: "views-" + crypto.randomUUID(),
              status: "complete",
              type: "summary",
              measure,
              period: { start, end: new Date(Date.parse(start) + 3599999).toISOString() },
              group,
            };
          }
          await save(retry);
          retry = undefined;
        }
      })().finally(() => { busy = undefined; });
      return busy;
    },
  };
}
export function viewEndpoint(root: string, upstream: string, save?: (batch: any) => Promise<void>) {
  let allowed = new Set<string>(),
    generation = "";
  async function refresh() {
    const next = (await Bun.file(root + "/current").text()).trim();
    if (next === generation || !/^\d{13}-[a-f0-9]{8}$/.test(next)) return;
    allowed = new Set((await Bun.file(root + "/" + next + "/targets.txt").text()).trim().split("\n"));
    generation = next;
  }
  const counts = counter(
    save ??
      (async (batch) => {
        const res = await fetch(upstream + "/MeasureReport/" + batch.id, {
          method: "PUT",
          headers: { "content-type": "application/fhir+json", prefer: "return=minimal" },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(15000),
        });
        await res.body?.cancel();
        if (!res.ok) throw Error("MeasureReport write failed");
      }),
  );
  const update = () => refresh().catch(() => console.warn("View targets unavailable"));
  void update();
  const refreshTimer = setInterval(update, 60000).unref();
  const drain = () => counts.flush().catch(() => console.warn("Retrying anonymous counts on next flush"));
  const flushTimer = setInterval(drain, 300000).unref();
  const handle = async (req: Request) => {
    if (
      req.method !== "POST" ||
      req.headers.get("content-type") !== "application/json" ||
      !["same-origin", "none"].includes(req.headers.get("sec-fetch-site") ?? "none") ||
      !req.headers.has("content-length") ||
      Number(req.headers.get("content-length")) > 150
    )
      return new Response(null, { status: 400 });
    const data = await req.json().catch(() => null);
    if (typeof data?.target === "string" && allowed.has(data.target)) counts.record(data.target);
    return new Response(null, { status: 204 });
  };
  return { handle, async stop() {
    clearInterval(refreshTimer);
    clearInterval(flushTimer);
    await counts.flush();
  } };
}
