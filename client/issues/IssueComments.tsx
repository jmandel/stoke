import { PersonLink } from "./PersonLink";
import { MentionInput } from "../MentionInput";
import { peopleIndex } from "../mentionHandles";
import { useEffect, useState } from "react";
import { Link2 } from "lucide-react";
import { commToComment, type Issue } from "../../src/model";
import { all, write, commentSender, ApiError, instanceHistory } from "../api";
import { Avatar } from "../Avatar";
import { Markdown } from "../Markdown";
import { Redline } from "../Redline";
import { useData, useSnapshot } from "../useData";
import { identify, notify, useWorkspace } from "../workspace";

import { createStore, useStore } from "zustand";
import { useDirectory } from "./useDirectory";

function CommentHistory({ record }: { record: any }) {
  const d = useDirectory();
  const path = "Communication/" + record.id;
  const { data, error } = useSnapshot(path + "@" + record.meta.versionId, (s) => instanceHistory(path, s));
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p role="status">Loading comment history…</p>;
  const versions = data.filter((r) => r?.resourceType === "Communication").map(commToComment);
  return (
    <ol className="iq-comment-log">
      {versions.map((version, n) => {
        const older = versions[n + 1];
        const time = older ? version.raw.meta.lastUpdated : version.created;
        return (
          <li key={version.raw.meta.versionId}>
            <b>
              {older ? "Edited" : "Posted"} by <PersonLink id={version.author}/>
            </b>{" "}
            <time dateTime={time}>{new Date(time).toLocaleString()}</time>
            {older ? <Redline before={older.body} after={version.body} /> : <Markdown text={version.body} />}
          </li>
        );
      })}
    </ol>
  );
}

// Preserve a new comment and its retry identity across in-app navigation,
// including when the response arrives while the composer is unmounted.
// Keep this tab-local and discard everything on an account change.
function newDraft(message = "") {
  return createStore(() => ({ message, busy: false, error: "", postComment: commentSender() }));
}
const drafts = new Map<string, ReturnType<typeof newDraft>>();
useWorkspace.subscribe((current, previous) => {
  if (current.me !== previous.me) drafts.clear();
});

function Composer({
  target,
  original,
  latest,
  done,
}: {
  target: string;
  original?: any;
  latest?: any;
  done?: () => void;
}) {
  const d = useDirectory();
  const [draft] = useState(() => original ? newDraft(commToComment(original).body) : drafts.get(target) ?? newDraft());
  const { message, busy, error, postComment } = useStore(draft);
  function type(message: string) {
    draft.setState({ message });
    if (original) return;
    if (drafts.get(target) === draft) drafts.delete(target);
    if (message) {
      drafts.set(target, draft);
      if (drafts.size > 50) drafts.delete(drafts.keys().next().value!);
    }
  }
  const wait = (busy: boolean) => draft.setState({ busy });
  const fail = (error: string) => draft.setState({ error });
  const editing = !!original;
  const [reviewed, review] = useState<string>();
  const conflict = editing && latest.meta.versionId !== original.meta.versionId;
  const ready =
    !!message.trim() &&
    !busy &&
    (!editing || message.trim() !== commToComment(latest).body) &&
    (!conflict || reviewed === latest.meta.versionId);
  async function send() {
    if (!ready || !(await identify()) || draft.getState().busy) return;
    wait(true);
    fail("");
    try {
      const recipient = peopleIndex(d.users).recipients(message);
      const resource = {
        resourceType: "Communication",
        status: "completed",
        sender: { reference: "Practitioner/" + useWorkspace.getState().me },
        partOf: [{ reference: target }],
        ...latest,
        recipient: recipient.length ? recipient : undefined,
        payload: [{ contentString: message.trim() }],
      };
      if (editing) await write("PUT", "Communication/" + original.id, resource, {
        "If-Match": 'W/"' + latest.meta.versionId + '"',
      });
      else await postComment(resource);
      type("");
      done?.();
      d.refresh();
    } catch (e: any) {
      if (editing && e instanceof ApiError && [409, 412].includes(e.status)) {
        review(undefined);
        fail("This comment changed elsewhere. Your draft is still here.");
        d.refresh();
      } else fail(e.message);
    } finally {
      wait(false);
    }
  }
  return (
    <form
      className="iq-composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <MentionInput
        autoFocus={editing}
        className="input"
        aria-label={editing ? "Edit comment" : "Add a comment"}
        placeholder="Add a comment, @mention someone…"
        rows={editing ? 5 : 3}
        value={message}
        disabled={busy}
        change={type}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          }
        }}
      />
      {error && <p role="alert">{error}</p>}
      {conflict && (
        <div className="iq-conflict">
          <b>Newer version</b>
          <Redline before={commToComment(original).body} after={commToComment(latest).body} />
          <label>
            <input
              type="checkbox"
              checked={reviewed === latest.meta.versionId}
              onChange={(e) => review(e.target.checked ? latest.meta.versionId : undefined)}
            />{" "}
            I’ve reviewed these changes and want to replace this version with my draft.
          </label>
        </div>
      )}
      <div className="iq-line">
        {(editing || message) && (
          <button
            type="button"
            className="button quiet small"
            disabled={busy}
            onClick={() => {
              type("");
              fail("");
              done?.();
            }}
          >
            Cancel
          </button>
        )}
        <button type="submit" className="button primary small" disabled={!ready}>
          {editing ? "Save edit" : "Post comment"}
        </button>
      </div>
    </form>
  );
}

