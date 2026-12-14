import { BP, CS_CHANNEL_TYPE, topicUrl } from "../src/live/topics";
import { readNotification } from "../src/live/notification";

import { writeSync } from "node:fs";
import { hostname } from "node:os";
export function testEndpoint(host: string) {
  if (host === "stoke-load") return "http://127.0.0.1:8799/fhir/";
  if (host === "stoke-loadgen") return "http://127.0.0.1:18799/fhir/";
  throw Error("Live tests require the isolated load VMs");
}
let base = ["stoke-load", "stoke-loadgen"].includes(hostname()) ? testEndpoint(hostname()) : "";
// The local and isolated VM wrappers start their own short-lived proxies. Never accept a
// destination URL, or permit the other drivers to select a writable target.
export function useRehearsalProxy() {
  const pid = Number(process.env.STOKE_WGM_REHEARSAL);
  if (base || !Number.isSafeInteger(pid) || pid <= 1) throw Error("Expected isolated rehearsal proxy");
  process.kill(pid, 0);
  base = "http://127.0.0.1:18880/fhir/";
}
const ac = new AbortController(),
  subs: string[] = [],
  errors: Record<string, number> = {};
const log = (x: unknown) => { writeSync(1, JSON.stringify(x) + "\n"); };
class Fault extends Error {}
function fail(e: unknown) {
  const key = e instanceof Fault ? e.message : "transport or response";
  errors[key] = (errors[key] ?? 0) + 1;
  process.exitCode = 1;
}
// Follow one transient failure on a read. Keep it visible in the JSONL and
// include the wait in client times. Never retry writes through this helper.
export async function readOnceMore(route: string, request: () => Promise<Response>) {
  const response = await request().catch(() => undefined);
  if (response && response.status !== 503) return response;
  const wait = Number(response?.headers.get("retry-after") || 2);
  if (response && (!Number.isFinite(wait) || wait < 0 || wait > 10)) return response;
  log({ phase: "read-retry", route, status: response?.status ?? "transport", seconds: wait });
  await response?.body?.cancel();
  await Bun.sleep(1000 * wait);
  return request();
}
async function api(path: string, method = "GET", data?: any, actor?: string) {
  if (!base) throw new Fault("wrong host");
  const operation = method + " " + path.split(/[/?]/)[0];
  const request = () => fetch(base + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      accept: "application/fhir+json",
      "content-type": "application/fhir+json",
      prefer: "return=representation",
      ...(actor ? { "X-Stoke-Acting-As": actor } : {}),
    },
    body: JSON.stringify(data),
  }).catch(e => {
    log({phase:"transport", operation, code:String(e?.code || e?.name).slice(0,50)});
    throw new Fault(operation + (e?.name === "TimeoutError" ? " timeout" : " transport"));
  });
  const r = method === "GET" ? await readOnceMore(operation, request) : await request();
  if (!r.ok) throw new Fault(operation + " " + r.status);
  return method === "DELETE" ? r.text() : (r.json() as Promise<any>);
}
async function batch<T>(items: T[], job: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += 10) {
    const result = await Promise.allSettled(items.slice(i, i + 10).map(job));
    for (const r of result) if (r.status === "rejected") throw r.reason;
  }
}
async function until(check: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Fault("deadline");
    await Bun.sleep(25);
  }
}
function stats(times: number[]) {
  times.sort((a, b) => a - b);
  const q = (n: number) => Math.round(times[Math.ceil(times.length * n) - 1]) || 0;
  return { n: times.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) };
}
async function accounts(size: number) {
  const directory = await api("Practitioner/$directory");
  const people: string[] = [];
  for (let i = 0; i < size; i++) {
    const text = "LOAD ONLY attendee " + (i + 1);
    const p =
      directory.find((x: any) => x.name === text) ??
      (await api("Practitioner", "POST", { resourceType: "Practitioner", name: [{ text }] }));
    if (!p.id) throw new Fault("account");
    people.push(p.id);
  }
  return people;
}
const owners = new Map<string, string | undefined>();
async function stream(
  topic: string,
  filter: string,
  actor: string | undefined,
  mixed: boolean,
  onData: (data: any) => void,
) {
  const sub = await api(
    "Subscription",
    "POST",
    {
      resourceType: "Subscription",
      status: "requested",
      reason: "Load VM session",
      end: new Date(Date.now() + 900000).toISOString(),
      criteria: topicUrl(topic),
      _criteria: { extension: [{ url: BP.filterCriteria, valueString: filter }] },
      channel: {
        extension: [{ url: BP.heartbeatPeriod, valueUnsignedInt: 30 }],
        type: "rest-hook",
        _type: { extension: [{ url: BP.channelType, valueCoding: { system: CS_CHANNEL_TYPE, code: "sse" } }] },
        payload: "application/fhir+json",
        _payload: { extension: [{ url: BP.payloadContent, valueCode: "id-only" }] },
      },
    },
    actor,
  );
  if (!/^[\w.-]+$/.test(sub.id ?? "")) throw new Fault("subscription");
  subs.push(sub.id);
  owners.set(sub.id, actor);
  let handshake = false;
  async function listen() {
    const relay =
      mixed && hostname() === "stoke-loadgen" ? "http://127.0.0.1:" + (18800 + (subs.length % 2)) + "/fhir/" : base;
    const r = await fetch(relay + "$stream?subscription=" + sub.id, {
      redirect: "error",
      signal: ac.signal,
      headers: { accept: "text/event-stream", ...(actor ? { "X-Stoke-Acting-As": actor } : {}) },
    });
    if (!r.ok || !r.body) throw new Fault("stream " + r.status);
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Fault("disconnect");
      buffer += value;
      const frames = buffer.split("\n\n");
      buffer = frames.pop()!;
      for (const frame of frames) {
        const line = frame.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const data = JSON.parse(line.slice(5));
        if (frame.includes("event: fhir-notification") && readNotification(data).type === "handshake") handshake = true;
        else if (!frame.includes("event: heartbeat")) onData(data);
      }
    }
  }
  listen().catch((e) => {
    if (!ac.signal.aborted) fail(e);
  });
  await until(() => handshake || !!process.exitCode, 12000);
  if (!handshake) throw new Fault("handshake");
}
async function cleanup() {
  ac.abort();
  await batch(subs, async (id) => {
    await api("Subscription/" + id, "DELETE", undefined, owners.get(id)).catch(fail);
  });
  log({ phase: "cleanup", subscriptions: subs.length, errors });
}
export { base, accounts, api, batch, stream, stats, until, fail, log, cleanup, Fault };
