import { contactQuery } from "./filterParams";
import { AgentButton } from "./Agent";
import { communityTarget } from "./../src/agent/community";
import React, { useState, useEffect } from "react";
import { Link, go, layer, useWorkspace } from "./workspace";
import { PageHeader } from "./ui/PageHeader";
import { Tabs } from "./ui/Tabs";
import { ListingContacts } from "./ProfileContacts";
import { directoryData } from "../src/community/directoryRead";

import { openCommunityProfile, rememberCommunity, useCommunityVisit } from "./communityVisit";
import { Avatar } from "./Avatar";
import { ApiError, read } from "./api";
import { useProfileReader } from "./useProfileReader";
import { useStaticData } from "./useData";
import { loadRepresentation } from "./profileRoles";
import { profileDates, stateLabel } from "../src/profileMembership";
import {
  communityPath,
  directoryIndex,
  emptyFilters,
  type Listing,
  type Role,
  type Data,
  type Participant,
  type Filters,
} from "./communityDirectory";
type Screen = "empty" | "opening" | "denied" | "unavailable" | "error" | Data;

async function loadCommunity(signal: AbortSignal): Promise<Screen> {
  try {
    const bundle = await read("Practitioner/$community", signal);
    if (bundle.resourceType !== "Bundle" || bundle.type !== "collection" || (bundle.entry != null && !Array.isArray(bundle.entry)))
      return "error";
    const data = directoryData((bundle.entry ?? []).map((entry:any) => entry.resource));
    return data.entries.length ? data : "empty";
  } catch (error) {
    if (error instanceof ApiError && [401,403].includes(error.status)) return "denied";
    if (error instanceof ApiError && error.status===404) return "unavailable";
    return "error";
  }
}

export function Directory() {
  const me = useWorkspace((s) => s.me);
  // Clear all loaded listings immediately when the demo account changes.
  return <DirectoryView key={me} me={me} />;
}

function RoleTitle({ role }: { role: string }) {
  const chair = role === "Co-Chair" || role === "Interim Co-Chair";
  return <span className={chair ? "md-chair" : undefined}>{role}</span>;
}

// Mount offscreen blocks in a transition. React can yield to typing while it
// creates the remaining contact links. Search still covers the full snapshot.
function DirectoryBlock({
  children,
  height,
  eager,
}: {
  children: React.ReactNode;
  height: number;
  eager: boolean;
}) {
  const mounted = React.useDeferredValue(true, false);
  return (
    <div className="md-block" style={{ containIntrinsicBlockSize: "auto " + height + "px" }}>
      {eager || mounted ? children : <div style={{ height }} />}
    </div>
  );
}

// Keep the whole list available to browser find and keyboard navigation, but
// let the browser skip style and layout on blocks outside the viewport.
function DirectoryResults({ children, heights }: { children: React.ReactNode[]; heights: number[] }) {
  const blocks = [];
  for (let start = 0; start < children.length; ) {
    let height = 0,
      end = start;
    while (end < children.length && height < 1200) height += heights[end++];
    blocks.push(
      <DirectoryBlock key={start} height={height} eager={blocks.length < 2}>
        {children.slice(start, end)}
      </DirectoryBlock>,
    );
    start = end;
  }
  return blocks;
}

