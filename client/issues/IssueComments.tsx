import { useEffect, useState } from "react";
import { Link2 } from "lucide-react";
import { commToComment, type Issue } from "../../src/model";
import { all, write, ApiError, instanceHistory } from "../api";
import { Avatar } from "../Avatar";
import { Markdown } from "../Markdown";
import { Redline } from "../Redline";
import { useData, useSnapshot } from "../useData";
import { identify, notify, useWorkspace } from "../workspace";
import { user } from "./query";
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
              {older ? "Edited" : "Posted"} by {user(d, version.author)}
            </b>{" "}
            <time dateTime={time}>{new Date(time).toLocaleString()}</time>
            {older ? <Redline before={older.body} after={version.body} /> : <Markdown text={version.body} />}
          </li>
        );
      })}
    </ol>
  );
}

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
  const [message, type] = useState(() => (original ? commToComment(original).body : ""));
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const editing = !!original;
  const [reviewed, review] = useState<string>();
  const conflict = editing && latest.meta.versionId !== original.meta.versionId;
  const ready =
    !!message.trim() &&
    !busy &&
    (!editing || message.trim() !== commToComment(latest).body) &&
    (!conflict || reviewed === latest.meta.versionId);
  async function send() {
    if (!ready || !(await identify())) return;
    wait(true);
    fail("");
    try {
      const handles = Array.from(message.replace(/```[\s\S]*?```|`[^`]*`/g, "").matchAll(/(?:^|\s)@([\w.-]+)/g), (m) =>
        m[1].replace(/\.$/, "").toLowerCase(),
      );
      const recipient = [...d.users.values()]
        .filter((u) => handles.includes((u.login || u.id).toLowerCase()) || handles.includes(u.id.toLowerCase()))
        .map((u) => ({ reference: "Practitioner/" + u.id }));
      await write(
        editing ? "PUT" : "POST",
        editing ? "Communication/" + original.id : "Communication",
        {
          resourceType: "Communication",
          status: "completed",
          sender: { reference: "Practitioner/" + useWorkspace.getState().me },
          partOf: [{ reference: target }],
          ...latest,
          recipient,
          payload: [{ contentString: message.trim() }],
        },
        editing ? { "If-Match": 'W/"' + latest.meta.versionId + '"' } : {},
      );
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
      <textarea
        autoFocus={editing}
        className="input"
        aria-label={editing ? "Edit comment" : "Add a comment"}
        placeholder="Add a comment, @mention someone…"
        rows={editing ? 5 : 3}
        value={message}
        disabled={busy}
        onChange={(e) => type(e.target.value)}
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
        <button
          type="button"
          className="button quiet small"
          disabled={busy || (!editing && !message)}
          onClick={() => {
            type("");
            fail("");
            done?.();
          }}
        >
          Cancel
        </button>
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
          <b>{user(d, c.author)}</b>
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
        {c.author === d.me && !original && (
          <button className="button quiet small" onClick={() => edit(record)}>
            Edit
          </button>
        )}
      </div>
      {original ? (
        <Composer target={c.about} original={original} latest={record} done={() => edit(undefined)} />
      ) : (
        <Markdown text={c.body} />
      )}
      {expanded && <CommentHistory record={record} />}
    </section>
  );
}

export function IssueComments({ issue, visible }: { issue: Issue; visible: boolean }) {
  const target = "Task/" + issue.id;
  const comment = new URL(
    useWorkspace((s) => s.href),
    location.origin,
  ).searchParams.get("comment");
  const { data, error } = useData(target + "-comments", (s) =>
    all("Communication?part-of=" + target + "&_sort=-sent&_count=100", s),
  );
  const found = !!comment && data?.some((r) => r.id === comment);
  useEffect(() => {
    if (visible && found) document.getElementById("comment-" + comment)?.scrollIntoView({ block: "center" });
  }, [visible, comment, found]);
  return (
    <>
      <Composer target={target} />
      {error && <p role="alert">{error}</p>}
      {comment && data && !found && <p role="status">This comment is unavailable.</p>}
      {data?.map((record) => (
        <CommentRow key={record.id} record={record} issue={issue} active={record.id === comment} />
      ))}
    </>
  );
}
