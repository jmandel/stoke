import { scheduleOn } from "../../src/connectathon/schedule";
import { useState } from "react";
import { type Questionnaire, canonicalOf, answerText } from "../../src/forms/model";
import { isPageQuestionnaire } from "../../src/forms/pageEligibility";
import { type Collection } from "../../src/forms/collection";
import { columnsFor, columnTitle } from "../../src/forms/summary";
import { deepEqual } from "../../src/patch";
import { Link, notify, useWorkspace } from "../workspace";
import { type Detail, type loadPlacements } from "./CollectionDetail";
import { OwningSpace, Policy, Timing, Review, periodError, useHomeActions } from "./CollectionSetup";
import { saveCollection } from "./collections";

export function compareVersions(q: Questionnaire, next: Questionnaire) {
  const index = (template: Questionnaire) => new Map(columnsFor([template]).map((c) => [c.linkId, c]));
  const before = index(q),
    after = index(next);
  return [...new Set([...before.keys(), ...after.keys()])].flatMap((id) => {
    const a = before.get(id),
      b = after.get(id);
    const details: string[] = [];
    if (!a || !b) details.push(!a ? "Added" : "Removed");
    else {
      if (columnTitle(a) !== columnTitle(b)) details.push("Previously “" + columnTitle(a) + "”");
      if (a.item.type !== b.item.type) details.push(a.item.type + " → " + b.item.type);
      if (!!a.item.required !== !!b.item.required) details.push(b.item.required ? "Now required" : "Now optional");
      if (!!a.item.repeats !== !!b.item.repeats)
        details.push(b.item.repeats ? "Allows multiple answers" : "One answer only");
      if (!deepEqual(a.item.answerOption, b.item.answerOption))
        details.push("Choices changed to " + (b.item.answerOption?.map(answerText).join(", ") || "none"));
      if (!deepEqual(a.item, b.item) && !details.length) details.push("Validation or question settings changed");
    }
    return details.length ? [{ id, title: columnTitle((b ?? a)!), details }] : [];
  });
}

export function CollectionSettings({
  detail,
  rows,
  placements,
}: {
  detail: Detail;
  rows: number;
  placements: Awaited<ReturnType<typeof loadPlacements>>;
}) {
  const { c: original, actions, home, raw, q, upgrade } = detail;
  const [c, set] = useState(original),
    [review, show] = useState<{ label: string; next: Collection }>(),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const schedule = scheduleOn(raw);
  const homeAccess = useHomeActions(actions.manage ? home.id : undefined);
  const change = (patch: Partial<Collection>) => set((old) => ({ ...old, ...patch }));
  const closed = actions.status === "closed",
    archived = original.status === "archived";
  const proposal = review?.next;
  const problem = periodError(c) || (!c.title.trim() ? "Enter a title." : "");
  const differences = q && upgrade ? compareVersions(q, upgrade) : [];
  const affected = placements.filter(
    (p) => p.view === "table" && (!p.columns || p.columns.some((id) => differences.some((d) => d.id === id))),
  );
  const version = proposal?.questionnaire === original.questionnaire ? q : upgrade;
  const confirm = (label: string, next: Collection) => {
    fail("");
    show({ label, next });
    window.scrollTo({ top: 0, behavior: "instant" });
  };
  async function save() {
    if (!proposal || busy) return;
    wait(true);
    fail("");
    try {
      await saveCollection(proposal, raw);
      notify("Collection updated");
      show(undefined);
      useWorkspace.getState().refresh();
    } catch (e: any) {
      fail(
        [409, 412].includes(e.status)
          ? "Someone changed this collection. Reload the latest settings before trying again."
          : e.message,
      );
    } finally {
      wait(false);
    }
  }
  return (
    <section className="fc-setup">
      <div className="fm-line">
        <div>
          <small>Owning space and collection page</small>
          <div>
            <OwningSpace home={home} />
          </div>
        </div>
        {actions.manage && <Link to="/admin/spaces">Manage space access</Link>}
      </div>
      {!actions.manage ? (
        <>
          <Review c={original} template={q} home={home} />
          <p className="muted">The creator and space administrators manage these settings.</p>
        </>
      ) : (
        <>
          {schedule ? (
            <p>Closing stops new session proposals and edits. The schedule stays visible. Track pages and system sign-ups stay open.</p>
          ) : (
            <p>
              Changes apply everywhere, including {placements.length} visible placement
              {placements.length === 1 ? "" : "s"}. Closing or archiving preserves existing responses and access.
            </p>
          )}
          {proposal && review ? (
            <>
              <h2>{review.label}</h2>
              <Review c={proposal} home={home} template={version} />
              {proposal.visibility === "readers" && homeAccess.data?.isPublic && (
                <p className="fm-notice">Anyone can read submitted responses in this public space.</p>
              )}
              {error && <p role="alert">{error}</p>}
              <div className="fm-line">
                <button className="button" disabled={busy} onClick={() => show(undefined)}>
                  Cancel
                </button>
                <button className="button primary" disabled={busy} onClick={save}>
                  Confirm {review.label.toLowerCase()}
                </button>
              </div>
            </>
          ) : archived ? (
            <>
              <p>Restore this collection to Closed before changing settings.</p>
              <button className="button" onClick={() => confirm("Restore", { ...original, status: "closed" })}>
                Restore
              </button>
            </>
          ) : (
            <>
              <div className="fm-tools">
                {!closed && (
                  <button className="button" onClick={() => confirm("Close now", { ...original, status: "closed" })}>
                    Close now
                  </button>
                )}
                <button className="button" onClick={() => confirm("Archive", { ...original, status: "archived" })}>
                  Archive
                </button>
              </div>
              {!schedule && upgrade && q && (
                <section className="fm-notice">
                  <h3>
                    Update available · v{q.version} → v{upgrade.version}
                  </h3>
                  {differences.map((d) => (
                    <p key={d.id}>
                      <strong>{d.title}</strong> · {d.details.join(" · ")}
                    </p>
                  ))}
                  {!differences.length && <p>No changes to the answer fields.</p>}
                  <p>
                    {affected.length} visible tables may be affected. Only future responses use this version. Summaries
                    and exports stay separate by version.
                  </p>
                  <button
                    className="button"
                    onClick={() => confirm("Use new version", { ...original, questionnaire: canonicalOf(upgrade) })}
                  >
                    Use new version
                  </button>
                </section>
              )}
              <label className="fm-field">
                Collection name
                <input className="input" value={c.title} onChange={(e) => change({ title: e.target.value })} />
              </label>
              <Policy c={c} change={change} locked={!!schedule || rows > 0} isPublic={homeAccess.data?.isPublic ?? false} />
              <Timing c={c} change={change} />
              {problem && <p role="alert">{problem}</p>}
              {homeAccess.error && <p role="alert">{homeAccess.error}</p>}
              {closed && (
                <p className="muted">
                  To reopen, choose Open now or Schedule. Clear or replace any expired closing time.
                </p>
              )}
              <button
                className="button primary"
                disabled={!!problem || !homeAccess.data || ((!q || !isPageQuestionnaire(q)) && c.status === "open")}
                onClick={() => {
                  const label = closed && c.status === "open" ? "Reopen" : "Save settings";
                  confirm(label, { ...c, title: c.title.trim() });
                }}
              >
                {closed && c.status === "open" ? "Reopen" : "Save settings"}
              </button>
            </>
          )}
        </>
      )}
    </section>
  );
}
