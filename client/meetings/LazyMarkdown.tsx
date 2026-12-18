import React, { lazy, Suspense } from "react";

const InnerMarkdown = lazy(() => import("../Markdown").then((m) => ({ default: m.Markdown })));

export function LazyMarkdown({ text, className }: { text: string; className?: string }) {
  return (
    <Suspense fallback={<p className={className}>{text}</p>}>
      <InnerMarkdown text={text} className={className} />
    </Suspense>
  );
}
