// The former MediaWiki used a global title namespace. Confluence space keys
// cannot break a tie, even when the referring page belongs to one candidate.
type ImportedPage = {
  id: string | number;
  title: string;
  space?: { key: string };
};

function wikiUrl(href: string): URL | undefined {
  const raw = href.trim().replace(/&amp;/gi, "&");
  if (!/^(?:https?:)?\/\/(?:www\.)?wiki\.hl7\.org(?:[/?#]|$)/i.test(raw)) return;
  try {
    return new URL(raw, "https://wiki.hl7.org");
  } catch {
    return;
  }
}

/** Includes unresolved links such as files, edit actions and categories. */
export const isLegacyWiki = (url: string): boolean => !!wikiUrl(url);

const normalize = (s: string) => s.normalize("NFC").replace(/[\s_]+/g, " ").trim().toLowerCase();

function articleTitle(href: string): string | undefined {
  const url = wikiUrl(href);
  if (!url) return;
  const { pathname, searchParams } = url;
  let title: string;
  if (/^\/(?:w\/)?index\.php$/i.test(pathname)) {
    // Don't change the meaning of edit controls, revision links, redlinks, etc.
    if (searchParams.size !== 1 || !searchParams.has("title")) return;
    title = searchParams.get("title")!;
  } else {
    if (url.search || /^\/(?:w|images|index\.php)(?:\/|$)/i.test(pathname)) return;
    try { title = decodeURIComponent(pathname.slice(1)); } catch { return; }
  }
  const key = normalize(title);
  // A generic one-word title can be unique by accident in a partial import.
  // Keep punctuation intact. A colon is valid in article names such as eLTSS.
  if (!key.includes(" ") || key.includes("\uFFFD") || /^(?:file|image|category|template|special|media|user|mediawiki|help|talk|project|portal|module|wiki)(?: talk)?\s*:/.test(key)) return;
  return key;
}

/** Resolve article links to the imported page, without assuming its headings
 * still use MediaWiki fragment IDs. Never guess a successor by partial title. */
export function createLegacyWikiResolver(pages: Iterable<ImportedPage>): (url: string) => string | undefined {
  const byTitle = new Map<string, string | null>();
  for (const page of pages) {
    const id = String(page.id);
    if (!/^\d+$/.test(id) || !page.title) continue;
    const key = normalize(page.title);
    // In the December export this is a WG-specific list in SEC, not the
    // general event index referenced from the old wiki.
    if (key === "fhir connectathons" && page.space?.key.toUpperCase() !== "FHIR") {
      byTitle.set(key, null);
      continue;
    }
    const previous = byTitle.get(key);
    byTitle.set(key, previous === undefined || previous === id ? id : null);
  }
  return (url) => {
    const key = articleTitle(url);
    const id = key && byTitle.get(key);
    return id ? `/pages/cf-${id}` : undefined;
  };
}
