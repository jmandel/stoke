// Directory lookups may contain a pasted address or phone number. Avoid
// treating a year, issue key or ISO date as a phone number.
export function contactQuery(text: string) {
  const normalized = text.normalize("NFKC");
  return /@|(?:^|[^\p{L}\p{N}-])(?:\+\s*)?(?:\p{Nd}[\s().-]*){7}/u.test(
    normalized.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ""),
  );
}

export function filterPath(href: string, values: Record<string, string>) {
  const url = new URL(href, "https://stoke.invalid");
  for (const [key, value] of Object.entries(values)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  return url.pathname + url.search + url.hash;
}

// Keep the most recent refinement of each wiki page or directory in Home.
// Preserve explicit historical revisions and separate editing sessions.
export function recentViewKey(href: string) {
  const [path, query] = href.split("?", 2);
  if (/^\/pages\/[^/]+$/.test(path)) {
    const version = new URLSearchParams(query).get("version");
    return version ? path + "?version=" + encodeURIComponent(version) : path;
  }
  return /^\/s\/[^/]+\/(pages|templates)$/.test(path) ? path : href;
}
