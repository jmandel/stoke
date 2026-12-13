import React from "react";
import type { Progress } from "./chartEngine";

export const engine = "/analytics/engine-v1/engine.js?progress=2";
export const initialProgress: Progress = { phase: "Loading the analytics engine", received: 0, complete: 0 };
export function AnalyticsLoading({ progress, files }: { progress: Progress; files: { bytes?: number }[] }) {
  const [seconds, elapsed] = React.useState(0);
  React.useEffect(() => {
    const start = performance.now();
    const timer = window.setInterval(() => elapsed(Math.floor((performance.now() - start) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const total = files.reduce((n, f) => n + (f.bytes || 0), 0);
  const { phase, received, complete } = progress;
  const mb = (n: number) => (n / 1e6).toFixed(1);
  const done = complete === files.length;
  return (
    <div className="an-loading">
      <strong role="status">
        <span aria-hidden="true" className="spinner" />
        {phase}…
        <small aria-hidden="true">{seconds}s</small>
      </strong>
      <div>
        <span>
          Parquet · {complete} of {files.length} {files.length === 1 ? "file" : "files"} ready
        </span>
        {total > 0 && <span>{done ? mb(total) : mb(received) + " / " + mb(total)} MB</span>}
      </div>
      {total > 0 && <progress aria-label="Parquet bytes loaded" value={received} max={total} />}
    </div>
  );
}
