import { useSyncExternalStore } from "react";

const subs = new Set<() => void>();
window.addEventListener("popstate", () => subs.forEach((f) => f()));

export function navigate(to: string, replace = false) {
  if (to === location.pathname + location.search) return;
  history[replace ? "replaceState" : "pushState"](null, "", to);
  subs.forEach((f) => f());
  if (!replace) window.scrollTo(0, 0);
}

export function useLocation() {
  const href = useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => location.pathname + location.search);
  const url = new URL(href, location.origin);
  return { path: url.pathname, query: url.searchParams, href };
}

/** Set or clear one query parameter without adding a history entry for every keystroke. */
export function setQuery(key: string, value: string | undefined, replace = true) {
  const url = new URL(location.href);
  if (value) url.searchParams.set(key, value);
  else url.searchParams.delete(key);
  navigate(url.pathname + url.search, replace);
}

export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").filter(Boolean);
  const s = path.split("/").filter(Boolean);
  if (p.length !== s.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) out[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return out;
}

export function Link({ to, children, className, onClick, title, style, "aria-current": current }: { to: string; children: any; className?: string; onClick?: () => void; title?: string; style?: Record<string, string | number>; "aria-current"?: "page" | boolean | undefined }) {
  return (
    <a href={to} className={className} title={title} style={style} aria-current={current}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        onClick?.();
        navigate(to);
      }}>
      {children}
    </a>
  );
}
