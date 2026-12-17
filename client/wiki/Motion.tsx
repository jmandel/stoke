import { createContext, useContext, useEffect, useRef } from "react";
import { Link2 } from "lucide-react";
import { motionPath, type Motion } from "../../src/wiki/motion";
import { Link, notify } from "../workspace";
import { viewPath } from "../issues/query";

export const PublishedMotions = createContext<{ page: string; version: string; ids: string[] } | null>(null);
export function MotionRead({ motion: m }: { motion: Motion }) {
  const published = useContext(PublishedMotions);
  const unique = published?.ids.filter((x) => x === m.id).length === 1;
  const target = published && unique && new URLSearchParams(location.search).get("motion") === m.id;
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (target) ref.current?.scrollIntoView({ block: "center" });
  }, [target]);
  function copy() {
    if (!published || !unique) return;
    navigator.clipboard.writeText(location.origin + motionPath(published.page, published.version, m.id)).then(
      () => notify("Copied motion · version " + published.version),
      () => notify("Could not copy link", "error"),
    );
  }
  return (
    <section aria-label="Motion" ref={ref} className={"recorded-motion" + (target ? " targeted" : "")}>
      <div className="flex">
        <strong>Motion · {m.outcome}</strong>
        {published &&
          (unique ? (
            <button className="button quiet small push" onClick={copy}>
              <Link2 size={15} />
              Copy motion link
            </button>
          ) : (
            <small>Duplicate motion ID. Give each motion its own ID in Markdown mode.</small>
          ))}
      </div>
      <div className="motion-question">{m.question}</div>
      {(m.moved || m.seconded) && (
        <div>
          {[m.moved && "Moved by " + m.moved, m.seconded && "Seconded by " + m.seconded].filter(Boolean).join(" · ")}
        </div>
      )}
      {m.tally && (
        <div className="motion-tally">
          <b>{m.tally[0]}</b> for · <b>{m.tally[1]}</b> against · <b>{m.tally[2]}</b> abstaining
        </div>
      )}
      {m.issues.length > 0 && (
        <div className="flex">
          <b>Included</b>
          {m.issues.map((k) => (
            <Link key={k} to={"/browse/" + k}>
              {k}
            </Link>
          ))}
          {m.issues.length > 1 && <Link to={viewPath("key IN (" + m.issues.join(", ") + ")")}>Open in Issues</Link>}
        </div>
      )}
      {m.withdrawn.length > 0 && (
        <div className="flex">
          <b>Withdrawn</b>
          {m.withdrawn.map((k) => (
            <Link key={k} to={"/browse/" + k}>
              {k}
            </Link>
          ))}
        </div>
      )}
    </section>
  );
}
