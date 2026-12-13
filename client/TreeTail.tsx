import { useEffect, useRef } from "react";

// Tree labels wrap. Append a batch ahead of the reader so native layout,
// tab order and scroll anchoring continue to work at any font size.
export const TREE_BATCH = 40;
export function TreeTail({ extend, sidebar = false }: { extend: () => void; sidebar?: boolean }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (active && entries.some((e) => e.isIntersecting)) extend();
      },
      { root: el.closest(".branches"), rootMargin: "480px 0px" },
    );
    observer.observe(el);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [extend]);
  function more() {
    const parent = ref.current?.parentElement;
    const links = sidebar ? ".branch a" : ".directory-row a";
    const n = parent?.querySelectorAll(links).length ?? 0;
    extend();
    // A keyboard user explicitly requesting more pages should arrive at
    // the first new page, even if the button itself has gone away.
    requestAnimationFrame(() => parent?.querySelectorAll<HTMLAnchorElement>(links)[n]?.focus());
  }
  return (
    <button ref={ref} role={sidebar ? "treeitem" : undefined} className="button quiet" onClick={more}>
      Show more pages
    </button>
  );
}
