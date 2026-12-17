import React, { useEffect, useState } from "react";
import { ArrowUpRight, FileText } from "lucide-react";
import type { User } from "../src/model";
import { pageUrl } from "../src/wiki/urls";
import { useProfileVisit } from "./profileVisit";
import { replaceFilters } from "./useListFilters";
import { returnToCommunity } from "./communityVisit";
import { profileDates, stateLabel } from "../src/profileMembership";
import { ProfileContacts } from "./ProfileContacts";
import { Avatar } from "./Avatar";
import { go, Link, layer, useWorkspace } from "./workspace";
import { boundedSearch, leaderProfiles, read } from "./api";
import { useProfileReader } from "./useProfileReader";
import { loadRecordedRoles, loadDirectoryListings, profileFacts } from "./profileRoles";
import { officialHome } from "./officialHome";
import { useData } from "./useData";
import { IssueRows } from "./issues/Issues";
import { loadProfileDetails, profileLink } from "./profileDetails";

function RecentPages({ id, name }: { id?: string; name: string }) {
  const spaces = useWorkspace((s) => s.spaces);
  const [pages, set] = useState<any[]>([]);
  const [failed, fail] = useState(false);
  useEffect(() => {
    const ac = new AbortController();
    const filter = id
      ? "author=Practitioner/" + encodeURIComponent(id)
      : "_text=" + encodeURIComponent('"' + name + '"');
    read(
      "Composition?type=wiki-page&status=amended,final&category:not=archived&" +
        filter +
        "&_sort=-date,_id&_count=3&_elements=id,title,subject,date" +
        (boundedSearch ? "&_total=none&_maxresults=3" : ""),
      ac.signal
    )
      .then((b) => set((b.entry ?? []).map((e: any) => e.resource)))
      .catch(() => {
        if (!ac.signal.aborted) fail(true);
      });
    return () => ac.abort();
  }, [id, name]);
  if (failed) return <p role="alert">Couldn’t load recent pages.</p>;
  if (!pages.length) return null;
  return (
    <section>
      <h2>{id ? "Recent pages as author" : "Pages mentioning this name"}</h2>
      {pages.map((r) => {
        const space = spaces.find((s) => r.subject?.reference === "Group/" + s.id);
        return (
          <Link className="pp-page" key={r.id} to={pageUrl(r)}>
            <FileText size={17} />
            <span>
              {r.title || "Untitled"}
              <small>{[space?.name, r.date?.slice(0, 10)].filter(Boolean).join(" · ")}</small>
            </span>
          </Link>
        );
      })}
    </section>
  );
}

