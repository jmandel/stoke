import { useLayoutEffect, useRef } from "react";
import { stateName } from "../../src/model";
import type { Issue, Tracker } from "../../src/model";
import { groupHistory } from "./ResponsibleGroup";
import { useDirectory } from "./useDirectory";
import { FIELD_LABEL } from "../../src/issuePatch";

function values(i: Issue, tracker: Tracker) {
  return {
    ...Object.fromEntries(Object.keys(FIELD_LABEL).map((k) => [k, i[k as keyof Issue]])),
    status: stateName(tracker, i.status),
    resolution: i.resolution,
    resolved: i.resolved,
    reporter: i.reporter,
    labels: i.labels,
    links: i.links.map((l) => l.type + " " + l.target),
    ...Object.fromEntries(Object.entries(i.fields).map(([k, v]) => ["field." + k, v])),
  } as Record<string, unknown>;
}
const display = (v: unknown) => (Array.isArray(v) ? v.join("\n") || "—" : String(v ?? "—"));

export function RevisionReview({
  prior,
  current,
  tracker,
  blocked,
  accept,
}: {
  prior: Issue;
  current: Issue;
  tracker: Tracker;
  blocked?: string;
  accept: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus();
  }, [current]);
  const a = values(prior, tracker),
    b = values(current, tracker);
  const { spaces } = useDirectory();
  if (prior.placement || current.placement) {
    a.responsibleGroup = groupHistory(prior, spaces);
    b.responsibleGroup = groupHistory(current, spaces);
  }
  const fields = new Set([...Object.keys(a), ...Object.keys(b)]);
  const changed = [...fields].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
  const labels: Record<string, string> = {
    ...FIELD_LABEL,
    responsibleGroup: "Responsible group",
    resolution: "Resolution",
    resolved: "Resolved",
    reporter: "Reporter",
    labels: "Labels",
    links: "Links",
    ...Object.fromEntries(tracker.fields.map((f) => ["field." + f.key, f.name])),
  };
  return (
    <section className="iq-revision">
      <h3 ref={heading} tabIndex={-1}>
        {prior.key} changed while you were editing
      </h3>
      <p>Your answers are still here. Nothing was submitted.</p>
      {changed.length ? (
        <table>
          <thead>
            <tr>
              <th>Field</th>
              <th>Version {prior.versionId}</th>
              <th>Version {current.versionId}</th>
            </tr>
          </thead>
          <tbody>
            {changed.map((k) => (
              <tr key={k}>
                <th scope="row">{labels[k] ?? k}</th>
                <td>{display(a[k])}</td>
                <td>{display(b[k])}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>
          Version {current.versionId} has the same displayed field values. Check the issue history for other
          changes.
        </p>
      )}
      {blocked ? (
        <p role="alert">{blocked}</p>
      ) : (
        <button type="button" className="button" onClick={accept}>
          Review my answers on version {current.versionId}
        </button>
      )}
    </section>
  );
}
