import { useEffect, useState } from "react";
import type { Issue } from "../../src/model";
import { countPoll } from "../../src/workflow/poll";
import { all } from "../api";
import { useData } from "../useData";
import { useWorkspace } from "../workspace";
import { Markdown } from "../Markdown";

export function useDeadline(end?: string) {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (!end) return;
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      const delay = Date.parse(end!) - Date.now();
      if (delay > 0) timer = setTimeout(schedule, Math.min(delay + 1, 2147483647));
      else refresh((n) => n + 1);
    }
    schedule();
    return () => clearTimeout(timer);
  }, [end]);
}

export function Publication({ issue }: { issue: Issue }) {
  const fields = issue.fields;
  const deadline = fields.pollend?.[0];
  const users = useWorkspace((s) => s.users);
  useDeadline(deadline);
  const { data, error } = useData(deadline ? "poll-" + issue.id : "", async (signal) =>
    countPoll(await all("QuestionnaireResponse?subject=Task/" + issue.id + "&_count=100", signal)),
  );
  const active = issue.status === "tsc-poll";
  const open = active && Date.now() < Date.parse(deadline);
  return (
    <section className="publication" aria-label="Publication progress">
      <div>
        <b>Release {fields.publicationversion?.[0] || "unspecified"}</b> · {fields.sponsor?.[0]}
      </div>
      {deadline && (
        <>
          <h3>Simulated TSC e-vote · {open ? "Open" : active ? "Awaiting outcome" : "Closed"}</h3>
          <p className="muted">
            Scheduled deadline · {new Date(deadline).toLocaleString()} ·{" "}
            {Intl.DateTimeFormat().resolvedOptions().timeZone}
          </p>
          {open && <p>Any signed-in demo account can participate. Responses are public. Your latest choice counts.</p>}
          {error ? (
            <p role="alert">{error}</p>
          ) : data ? (
            <>
              <div className="publication-counts">
                {data.counts.map((c) => (
                  <span key={c.choice}>
                    <b>{c.total}</b> {c.choice}
                  </span>
                ))}
              </div>
              {data.votes.length > 0 && (
                <details>
                  <summary>Named responses · {data.votes.length}</summary>
                  {data.votes.map((v) => (
                    <div className="publication-response" key={v.author}>
                      <b>{users.get(v.author)?.name || v.author}</b> · {v.choice}
                      {v.choice !== v.counted && " (counted as abstain without an explanation)"} ·{" "}
                      <time dateTime={v.at}>{new Date(v.at).toLocaleString()}</time>
                      {v.reason && <p>{v.reason}</p>}
                    </div>
                  ))}
                </details>
              )}
            </>
          ) : (
            <p>Loading responses…</p>
          )}
          <small>
            A negative without an explanation counts as an abstention. The recorded decision determines the outcome.
          </small>
        </>
      )}
      {(["tscdiscussion", "tscdecision", "staffhandoff"] as const).map(
        (key, n) =>
          fields[key]?.[0] && (
            <div key={key}>
              <h3>{["Referral to call", "TSC decision", "Staff handoff"][n]}</h3>
              <Markdown text={fields[key][0]} />
            </div>
          ),
      )}
      {fields.publishedurl?.[0] && /^https?:\/\//i.test(fields.publishedurl[0]) && (
        <a href={fields.publishedurl[0]} rel="noreferrer" target="_blank">
          Published release · {fields.publisheddate?.[0]}
        </a>
      )}
    </section>
  );
}
