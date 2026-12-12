import type { Page } from "../../src/wiki/model";
import { Link } from "../workspace";
import { viewPath } from "../issues/query";
export { Ballot } from "./Ballot";
export { Track } from "./Track";

// Only expose PSS records the author actually cited in this page.
export function PageReview({ page }: { page: Page }) {
  const keys = new Set<string>();
  function scan(sections: Page["sections"]) {
    for (const s of sections) {
      for (const match of s.markdown.matchAll(/\bPSS-\d+\b/g)) keys.add(match[0]);
      if (s.sections) scan(s.sections);
    }
  }
  scan(page.sections);
  if (!keys.size || keys.size > 100) return null;
  return keys.size === 1 ? (
    <Link to={"/browse/" + [...keys][0]}>{[...keys][0]}</Link>
  ) : (
    <Link to={viewPath("key IN (" + [...keys].join(", ") + ")")}>{keys.size} PSS issues</Link>
  );
}
