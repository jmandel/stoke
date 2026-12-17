import type { ReactNode } from "react";

export function ReadFailure({ children, retry }: { children: ReactNode; retry: () => void }) {
  return (
    <div className="muted" role="alert">
      {children}{" "}
      <button type="button" className="button small" onClick={retry}>Retry</button>
    </div>
  );
}
