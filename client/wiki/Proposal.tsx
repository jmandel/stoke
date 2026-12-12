import React, { useEffect, useState } from "react";
import { ArrowRight, FilePlus2 } from "lucide-react";
import type { Page, Section } from "../../src/wiki/model";
import { compositionToPage } from "../../src/wiki/model";
import { igIndex, igTemplate, startProposal, proposalGaps } from "../../src/wiki/igProposal";
import type { CoSession } from "../../src/wiki/coedit";
import { read } from "../api";
import { Link } from "../workspace";
import { viewPath } from "../issues/query";
import { Overlay } from "./Overlay";

export function ProposalActions({ page, changed }: { page: Page; changed: boolean }) {
  if (page.id === igIndex || page.id === igTemplate)
    return (
      <div className="folio-banner proposal-actions">
        <Link className="button primary" to={startProposal}>
          <FilePlus2 />
          Create new FHIR IG proposal
        </Link>
        <Link to={viewPath('tracker = FMG AND type = "IG proposal" AND done = false', ["key","summary","status","due","updated"])}>
          FMG queue
        </Link>
        <Link to="/pages/cf-474742968">Approvals log</Link>
        <Link to="/pages/cf-76162146">
          Proposal process and deadlines <ArrowRight />
        </Link>
      </div>
    );
  if (page.parent !== igIndex || !page.versionId) return null;
  const params = new URLSearchParams({
    tracker: "FMG",
    space: "FMG",
    type: "ig-proposal",
    page: page.id,
    version: page.versionId,
  });
  return (
    <div className="folio-banner proposal-actions">
      <Link className="button" to={"/issues/new?" + params}>
        Request FMG review <ArrowRight />
      </Link>
      <span>
        Includes published version {page.versionId}.{changed && " Publish draft changes first to include them."}
      </span>
    </div>
  );
}

export function ProposalGuide({
  session,
  jump,
}: {
  session: CoSession;
  jump: (heading: string, restore: boolean) => void;
}) {
  const [template, setTemplate] = useState<Section[]>();
  const [text, update] = useState(() => session.text.toString());
  const [open, show] = useState(false);
  const [error, fail] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    const ref = session.page.fromTemplate!;
    read(ref, abort.signal)
      .then((raw) => setTemplate(compositionToPage(raw).sections))
      .catch(() => {
        if (!abort.signal.aborted) fail(true);
      });
    let timer = 0;
    function changed() {
      clearTimeout(timer);
      timer = window.setTimeout(() => update(session.text.toString()), 300);
    }
    session.text.observe(changed);
    return () => {
      abort.abort();
      clearTimeout(timer);
      session.text.unobserve(changed);
    };
  }, [session]);
  const gaps = proposalGaps(template ?? [], text).sort((a, b) => Number(a.sponsor) - Number(b.sponsor));
  return (
    <div className="proposal-guide">
      <strong>IG proposal</strong>
      {error ? (
        <Link to={"/pages/" + igTemplate}>Guidance unavailable · Open current template</Link>
      ) : (
        <button disabled={!template} onClick={() => show(true)}>
          {template
            ? `${gaps.length} empty ${gaps.length === 1 ? "section" : "sections"} · Writing guide`
            : "Loading guidance…"}
          <ArrowRight />
        </button>
      )}
      {open && (
        <Overlay heading="IG proposal guide" close={() => show(false)}>
          <p>
            Fill in the proposal, then publish it for your sponsor work group. Record their approval date and link the
            minutes before requesting FMG review. Leave FMG Notes for the reviewers.
          </p>
          <p className="muted">This checks for empty template sections only. You can publish at any time.</p>
          {!gaps.length && <strong>No empty author sections.</strong>}
          {gaps.map(({ heading, hint, removed, sponsor }) => (
            <button
              key={heading}
              className="folio-jump proposal-gap"
              onClick={() => {
                show(false);
                requestAnimationFrame(() => jump(heading, removed));
              }}
            >
              <strong>
                {removed ? "Restore " : ""}
                {heading.replace(/:$/, "")}
                {sponsor && " · After sponsor review"}
              </strong>
              {hint && <span>{hint}</span>}
            </button>
          ))}
        </Overlay>
      )}
    </div>
  );
}
