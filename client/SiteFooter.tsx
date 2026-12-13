import React from "react";
import { ArrowUpRight } from "lucide-react";
import logo from "../src/logo.svg";
import { Link } from "./workspace";

const repo = "https://github.com/jmandel/stoke";
export const projectLinks = [
  { title: "Source on GitHub", external: repo },
  { title: "Report a Stoke issue", external: repo + "/issues/new" },
];

function Outside({title, external}: typeof projectLinks[number]) {
  return <a href={external} target="_blank" rel="noopener noreferrer">
    {title}<ArrowUpRight size={13} aria-hidden="true"/>
  </a>;
}

export const SiteFooter = React.memo(function SiteFooter() {
  return <footer className="site-footer">
    <nav aria-label="Site directory">
      <div className="site-about">
        <Link to="/"><img src={logo} width="26" height="26" alt=""/>Stoke</Link>
        <p>A workspace for the HL7 community, built on FHIR.</p>
      </div>
      <div>
        <h2>Workspace</h2>
        <Link to="/spaces">Spaces</Link>
        <Link to="/issues">Issues &amp; trackers</Link>
        <Link to="/inbox">Inbox</Link>
        <Link to="/find">Search Stoke</Link>
      </div>
      <div>
        <h2>Analytics</h2>
        <Link to="/analytics">Explore analytics</Link>
        <Link to="/analytics/definitions">Data dictionary</Link>
        <a href="/analytics/catalog.json">Parquet catalog</a>
        <a href="/analytics/charts.json">Chart definitions</a>
      </div>
      <div>
        <h2>Agents &amp; API</h2>
        <Link to="/agents">Agent access</Link>
        <a href="/llms.txt">Agent guide</a>
        <a href="/fhir/metadata">FHIR capabilities</a>
        <Outside title="Architecture" external={repo + "/blob/main/docs/workspace-architecture.md"}/>
      </div>
      <div>
        <h2>Project</h2>
        <Outside title="Stoke manifesto" external={repo + "/blob/main/docs/stoke-manifesto.md"}/>
        <Outside {...projectLinks[0]}/>
        <Outside title="Open issues" external={repo + "/issues"}/>
        <Outside {...projectLinks[1]}/>
      </div>
    </nav>
  </footer>;
});