export function Person({ id, user }: { id: string; user?: User }) {
  const me = useWorkspace((s) => s.me);
  const spaces = useWorkspace((s) => s.spaces);
  const canLoad = leaderProfiles && !!me;
  const canReadRoles = useProfileReader(me) && user?.id === id;
  const recorded = useData(canReadRoles ? id : "", signal => loadRecordedRoles(id, signal));
  const directory = useData(canReadRoles ? id : "", signal => loadDirectoryListings(id, signal));
  const preview = useData(canLoad ? id : "", signal => loadProfileDetails(id, signal));
  const details = preview.data;
  const visit = useProfileVisit();
  const href = useWorkspace(s => s.href);
  const field = new URL(href, location.origin).searchParams.get("issues") === "reported" ? "reporter" : "assignee";
  const redirect = details?.redirect;
  useEffect(() => {
    if (!redirect) return;
    const state = history.state;
    go("/people/" + encodeURIComponent(redirect) + location.search + location.hash, true);
    history.replaceState(state, "");
  }, [redirect]);
  const chooseAccount = useWorkspace(s => s.demoPicker) && leaderProfiles && !me;
  const name = details?.name ?? user?.name;
  if (redirect) return <p role="status">Opening linked profile…</p>;
  if (!name)
    return (
      <article className="landing">
        {canLoad && details === undefined && !preview.error ? (
          <p role="status">Opening profile…</p>
        ) : chooseAccount ? (
          <button className="button" onClick={() => layer("account")}>Choose an account to view this profile</button>
        ) : preview.error ? (
          <p role="alert">Couldn’t load this profile.</p>
        ) : (
          <>
            <h1>Profile unavailable</h1>
            <p>There’s no profile to show for this link.</p>
            <Link to="/community" onClick={returnToCommunity}>Browse Community →</Link>
          </>
        )}
      </article>
    );
  const { offices, first, affiliations, memberships } = profileFacts(recorded.data, details);
  const listings = [...(directory.data ?? []), ...(details?.listings ?? [])].filter((row, i, all) =>
    !memberships.some(c => c.state === "reported" && c.issuer === row.issuer && c.via === row.label) &&
    all.findIndex(r => r.issuer === row.issuer && r.label === row.label) === i);
  const links = Array.from(new Set([...(user?.profileLinks ?? []), ...(details?.urls ?? [])])).flatMap(
    (value) => profileLink(value) ?? []
  );
  return (
    <article {...visit} className="page-frame person-page">
      <nav aria-label="People">
        <Link to="/community" onClick={returnToCommunity}>Community</Link>
        {first && (
          <>
            {" "}
            / <Link to="/community?leadership=1">Leadership</Link>
          </>
        )}
      </nav>
      <header className="pp-identity">
        {details?.portrait ? (
          <img alt="" src={details.portrait} />
        ) : (
          <Avatar user={{ ...user, id, name }} size={90} />
        )}
        <div>
          <h1>{name}</h1>
          {first && (
            <>
              <p>
                {first.title}
                {!first.unit.startsWith("Board of Directors") && " · " + first.unit}
              </p>
              {first.unit.startsWith("Board of Directors") && (
                <div className="muted">HL7 International</div>
              )}
            </>
          )}
          {!!links.length && (
            <div className="pp-links">
              {links.map(({ label, href }) => (
                <a key={href} href={href} target="_blank" rel="noopener noreferrer">
                  {label} <ArrowUpRight size={14} />
                </a>
              ))}
            </div>
          )}
        </div>
      </header>
      <ProfileContacts points={details?.contacts} />
      {preview.error && <p role="alert">Couldn’t load leadership details.</p>}
      {directory.error && <p role="alert">Couldn’t load directory listings.</p>}
      {recorded.error && <p role="alert">Couldn’t load recorded roles.</p>}
      {offices.length > 0 && (
        <section aria-labelledby="profile-roles">
          <h2 id="profile-roles">{recorded.data?.offices.length ? "Recorded roles" : "Leadership"}</h2>
          <div className="pp-roles">
            {offices.map((office, i) => {
              const { unit, title, source } = office;
              const listed = !!office.unitId;
              const home = listed && officialHome(spaces, office.unitId);
              return (
                <div key={listed ? office.id : "roster-" + i} className="pp-role" data-state={office.state}>
                  <strong>{home ? <Link to={"/s/" + home.key}>{unit}</Link> : unit}</strong>
                  <span>{title}</span>
                  <small>{office.state && <b>{office.state}</b>}{office.dates}</small>
                  <small>
                    {listed && "Directory listing"}
                    {listed && source && " · "}
                    {source ? (
                      <a href={source} target="_blank" rel="noopener noreferrer">
                        HL7 roster <ArrowUpRight size={13} />
                      </a>
                    ) : !listed && "Leadership preview"}
                    {!office.state && source?.includes("/Special/committees/") && (
                      <> · <Link to={"/community?leadership=1&q=" + encodeURIComponent(unit)}>View chairs</Link></>
                    )}
                  </small>
                </div>
              );
            })}
          </div>
          {details?.appointment && (
            <a href={details.appointment} target="_blank" rel="noopener noreferrer">
              Appointment announcement <ArrowUpRight size={14} />
            </a>
          )}
          {!!recorded.data?.offices.length && <p className="muted">These directory listings do not grant permissions.</p>}
        </section>
      )}
      {affiliations.length > 0 && (
        <section>
          <h2>Affiliations</h2>
          <div className="pp-roles">
            {affiliations.map(({ unit, dates, state, source }, i) => (
              <div key={i} className="pp-role" data-state={state}>
                <strong>{unit}</strong>
                <small>{state && <b>{state}</b>}{dates}</small>
                {source && <small><a href={source} target="_blank" rel="noopener noreferrer">
                  HL7 roster <ArrowUpRight size={13} />
                </a></small>}
              </div>
            ))}
          </div>
        </section>
      )}
      {memberships.length > 0 && (
        <section aria-labelledby="profile-memberships">
          <h2 id="profile-memberships">Membership</h2>
          <div className="pp-roles">
            {memberships.map(({ issuer, via, title, state, start, end }, i) => (
              <div className="pp-role" key={i} data-state={stateLabel[state] || "Current"}>
                <strong>{via || issuer}</strong>
                <span>{title}{via && " · " + issuer}</span>
                <small>
                  <b>{stateLabel[state] || (start || end ? "Current" : "Reported")}</b>{" "}
                  {profileDates({ start, end })}
                </small>
              </div>
            ))}
          </div>
          <p className="muted">These memberships are self-reported. Ballot registration and voting rights are checked separately.</p>
        </section>
      )}
      {listings.length > 0 && (
        <section>
          <h2>Directory listing{listings.length !== 1 && "s"}</h2>
          <div className="pp-roles">
            {listings.map(({ issuer, label }, i) => (
              <div className="pp-role" key={"listing" + i}>
                <strong>{issuer}</strong>
                {label && <span>{label}</span>}
              </div>
            ))}
          </div>
        </section>
      )}
      <RecentPages id={user?.id} name={name} />
      {user && (
        <section>
          <h2>Issues</h2>
          <div className="pp-tabs">
            {[
              ["assignee", "Assigned issues"],
              ["reporter", "Reported issues"],
            ].map(([key, label]) => (
              <button key={key} aria-pressed={field === key} onClick={() => replaceFilters({ issues: key === "reporter" ? "reported" : "" })}>
                {label}
              </button>
            ))}
          </div>
          <IssueRows
            key={field}
            query={field + " = " + JSON.stringify(user.login || id) + " ORDER BY updated DESC"}
            limit={20}
          />
        </section>
      )}
      <section>
        <Link to={"/find?in=pages&body=1&q=" + encodeURIComponent('"' + name + '"')}>
          Find pages mentioning {name} →
        </Link>
      </section>
    </article>
  );
}
