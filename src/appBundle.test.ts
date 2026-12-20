import { expect, test } from "bun:test";
import { brotliDecompressSync } from "node:zlib";
import { accountResponses, appBundle, pickEncoding } from "./appBundle";

test("pickEncoding: brotli, else gzip, else identity; q=0 refuses", () => {
  expect(pickEncoding("gzip, deflate, br, zstd")).toBe("br");
  expect(pickEncoding("gzip, deflate")).toBe("gzip");
  expect(pickEncoding("br;q=0, gzip;q=0.5")).toBe("gzip");
  expect(pickEncoding("*")).toBe("gzip");
  expect(pickEncoding("identity")).toBe("identity");
  expect(pickEncoding(null)).toBe("identity");
  expect(pickEncoding("gzip;q=0")).toBe("identity");
});

test("do not fall back to gzip when only Brotli is allowed", () => {
  expect(pickEncoding("br", false)).toBe("identity");
  expect(pickEncoding("br, gzip", false)).toBe("gzip");
  expect(pickEncoding("gzip;q=0, *", false)).toBe("identity");
});

test("the account list revalidates by representation and capabilities, including on compressed requests", async () => {
  const serve = accountResponses({"x-stoke-scoped":"1"});
  const json = '[{"id":"u-one","name":"First"}]';
  const url = "https://example.org/fhir/Practitioner/$directory";
  const response = serve(new Request(url,{headers:{"accept-encoding":"gzip"}}),json);
  expect(response.headers.get("cache-control")).toBe("private, no-cache");
  for (const field of ["cookie", "authorization", "x-stoke-acting-as", "accept-encoding"]) {
    expect(response.headers.get("vary")?.toLowerCase()).toContain(field);
  }
  expect(response.headers.get("content-encoding")).toBe("gzip");
  expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await response.arrayBuffer())))).toBe(json);

  const tag = response.headers.get("etag")!;
  const conditional = new Request(url,{headers:{"if-none-match":tag}});
  const cached = serve(conditional,json);
  expect(cached.status).toBe(304);
  expect(cached.headers.get("x-stoke-scoped")).toBe("1");
  expect(cached.body).toBeNull();
  expect(accountResponses({})(conditional,json).status).toBe(200);
  const changed = serve(conditional, "[]");
  expect(changed.status).toBe(200);
  expect(changed.headers.get("etag")).not.toBe(tag);
  expect(await changed.text()).toBe("[]");
});

test("all production routes return the same bytes before and after compression", async () => {
  const shell = await appBundle(import.meta.dir + "/../index.html");
  const page = "/browse/FHIR-1234";
  const routes: [string, (req: Request) => Response][] = [[page, shell.index], ...Object.entries(shell.routes)];
  expect(routes.length).toBeGreaterThan(1);
  const request = (path: string, encoding: string) =>
    new Request("https://example.org" + path, {headers: {"accept-encoding": encoding}});
  const early = routes.map(([path, respond]) => respond(request(path, "br, gzip")));
  await shell.ready;
  const core = routes.find(([path]) => path.startsWith("/css-core-"))!;
  const css = await core[1](request(core[0], "identity")).text();
  for (const selector of [".iq-form fieldset", ".iq-question", ".iq-control", ".iq-group-fields"]) {
    expect(css).toContain(selector);
  }
  for (const [i, [path, respond]] of routes.entries()) {
    const raw = respond(request(path, "identity"));
    const bytes = new Uint8Array(await raw.arrayBuffer());
    expect(bytes.length).toBeGreaterThan(0);
    expect(raw.headers.get("cache-control")).toBe(path === page ? "no-cache" : "public, max-age=31536000, immutable");
    for (const response of [early[i], respond(request(path, "gzip")), respond(request(path, "br"))]) {
      const encoding = response.headers.get("content-encoding");
      expect(encoding).toMatch(/^(br|gzip)$/);
      const encoded = new Uint8Array(await response.arrayBuffer());
      const decoded = encoding === "br" ? brotliDecompressSync(encoded) : Bun.gunzipSync(encoded);
      expect(Buffer.compare(decoded, bytes)).toBe(0);
      expect(response.headers.get("etag")).toBe(raw.headers.get("etag"));
      expect(response.headers.get("vary")).toContain("Accept-Encoding");
    }
    expect(respond(request(path, "br")).headers.get("content-encoding")).toBe("br");
  }
});
