// Lightweight Masthead search shell: keeps discovery/query/scope code (~80 KB raw)
// out of the cold boot bundle until the user interacts with search or opens /find.
import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import { useWorkspace } from "../workspace";

const LazyQuickFind = lazy(() => import("./QuickFindFull").then((m) => ({ default: m.QuickFindFull })));

let activateSearch: (() => void) | undefined;
let fullLoaded = false;

export function focusFind() {
  if (fullLoaded) {
    void import("./QuickFindFull").then((m) => m.focusFind());
    return;
  }
  const field = document.querySelector<HTMLInputElement>("#global-find");
  if (field) field.focus({ preventScroll: true });
  activateSearch?.();
}

export function QuickFind() {
  const href = useWorkspace((s) => s.href);
  const activeSpace = useWorkspace((s) => s.activeSpace);
  const spaces = useWorkspace((s) => s.spaces);
  const [loaded, setLoaded] = useState(() => fullLoaded || href.startsWith("/find?"));
  const [wantFocus, setWantFocus] = useState(false);
  const draftRef = useRef("");

  useEffect(() => {
    if (href.startsWith("/find?") && !loaded) {
      fullLoaded = true;
      setLoaded(true);
    }
  }, [href, loaded]);

  useEffect(() => {
    activateSearch = () => {
      fullLoaded = true;
      setWantFocus(true);
      setLoaded(true);
    };
    return () => {
      activateSearch = undefined;
    };
  }, []);

  if (loaded) {
    return (
      <Suspense fallback={<SearchShell spaceName={spaces.find((s) => s.key === activeSpace)?.name} />}>
        <LazyQuickFind autoFocus={wantFocus} initialDraft={draftRef.current} />
      </Suspense>
    );
  }

  const home = spaces.find((s) => s.key === activeSpace);
  const activate = () => {
    fullLoaded = true;
    setWantFocus(true);
    setLoaded(true);
  };

  return (
    <SearchShell
      spaceName={home?.name}
      onFocus={activate}
      onInput={(v) => {
        draftRef.current = v;
        activate();
      }}
    />
  );
}

function SearchShell({
  spaceName,
  onFocus,
  onInput,
}: {
  spaceName?: string;
  onFocus?: () => void;
  onInput?: (v: string) => void;
}) {
  const isMac = typeof navigator !== "undefined" && navigator.platform.includes("Mac");
  return (
    <div className="mast-search" data-active={false}>
      <div className="quick-field" role="search" aria-label={spaceName ?? "Stoke"}>
        <div aria-hidden="true" className="location">
          <Search size={17} />
          <span>Search Stoke</span>
          <kbd>{isMac ? "⌘ K" : "Ctrl K"}</kbd>
        </div>
        <div className="scope-field">
          <div className="scope-text">
            <input
              id="global-find"
              type="text"
              role="combobox"
              aria-label="Search Stoke"
              aria-expanded={false}
              aria-controls="matches"
              aria-autocomplete="list"
              placeholder="Search…"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              enterKeyHint="search"
              spellCheck={false}
              aria-keyshortcuts="Control+k Meta+k Control+Space"
              onFocus={onFocus}
              onInput={(e) => onInput?.(e.currentTarget.value)}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
