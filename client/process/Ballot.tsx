import { BallotActions } from "./Ballots";
import { ExternalLink, ListFilter } from "lucide-react";
import type { Issue } from "../../src/model";
import { Link } from "../workspace";
import { viewPath, ballotFields, ballotQuery } from "../issues/query";

// Jira exports Selected Ballot identifiers on FHIR issues. They do not
// include votes or the members' submissions from the BALLOT project.
export function Ballot({ issue }: { issue: Issue }) {
  if (issue.tracker !== "tracker-fhir") return null;
  const keys = [...new Set(issue.fields.selectedballot?.filter((key) => /^BALLOT-\d+$/.test(key)))];
  if (!keys.length) return <BallotActions issue={issue}/>;
  return (
    <section className="pc-panel" aria-label="Ballot feedback">
      <BallotActions issue={issue}/>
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
