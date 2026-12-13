import React, { useState, useEffect } from "react";
import { Link, identify, notify, useWorkspace } from "./workspace";
import { request } from "./api";
import { AgentButton } from "./Agent";
import { aboutTarget } from "../src/agent/targets";
import { scopeSummary, type TokenRecord, type TokenState } from "../src/agent/model";
import { KeyRound, BookOpen, SquareTerminal } from "lucide-react";
import { IssueRows } from "./issues/Issues";

type Grant = Omit<TokenRecord, "secretHash"> & { state: TokenState };
function Tokens() {
  const me = useWorkspace((s) => s.me);
  const [list, set] = useState<Grant[]>();
  const [error, fail] = useState("");
  const [busy, wait] = useState("");
  const [limit, show] = useState(25);
  const [revision, reload] = useState(0);
  useEffect(() => {
    if (!me) return;
    const ac = new AbortController();
    fail("");
    request<{ tokens: Grant[] }>("GET", "/auth/agent-tokens?counts=false", undefined, {}, ac.signal)
      .then((b) => {
        if (!ac.signal.aborted) set(b.tokens.sort((a, b) => b.created.localeCompare(a.created)));
      })
      .catch((e) => {
        if (!ac.signal.aborted) fail(e.message);
      });
    return () => ac.abort();
  }, [me, revision]);
  async function revoke(t: Grant) {
    wait(t.id);
    try {
      const updated = await request<Grant>("POST", "/auth/agent-tokens/" + t.id + "/revoke");
      set((current) => current?.map((item) => (item.id === updated.id ? updated : item)));
      notify("Token revoked");
    } catch (e) {
      notify((e as Error).message, "error");
    } finally {
      wait("");
    }
  }
  const active = list?.filter((t) => t.state === "active") ?? [];
  const past = list?.filter((t) => t.state !== "active") ?? [];
  const date = (s: string) => new Date(s).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const row = (t: Grant) => (
    <div className="paper-row" key={t.id}>
      <KeyRound size={16} />
      <span>
        <strong>{t.label}</strong>
        <small>{scopeSummary(t.scope)}</small>
        <small>
          {t.revoked
            ? "Revoked " + date(t.revoked)
            : (t.state === "active" ? "Expires " : "Expired ") + date(t.expires)}
          {t.lastUsed && " · Last used " + date(t.lastUsed)}
        </small>
      </span>
      {t.state === "active" && (
        <button className="button small" aria-label={"Revoke " + t.label} disabled={!!busy} onClick={() => revoke(t)}>
          Revoke
        </button>
      )}
    </div>
  );
  return (
    <article className="landing narrow">
      <div className="eyebrow">Workspace tools</div>
      <div className="heading">
        <h1>Agent access</h1>
        <AgentButton target={aboutTarget()} />
      </div>
      <p>
        Open <strong>Agent</strong> on a page, an issue or a search to describe a task and choose what your agent can
        change. Copy the instructions to the tool you use.
      </p>
      <div className="flex">
        <a className="button" href="/llms.txt">
          <BookOpen size={16} />
          Read llms.txt
        </a>
        <a href="/llms-full.txt" className="button">
          <SquareTerminal size={16} />
          FHIR operations
        </a>
      </div>
      <h2>Active tokens</h2>
      {!me ? (
        <button className="button" onClick={identify}>
          Choose account
        </button>
      ) : error ? (
        <p role="alert">
          {error}{" "}
          <button className="button" onClick={() => reload((n) => n + 1)}>
            Try again
          </button>
        </p>
      ) : !list ? (
        <p role="status">Loading tokens…</p>
      ) : active.length ? (
        active.map(row)
      ) : (
        <p className="muted">No active tokens.</p>
      )}
      {past.length > 0 && (
        <details>
          <summary>Expired and revoked tokens ({past.length})</summary>
          {past.slice(0, limit).map(row)}
          {past.length > limit && (
            <button className="button" onClick={() => show(limit + 25)}>
              Show more
            </button>
          )}
        </details>
      )}
    </article>
  );
}
export function Auxiliary() {
  const me = useWorkspace((s) => s.me);
  const path = useWorkspace((s) => s.path);
  const [, kind, id] = path.split("/");
  const user = useWorkspace((s) => s.users.get(id));
  if (kind === "agents") return <Tokens key={me} />;
  if (kind === "people" && user)
    return (
      <article className="landing">
        <div className="eyebrow">Participant</div>
        <h1>{user.name}</h1>
        <h2>Assigned issues</h2>
        <IssueRows query={'assignee = "' + (user.login || user.id) + '" ORDER BY updated DESC'} limit={20} />
      </article>
    );

  return (
    <article className="landing">
      <h1>Page unavailable</h1>
      <Link to="/">Return home</Link>
    </article>
  );
}
