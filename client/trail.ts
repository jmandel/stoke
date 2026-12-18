import { useEffect } from "react";
import { recentViewKey } from "./filterParams";
import { useWorkspace } from "./workspace";

export type TrailItem = {
  title: string;
  href: string;
  detail: string;
  address?: string;
  at?: string;
  space?: string;
};

export function visits(me: string): TrailItem[] {
  try {
    return JSON.parse(sessionStorage.getItem("recent." + me) || "[]");
  } catch {
    return [];
  }
}

export function recentPaths(me: string, before?: number) {
  return visits(me)
    .filter((x) => !before || !x.at || Date.parse(x.at) < before)
    .map((x) => x.href.split("?")[0].replace(/\/edit$/, ""));
}

export function useTrail() {
  const href = useWorkspace((s) => s.href),
    path = useWorkspace((s) => s.path),
    me = useWorkspace((s) => s.me),
    spaces = useWorkspace((s) => s.spaces);
  useEffect(() => {
    if (!/^\/(s|t|pages|browse|forms|issues)\//.test(path) || path.endsWith("/new")) return;
    const record = () => {
      const heading = document.querySelector("main h1")?.textContent?.trim();
      const name = spaces.find((x) => "/s/" + x.key === path)?.name || heading;
      if (!name || name === "Loading…" || href !== useWorkspace.getState().href) return false;
      const detail = path.startsWith("/browse/")
        ? path.slice(8)
        : path.startsWith("/pages/")
          ? "Page"
          : path.startsWith("/s/")
            ? "Space"
            : "Issues";
      const current = recentViewKey(href);
      const list = [
        {
          title: name,
          href,
          space: useWorkspace.getState().activeSpace,
          address: location.pathname + location.search,
          detail,
          at: new Date().toISOString(),
        },
        ...visits(me).filter((x) => recentViewKey(x.href) !== current),
      ].slice(0, 15);
      try {
        sessionStorage.setItem("recent." + me, JSON.stringify(list));
      } catch {}
      return true;
    };
    const observer = new MutationObserver(() => {
      if (record()) observer.disconnect();
    });
    const timer = setTimeout(() => {
      if (!record()) observer.observe(document.querySelector("main")!, { childList: true, subtree: true });
    }, 350);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
    };
  }, [href, me, spaces]);
}
