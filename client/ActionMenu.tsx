import React, { useEffect } from "react";
import { Ellipsis } from "lucide-react";
export function ActionMenu({ children, label }: { children: React.ReactNode; label: string }) {
  const ref = React.useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) ref.current.open = false;
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("focusin", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("focusin", close);
    };
  }, []);
  return (
    <details
      ref={ref}
      className="an-more"
      onKeyDown={(e) => {
        if (e.key === "Escape" && e.currentTarget.open) {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.open = false;
          e.currentTarget.querySelector("summary")?.focus();
        }
      }}
    >
      <summary role="button" className="an-icon" aria-label={label} title={label}>
        <Ellipsis size={20} />
      </summary>
      <div
        onClick={(e) => {
          if ((e.target as Element).closest("a,button")) {
            ref.current!.open = false;
            ref.current!.querySelector("summary")?.focus();
          }
        }}
      >
        {children}
      </div>
    </details>
  );
}