function CommentRow({ record, issue, active }: { record: any; issue: Issue; active: boolean }) {
  const d = useDirectory();
  const [original, edit] = useState<any>();
  const [expanded, expand] = useState(false);
  const c = commToComment(record);
  return (
    <section className={active ? "iq-emphasis" : ""} id={"comment-" + c.id}>
      <div className="iq-line iq-byline">
        <Avatar id={c.author} size={22} />
        <div className="iq-spacer">
          <b><PersonLink id={c.author}/></b>
          {c.sender && c.sender !== c.author && d.users.has(c.sender) && (
            <small>Imported via <PersonLink id={c.sender}/></small>
          )}
          <time dateTime={c.created} title={new Date(c.created).toLocaleString()}>
            {new Date(c.created).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
          </time>
          {Number(record.meta?.versionId) > 1 && (
            <button
              className="iq-edited"
              aria-expanded={expanded}
              title="Show comment history"
              onClick={() => expand(!expanded)}
            >
              Edited
            </button>
          )}
        </div>
        <button
          className="icon-button"
          title="Copy comment link"
          onClick={() =>
            navigator.clipboard.writeText(location.origin + "/browse/" + issue.key + "?comment=" + c.id).then(
              () => notify("Link copied"),
              () => notify("Could not copy link", "error"),
            )
          }
        >
          <Link2 />
        </button>
        {c.sender && c.sender === d.me && !original && (
          <button className="button quiet small" onClick={() => edit(record)}>
            Edit
          </button>
        )}
      </div>
      {original ? (
        <Composer target={c.about} original={original} latest={record} done={() => edit(undefined)} />
      ) : (
        <Markdown text={c.body} recipients={c.raw?.recipient} />
      )}
      {expanded && <CommentHistory record={record} />}
    </section>
  );
}

export function useIssueComments(target:string) {
  return useData(target + "-comments", (s) =>
    all("Communication?part-of=" + target + "&_sort=-sent&_count=100", s),
  );
}

export function IssueComments({ issue, visible, comments }: { issue: Issue; visible: boolean; comments:ReturnType<typeof useIssueComments> }) {
  const target = "Task/" + issue.id;
  const me = useWorkspace((s) => s.me);
  const comment = new URL(
    useWorkspace((s) => s.href),
    location.origin,
  ).searchParams.get("comment");
  const {data,error}=comments;
  const found = !!comment && data?.some((r) => r.id === comment);
  useEffect(() => {
    if (visible && found) document.getElementById("comment-" + comment)?.scrollIntoView({ block: "center" });
  }, [visible, comment, found]);
  return (
    <>
      {me ? <Composer key={me + ":" + target} target={target} /> : (
        <div className="iq-comment-signin">
          <button className="button small" onClick={() => void identify()}>Choose account to comment</button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {comment && data && !found && <p role="status">This comment is unavailable.</p>}
      {data?.map((record) => (
        <CommentRow key={record.id} record={record} issue={issue} active={record.id === comment} />
      ))}
    </>
  );
}
