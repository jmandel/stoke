import { expect, test } from "bun:test";
import { toMeetingBasic } from "../meetings/model";
import { atIngress, currentClient } from "./ingress";
import { createMeetingsIndexService, type MeetingsIndexDeps } from "./meetingsIndex";
import { createSearchRateLimiter } from "./rateLimit";

const meeting = toMeetingBasic({
  id: "m1", eventId: "m1", title: "September meeting", kind: "wgm", mode: "hybrid",
  startDate: "2026-09-14", endDate: "2026-09-18", timezone: "America/New_York",
  tracks: [], sessionCount: 4, slideCount: 1, videoCount: 0,
});
const counts = { m1: { sessions: 4, slides: 1, videos: 0 } };
const directory = () => Response.json({ resourceType: "Bundle", entry: [{ resource: meeting }] });

function service(reply: (kind: "directory" | "counts") => Response | Promise<Response>, extra: Partial<MeetingsIndexDeps> = {}) {
  let reads = 0;
  const svc = createMeetingsIndexService({
    publicOrigin: "https://stoke.example",
    fhirProxy: async (req) => {
      reads++;
      return reply(req.url.includes("$meeting-counts") ? "counts" : "directory");
    },
    ...extra,
  });
  const get = (ip = "198.51.100.1", headers: Record<string, string> = {}) => {
    const req = new Request("https://stoke.example/api/meetings", { headers: { "x-forwarded-for": ip, ...headers } });
    return atIngress(req, () => ip, () => svc.handle(req));
  };
  return { ...svc, get, reads: () => reads };
}
const good = (kind: string) => (kind === "counts" ? Response.json({ counts }) : directory());

test("a failed directory or count read is never cached for other visitors", async () => {
  for (const failing of ["directory", "counts"]) {
    for (const status of [429, 503, "throws"] as const) {
      let broken = true;
      const svc = service((kind) => {
        if (!broken || kind !== failing) return good(kind);
        if (status === "throws") throw Error("connection lost");
        return new Response("", { status });
      });
      const first = await svc.get();
      expect(first.headers.get("cache-control")).toContain("no-store");
      // The cards are still worth showing without counts. Without a directory there is nothing.
      expect(first.ok).toBe(failing === "counts");
      // A server-rendered page would be cached, so it must not be given partial data.
      await expect(svc.getPublicData()).rejects.toThrow();
      broken = false;
      const second = await svc.get("198.51.100.2");
      expect(second.headers.get("cache-control")).toContain("public");
      expect(((await second.json()) as any).counts).toEqual(counts);
      const before = svc.reads();
      await svc.get("198.51.100.3");
      expect(svc.reads()).toBe(before);
    }
  }
});

test("C3 M5: only a whole answer, or a server without the operation, completes the directory", async () => {
  const failures: (() => Response)[] = [
    ...[400, 401, 403, 408, 409, 425, 429].map((status) => () => new Response("", { status })),
    ...[{}, null, [], { counts: null }, { counts: [] }, { counts: { m1: { sessions: 4 } } }].map((body) => () => Response.json(body)),
    () => new Response("not JSON"),
  ];
  for (const fail of failures) {
    let broken = true;
    const svc = service((kind) => (kind === "counts" && broken ? fail() : good(kind)));
    const first = await svc.get();
    expect(first.headers.get("cache-control")).toContain("no-store");
    expect(((await first.json()) as any).counts).toEqual({});
    broken = false;
    expect((await svc.getPublicData()).counts).toEqual(counts);
  }
  const none = service((kind) => (kind === "counts" ? Response.json({ counts: {} }) : directory()));
  expect((await none.get()).headers.get("cache-control")).toContain("public");
});

test("a server without the counts operation still has a cacheable directory", async () => {
  const svc = service((kind) => (kind === "counts" ? new Response("", { status: 404 }) : directory()));
  expect((await svc.get()).headers.get("cache-control")).toContain("public");
  expect((await svc.getPublicData()).entries).toHaveLength(1);
});

test("one visitor over the limit gets 429 without affecting the shared fill", async () => {
  const limiter = createSearchRateLimiter({ ratePerSec: 1, burst: 5, now: () => 0 });
  const ips = new Set<string | undefined>();
  const svc = service(
    (kind) => {
      ips.add(currentClient()?.ip);
      return good(kind);
    },
    { admit: (cost) => limiter.check(currentClient()?.ip, cost, { hasForwardingHeaders: currentClient()?.forwarded }) },
  );
  limiter.check("198.51.100.1", 5);
  const refused = await svc.get("198.51.100.1");
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(refused.headers.get("cache-control")).toBe("no-store");
  expect(svc.reads()).toBe(0);
  expect((await svc.get("198.51.100.2")).status).toBe(200);
  expect([...ips]).toEqual(["127.0.0.1"]);
  // The cached copy is free.
  expect((await svc.get("198.51.100.1")).status).toBe(200);
});

test("a write during a fill prevents the older result from being cached", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const svc = service(async (kind) => {
    await gate;
    return good(kind);
  });
  const early = [svc.get(), svc.get("198.51.100.2")];
  await Bun.sleep(0);
  expect(svc.reads()).toBe(2);
  svc.invalidate();
  release();
  for (const res of await Promise.all(early)) expect(res.status).toBe(200);
  await svc.get();
  expect(svc.reads()).toBe(4);
});
