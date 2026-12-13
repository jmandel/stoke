import { expect, test } from "bun:test";
import { commToComment } from "../model";
import { CS_WIKI } from "./model";
import { locate, quoteExtensions, threads, validateThread } from "./threads";
const q = { version: "Composition/one/_history/2", exact: "key", prefix: "red ", suffix: " end" };
const root = {
  id: "root",
  partOf: [{ reference: "Composition/one" }],
  status: "completed",
  extension: quoteExtensions(q),
};
const reply = { status: "completed", partOf: root.partOf, inResponseTo: [{ reference: "Communication/root" }] };
test("match an edited passage conservatively and never choose a tied occurrence", () => {
  expect(locate("the key", q)).toBe(4);
  expect(locate("key red key end", q)).toBe(8);
  expect(locate("red key end red key end", q)).toBeUndefined();
  expect(locate("not here", q)).toBeUndefined();
});
test("validate original edition and prevent replies crossing pages or nesting under a reply", async () => {
  const read = async (path: string) =>
    path === q.version ? { status: "final" } : path === "Communication/root" ? root : undefined;
  expect(await validateThread(root, read)).toBeUndefined();
  expect(await validateThread(reply, read)).toBeUndefined();
  expect(await validateThread({ ...root, partOf: [{ reference: "Composition/two" }] }, read)).toBeTruthy();
  expect(await validateThread({ ...reply, partOf: [{ reference: "Composition/two" }] }, read)).toBeTruthy();
  expect(await validateThread(reply, async () => reply)).toBeTruthy();
  expect(await validateThread(root, async () => ({ status: "preliminary" }))).toBeTruthy();
  expect(await validateThread({ ...reply, inResponseTo: [] }, read, reply)).toBeTruthy();
});
test("chronological resolution history survives newest-first delivery and edits", () => {
  const decision = (id: string, code: string) =>
    commToComment({
      ...reply,
      id,
      sent: "2026-03-0" + id + "T09:01:00Z",
      category: [{ coding: [{ system: CS_WIKI, code }] }],
    });
  const resolved = decision("2", "thread-resolved"),
    reopened = decision("3", "thread-reopened");
  const comment = commToComment(root);
  expect(threads([resolved, comment])[0].resolved).toBe(true);
  expect(threads([reopened, resolved, comment])[0]).toMatchObject({
    resolved: false,
    quote: q,
    replies: [resolved, reopened],
  });
});
