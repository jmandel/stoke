import { test, expect } from "bun:test";
import { pageComposition } from "./model";
import { pageInputs, parseSubmittedPage, submissionError } from "./submission";

const uri = "Composition/cf-123/_history/42";
const page = parseSubmittedPage(uri)!;
const old = {
  ...pageComposition({ id: page.id, title: "Original", space: "host", author: "author", sections: [] }),
  meta: { versionId: "42" },
};
test("only local Composition version URIs", () => {
  expect(page).toEqual({ id: "cf-123", version: "42", uri });
  for (const bad of [
    "../" + uri,
    uri + "?x=1",
    uri + "/..",
    uri + "#x",
    uri.replace("42", ".."),
    uri.replace("cf-123", "."),
    "Composition/a",
    "https://example.org/" + uri,
  ])
    expect(parseSubmittedPage(bad)).toBeUndefined();
});
test("resolve historical title and reject drafts, templates and missing versions", async () => {
  const task = pageInputs(page);
  expect(await submissionError(task, null, async (path) => (path === uri ? old : null))).toBeUndefined();
  expect(task.focus).toMatchObject({ display: "Original" });
  for (const invalid of [
    undefined,
    { ...old, status: "preliminary" },
    { ...old, meta: { versionId: "2" } },
    { ...old, type: { coding: [] } },
  ])
    expect(await submissionError(pageInputs(page), null, async () => invalid)).toBeTruthy();
});
test("an edit cannot silently detach, duplicate, add or retarget a submission", async () => {
  const before = pageInputs(page);
  const read = async () => {
    throw Error("immutable on edit");
  };
  expect(await submissionError(pageInputs(page), before, read)).toBeUndefined();
  expect(await submissionError({}, {}, read)).toBeUndefined();
  expect(await submissionError(before, {}, read)).toBeTruthy();
  for (const after of [
    {},
    { ...before, focus: null },
    { ...before, input: [...before.input, ...before.input] },
    pageInputs(parseSubmittedPage(uri + "1")!),
  ])
    expect(await submissionError(after, before, read)).toBeTruthy();
});
