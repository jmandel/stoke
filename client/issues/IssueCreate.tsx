import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type QuestionnaireResponse } from "../../src/forms/model";
import { createTransitions, stateName, taskToIssue, type Issue } from "../../src/model";
import { isSubmittedVersion, pageInputs, parseSubmittedPage } from "../../src/wiki/submission";
import { feedbackPrefill } from "../../src/workflow/feedback";
import { read, trackerCreateEnabled, write } from "../api";
import { PageChoice, versionUrl } from "../process/PageIssues";
import { useSnapshot } from "../useData";
import { go, identify, Link, notify, useWorkspace } from "../workspace";
import { useDirectory } from "./useDirectory";

import { filingTarget } from "../../src/agent/intake";
import { AgentButton } from "../Agent";
import { Form } from "./Form";

import { COMMUNITY, CS_ISSUE_TYPE, EXT } from "../../src/model";
import { beginCreate, trackerForm, trackerLaunch } from "./trackerCreate";
import { params, qrParam } from "./transition";

import { formContents } from "./workflowDecisions";
import { issueByKey } from "./WorkflowForm";

export function CreateIssue() {
  const community = trackerCreateEnabled();
  const { trackers, spaces: allSpaces, me, refresh } = useDirectory();
  const spaces = allSpaces.filter((s) => !s.restricted);
  const href = useWorkspace((s) => s.href);
  const url = new URL(href, location.origin);
  const query = url.searchParams;
  const fromPage = !community && url.searchParams.has("page");
  const page = fromPage
    ? parseSubmittedPage("Composition/" + url.searchParams.get("page") + "/_history/" + (url.searchParams.get("version") || ""))
    : undefined;
  const submission = useSnapshot(page?.uri || "", async (signal) => {
    const c = await read(page!.uri, signal);
    if (!isSubmittedVersion(c, page!)) throw Error("Choose a published page version.");
    return c;
  });
  const eligible = trackers.filter((t) => t.types.some((y) => y.pickable) && t.transitions.some((x) => !x.from.length));
  const [spaceTracker, setT] = useState(url.searchParams.get("tracker") || (fromPage ? "" : "FHIR"));
  const [space, setS] = useState(url.searchParams.get("space") || "");
  const [spaceType, setType] = useState(url.searchParams.get("type") || "");
  const [parent, setParent] = useState(url.searchParams.get("parent") || "");
  const tr = eligible.find((t) => t.key === spaceTracker) || (fromPage ? undefined : eligible[0]);
  const typed = tr && createTransitions(tr).some((t) => t.issueTypes?.length);
  const spaceTypes = typed ? tr.types.filter((t) => t.pickable && createTransitions(tr, t.code).length) : [];
  const chosen = spaceTypes.find((t) => t.code === spaceType) || spaceTypes[0];
  const creator = tr && chosen && createTransitions(tr, chosen.code)[0];
  const child = tr?.key === "PSS" && creator?.code === "create-review";
  const choices = spaces.filter((s) => tr && s.trackers.includes(tr.id));
  const sp = spaces.find((s) => s.key === space) || choices.find((s) => s.key === "FHIRI") || choices[0] || spaces[0];

  const { options, target, error, invalid } = trackerLaunch(trackers, query);
  const tracker = community ? target?.tracker : tr;
  const issueType = community
    ? target?.types.length
      ? query.get("type") || target.types[0].code
      : undefined
    : creator
      ? chosen.code
      : undefined;
  const valid = community
    ? !issueType || target?.types.some((t) => t.code === issueType)
    : sp && !allSpaces.some((s) => s.key === space && s.restricted) && (fromPage ? !!submission.data : !tr?.requiresPage);
  const creation =
    !community && creator ? { type: chosen.code, transition: creator, parent: child ? parent.trim() : undefined } : undefined;
  const path =
    me && tracker && valid
      ? "Task/$populate?" +
        new URLSearchParams({
          tracker: tracker.key,
          ...(community ? { transition: "create" } : { space: sp.key, ...(creator && { transition: creator.code }) }),
          ...(issueType && { issueType }),
        })
      : "";
  const pageTitle = submission.data?.title;
  const draft = { resourceType: "Task", status: "draft", intent: "order" };
  const [requestId] = useState(() => crypto.randomUUID());
  const form = useSnapshot(path, async (signal) => {
    const [payload, user] = await Promise.all([read(path, signal), read("Practitioner/" + me, signal)]);
    if (community) return { ...trackerForm(target!, payload), user };
    const form = formContents(payload);
    const { q, qr } = form;
    if (pageTitle && q.item?.some((x: any) => x.linkId === "summary" && x.type === "string")) {
      const summary = qr.item?.find((x: any) => x.linkId === "summary");
      if (!summary?.answer?.length) {
        const answer = [{ valueString: pageTitle }];
        if (summary) summary.answer = answer;
        else (qr.item ??= []).push({ linkId: "summary", answer });
      }
    }
    return { ...form, user };
  });
  const [saving, save] = useState(false);
  const active = useRef(false);
  useEffect(
    () => () => {
      active.current = false;
    },
    [],
  );
  const [retry, setRetry] = useState<ReturnType<typeof beginCreate>>();
  const retryButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (retry && !saving) {
      retryButton.current?.focus({ preventScroll: true });
      retryButton.current?.scrollIntoView({ block: "center" });
    }
  }, [retry, saving]);
  const [message, warn] = useState("");
  function created(issue: Issue) {
    refresh();
    notify("Created " + issue.key);
    go("/browse/" + issue.key);
  }
  const submit = async (send: ReturnType<typeof beginCreate>) => {
    if (active.current) return;
    if (me !== useWorkspace.getState().me) throw Error("Account changed. Reopen the form.");
    active.current = true;
    save(true);
    try {
      const issue = await send();
      if (!active.current || me !== useWorkspace.getState().me || href !== useWorkspace.getState().href) return;
      if (!issue) {
        setRetry(() => send);
        warn("Couldn’t confirm creation. Retry the same request to check for a saved issue.");
        return;
      }
      created(issue);
    } catch (e: any) {
      if (!retry) throw e;
      warn(e.message);
    } finally {
      active.current = false;
      save(false);
    }
  };
  async function create(qr: QuestionnaireResponse) {
    if (!tracker) return;
    if (community) return submit(beginCreate(tracker, issueType, qr));
    let parent: Issue | undefined;
    if (creation?.parent) {
      parent = await issueByKey(creation.parent);
      if (parent.tracker !== tracker.id || parent.type !== "project-scope-statement")
        throw Error("Choose a PSS project scope statement as the parent.");
    }
    if (me !== useWorkspace.getState().me) throw Error("Account changed. Reopen the form.");
    const task = await write(
      "POST",
      "Task/$create",
      params([
        { name: "requestId", valueString: requestId },
        { name: "tracker", valueString: tracker.key },
        { name: "space", valueString: sp.key },
        ...(creation
          ? [
              { name: "transition", valueCode: creation.transition.code },
              { name: "issueType", valueCode: creation.type },
            ]
          : []),
        ...(parent || page
          ? [
              {
                name: "issue",
                resource: {
                  ...draft,
                  ...(parent && { partOf: [{ reference: "Task/" + parent.id }] }),
                  ...(page && pageInputs(page)),
                },
              },
            ]
          : []),
        qrParam(qr),
      ]),
    );
    const issue = taskToIssue(task);
    created(issue);
  }
  if (!community && (!sp || allSpaces.some((s) => s.key === space && s.restricted)))
    return (
      <div className="iq-create">
        <h1>Create issue</h1>
        <p>Choose a public space to file an issue.</p>
        {sp && (
          <button
            className="button"
            onClick={() => {
              url.searchParams.delete("space");
              setS("");
              go(url.pathname + url.search, true);
            }}
          >
            Choose space
          </button>
        )}
      </div>
    );
  return (
    <div className="iq-create">
      <div className="iq-line">
        <Link to="/issues">Issues</Link> <ChevronRight /> New
        <span className="iq-spacer" />
        {community && tracker && form.data && !retry && (
          <AgentButton target={filingTarget(tracker.key, issueType)} disabled={saving} />
        )}
      </div>
      <h1>Create issue</h1>
      {community ? (
        <>
          {!me ? (
            <button className="button primary" onClick={() => identify()}>
              Choose account to create
            </button>
          ) : error ? (
            <p role="alert">
              {error} <Link to="/issues/new">Choose tracker</Link>
            </p>
          ) : !options?.length ? (
            <p>No trackers available for issue creation.</p>
          ) : (
            <div className="iq-fields">
              <label>
                Tracker
                <select
                  className="input"
                  value={tracker?.key || ""}
                  disabled={saving || !!retry}
                  onChange={(e) => go("/issues/new?tracker=" + encodeURIComponent(e.target.value), true)}
                >
                  <option disabled value="">
                    Choose a tracker
                  </option>
                  {options.map(({ tracker: t }) => (
                    <option key={t.id} value={t.key}>
                      {t.key} · {t.name}
                    </option>
                  ))}
                </select>
              </label>
              {target && issueType && (
                <label>
                  Issue type
                  <select
                    className="input"
                    value={valid ? issueType : ""}
                    disabled={saving || !!retry}
                    onChange={(e) =>
                      go("/issues/new?" + new URLSearchParams({ tracker: target.tracker.key, type: e.target.value }), true)
                    }
                  >
                    <option disabled value="">
                      Choose an issue type
                    </option>
                    {target.types.map((t) => (
                      <option key={t.code} value={t.code}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}
          {me && invalid && <p role="alert">The requested tracker is unavailable for issue creation.</p>}
          {me && tracker && (
            <>
              <p>Access follows the {tracker.key} tracker. This issue starts without a responsible group.</p>
              {!valid && <p role="alert">Choose an available issue type.</p>}
            </>
          )}
        </>
      ) : (
        <>
          {fromPage &&
            (!page || submission.error ? (
              <p role="alert">{submission.error || "Invalid page version."}</p>
            ) : (
              <div className="iq-source-page">
                <span>Submitted page</span>
                <Link to={versionUrl(page)}>
                  {submission.data?.title || "Page"} · Version {page.version}
                </Link>
                <small>Later edits won’t change the submitted text.</small>
              </div>
            ))}
          <div className="iq-fields">
            <label>
              Tracker
              <select
                className="input"
                value={tr?.key || ""}
                onChange={(e) => {
                  setT(e.target.value);
                  const next = eligible.find((t) => t.key === e.target.value);
                  const owners = spaces.filter((s) => next && s.trackers.includes(next.id));
                  if (next?.requiresPage && owners.length === 1) setS(owners[0].key);
                  else if (!fromPage) setS("");
                  setType("");
                  setParent("");
                }}
              >
                {fromPage && (
                  <option value="" disabled>
                    Choose a tracker
                  </option>
                )}
                {eligible.map((t) => (
                  <option key={t.id} value={t.key}>
                    {t.key} · {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Responsible space
              <select className="input" value={sp?.key} onChange={(e) => setS(e.target.value)}>
                {[...choices, ...spaces.filter((s) => !choices.includes(s))].map((s) => (
                  <option key={s.id} value={s.key}>
                    {s.name} · {s.key}
                  </option>
                ))}
              </select>
            </label>
            {creator && (
              <label>
                Issue type
                <select className="input" value={chosen.code} onChange={(e) => setType(e.target.value)}>
                  {spaceTypes.map((t) => (
                    <option key={t.code} value={t.code}>
                      {t.name}
                    </option>
                  ))}
                </select>
                <small>Starts in {stateName(tr, creator.to)}</small>
              </label>
            )}
            {child && (
              <label>
                Parent scope statement
                <input
                  className="input"
                  placeholder="PSS key (optional)"
                  value={parent}
                  onChange={(e) => setParent(e.target.value.toUpperCase())}
                />
                {chosen?.code === "pss-approval" && (
                  <small>
                    This creates a standalone request. To pin a scope version and roster, open{" "}
                    {/^PSS-\d+$/.test(parent.trim()) ? (
                      <Link to={"/browse/" + parent.trim()}>{parent.trim()}</Link>
                    ) : (
                      "the scope statement"
                    )}{" "}
                    and choose Start review round.
                  </small>
                )}
              </label>
            )}
          </div>
          {tr?.requiresPage && !fromPage && sp ? (
            <PageChoice tracker={tr.key} space={sp.key} type={chosen?.code} />
          ) : !me ? (
            <button className="button primary" onClick={() => identify()}>
              Choose account to create
            </button>
          ) : null}
        </>
      )}
      {path &&
        tracker &&
        (form.error ? (
          <p role="alert">{form.error}</p>
        ) : !form.data ? (
          <div className="spinner" />
        ) : (
          <Form
            key={path}
            questionnaire={form.data.q}
            response={form.data.qr}
            recoverable={community}
            context={{
              user: form.data.user,
              space: community ? undefined : sp.raw,
              issue: community
                ? {
                    resourceType: "Task",
                    status: "draft",
                    intent: "order",
                    meta: { profile: [COMMUNITY.issue] },
                    extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/" + tracker.id } }],
                    ...(issueType && { code: { coding: [{ system: CS_ISSUE_TYPE, code: issueType }] } }),
                  }
                : draft,
            }}
            externalType={!!issueType}
            feedback={tracker.fields.some((f) => !!f.valueSet) ? feedbackPrefill(query) : undefined}
            tracker={tracker}
            submitLabel={creation?.transition.name || "Create issue"}
            onCancel={() => go(page ? versionUrl(page) : "/issues")}
            onSubmit={create}
            review={
              retry
                ? () => (
                    <div>
                      <p role="alert">{message}</p>
                      <button
                        ref={retryButton}
                        type="button"
                        className="button primary"
                        disabled={saving}
                        onClick={() => submit(retry)}
                      >
                        Retry creation
                      </button>
                    </div>
                  )
                : undefined
            }
          />
        ))}
    </div>
  );
}
