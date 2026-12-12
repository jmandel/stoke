import { expect, test } from "bun:test";
import { binaryProxy } from "./server";
import { pageComposition } from "../wiki/model";

const contentType = "application/octet-stream";
const payload = Buffer.from("a,b\n1,2\n").toString("base64");
const page = pageComposition({ id: "minutes", title: "Weekly call", space: "group", sections: [] });
const read = async (path: string) => {
  if (path === "Task/test") return { resourceType: "Task", id: "test" };
  if (path === "Composition/minutes") return page;
  if (path === "Group/test") return { resourceType: "Group", id: "test" };
  if (path.startsWith("Provenance?target=Binary/file&"))
    return {
      entry: [
        {
          resource: {
            activity: { coding: [{ code: "CREATE" }] },
            agent: [{ type: { coding: [{ code: "author" }] }, who: { reference: "Practitioner/user" } }],
          },
        },
      ],
    };
};
const proxy = (upstream = "") => binaryProxy({ upstream, read, deny: (status, message) => Error(status + " " + message) });
const create = (reference: string, type = contentType, data = payload) => ({
  method: "POST" as const,
  type: "Binary",
  resource: { resourceType: "Binary", contentType: type, data, securityContext: { reference }, id: "client-id" },
});

test("Files require an existing page or issue. The proxy rebuilds the body.", async () => {
  const b = proxy();
  for (const reference of ["Task/test", "Composition/minutes"]) {
    const file = create(reference);
    await b.rule(file, "user");
    expect<unknown>(file.resource).toEqual({ resourceType: "Binary", contentType, data: payload, securityContext: { reference } });
  }
  for (const reference of ["Task/missing", "Group/test", "Composition/unknown"])
    await expect(b.rule(create(reference), "user")).rejects.toThrow("422");
  await expect(b.rule(create("Task/test", "text/plain"), "user")).rejects.toThrow("415");
  await expect(b.rule(create("Task/test", "image/png"), "user")).rejects.toThrow("415");
  await expect(b.rule(create("Task/test", contentType, "broken encoding"), "user")).rejects.toThrow("400");
  expect(await b.isUploader("file", "user")).toBe(true);
  expect(await b.isUploader("file", "another")).toBe(false);
  expect(await b.isUploader("unknown", "user")).toBe(false);
});

test("Downloaded files never render inline, even with valid image bytes", async () => {
  const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");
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
    expect(response?.headers.get("content-security-policy")).toContain("sandbox");
    expect(Buffer.from(await response!.arrayBuffer()).toString("base64")).toBe(data);
    const image = await b.serve(request, "Binary/png");
    expect(image?.headers.get("content-disposition")).toBe("inline");
    expect(image?.headers.get("content-type")).toBe("image/png");
  } finally {
    upstream.stop(true);
  }
});
