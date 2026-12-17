import React, { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, ExternalLink, Link2Off, Pencil, Check } from "lucide-react";
import type { Page } from "../../src/wiki/model";
import { pageLinksStored } from "../../src/blocks/model";
import { EXT } from "../../src/model";
import { linkDestination, type InsertionPoint } from "../../src/wiki/format";
import { updateLink, type EditorLink } from "../../src/wiki/editorLink";
import { useTree } from "../tree";
import { wikiHref } from "./prose";

export type LinkSelection = { link: EditorLink; point: InsertionPoint; anchor: DOMRect; edit: boolean };
export function LinkDetails({
  selection,
  page,
  close,
}: {
  selection: LinkSelection;
  page: Page;
  close: (focus: boolean) => void;
}) {
  const { link, point, anchor } = selection;
  const ref = useRef<HTMLDivElement>(null);
  const [edit, start] = useState(selection.edit);
  const [label, rename] = useState(link.label);
  const [error, fail] = useState("");
  const [copied, copy] = useState(false);
  const tree = useTree(link.href === undefined ? page.space : undefined);
  const href =
    link.href === undefined
      ? wikiHref(link.label, pageLinksStored(page.raw, EXT.link), (title) => {
          const matches = tree?.latest.filter((row) => row.title.toLowerCase() === title.toLowerCase());
          return matches?.length === 1 ? matches[0].id : undefined;
        })
      : linkDestination(link.href);
  const [url, change] = useState<string>();
  const target = url ?? link.href ?? href ?? "";
  useLayoutEffect(() => {
    const el = ref.current!;
    const vp = window.visualViewport;
    function position() {
      const top = (vp?.offsetTop ?? 0) + 8,
        bottom = top + (vp?.height ?? innerHeight) - 16;
      el.style.maxHeight = Math.max(0, bottom - top) + "px";
      const below = anchor.bottom + 6;
      const y = below + el.offsetHeight <= bottom ? below : anchor.top - el.offsetHeight - 6;
      el.style.top = Math.max(top, Math.min(y, bottom - el.offsetHeight)) + "px";
      el.style.left = Math.max(8, Math.min(anchor.left, innerWidth - el.offsetWidth - 8)) + "px";
    }
    function outside(e: Event) {
      if (!el.contains(e.target as Node)) close(false);
    }
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        close(true);
      } else if (!edit && !el.contains(e.target as Node) && e.key !== "Tab") close(false);
    }
    function scroll(e: Event) {
      if (!edit && !el.contains(e.target as Node)) close(false);
    }
    position();
    const observer = new ResizeObserver(position);
    observer.observe(el);
    vp?.addEventListener("resize", position);
    vp?.addEventListener("scroll", position);
    document.addEventListener("scroll", scroll, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      observer.disconnect();
      vp?.removeEventListener("resize", position);
      vp?.removeEventListener("scroll", position);
      document.removeEventListener("scroll", scroll, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [selection, edit]);
  function apply(source: string) {
    if (source !== link.source && !point.apply(source))
      return fail("This link changed. Close and reopen it to review the latest version.");
    close(true);
  }
  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-label={edit ? "Edit link" : "Link details"}
      className="folio-link-details"
    >
      {edit ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const source = updateLink(link, label, target);
            if (!source) return fail("Enter link text and a web address, email link or local path.");
            apply(source);
          }}
        >
          <label>
            Text
            <input
              className="input"
              autoFocus
              value={label}
              onChange={(e) => rename(e.target.value)}
              required
            />
          </label>
          <label>
            Link
            <input
              className="input"
              value={target}
              onChange={(e) => change(e.target.value)}
              spellCheck={false}
              autoCapitalize="off"
              required
            />
          </label>
          <div>
            <button type="button" className="button small" onClick={() => close(true)}>
              Cancel
            </button>
            <button type="submit" className="button small primary">
              Apply
            </button>
          </div>
        </form>
      ) : (
        <div className="folio-link-row">
          {href ? (
            <a title={href} href={href} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={15} />
              <span>{href}</span>
            </a>
          ) : (
            <span>Destination unavailable</span>
          )}
          {href && (
            <button
              className="icon-button"
              title={copied ? "Copied" : "Copy link"}
              aria-label="Copy link"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(new URL(href, location.href).href);
                  copy(true);
                } catch {
                  fail("Couldn’t copy. Select the address to copy it manually.");
                }
              }}
            >
              {copied ? <Check /> : <Copy />}
            </button>
          )}
          <button
            className="icon-button"
            title="Edit link"
            aria-label="Edit link"
            onClick={() => {
              fail("");
              start(true);
            }}
          >
            <Pencil />
          </button>
          <button
            className="icon-button"
            title="Remove link"
            aria-label="Remove link"
            onClick={() => apply(link.rawLabel)}
          >
            <Link2Off />
          </button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </div>,
    document.body,
  );
}
