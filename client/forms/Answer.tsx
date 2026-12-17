import { directoryEntry, directorySearch } from "../../src/connectathon/directory";
import { useSnapshot } from "../useData";
import { sessionQuestionnaire, proposalEvent } from "../../src/connectathon/schedule";
import { useState } from "react";
import { launch, match } from "./context";
import { Link, go, notify, useWorkspace } from "../workspace";
import { all, read, write, scopedWorkspace } from "../api";
import { Form } from "../issues/Form";
import { useData } from "../useData";
import { ReadFailure } from "../ReadFailure";
import { date } from "../process/common";
import {
  type Questionnaire,
  type QuestionnaireResponse,
  spaceOf,
  EXT_FORM,
  isPageSubmission,
  authorOf,
  canonicalOf,
  requestOf,
  setExtension,
} from "../../src/forms/model";
import { DocumentReview } from "./DocumentReview";
import { reviewDocument } from "./reviewDocument";
import { isSharedDocument, responseCollection, type Collection } from "../../src/forms/collection";
import { formIssueRoute, readMapping } from "../../src/forms/extract";
import { submitResponse } from "./submission";
import { returnPage, loadCollection, loadActions } from "./collections";

type AnswerProps = {
  returnTo?: string;
  paused?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onSaved?: (qr: QuestionnaireResponse) => void;
  q: Questionnaire;
  qr?: QuestionnaireResponse;
  request?: string;
  collection?: Collection;
};

export function Answer(props: AnswerProps) {
  const event = proposalEvent(props.q);
  return event ? <SessionAnswer {...props} event={event} /> : <FillAnswer {...props} />;
}

// Resolve the event's reference question at form open. Keep the user's
// answers stable during edits. The write rechecks every selection under lock.
function SessionAnswer({ event, ...props }: AnswerProps & { event: string }) {
  const { q } = props;
  const { data, error, retry } = useSnapshot(event, async (signal) => {
    const pages = await all<any>(directorySearch(event), signal);
    return pages
      .filter((p) => p.subject?.reference === "Group/" + spaceOf(q))
      .map((p) => directoryEntry(p, event))
      .filter((t) => t && !t.example && !t.cancelled)
      .map((t) => ({ valueReference: { reference: "Composition/" + t!.id, display: t!.title } }))
      .sort((a, b) => a.valueReference.display.localeCompare(b.valueReference.display));
  });
  if (error) return <ReadFailure retry={retry}>{error}</ReadFailure>;
  if (!data) return <p>Loading tracks…</p>;
  if (!data.length) return <p>No tracks are available for proposals.</p>;
  // An amended session can still reference a cancelled track. Leave the
  // old selection visible so its author can remove it before saving.
  const options = [...data];
  for (const answer of props.qr?.item?.find(i=>i.linkId==="tracks")?.answer ?? []) {
    const ref = answer.valueReference;
    if (ref?.reference && !data.some(o=>o.valueReference.reference===ref.reference))
      options.push({valueReference:{reference:ref.reference,display:(ref.display || ref.reference)+" (unavailable)"}});
  }
  const item = q.item?.map((i) => {
    if (i.linkId !== "tracks") return i;
    const ref = i.initial?.[0]?.valueReference?.reference;
    const initial = data.filter((o) => o.valueReference.reference === ref);
    return { ...i, answerOption: options, initial };
  });
  return <FillAnswer {...props} q={{ ...q, item }} />;
}

