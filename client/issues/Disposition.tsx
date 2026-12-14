import { votePerson } from "../../src/model";
import type { Issue } from "../../src/model";
import { Link } from "../workspace";

const tally = [
  ["votefor", "for"],
  ["voteagainst", "against"],
  ["voteabstain", "abstain"],
] as const;
const roles = [
  ["votemover", "Moved by"],
  ["voteseconder", "Seconded by"],
] as const;
const voteKeys = ["resolutionvote", "votedate", ...tally.map(([k]) => k), ...roles.map(([k]) => k)];
export const dispositionKeys = new Set([
  "resolutiondescription",
  "changecategory",
  "changeimpact",
  ...voteKeys,
]);

export function DispositionEvidence({ issue }: { issue: Issue }) {
  const f = issue.fields;
  const change = [...(f.changecategory ?? []), ...(f.changeimpact ?? [])].join(" · ");
  const voted = voteKeys.some((k) => f[k]?.length);
  if (!change && !voted) return null;
  const date = f.votedate?.[0];
  const names = roles.map(([k]) => f[k]?.[0]);
  const counts = tally.map(([k]) => f[k]?.[0]);
  // Preserve any source wording or qualification that the structured vote does not capture.
  const canonical = names.join("/") + ":" + counts.join("-");
  const notes = f.resolutionvote?.filter(
    (text) =>
      ![...names, ...counts].every(Boolean) || text.replace(/\s/g, "") !== canonical.replace(/\s/g, "")
  );
  const when =
    date && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date))
      ? new Date(date).toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
          timeZone: "UTC",
        })
      : date;
  return (
    <>
      {change && <div className="iq-change">{change}</div>}
      {voted && (
        <section className="iq-decision" aria-label="Work group vote">
          <dl>
            {(date || counts.some(Boolean)) && (
              <div>
                <dt>{date ? <time dateTime={date}>{when}</time> : "Vote"}</dt>
                <dd className="iq-tally">
                  {counts.some(Boolean)
                    ? tally.map(([key, label]) => (
                        <span key={key}>
                          <b>{f[key]?.[0] ?? <span aria-label="Not recorded">—</span>}</b> {label}
                        </span>
                      ))
                    : "Vote recorded"}
                </dd>
              </div>
            )}
            {roles.map(([key, label]) =>
              f[key]?.map((name, n) => {
                const id = votePerson(issue.raw, key, name);
                return (
                  <div key={key + n}>
                    <dt>{label}</dt>
                    <dd>{id ? <Link to={"/people/" + encodeURIComponent(id)}>{name}</Link> : name}</dd>
                  </div>
                );
              })
            )}
          </dl>
          {notes?.map((text, n) => (
            <div key={n}>{text}</div>
          ))}
        </section>
      )}
    </>
  );
}
