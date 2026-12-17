import { useLayoutEffect, useRef, type MouseEvent } from "react";
import { useChrome, useWorkspace } from "./workspace";

// Only an opaque visit key goes into history. Re-find the same link in
// freshly loaded results, never a row number or a cached issue.
const visits = new Map<string, { href: string; top: number }>();
useWorkspace.subscribe((next, prev) => {
  if (next.me !== prev.me) visits.clear();
});

export function useProfileVisit() {
  const ref = useRef<HTMLElement>(null);
  function remember(event: MouseEvent) {
    const link = (event.target as Element).closest("a");
    if (!link || link.target || link.origin !== location.origin || event.defaultPrevented ||
        event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const profileVisit = crypto.randomUUID();
    visits.delete(history.state?.profileVisit);
    visits.set(profileVisit, { href: link.href, top: link.getBoundingClientRect().top });
    if (visits.size > 30) visits.delete(visits.keys().next().value!);
    history.replaceState({ ...history.state, profileVisit }, "");
  }
  useLayoutEffect(() => {
    const place = visits.get(history.state?.profileVisit);
    const article = ref.current;
    if (!place || !article) return;

    // Roles, recent pages and issue rows arrive independently. Follow the
    // anchor through layout changes until the visitor takes over.
    const controller = new AbortController();
    const observer = new ResizeObserver(() => {
      const hit = Array.from(article.querySelectorAll("a")).find(a => a.href === place.href);
      if (useChrome.getState().layer || (document.activeElement !== document.body && document.activeElement !== hit))
        return stop();
      if (!hit) return;
      hit.focus({ preventScroll: true });
      const offset = Math.min(place.top, Math.max(0, innerHeight - hit.offsetHeight));
      window.scrollBy(0, hit.getBoundingClientRect().top - offset);
    });
    const timeout = window.setTimeout(stop, 10000);
    function stop() {
      observer.disconnect();
      controller.abort();
      clearTimeout(timeout);
    }
    for (const type of ["pointerdown", "keydown", "wheel", "touchstart"])
      window.addEventListener(type, stop, { capture: true, passive: true, signal: controller.signal });
    observer.observe(article);
    return stop;
  }, []);
  return { ref, onClickCapture: remember };
}
