import { expect, test } from "bun:test";
const { references, definitions } = require("./export-jira-filters.cjs");
const { pathFor } = require("./fetch-confluence-files.cjs");

test("Jira dependencies never promote a signed-in or unrelated definition into the release supplement", () => {
  const queue = new Set(references('filter = 10 OR filter = "20" OR FILTER=30 OR filter=40'));
  const records = {
    10: { status: 200, jql: "member query", shared: false },
    20: { status: 200, jql: "global query", shared: true },
    30: { status: 403 },
    40: { status: 200, jql: "unknown query" },
    50: { status: 200, jql: "unrelated query", shared: true },
  };
  expect(definitions({ id: "existing" }, records, queue, false)).toEqual({
    id: "existing",
    20: "global query",
  });
  expect(definitions({}, records, queue, true)).toEqual({
    10: "member query",
    20: "global query",
    40: "unknown query",
  });
});
test("download requests are confined to a single version of the expected page attachment", () => {
  const item = { id: "10", key: "cf-att-10-v3", page: "123", version: 3, type: "image/png", size: 128 };
  const path = "/download/attachments/123/test.png?version=3";
  const row = { page_id: 123, version_number: 3, media_type: item.type, file_size: 128, download_path: path };
  expect(pathFor(item, row)).toBe(path);
  for (const download_path of [
    "https://example.org" + path,
    path + "&version=4",
    path.replace("123", "124"),
    path.replace("=3", "=1"),
    "/login.action",
  ]) {
    expect(pathFor(item, { ...row, download_path })).toBeUndefined();
  }
  expect(pathFor({ ...item, key: "../file" }, row)).toBeUndefined();
});
