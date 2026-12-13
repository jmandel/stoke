import { useState } from "react";
import { compositionToPage, isPageResource, sectionsToMarkdown } from "../../src/wiki/model";
import { motions, motionPath, type Motion } from "../../src/wiki/motion";
import { read } from "../api";
import { Link } from "../workspace";

type Evidence = { motion: Motion; day?: string; title: string; url: string };
export async function loadMotion(value: string, key: string): Promise<Evidence> {
  const url = new URL(value, location.origin);
  const page = /^\/pages\/([a-z0-9.-]{1,64})$/i.exec(url.pathname)?.[1];
  const version = url.searchParams.get("version"),
    id = url.searchParams.get("motion");
  if (url.origin !== location.origin || !page || !version || !/^\d+$/.test(version) || !id)
    throw Error("Paste a link copied from a published motion on this site.");
  const raw = await read("Composition/" + page + "/_history/" + version);
  if (
    !isPageResource(raw) ||
    raw.id !== page ||
    raw.meta?.versionId !== version ||
    !["final", "amended"].includes(raw.status)
  )
    throw Error("Published minutes unavailable.");
  const record = compositionToPage(raw);
  const matches = motions(sectionsToMarkdown(record.sections)).filter((b) => b.value.id === id);
  if (matches.length !== 1) throw Error("This revision must contain one matching motion.");
  const motion = matches[0].value;
  if (motion.withdrawn.includes(key)) throw Error(key + " was withdrawn from this motion.");
  if (!motion.issues.includes(key)) throw Error("This motion does not list " + key + " among its included issues.");
  if (motion.outcome !== "Carried") throw Error("Only a carried motion can supply a resolution vote.");
  return { motion, day: record.meeting?.day, title: record.title, url: motionPath(page, version, id) };
}

export function MotionEvidence({
  issueKey,
  apply,
}: {
  issueKey: string;
  apply: (values: Record<string, string | number | undefined>, citation: string) => void;
}) {
  const [url, enter] = useState(""),
    [busy, wait] = useState(false),
    [error, fail] = useState(""),
    [evidence, show] = useState<Evidence>(),
    [used, mark] = useState(false);
  async function check() {
    wait(true);
    fail("");
    show(undefined);
    try {
      show(await loadMotion(url.trim(), issueKey));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  function copy(e: Evidence) {
    const m = e.motion;
    const tally = m.tally;
    apply(
      {
        votemover: m.moved,
        voteseconder: m.seconded,
        votefor: tally?.[0],
        voteagainst: tally?.[1],
        voteabstain: tally?.[2],
        votedate: e.day,
        votetext:
          tally && m.moved && m.seconded
            ? undefined
            : [m.outcome, m.moved, m.seconded, tally?.join("-")].filter(Boolean).join(" · "),
      },
      "[Carried motion](" + e.url + ")",
    );
    mark(true);
  }
  return (
    <details className="iq-motion-source">
      <summary>Use a published motion</summary>
      <div className="flex">
        <input
          className="input"
          aria-label="Motion link"
          placeholder="Paste a motion link"
          value={url}
          disabled={busy}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (url.trim()) void check();
            }
          }}
          onChange={(e) => {
            enter(e.target.value);
            show(undefined);
            fail("");
            mark(false);
          }}
        />
        <button type="button" className="button small" disabled={busy || !url.trim()} onClick={check}>
          Check motion
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {evidence && (
        <>
          <Link to={evidence.url} target="_blank">
            {evidence.title} ↗
          </Link>
          <p>{evidence.motion.question}</p>
          <p>
            {[
              evidence.day,
              evidence.motion.moved,
              evidence.motion.seconded,
              evidence.motion.tally?.join("–") || "No recorded tally",
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <small>
            Replaces the vote fields and appends a revision link to the note. Confirm the disposition separately.
          </small>
          <button className="button small" type="button" disabled={used} onClick={() => copy(evidence)}>
            {used ? "Vote copied" : "Copy vote and citation"}
          </button>
        </>
      )}
    </details>
  );
}