function DirectoryView({ me }: { me: string }) {
  const [compact, setCompact] = useState(() => matchMedia("(max-width: 850px)").matches);
  useEffect(() => {
    const narrow = matchMedia("(max-width: 850px)");
    const update = () => setCompact(narrow.matches);
    narrow.addEventListener("change", update);
    return () => narrow.removeEventListener("change", update);
  }, []);
  const [data, set] = useState<Screen>(() => (me ? "opening" : "denied"));
  const users = useWorkspace((s) => s.users);
  const demoPicker = useWorkspace(s => s.demoPicker);
  const href = useWorkspace((s) => s.href);
  const params = new URL(href, location.origin).searchParams;
  const legacy = params.get("tab");
  const org = params.get("view") === "organizations" || (href.startsWith("/directory") && !legacy);
  const canReadTerms = useProfileReader(me) && !org;
  const capacity = !org ? params.get("capacity") || "" : "";
  const terms = useStaticData(canReadTerms && capacity ? "representation" : "", signal => loadRepresentation(signal));
  const when = capacity ? params.get("when") || "" : "";
  const member = params.has("member") || legacy === "people";
  const leadership = params.has("leadership") || legacy === "leadership";
  const affiliate = params.get("affiliate") || "";
  const unit = params.get("unit") || "";
  const office = params.get("office") || "";
  const filters: Filters = React.useMemo(
    () => ({ capacity, when, member, leadership, affiliate, unit, office }),
    [capacity, when, member, leadership, affiliate, unit, office],
  );
  const visit = useCommunityVisit();
  const q = params.get("q") ?? visit?.text ?? "";
  // The requested row may mount well after the first frame in a deferred
  // block. Restore the actual link instead of guessing from row heights.
  const restore = React.useRef(visit?.anchor);
  const restoreLink = React.useCallback((link: HTMLAnchorElement | null) => {
    if (!link || !restore.current) return;
    const { top } = restore.current;
    restore.current = undefined;
    link.focus({ preventScroll: true });
    window.scrollBy(0, link.getBoundingClientRect().top - top);
  }, []);
  const index = React.useMemo(
    () => directoryIndex(users, typeof data === "string" ? undefined : data, terms.data),
    [users, data, terms.data],
  );
  function change(values: Partial<Filters>, organizations = org, text = q, drillDown = false) {
    restore.current = undefined;
    go(communityPath(organizations, { ...filters, ...values }, text), !drillDown);
    if (contactQuery(text) || (!text && visit?.text)) rememberCommunity({ text });
  }
  useEffect(() => {
    if (!me) {
      set("denied");
      return;
    }
    const controller = new AbortController();
    set("opening");
    loadCommunity(controller.signal).then(value => { if (!controller.signal.aborted) set(value); });
    return () => controller.abort();
  }, [me]);
  const { visible, groups } = React.useMemo(() => index.search(q, filters), [index, q, filters]);
  const contactsVisible = React.useMemo(
    () => typeof data !== "string" && data.entries.some((e) => e.email?.trim() || e.phone?.trim()),
    [data],
  );
  const count = org ? groups.length : visible.length;
  const filtered = Object.values(filters).some(Boolean);
  const reset = () => {
    change(emptyFilters, org, "");
  };
  const personRow = (p: Participant, group?: Listing) => {
    const anchor = restore.current;
    const target = anchor && anchor.profile === p.profile && anchor.group === group?.id;
    const listings = p.listings.filter((l) =>
      group
        ? l.org === (group.org || group.name) && l.affiliate === group.affiliate
        : !filters.affiliate || l.affiliate === filters.affiliate,
    );
    const roles = p.roles.filter(
      (r) => (!filters.unit || r.unit === filters.unit) && (!filters.office || r.role === filters.office),
    );
    return (
      <div key={p.key} className={"md-row community-person" + (roles.length ? " md-office" : "")}>
        <div className="community-identity">
          <Avatar user={{ ...p.user, id: p.profile || p.key, name: p.name }} size={30} />
          <strong>
            {p.profile ? (
              <a
                ref={target ? restoreLink : undefined}
                href={"/people/" + p.profile}
                onClick={(e) => openCommunityProfile(e, q, p.profile!, group?.id)}
              >
                {p.name}
              </a>
            ) : (
              p.name
            )}
          </strong>
        </div>
        {!group && (
          <>
            <div className="community-orgs">
              {[...new Map(listings.filter((l) => l.org).map((l) => [l.org, l])).values()].map((l) => (
                <div key={l.org}>
                  {index.hasOrganization(l) ? (
                    <button
                      onClick={() => {
                        change({ ...emptyFilters, affiliate: l.affiliate }, true, l.org, true);
                      }}
                    >
                      {l.org}
                    </button>
                  ) : (
                    l.org
                  )}
                </div>
              ))}
            </div>
            <div className="community-membership">
              {[...new Set(listings.map((l) => l.affiliate))].map((a) => (
                <span className="community-member" key={a}>
                  {a || "HL7 member"}
                </span>
              ))}
            </div>
          </>
        )}
        <div className="community-roles">
          {roles.map((r, i) => (
            <div className="md-role" key={i}>
              <RoleTitle role={r.role} /> · {r.unit}
              {r.term && " · " + r.term}
            </div>
          ))}
        </div>
        <ListingContacts compact={true} listings={listings} />
        {capacity && p.terms && (
          <div className="community-terms">
            {p.terms.map((term, i) => (
              <div key={i}>
                <span>{term.via}</span>
                <span>{term.title} · {term.issuer}</span>
                <small>{stateLabel[term.state] || "Reported"} · {profileDates(term)}</small>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };
  if (typeof data === "string") return (
    <article className="member-dir page-frame community">
      <PageHeader
        title="Community"
        description="HL7 participants, member organizations, and work group leadership."
      />
      {data === "opening" ? <p role="status">Opening directory…</p> :
        data === "empty" ? <p role="status">There are no directory listings in this workspace yet.</p> :
        data === "denied" && !me ? (
          <section className="community-gate">
            <h2>Sign in to view the Community directory</h2>
            <p className="muted">
              The directory lists HL7 members, organizational affiliations, and work group leadership with contact details, so an account is required to browse it.
            </p>
            <div className="community-gate-actions">
              {demoPicker && (
                <button className="button primary" onClick={() => layer("account")}>
                  Choose account
                </button>
              )}
              <Link className="button" to="/spaces">
                Browse public spaces &amp; co-chairs
              </Link>
            </div>
          </section>
        ) : (
          <div role="alert" className="community-access">
            {data === "denied" ? "This account doesn’t have directory access."
              : data === "unavailable" ? "The directory is unavailable in this workspace."
              : "Couldn’t load the directory."}
            {data === "error" && <button className="button" onClick={() => location.reload()}>Retry</button>}
          </div>
        )}
    </article>
  );
  const select = (field: "unit" | "office" | "affiliate", label: string, choices: string[]) => (
    <select
      className="input"
      aria-label={label}
      value={filters[field]}
      onChange={(e) => change({ [field]: e.target.value })}
    >
      <option value="">{label}</option>
      {choices.map((value) => (
        <option key={value}>{value}</option>
      ))}
    </select>
  );
  return (
    <article className="member-dir page-frame community">
      <PageHeader
        title="Community"
        description="HL7 participants, member organizations, and work group leadership."
        actions={<AgentButton target={communityTarget("membership")} />}
      />
      <Tabs ariaLabel="Community">
        <button aria-pressed={!org} onClick={() => change({}, false)}>
          People
        </button>
        <button aria-pressed={org} onClick={() => change({}, true)}>
          Organizations
        </button>
      </Tabs>
      <div className="md-line community-search">
        <input
          className="input"
          type="search"
          aria-label="Search community"
          autoComplete="off"
          placeholder={compact ? "Search Community" : capacity ? "Search names, organizations or reported roles" : "Search names, organizations, groups or roles"}
          value={q}
          onChange={(e) => change({}, org, e.target.value)}
        />
        {(q || filtered) && (
          <button className="button" onClick={reset}>
            Clear
          </button>
        )}
      </div>
      {contactQuery(q) && (
        <p className="muted">This search text stays in this tab. Shared links include only the filters.</p>
      )}
      <div className="community-filters">
              <label>
                <input
                  type="checkbox"
                  checked={filters.member}
                  onChange={(e) => change({ member: e.target.checked })}
                />
                {org ? "With HL7 members" : "HL7 members"}
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={filters.leadership || !!filters.office || !!filters.unit}
                  onChange={(e) => change({ leadership: e.target.checked, office: "", unit: "" })}
                />
                Leadership
              </label>
              {select("affiliate", "All membership sources", index.affiliates)}
              {select("unit", "All groups", index.units)}
              {select("office", "All leadership roles", index.titles)}
          {canReadTerms && (
            <select className="input" aria-label="Reported representation" value={capacity}
              onChange={e => change({ capacity: e.target.value, when: "" })}>
              <option value="">Any representation</option>
              <option value="any">All representatives</option>
              <option value="representative">Members through an organization</option>
              <option value="key-contact">Key contacts</option>
              <option value="voting-representative">Voting representatives</option>
            </select>
          )}
          {canReadTerms && capacity && (
            <select className="input" aria-label="Representation period" value={filters.when}
              onChange={e => change({ when: e.target.value })}>
              <option value="">Current</option>
              <option value="upcoming">Upcoming</option>
              <option value="past">Former or inactive</option>
              <option value="all">All periods</option>
            </select>
          )}
      </div>
      {capacity && !canReadTerms ? (
        <p role="status">Reported roles are unavailable in this workspace or session.</p>
      ) : capacity && !terms.data ? (
        terms.error ? <p role="alert">Couldn’t load reported roles. Try again or clear the filter.</p> :
          <p role="status">Loading reported roles…</p>
      ) : (
        <>
          <p className="muted" role="status">
            {count.toLocaleString()}{" "}
            {org ? (count === 1 ? "organization" : "organizations") : count === 1 ? "result" : "results"}
            {capacity && " · Self-reported roles only. Voting eligibility is checked separately."}
          </p>
          {!count && <p>No matches. Try a different name or clear the filters.</p>}
          {!org && count > 0 && (
            <div className="community-head" aria-hidden="true">
              <span>Person</span>
              <span>Organization</span>
              <span>HL7 membership</span>
              <span>Leadership</span>
              {contactsVisible && <span>Contact</span>}
            </div>
          )}
          <DirectoryResults
            key={org ? "org" : "people"}
            heights={
              org
                ? groups.map((g) => 58 + g.members.length * 58)
                : visible.map((p) => 54 + 18 * p.roles.length + (capacity ? 32 * (p.terms?.length ?? 0) : 0))
            }
          >
            {org
              ? groups.map(({ e, members }, i) => (
                  <section key={i} className="md-row md-list">
                    <div className="md-info md-org">
                      <div>
                        <h2>{e.name || e.org}</h2>
                        <span className="muted">
                          {e.affiliate} · {members.length} {members.length === 1 ? "person" : "people"}{" "}
                          {filtered || q ? "matching" : "listed"}
                        </span>
                      </div>
                      <ListingContacts compact={compact} listings={[e]} />
                    </div>
                    {members.map((p) => personRow(p, e))}
                  </section>
                ))
              : visible.map((p) => personRow(p))}
          </DirectoryResults>
        </>
      )}
    </article>
  );
}
