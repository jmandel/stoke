import { Markdown } from "../Markdown";
import { Link } from "../workspace";
import { filterPath } from "../filterParams";

import { propsOf } from "../../src/blocks/properties";
import { eventPageOf } from "../../src/connectathon/model";
import type { Page } from "../../src/wiki/model";
import { toText } from "../../src/wiki/draft";

export function conferencePage(page: Page) {
  const ref = eventPageOf(page.raw);
  if (ref && /^Composition\/[A-Za-z0-9.-]{1,64}$/.test(ref)) return { event: ref.slice(12) };
  if (!propsOf(page.raw).some((p) => p.key === "connectathon-number")) return;
  // A short, plain summary can lead the page across all tabs. Rich Markdown
  // stays in the document with the original heading anchors and actions.
  const [lead] = page.sections;
  const intro =
    lead?.code === "summary" &&
    !lead.title &&
    !lead.sections?.length &&
    /^[^\n*#<>\[\]_`]{1,180}$/.test(lead.markdown)
      ? lead.markdown
      : "";
  const sections = intro ? page.sections.slice(1) : page.sections;
  // Move only simple event metadata. Keep blocks, checklists, references,
  // and any custom properties with the normal interactive document.
  const metadata = sections.filter(
    (s) =>
      !s.sections?.length &&
      ((s.code === "properties" &&
        s.markdown
          .trim()
          .split("\n")
          .every((line) => /^- (Short name|Connectathon number|Status): [\w .-]+$/i.test(line))) ||
        (s.code === "links" && /^- \[Confluence page\]\(https:[^\n]+\)$/.test(s.markdown.trim()))),
  );
  return {
    intro,
    metadata: toText({ ...page, sections: metadata }),
    text: toText({ ...page, sections: sections.filter((s) => !metadata.includes(s)) }),
  };
}

export function ConferenceCredit({
  children,
  info,
}: {
  children: React.ReactNode;
  info: ReturnType<typeof conferencePage>;
}) {
  if (!info) return <>{children}</>;
  return (
    <div className="ct-subtitle">
      {info.intro && <span>{info.intro}</span>}
      <details open={(["#properties", "#links"].includes(location.hash) && !!info.metadata) || undefined}>
        <summary>Page details</summary>
        {children}
        {info.metadata && <Markdown wiki text={info.metadata} />}
      </details>
    </div>
  );
}
type View = "overview" | "tracks" | "participants" | "schedule";

// Preserve links from wiki pages, saved agenda filters and response return URLs.
export function conferenceView(params: URLSearchParams, track: boolean): View {
  const view = params.get("ct");
  if (params.has("join") || params.has("kickoff"))
    return track && params.has("join") ? "participants" : "overview";
  if (view === "overview" || view === "schedule" || view === (track ? "participants" : "tracks")) return view;
  if (
    params.get("sessions") === "1" ||
    location.hash === "#sessions" ||
    ["sessionDay", "sessionTime", "sessionQuery", "sessionSpeaker", "sessionTrack"].some((k) => params.has(k))
  )
    return "schedule";
  if (track && params.has("trackRole")) return "participants";
  if (!track && (location.hash === "#tracks" || params.has("track") || params.has("missingKickoff")))
    return "tracks";
  return "overview";
}
export function conferencePath(view: View, filters: Record<string, string> = {}) {
  const url = new URL(location.href);
  url.hash = "";
  return filterPath(url.href, { ct: view, sessions: "", join: "", kickoff: "", ...filters });
}
export function ConferenceNav({
  view,
  track = false,
  count,
  sessions,
  actions,
}: {
  view: View;
  track?: boolean;
  count?: number;
  sessions?: number | null;
  actions?: React.ReactNode;
}) {
  const tabs: [View, string, number?][] = [
    ["overview", "Overview"],
    track ? ["participants", "Participants", count] : ["tracks", "Tracks", count],
  ];
  if (sessions !== null) tabs.push(["schedule", track ? "Sessions" : "Schedule", sessions]);
  return (
    <div className="ct-navigation">
      <nav aria-label={track ? "Track" : "Connectathon"}>
        {tabs.map(([id, label, n]) => (
          <Link replace key={id} to={conferencePath(id)} aria-current={id === view ? "page" : undefined}>
            {label}
            {n != null && <span>{n}</span>}
          </Link>
        ))}
      </nav>
      {actions}
    </div>
  );
}