function FillAnswer({ q, qr, request, collection: initial, returnTo, paused, onBusyChange, onSaved }: AnswerProps) {
  // Keep the original terms until the author explicitly accepts a change.
  const [collection, accept] = useState(initial);
  const [review, show] = useState<Collection>();
  const [blocked, block] = useState("");
  const me = useWorkspace((s) => s.me);
  const [recovered, recover] = useState<QuestionnaireResponse>();
  // Keep the ETag paired with the answers actually opened for editing.
  const [base, setBase] = useState(qr);
  const [prefill, setPrefill] = useState<QuestionnaireResponse>();
  const [conflict, compare] = useState<ReturnType<typeof reviewDocument>>();
  const previous = base ?? recovered;
  const shared = isSharedDocument(collection);
  const updating = !!previous && !!collection;
  const amend = !!previous && previous.status !== "in-progress";
  const spaces = useWorkspace((s) => s.spaces);
  const mapped = !amend && readMapping(q);
  const closed = !amend && !(shared && previous) && q.status !== "active";
  const routingError =
    mapped &&
    formIssueRoute(
      scopedWorkspace,
      spaces.filter((space) => (mapped.space ? space.key === mapped.space : space.id === spaceOf(q))),
    ).error;
  const [nonce] = useState(() => crypto.randomUUID());
  const {
    data: drafts,
    error,
    retry,
  } = useData(!collection && !qr && me ? "drafts:" + q.id + ":" + (request || "") : "", async (signal) => {
    const query = new URLSearchParams({
      author: "Practitioner/" + me,
      questionnaire: canonicalOf(q),
      status: "in-progress",
    });
    return (await all<QuestionnaireResponse>("QuestionnaireResponse?" + query, signal)).filter(
      (x) =>
        !isPageSubmission(x) &&
        authorOf(x) === me &&
        x.questionnaire === canonicalOf(q) &&
        requestOf(x) === (request ? "Task/" + request : undefined),
    );
  });
  async function check() {
    if (!collection) return;
    const signal = new AbortController().signal;
    const latest = await Promise.all([loadCollection(collection.id, signal), loadActions(collection.id, signal)]).catch(
      () => null,
    );
    const reason = !latest
      ? "We couldn’t recheck collection access."
      : !updating && latest[0].c.questionnaire !== canonicalOf(q)
        ? "The questions changed. Keep these answers and open the new version separately."
        : !(updating ? latest[1].amend : latest[1].submit)
          ? latest[1].reason || "You cannot save this response right now."
          : "";
    block(reason);
    show(latest && !reason && !updating && latest[0].c.versionId !== collection.versionId ? latest[0].c : undefined);
  }
  async function save(next: QuestionnaireResponse) {
    if (recovered && !me) throw Error("An earlier anonymous response was recorded. Review it before starting another.");
    let body: QuestionnaireResponse = amend ? { ...next, status: "amended" } : next;
    if (request) body = setExtension(body, EXT_FORM.request, { valueReference: { reference: "Task/" + request } });
    let out: QuestionnaireResponse;
    onBusyChange?.(true);
    try {
      out = previous
        ? await write("PUT", "QuestionnaireResponse/" + previous.id, body, match(previous))
        : await submitResponse(body, me, nonce, recover, undefined, collection);
    } catch (error: any) {
      if (!collection) throw error;
      if (shared && previous && error.status === 412) {
        const latest = await read<QuestionnaireResponse>("QuestionnaireResponse/" + previous.id).catch(() => null);
        if (
          latest &&
          latest.questionnaire === previous.questionnaire &&
          latest.status === "in-progress" &&
          responseCollection(latest) === collection.id &&
          latest.meta?.versionId !== previous.meta?.versionId
        ) {
          compare(reviewDocument(q, previous, body, latest));
          return;
        }
      }
      if ([403, 404, 409, 412, 422].includes(error.status)) await check();
      throw Error(error.message + " Your current answers are still here.");
    } finally {
      onBusyChange?.(false);
    }
    notify(
      shared
        ? "Changes saved"
        : out.status === "in-progress"
          ? "Draft saved"
          : amend
            ? "Changes saved"
            : "Response submitted",
    );
    useWorkspace.getState().refresh();
    if (onSaved) {
      onSaved(out);
      return;
    }
    const back = returnTo || returnPage();
    go("/responses/" + out.id + (back ? "?returnTo=" + encodeURIComponent(back) : ""));
  }
  return (
    <>
      {error && <ReadFailure retry={retry}>Couldn’t check for saved drafts. This is a new response.</ReadFailure>}
      {drafts?.map((x) => (
        <Link className="fm-row" key={x.id} to={"/responses/" + x.id}>
          Resume draft · {date(x.authored || "")}
        </Link>
      ))}
      <div className="fm-notice">
        {shared ? (
          <strong>
            Save unfinished work at any time. Everyone can see saved changes immediately. Other page editors can
            continue editing.
          </strong>
        ) : me ? (
          "Your account is recorded with your answers."
        ) : (
          "You are submitting anonymously."
        )}
        {collection ? (
          review ? (
            " Collection settings have changed. Review the current settings before submitting."
          ) : shared ? null : collection.visibility === "private" ? (
            " Only you and the collection managers can read your response."
          ) : (
            " Everyone who can read the owning space can read your response."
          )
        ) : isPageSubmission(previous) ? (
          " Anyone who can read the original page can read your changes immediately."
        ) : (
          <>
            {" "}
            People with workspace access can read responses{me ? ", including drafts" : ""}. Keep sensitive details out.
          </>
        )}
        {closed ? (
          <strong> This version is closed to new responses.</strong>
        ) : routingError ? (
          <strong>
            {" "}
            {scopedWorkspace ? "This version routes responses to a tracker." : routingError} Ask the owner to publish a
            version without automatic issue creation.
          </strong>
        ) : (
          mapped && <strong> Submitting also creates an issue from your answers.</strong>
        )}
      </div>
      {paused && <p role="alert">Editing is unavailable. Your unsaved answers are still here.</p>}
      {blocked && (
        <p className="fm-notice">
          {blocked}{" "}
          <button type="button" className="button small" onClick={check}>
            Check again
          </button>
        </p>
      )}
      {review && (
        <div className="fm-notice">
          <strong>{review.title}</strong>
          <p>
            {review.visibility === "private"
              ? "Only you and the collection managers"
              : "All readers of the owning space"}{" "}
            can read your answers.{" "}
            {isSharedDocument(review)
              ? "Page editors can continue editing."
              : review.amend === "author"
                ? "You can amend your response while open."
                : "You cannot amend after submitting."}
          </p>
          <button
            type="button"
            className="button"
            onClick={() => {
              accept(review);
              show(undefined);
            }}
          >
            Use these settings
          </button>
        </div>
      )}
      {recovered && (
        <p className="fm-notice">
          <a href={"/responses/" + recovered.id} target="_blank" rel="noreferrer">
            Review saved {shared ? "document" : amend ? "response" : "draft"} ↗
          </a>{" "}
          {shared
            ? "Save changes to update this document."
            : me
              ? amend
                ? "Save an amendment to apply your latest answers."
                : "Submit or save your changes to this draft."
              : "Anonymous responses can’t be amended. Copy your changes before leaving."}
        </p>
      )}
      <Form
        key={base?.meta?.versionId}
        recoverable={!!collection}
        allowIncomplete={shared}
        review={
          conflict
            ? () => (
                <DocumentReview
                  review={conflict}
                  apply={(next) => {
                    setBase(conflict.latest);
                    setPrefill(next);
                    compare(undefined);
                  }}
                />
              )
            : undefined
        }
        questionnaire={q}
        context={launch(me)}
        response={prefill ?? previous}
        submitLabel={
          shared
            ? "Save changes"
            : amend
              ? "Save amendment"
              : sessionQuestionnaire(q)
                ? "Propose session"
                : "Submit response"
        }
        onSubmit={paused || closed || routingError || blocked || review ? undefined : save}
        onDraft={!collection && me && !amend && !closed ? save : undefined}
      />
    </>
  );
}
