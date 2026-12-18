// Discussion (/meetings/:eventId/discussion, legacy /notices and /community): the
// attendee board as a quiet list ordered by activity, each topic expanding in place,
// then community polls. Organizer announcements are not repeated here: they live
// under the event header and on the agenda days and sessions they concern.
// Auto-generated activity pings ("Attendee Activities") fold behind a toggle.

import React, { useMemo, useState } from "react";
import { ChevronRight, Lock } from "lucide-react";
import { useStaticData } from "../useData";
import { LazyMarkdown } from "./LazyMarkdown";
import { ReadFailure } from "../ReadFailure";
import type { MeetingEvent, MeetingTopic } from "../../src/meetings/model";
import { fetchCommunityTopics, fetchMeetingPolls, fetchTopicMessages } from "./api";
import { formatShortDate, isAnnouncementTopic, normalizeProse } from "./helpers";
import { PollCard, ThreadList } from "./components";

function isActivityLog(t: MeetingTopic): boolean {
  return /^attendee activities$/i.test(t.title.trim());
}

export function CommunityView({ meeting }: { meeting: MeetingEvent }) {
  const topicsRes = useStaticData(`meeting-topics:${meeting.id}`, (signal) => fetchCommunityTopics(meeting.id, signal));
  const pollsRes = useStaticData(`meeting-community-polls:${meeting.id}`, (signal) => fetchMeetingPolls(meeting.id, signal));
  const [openId, setOpenId] = useState("");
  const [showActivity, setShowActivity] = useState(false);

  const topics = topicsRes.data?.status === "ok" ? topicsRes.data.data : [];
  const allBoard = useMemo(
    () =>
      topics
        .filter((t) => !isAnnouncementTopic(t))
        .sort((a, b) => (b.messageCount ?? 0) - (a.messageCount ?? 0) || a.title.localeCompare(b.title)),
    [topics],
  );
  const activity = allBoard.filter(isActivityLog);
  const board = showActivity ? allBoard : allBoard.filter((t) => !isActivityLog(t));
  const polls = useMemo(
    () => (pollsRes.data?.status === "ok" ? pollsRes.data.data.filter((p) => p.scope === "community") : []),
    [pollsRes.data],
  );

  if (topicsRes.error) {
    return <ReadFailure retry={topicsRes.retry}>Couldn’t load the discussion ({topicsRes.error}).</ReadFailure>;
  }
  if (!topicsRes.data) {
    return (
      <div className="mtg-loading-inline" role="status">
        <span className="spinner" /> Loading discussion…
      </div>
    );
  }
  if (topicsRes.data.status === "restricted") {
    return (
      <p className="muted mtg-empty-line">
        <Lock size={14} aria-hidden="true" /> The community board for this meeting needs an authorized account.
      </p>
    );
  }
  if (topicsRes.data.status === "unavailable" || (!allBoard.length && !polls.length)) {
    return (
      <p className="muted mtg-empty-line">
        No attendee discussions are published for this meeting. Organizer updates are listed under the meeting title.
      </p>
    );
  }

  return (
    <div className="mtg-notices mtg-discussion">
      {board.length > 0 && (
        <section className="mtg-board">
          <h2>
            Attendee board <small className="mono">{board.length}</small>
            {activity.length > 0 && (
              <button type="button" className="mtg-text-button mtg-board-toggle" onClick={() => setShowActivity(!showActivity)}>
                {showActivity ? "Hide activity log" : "Show activity log"}
              </button>
            )}
          </h2>
          <ol className="mtg-topic-list">
            {board.map((topic) => {
              const open = openId === topic.id;
              const when = formatShortDate(topic.lastActivity || topic.created, meeting.timezone);
              return (
                <li key={topic.id} className={open ? "is-open" : undefined}>
                  <button
                    type="button"
                    className="mtg-topic-row"
                    aria-expanded={open}
                    onClick={() => setOpenId(open ? "" : topic.id)}
                  >
                    <ChevronRight size={14} aria-hidden="true" className="mtg-topic-caret" />
                    <span className="mtg-topic-title">{topic.title}</span>
                    {topic.fromOrganizer && <span className="mtg-topic-org">Organizers</span>}
                    <span className="mtg-topic-meta">
                      {typeof topic.messageCount === "number" && (
                        <span className="mono">
                          {topic.messageCount} {topic.messageCount === 1 ? "post" : "posts"}
                        </span>
                      )}
                      {when && <span>{when}</span>}
                    </span>
                  </button>
                  {open && (
                    <div className="mtg-topic-body">
                      {topic.description && <LazyMarkdown text={normalizeProse(topic.description)} className="mtg-prose muted" />}
                      <TopicMessages topic={topic} meeting={meeting} />
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </section>
      )}

      {polls.length > 0 && (
        <section className="mtg-board">
          <h2>
            Polls <small className="mono">{polls.length}</small>
          </h2>
          <div className="mtg-poll-list">
            {polls.map((poll) => (
              <PollCard key={poll.id} poll={poll} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function TopicMessages({
  topic,
  meeting,
  newestFirst = false,
}: {
  topic: MeetingTopic;
  meeting: MeetingEvent;
  newestFirst?: boolean;
}) {
  const res = useStaticData(`meeting-topic-msgs:${topic.id}`, (signal) => fetchTopicMessages(topic.id, signal));
  if (res.error) return <ReadFailure retry={res.retry}>Couldn’t load posts ({res.error}).</ReadFailure>;
  if (!res.data) {
    return (
      <div className="mtg-loading-inline" role="status">
        <span className="spinner" /> Loading posts…
      </div>
    );
  }
  if (res.data.status === "restricted") return <p className="muted">These posts need an authorized account.</p>;
  if (res.data.status === "unavailable") return <p className="muted">No posts are available.</p>;
  return (
    <ThreadList
      messages={res.data.data}
      timezone={meeting.timezone}
      meetingTitle={meeting.title}
      newestFirst={newestFirst}
      emptyLabel="No posts yet."
    />
  );
}
