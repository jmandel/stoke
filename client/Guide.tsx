import React, { useEffect, useRef, useState } from "react";
import { ArrowUpRight, BookOpen } from "lucide-react";
import { go } from "./workspace";
import { PageLoading } from "./PageLoading";
import { ReadFailure } from "./ReadFailure";
import type { RenderedGuide } from "../src/guide";

const NON_SPA_PREFIXES = ["/fhir/", "/llms.txt", "/llms-full.txt", "/reference", "/guide-shots/", "/auth/", "/api/"];

let cachedGuide: RenderedGuide | undefined;

function readEmbeddedGuide(): RenderedGuide | undefined {
  if (cachedGuide) return cachedGuide;
  const el = document.getElementById("stoke-guide-data");
  if (!el?.textContent) return undefined;
  try {
    cachedGuide = JSON.parse(el.textContent) as RenderedGuide;
    return cachedGuide;
  } catch {
    return undefined;
  }
}

export function Guide() {
  const [guide, setGuide] = useState<RenderedGuide | undefined>(() => readEmbeddedGuide());
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [activeId, setActiveId] = useState("");
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (guide) return;
    const ctrl = new AbortController();
    setError("");
    fetch("/api/guide", { headers: { accept: "application/json" }, signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as RenderedGuide;
      })
      .then((data) => {
        if (!ctrl.signal.aborted) {
          cachedGuide = data;
          setGuide(data);
        }
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : "Could not load guide");
      });
    return () => ctrl.abort();
  }, [guide, attempt]);

  useEffect(() => {
    if (!guide) return;
    const prevTitle = document.title;
    document.title = `${guide.title} · Stoke`;
    return () => {
      document.title = prevTitle;
    };
  }, [guide]);

  // Scroll to hash target on load if present.
  useEffect(() => {
    if (!guide || !location.hash) return;
    const targetId = decodeURIComponent(location.hash.slice(1));
    const el = document.getElementById(targetId);
    if (el) el.scrollIntoView({ behavior: "auto", block: "start" });
  }, [guide]);

  // Highlight active TOC heading while scrolling on desktop.
  useEffect(() => {
    if (!guide || !contentRef.current) return;
    const headings = [...contentRef.current.querySelectorAll<HTMLElement>("h2[id], h3[id]")].filter(
      (h) => h.id !== "contents",
    );
    if (!headings.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]?.target.id) setActiveId(visible[0].target.id);
      },
      { rootMargin: "-72px 0px -70% 0px", threshold: 0 },
    );
    for (const h of headings) observer.observe(h);
    return () => observer.disconnect();
  }, [guide]);

  if (error) {
    return (
      <article className="guide-page">
        <ReadFailure retry={() => setAttempt((n) => n + 1)}>Couldn’t load the User Guide ({error}).</ReadFailure>
      </article>
    );
  }
  if (!guide) return <PageLoading />;

  const handleContentClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const link = (e.target as Element).closest("a");
    if (!link) return;
    const rawHref = link.getAttribute("href") ?? "";
    if (!rawHref || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) return;
    if (rawHref.startsWith("#")) return;
    if (link.origin !== location.origin) return;
    if (NON_SPA_PREFIXES.some((p) => link.pathname === p || link.pathname.startsWith(p))) return;
    e.preventDefault();
    go(link.pathname + link.search + link.hash);
  };

  return (
    <article className="guide-page">
      <header className="guide-head">
        <div className="eyebrow">
          <BookOpen size={13} aria-hidden="true" /> Documentation &amp; Help
        </div>
        <div className="guide-head-row">
          <h1>{guide.title}</h1>
          <a
            className="button small guide-github-link"
            href={guide.githubUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            View on GitHub
            <ArrowUpRight size={14} aria-hidden="true" />
          </a>
        </div>
      </header>

      <div className="guide-layout">
        <aside className="guide-toc" aria-label="On this page">
          <div className="eyebrow">On this page</div>
          <nav>
            <ul>
              {guide.toc.map((item) => (
                <li key={item.id} className={`guide-toc-l${item.level}`}>
                  <a
                    href={`#${item.id}`}
                    aria-current={activeId === item.id ? "location" : undefined}
                  >
                    {item.text}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </aside>

        <div
          ref={contentRef}
          className="guide-content markdown"
          onClick={handleContentClick}
          dangerouslySetInnerHTML={{ __html: guide.html }}
        />
      </div>
    </article>
  );
}
