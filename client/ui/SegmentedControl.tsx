import React from "react";

export interface SegmentOption<T extends string = string> {
  id: T;
  label: React.ReactNode;
  count?: number;
  title?: string;
}

export function SegmentedControl<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  className,
}: {
  ariaLabel: string;
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (next: T) => void;
  className?: string;
}) {
  return (
    <div className={["ui-segments", className].filter(Boolean).join(" ")} role="group" aria-label={ariaLabel}>
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          title={opt.title}
          aria-pressed={value === opt.id}
          onClick={() => onChange(opt.id)}
        >
          {opt.label}
          {typeof opt.count === "number" && <small className="mono">{opt.count}</small>}
        </button>
      ))}
    </div>
  );
}
