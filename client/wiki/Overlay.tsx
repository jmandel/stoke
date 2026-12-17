import React, { useEffect, useRef } from "react";
import { X } from "lucide-react";
export function Overlay({ heading, children, close, busy }: { busy?: boolean; heading: string; children: React.ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    el.querySelector<HTMLElement>("[data-initial]")?.focus();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={heading}
      aria-busy={busy}
      className="folio-pop"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header>
        <h2>{heading}</h2>
        <button type="button" className="icon-button" disabled={busy} onClick={close} aria-label="Close dialog">
          <X />
        </button>
      </header>
      {children}
    </dialog>
  );
}
