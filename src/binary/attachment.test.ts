import { expect, test } from "bun:test";
import { binaryProxy } from "./server";
import { pageComposition } from "../wiki/model";

const contentType = "application/octet-stream";
const payload = Buffer.from("a,b\n1,2\n").toString("base64");
const page = pageComposition({
  id: "minutes",
  title: "Weekly call",
  space: "group",
  sections: [],
});
const read = async (path: string) => {
  if (path === "Task/test") return { resourceType: "Task", id: "test" };
  if (path === "Composition/minutes") return page;
  if (path === "Group/test") return { resourceType: "Group", id: "test" };
  if (path.startsWith("Provenance?target=Binary/file&"))
    return pageOf([proof()]);
};
const author = (id: string) => ({
  type: {
    coding: [
      {
        system:
          "http://terminology.hl7.org/CodeSystem/provenance-participant-type",
        code: "author",
      },
    ],
  },
  who: { reference: "Practitioner/" + id },
});
const proof = (id = "user", version = "1", code = "CREATE") => ({
  resourceType: "Provenance",
  target: [{ reference: "Binary/file/_history/" + version }],
  activity: {
    coding: [
      {
        system: "http://terminology.hl7.org/CodeSystem/v3-DataOperation",
        code,
      },
    ],
  },
  agent: [author(id)],
});
const pageOf = (rows: unknown[], next?: string) => ({
  resourceType: "Bundle",
  type: "searchset",
  entry: rows.map((resource) => ({ resource })),
  link: next ? [{ relation: "next", url: next }] : [],
});
const proxy = (upstream = "") =>
  binaryProxy({
    upstream,
    read,
    deny: (status, message) => Error(status + " " + message),
  });
const create = (reference: string, type = contentType, data = payload) => ({
  method: "POST" as const,
  type: "Binary",
  resource: {
    resourceType: "Binary",
    contentType: type,
    data,
    securityContext: { reference },
    id: "client-id",
  },
});

test("Files require an existing page or issue. The proxy rebuilds the body.", async () => {
  const b = proxy();
  for (const reference of ["Task/test", "Composition/minutes"]) {
    const file = create(reference);
    await b.rule(file, "user");
    expect<unknown>(file.resource).toEqual({
      resourceType: "Binary",
      contentType,
      data: payload,
      securityContext: { reference },
    });
  }
  for (const reference of ["Task/missing", "Group/test", "Composition/unknown"])
    await expect(b.rule(create(reference), "user")).rejects.toThrow("422");
  await expect(
    b.rule(create("Task/test", "text/plain"), "user"),
  ).rejects.toThrow("415");
  await expect(
    b.rule(create("Task/test", "image/png"), "user"),
  ).rejects.toThrow("415");
  await expect(
    b.rule(create("Task/test", contentType, "broken encoding"), "user"),
  ).rejects.toThrow("400");
  expect(await b.isUploader("file", "user", "1")).toBe(true);
  expect(await b.isUploader("file", "another", "1")).toBe(false);
  expect(await b.isUploader("unknown", "user", "1")).toBe(false);
});

test("Downloaded files never render inline, even with valid image bytes", async () => {
  const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString(
    "base64",
  );
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const type = req.url.endsWith("/png") ? "image/png" : contentType;
      return Response.json({ resourceType: "Binary", data, contentType: type });
    },
  });
  try {
    const b = proxy("http://127.0.0.1:" + upstream.port);
    const request = new Request("http://localhost/fhir/Binary/one");
    const response = await b.serve(request, "Binary/one");
    expect(response?.headers.get("content-type")).toBe(contentType);
    expect(response?.headers.get("content-disposition")).toBe("attachment");
    expect(response?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response?.headers.get("content-security-policy")).toContain(
      "sandbox",
    );
    expect(Buffer.from(await response!.arrayBuffer()).toString("base64")).toBe(
      data,
    );
    const image = await b.serve(request, "Binary/png");
    expect(image?.headers.get("content-disposition")).toBe("inline");
    expect(image?.headers.get("content-type")).toBe("image/png");
  } finally {
    upstream.stop(true);
  }
});

test("upload ownership requires one exact CREATE and a complete search", async () => {
  const upstream = "http://localhost/fhir";
  const next = upstream + "/Provenance?_cursor=second";
  const check = (first: unknown, second?: unknown) =>
    binaryProxy({
      upstream,
      deny: (status) => Error(String(status)),
      read: async (path) =>
        path === "Provenance?_cursor=second" ? second : first,
    });
  const update = proof("user", "1", "UPDATE");
  const unrelated = Array(23).fill(update);
  const good = check(
    pageOf(unrelated, next),
    pageOf([proof(), proof("other", "1", "DELETE")]),
  );
  expect(await good.isUploader("file", "user", "1")).toBe(true);
  expect(await good.isUploader("file", "user", undefined)).toBe(false);
  const remove = {
    method: "DELETE" as const,
    type: "Binary",
    id: "file",
    current: {
      meta: { versionId: "1", lastUpdated: new Date().toISOString() },
    },
  };
  await good.rule(remove, "user");
  for (const b of [
    check(pageOf([])),
    check(pageOf([update])),
    check(pageOf([proof("user", "2")])),
    check(pageOf([{ ...proof(), target: [{ reference: "Binary/file" }] }])),
    check(
      pageOf([
        {
          ...proof(),
          activity: { coding: [{ system: "other", code: "CREATE" }] },
        },
      ]),
    ),
    check(pageOf([{ ...proof(), agent: [author("user"), author("other")] }])),
    check(
      pageOf([
        {
          ...proof(),
          agent: [
            { ...author("user"), type: { coding: [{ code: "author" }] } },
          ],
        },
      ]),
    ),
    check(pageOf([proof()], next), pageOf([proof("other")])),
    check(pageOf([proof()], next)),
    check(pageOf([proof()], next), pageOf([], next)),
    check(
      pageOf([proof()], "https://example.org/fhir/Provenance?_cursor=next"),
    ),
  ]) {
    expect(await b.isUploader("file", "user", "1")).toBe(false);
    await expect(b.rule(remove, "user")).rejects.toThrow("403");
  }
});
