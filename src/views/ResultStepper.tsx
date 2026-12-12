import React, { useEffect } from "react";
import { setQuery } from "../router";
import { Icon } from "../ui";
import type { Issue } from "../model";

type ResultSet = { keys: string[]; ids: string[]; offset: number; total?: number };

// Store only the visible page of keys on this browser history entry. A live
// update may re-order the underlying queue while someone is reading it.
export function openResult(i: Issue, rows: Issue[], offset: number, total?: number) {
  const results: ResultSet = { keys: rows.map((r) => r.key), ids: rows.map((r) => r.id), offset, total };
  const { scrollX, scrollY } = window;
  setQuery("selectedIssue", i.key, false);
  history.replaceState({ ...history.state, results }, "");
  window.scrollTo(scrollX, scrollY);
}

export function closeResult(issueKey: string) {
  const set: ResultSet | undefined = history.state?.results;
  if (!set) {
    setQuery("selectedIssue", undefined, true);
    return;
  }
  const id = set.ids[set.keys.indexOf(issueKey)];
  window.addEventListener(
    "popstate",
    () =>
      requestAnimationFrame(() => {
        if (id) document.querySelector<HTMLElement>('[data-issue-id="' + CSS.escape(id) + '"]')?.focus();
      }),
    { once: true }
  );
  history.back();
}

export function ResultStepper({ issueKey }: { issueKey: string }) {
  const result: ResultSet | undefined = history.state?.results;
  const index = result?.keys.indexOf(issueKey) ?? -1;
  function move(delta: number) {
    const key = result?.keys[index + delta];
    if (key) {
      setQuery("selectedIssue", key, true);
      history.replaceState({ ...history.state, results: result }, "");
    }
  }
  useEffect(() => {
    if (!result || index === -1) return;
    function onKey(e: KeyboardEvent) {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || !["ArrowUp", "ArrowDown"].includes(e.key)) return;
      if (!document.querySelector(".issue-modal:not([inert]) .result-stepper") || document.querySelector(".popover")) return;
      e.preventDefault();
      move(e.key === "ArrowUp" ? -1 : 1);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [issueKey]);
  if (!result || index < 0) return null;
  return (
    <nav className="result-stepper" aria-label="Results on this page">
      <button className="link-btn" onClick={() => closeResult(issueKey)}>
        <Icon name="left" size={13} /> Back to results
      </button>
      <span className="grow" />
      <span className="muted small" aria-live="polite">
        Result {result.offset + index + 1}
        {result.total != null && " of " + result.total.toLocaleString()}
      </span>
      <button className="btn btn-sm" disabled={!index} onClick={() => move(-1)} aria-label="Previous result" title="Previous on page (Alt + ↑)">
        <Icon name="left" size={13} />
      </button>
      <button
        className="btn btn-sm"
        disabled={index === result.keys.length - 1}
        onClick={() => move(1)}
        aria-label="Next result"
        title="Next on page (Alt + ↓)"
      >
        <Icon name="right" size={13} />
      </button>
      <a href={"/browse/" + issueKey} className="icon-btn" target="_blank" rel="noreferrer" title="Open in new tab" aria-label="Open in new tab">
        <Icon name="external" />
      </a>
    </nav>
  );
}
