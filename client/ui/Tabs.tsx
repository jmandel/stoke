import React from "react";

export function Tabs({
  ariaLabel,
  className,
  children,
}: {
  ariaLabel: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <nav className={["ui-tabs", className].filter(Boolean).join(" ")} aria-label={ariaLabel}>
      {children}
    </nav>
  );
}
