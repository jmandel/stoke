import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createGuideService, renderGuideMarkdown, serveGuideShot, serveHelpRedirect } from "./guide";

const ROOT = resolve(import.meta.dir, "..");
const SHOTS_DIR = resolve(ROOT, "docs/guide-shots");

describe("User Guide renderer and routes", () => {
  const guide = createGuideService({ rootDir: ROOT });

  test("renders docs/USER_GUIDE.md with working TOC anchors, rewritten screenshots, and structured diagrams", () => {
    const { guide: rendered } = guide.loadGuide();
    expect(rendered.title).toBe("Stoke User Guide");
    expect(rendered.toc.length).toBeGreaterThanOrEqual(8);
    expect(rendered.githubUrl).toContain("docs/USER_GUIDE.md");

    // Every TOC entry ID must exist as an element id in the rendered HTML.
    for (const item of rendered.toc) {
      expect(rendered.html).toContain(`id="${item.id}"`);
    }

    // All 8 embedded guide screenshots must be rewritten to /guide-shots/*.png and exist on disk.
    const imgSrcs = [...rendered.html.matchAll(/<img\s+[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    expect(imgSrcs.length).toBe(8);
    for (const src of imgSrcs) {
      expect(src.startsWith("/guide-shots/")).toBe(true);
      const file = src.slice("/guide-shots/".length);
      expect(existsSync(resolve(SHOTS_DIR, file))).toBe(true);
    }

    // Mermaid blocks render cleanly as structured workflow diagrams, not raw mermaid source.
    expect(rendered.html).toContain("guide-flow-linear");
    expect(rendered.html).toContain("guide-flow-graph");
    expect(rendered.html).not.toContain("flowchart LR");
  });

  test("GET /guide returns 200 HTML with rendered User Guide content and ETag 304 support", async () => {
    const htmlFor = () => ({
      html: "<!doctype html><html><head><title>Stoke</title></head><body><div id=\"root\"></div></body></html>",
    });
    const wrap = (main: string) => `<header class="masthead"></header><main>${main}</main>`;

    const res = guide.serveHtml(new Request("https://stoke.fhir.me/guide"), htmlFor, wrap);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const etag = res.headers.get("etag");
    expect(etag).toBeTruthy();

    const body = await res.text();
    expect(body).toContain("<title>Stoke User Guide · Stoke</title>");
    expect(body).toContain("Quick-Start: Stoke in 60 Seconds");
    expect(body).toContain("/guide-shots/02-meetings-agenda.png");
    expect(body).toContain("View on GitHub");
    expect(body).toContain('id="stoke-guide-data"');

    const cached = guide.serveHtml(
      new Request("https://stoke.fhir.me/guide", { headers: { "if-none-match": etag! } }),
      htmlFor,
      wrap,
    );
    expect(cached.status).toBe(304);
  });

  test("GET /help redirects cleanly to /guide", () => {
    const res = serveHelpRedirect(new Request("https://stoke.fhir.me/help"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/guide");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");

    const withQuery = serveHelpRedirect(new Request("https://stoke.fhir.me/help?from=nav"));
    expect(withQuery.status).toBe(302);
    expect(withQuery.headers.get("location")).toBe("/guide?from=nav");
  });

  test("GET /api/guide returns 200 JSON with rendered guide", async () => {
    const res = guide.serveApi(new Request("https://stoke.fhir.me/api/guide"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const data = (await res.json()) as { title: string; html: string; toc: unknown[]; githubUrl: string };
    expect(data.title).toBe("Stoke User Guide");
    expect(data.html).toContain("/guide-shots/01-home-or-spaces.png");
    expect(data.toc.length).toBeGreaterThan(5);
  });

  test("GET /guide-shots/02-meetings-agenda.png returns 200 image/png with nosniff", async () => {
    const res = guide.serveShot(new Request("https://stoke.fhir.me/guide-shots/02-meetings-agenda.png"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    const bytes = new Uint8Array(await res.arrayBuffer());
    // PNG magic signature: 89 50 4E 47
    expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test("rejects path traversal and non-PNG requests on /guide-shots/*", () => {
    const attacks = [
      "https://stoke.fhir.me/guide-shots/../server.ts",
      "https://stoke.fhir.me/guide-shots/%2e%2e/server.ts",
      "https://stoke.fhir.me/guide-shots/%2e%2e%2fserver.ts",
      "https://stoke.fhir.me/guide-shots/..%2fserver.ts",
      "https://stoke.fhir.me/guide-shots/..\\server.ts",
      "https://stoke.fhir.me/guide-shots/sub/02-meetings-agenda.png",
      "https://stoke.fhir.me/guide-shots/USER_GUIDE.md",
      "https://stoke.fhir.me/guide-shots/",
    ];
    for (const url of attacks) {
      const res = serveGuideShot(new Request(url), SHOTS_DIR);
      expect([400, 404]).toContain(res.status);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }

    const missing = serveGuideShot(new Request("https://stoke.fhir.me/guide-shots/does-not-exist.png"), SHOTS_DIR);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("renderGuideMarkdown escapes untrusted HTML and falls back gracefully on unknown mermaid types", () => {
    const out = renderGuideMarkdown("# Title\n\n<script>alert(1)</script>\n\n```mermaid\nsequenceDiagram\nA->>B: hi\n```");
    expect(out.html).not.toContain("<script>");
    expect(out.html).toContain("sequenceDiagram");
    expect(out.html).toContain("guide-code");
  });
});
