import { ExternalLink, ListFilter } from "lucide-react";
import type { Issue } from "../../src/model";
import { Link } from "../workspace";
import { viewPath } from "../issues/query";

// Jira exports Selected Ballot identifiers on FHIR issues. They do not
// include votes or the members' submissions from the BALLOT project.
export const ballotQuery = (key: string) =>
  "tracker = FHIR AND selectedballot = " + JSON.stringify(key) + " ORDER BY updated DESC";
export const ballotFields = ["key", "summary", "status", "field:workgroup", "field:specification", "updated"];
export function Ballot({ issue, children }: { issue?: Issue; children?: React.ReactNode }) {
  if (!issue) return <>{children}</>;
  if (issue.tracker !== "tracker-fhir") return null;
  const keys = [...new Set(issue.fields.selectedballot?.filter((key) => /^BALLOT-\d+$/.test(key)))];
  if (!keys.length) return null;
  return (
    <section className="pc-panel" aria-label="Ballot feedback">
      {keys.map((k) => (
        <div key={k} className="pc-strip">
          <Link to={viewPath(ballotQuery(k), ballotFields)} title={"Find all feedback linked to " + k}>
            <ListFilter size={15} /> Feedback for <span className="mono">{k}</span>
          </Link>
          <a
            href={"https://jira.hl7.org/browse/" + k}
            target="_blank"
            rel="noreferrer"
            title={"Open " + k + " in HL7 Jira"}
          >
            Jira <ExternalLink size={13} />
          </a>
        </div>
      ))}
    </section>
  );
}
