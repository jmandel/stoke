import { expect, test } from "bun:test";
import { actingAsId, setActingAs, workspaceFetch } from "./fhir";

const busy = (delay="0") => new Response("",{status:503,headers:{"Retry-After":delay}});
const path = "/fhir/Task";

test("honors a short Retry-After once on FHIR reads", async () => {
  let calls = 0;
  const request = async () => { calls++; return busy() };
  expect((await workspaceFetch(path,{method:"GET"},request)).status).toBe(503);
  expect(calls).toBe(2);
  for (const method of ["POST","PUT","PATCH","DELETE"]) await workspaceFetch(path,{method},request);
  await workspaceFetch("/auth/session",{method:"GET"},request);
  expect(calls).toBe(7);
  for (const delay of ["","60","invalid"]) {
    await workspaceFetch(path,{method:"GET"},async () => {calls++; return busy(delay)});
  }
  expect(calls).toBe(10);
});

test("cancelling the read or switching identity suppresses a retry", async () => {
  const original = actingAsId();
  const ctrl = new AbortController();
  let calls = 0;
  const request = async () => {calls++; return busy()};
  try {
    const pending=workspaceFetch(path,{method:"GET",signal:ctrl.signal},request);
    await Promise.resolve();
    ctrl.abort();
    await expect(pending).rejects.toHaveProperty("name","AbortError");
    const previous=workspaceFetch(path,{method:"GET"},request);
    setActingAs("changed-account");
    await expect(previous).rejects.toHaveProperty("name","AbortError");
    expect(calls).toBe(2);
  } finally {setActingAs(original)}
});

test("a busy read reports one retry before sending the second attempt", async () => {
  const events: string[] = [];
  const send = async () => {
    events.push("send");
    return events.length === 1 ? busy() : new Response("ready");
  };
  const response = await workspaceFetch(path, {method:"GET"}, send, () => events.push("retrying"));
  expect(await response.text()).toBe("ready");
  expect(events).toEqual(["send", "retrying", "send"]);
});

test("writes and long retry delays do not show a retry notice", async () => {
  const events: string[] = [];
  for (const method of ["POST", "GET"]) {
    const result = await workspaceFetch(path, {method}, async () => busy(method === "GET" ? "30" : "1"),
      () => events.push("retrying"));
    expect(result.status).toBe(503);
  }
  expect(events).toEqual([]);
});
