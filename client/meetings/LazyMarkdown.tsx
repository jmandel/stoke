import React from "react";
import { Markdown } from "../Markdown";

export function LazyMarkdown({ text, className }: { text: string; className?: string }) {
  return <Markdown text={text} className={className} />;
}
