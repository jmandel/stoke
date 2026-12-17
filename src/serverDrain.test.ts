import { expect, test } from "bun:test";
import { requestDrain } from "./serverDrain";

test("shutdown waits for admitted handlers, including a disconnected client's failed write", async () => {
  const gate = requestDrain();
  const saved = Promise.withResolvers<Response>();
  const failed = Promise.withResolvers<Response>();
  const write = gate.admit((ok: boolean) => ok ? saved.promise : failed.promise);
  const a = write(true), b = write(false);
  let done = false;
  const closing = gate.close();
  expect(gate.close()).toBe(closing);
  void closing.then(() => { done = true; });
  const refused = await write(true);
  expect(refused.status).toBe(503);
  expect(refused.headers.get("retry-after")).toBe("5");
  saved.resolve(new Response(null, { status: 201 }));
  expect((await a).status).toBe(201);
  expect(done).toBeFalse();
  failed.reject(Error("cancelled"));
  await expect(b).rejects.toThrow("cancelled");
  await closing;
  expect(done).toBeTrue();
});
