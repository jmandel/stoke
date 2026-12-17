import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, ClipboardList, ExternalLink, Info, RefreshCw, Search } from "lucide-react";
import {
  canonicalOf,
  formTitle,
  spaceOf,
  type Questionnaire,
  type QuestionnaireResponse,
} from "../../src/forms/model";
import { isSharedDocument } from "../../src/forms/collection";
import { isPageQuestionnaire } from "../../src/forms/pageEligibility";
import type { InsertionPoint } from "../../src/wiki/format";
import type { Page } from "../../src/wiki/model";
import { loadPageForm } from "../../src/wiki/pageForm";
import { loadActions, loadHome } from "../forms/collections";
import { read, write, all } from "../api";
import { launch, match } from "../forms/context";
import { submitResponse } from "../forms/submission";
import { Form } from "../issues/Form";
import { ReadFailure } from "../ReadFailure";
import { useSnapshot } from "../useData";
import { notify, useWorkspace } from "../workspace";
import {
  canPlaceCollection,
  savedPlacement,
  formPopularity,
  loadPageForms,
  publicFormSpace,
  rankForms,
  type PageFormChoice,
} from "./formChoices";
import { CollectionSetup, useHomeActions } from "../forms/CollectionSetup";
import { CollectionPicker, FormPlacement } from "./FormPlacement";
import { Overlay } from "./Overlay";

type Props = { page: Page; point: InsertionPoint; close: () => void };

export function FormInsert({ page, point, close }: Props) {
  const me = useWorkspace((s) => s.me);
  const spaces = useWorkspace((s) => s.spaces);
  const space = spaces.find((s) => s.id === page.space && !s.restricted);
  const [mode, switchMode] = useState<"template" | "collection" | "response" | "fill">("template");
  const [placement, place] = useState<{ id: string; created: boolean }>();
  const builder = useRef<Window | null>(null);
  const [published, setPublished] = useState("");
  const [search, setSearch] = useState("");
  const [refresh, reload] = useState(0);
  const [choice, choose] = useState<PageFormChoice>();
  const [busy, setBusy] = useState(false);
  const dirty = useRef(false);
  const forms = useSnapshot(mode === "template" ? "page-forms:" + refresh : "", (signal) =>
    loadPageForms(signal, spaces),
  );
  const counts = useSnapshot(forms.data?.length ? "page-form-counts:" + refresh : "", (signal) =>
    formPopularity(forms.data!, signal),
  );
  const ranked = useMemo(() => rankForms(forms.data ?? [], counts.data), [forms.data, counts.data]);
  const label = (q: Questionnaire) =>
    [spaces.find((s) => s.id === spaceOf(q))?.name, q.publisher, "v" + q.version].filter(Boolean).join(" · ");
  const term = search.trim().toLowerCase();
  const matches = ranked.filter(({ q }) =>
    [formTitle(q), q.description, label(q)].join(" ").toLowerCase().includes(term),
  );
  useEffect(() => {
    function receive(event: MessageEvent) {
      if (
        !builder.current ||
        event.origin !== location.origin ||
        event.source !== builder.current ||
        event.data?.type !== "stoke-template-published" ||
        typeof event.data?.id !== "string"
      )
        return;
      setPublished(event.data.id);
      reload((n) => n + 1);
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  useEffect(() => {
    if (!published || !forms.data || mode !== "template" || choice || placement || dirty.current) return;
    const selected = forms.data.find((f) => f.id === published);
    if (selected) choose(selected);
    else notify("The published version is unavailable for this page. Refresh to try again.", "error");
    setPublished("");
  }, [forms.data, published, choice, mode, placement]);
  const leave = (action: () => void) => {
    if (busy || (dirty.current && !confirm("Discard the answers in this dialog?"))) return;
    dirty.current = false;
    action();
  };

  return (
    <Overlay heading="Add a form" close={() => leave(close)} busy={busy}>
      <div className="folio-form">
        {!me ? (
          <p>Choose an account to add a form.</p>
        ) : placement && mode !== "fill" ? (
          <FormPlacement
            {...placement}
            point={point}
            close={close}
            single={mode === "response"}
            back={() => {
              switchMode(mode === "response" ? "response" : "collection");
              place(undefined);
            }}
          />
        ) : choice || placement ? (
          <Fill
            key={choice?.id || placement?.id}
            choice={choice}
            target={placement?.id}
            page={page}
            created={(id) => {
              setBusy(false);
              dirty.current = false;
              place({ id, created: true });
              choose(undefined);
            }}
            leave={leave}
            me={me}
            point={point}
            done={close}
            back={() =>
              leave(() => {
                choose(undefined);
                place(undefined);
              })
            }
            busy={busy}
            setBusy={setBusy}
            mark={(value) => {
              dirty.current = value;
            }}
          />
        ) : (
          <>
            <div className="folio-form-modes" role="group" aria-label="What to add">
              {(
                [
                  ["template", "Use a form"],
                  ["fill", "Fill out a collection"],
                  ["collection", "Show an existing collection"],
                  ["response", "Show a response"],
                ] as const
              ).map(([id, label]) => (
                <button key={id} type="button" aria-pressed={mode === id} onClick={() => switchMode(id)}>
                  {label}
                </button>
              ))}
            </div>
            {mode !== "template" ? (
              <CollectionPicker
                key={mode}
                fill={mode === "fill"}
                space={page.space ?? ""}
                single={mode === "response"}
                choose={(id) => place({ id, created: false })}
              />
            ) : (
              <>
                <p>Choose a form to start a shared document. You can save it before all questions are answered.</p>
                <div className="folio-form-tools">
                  <label className="folio-filter">
                    <Search />
                    <input
                      type="search"
                      data-initial
                      autoFocus
                      aria-label="Find a form"
                      placeholder="Search forms"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && matches.length && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          choose(matches[0].q);
                        }
                      }}
                    />
                  </label>
                  <button
                    className="icon-button"
                    type="button"
                    aria-label="Refresh forms"
                    title="Refresh forms"
                    disabled={!forms.data && !forms.error}
                    onClick={() => reload((n) => n + 1)}
                  >
                    <RefreshCw />
                  </button>
                </div>
                {forms.error ? (
                  <ReadFailure retry={forms.retry}>Couldn’t load forms. {forms.error}</ReadFailure>
                ) : !forms.data ? (
                  <p role="status">Loading forms…</p>
                ) : !matches.length ? (
                  <p role="status" className="muted">
                    {term
                      ? "No matching forms. Try another search."
                      : "There are no active forms available for this page."}
                  </p>
                ) : (
                  <>
                    {counts.error ? (
                      <ReadFailure retry={counts.retry}>
                        Couldn’t load response counts. Showing forms by name.
                      </ReadFailure>
                    ) : (
                      <div className="folio-form-order" role="status">
                        {counts.data ? "Most responses first" : "Counting responses…"}
                      </div>
                    )}
                    <div className="folio-form-list">
                      {matches.map(({ q, count }) => (
                        <button type="button" key={q.id} onClick={() => choose(q)}>
                          <ClipboardList />
                          <span>
                            <strong>{formTitle(q)}</strong>
                            {q.description && <span className="folio-form-description">{q.description}</span>}
                            <small>{label(q)}</small>
                          </span>
                          {count !== undefined && (
                            <small>
                              {count.toLocaleString()} {count === 1 ? "response" : "responses"}
                            </small>
                          )}
                          <ChevronRight />
                        </button>
                      ))}
                    </div>
                  </>
                )}
                <div className="folio-form-new">
                  <a
                    href={"/forms/new?from=wiki" + (space ? "&space=" + encodeURIComponent(space.id) : "")}
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                      builder.current = window.open(e.currentTarget.href, "_blank");
                      if (builder.current) e.preventDefault();
                    }}
                    target="_blank"
                    rel="noreferrer"
                  >
                    New form <ExternalLink />
                  </a>
                  <small>Publish in the new tab to continue here.</small>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Overlay>
  );
}

function Fill({
  page,
  created,
  leave,
  choice,
  target,
  me,
  point,
  done,
  back,
  busy,
  setBusy,
  mark,
}: {
  choice?: PageFormChoice;
  target?: string;
  page: Page;
  created: (id: string) => void;
  leave: (action: () => void) => void;
  me: string;
  point: InsertionPoint;
  done: () => void;
  back: () => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
  mark: (value: boolean) => void;
}) {
  async function getForm(signal: AbortSignal) {
    if (target) {
      const [{ collection, q }, actions] = await Promise.all([
        loadPageForm(
          { collection: "Basic/" + target, view: "definition" },
          {
            read: (path) => read(path, signal),
            all: (path) => all(path, signal),
          },
        ),
        loadActions(target, signal),
      ]);
      if (!actions.submit || !isPageQuestionnaire(q))
        throw Error(actions.reason || "This collection is not accepting responses.");
      const home = await loadHome(collection.home, signal);
      const spaces = useWorkspace.getState().spaces;
      if (!canPlaceCollection({ ...collection, space: home.space ?? "", count: 0 }, page.space ?? "", spaces))
        throw Error("This collection cannot be shown in the page’s space.");
      return { q, collection, home, isPublic: spaces.some((s) => s.id === home.space && !s.restricted) };
    }
    const q = await read<Questionnaire>("Questionnaire/" + choice!.id, signal);
    if (
      !isPageQuestionnaire(q) ||
      !publicFormSpace(q, useWorkspace.getState().spaces) ||
      q.id !== choice!.id ||
      canonicalOf(q) !== canonicalOf(choice!)
    )
      throw Error("This version is no longer available. Return to the list and refresh it.");
    return { q };
  }
  const { data: original, error, retry } = useSnapshot(target ? "collection:" + target : choice!.id, getForm);
  // Refresh only the terms. The mounted Form retains the answers, and the
  // retry uses the original submission identifier and an explicit new review.
  const [revision, recheck] = useState(0);
  const [accepted, accept] = useState(0);
  const current = useSnapshot(revision ? target + ":" + revision : "", getForm);
  const reviewing = accepted !== revision;
  const q = original?.q;
  const changed = q && current.data && canonicalOf(current.data.q) !== canonicalOf(q);
  const data = current.data ?? original;
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (reviewing) notice.current?.focus();
  }, [reviewing]);
  const collection = data?.collection;
  const shared = !target || isSharedDocument(collection);
  const privateAnswer = collection?.visibility === "private";
  const pageId = page.id;
  const published = page.status !== "preliminary" && !!page.versionId;
  const home = useHomeActions(target ? undefined : page.id);
  const [collect, setup] = useState(false);
  const [nonce] = useState(() => crypto.randomUUID());
  const [earlier, recover] = useState<QuestionnaireResponse>();
  const [saved, remember] = useState<{ id: string; block: string }>();
  function insert(block: string) {
    try {
      if (!point.apply(block, true)) return;
    } catch {
      // The editor can lose its selection during a concurrent change.
      return;
    }
    done();
    notify(
      privateAnswer
        ? "Private response saved. The page draft links to the collection."
        : target
          ? "Response saved and added to the page draft."
          : "Form saved and added to the page draft.",
    );
  }
  async function submit(next: QuestionnaireResponse) {
    if (!q || busy || saved || reviewing) return;
    setBusy(true);
    try {
      if (!pageId) throw Error("Wait for the page to load before submitting.");
      const out = earlier
        ? await write<QuestionnaireResponse>(
            "PUT",
            "QuestionnaireResponse/" + earlier.id,
            { ...next, status: shared ? "in-progress" : "amended" },
            match(earlier),
          )
        : await submitResponse(next, me, nonce, recover, target ? undefined : pageId, collection);
      if (!out?.id || out.questionnaire !== canonicalOf(q))
        throw Error("Couldn’t confirm the saved response. Please retry.");
      const block = savedPlacement(out.id, collection);
      mark(false);
      remember({ id: out.id, block });
      insert(block);
    } catch (error: any) {
      if (target && !earlier && [403, 404, 409, 412].includes(error.status)) recheck((n) => n + 1);
      else throw error;
    } finally {
      setBusy(false);
    }
  }
  if (collect && q)
    return (
      <CollectionSetup
        template={q}
        home={page}
        restrictHome
        onBusy={setBusy}
        onCreated={created}
        onCancel={() => setup(false)}
      />
    );
  if (saved)
    return (
      <div className="folio-form-saved">
        <h3>Response saved</h3>
        <p role="alert">
          The editor couldn’t add the response at your selection. Try inserting again or copy this block into the
          page.
        </p>
        <a href={"/responses/" + saved.id} target="_blank" rel="noreferrer">
          Open saved response <ExternalLink />
        </a>
        <textarea
          className="input mono"
          aria-label="Saved response block"
          readOnly
          rows={4}
          value={saved.block}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
        />
        <footer>
          <button className="button primary" type="button" onClick={() => insert(saved.block)}>
            {privateAnswer ? "Insert collection link" : "Insert saved response"}
          </button>
        </footer>
      </div>
    );
  return (
    <>
      <div className="folio-form-tools">
        <button className="button quiet small" type="button" disabled={busy} autoFocus onClick={back}>
          <ArrowLeft /> {target ? "All collections" : "All forms"}
        </button>
        {!target && published && home.data?.manage && q && !earlier && (
          <button className="button small" type="button" disabled={busy} onClick={() => leave(() => setup(true))}>
            Collect responses
          </button>
        )}
      </div>
      {q && (
        <>
          <h3>{collection?.title || formTitle(q)}</h3>
          <small>
            {[collection && formTitle(q), q.publisher, "Version " + q.version].filter(Boolean).join(" · ")}
          </small>
        </>
      )}
      {error ? (
        <ReadFailure retry={retry}>{error}</ReadFailure>
      ) : !q ? (
        <p role="status">Loading form…</p>
      ) : !target && !home.data && home.error ? (
        <ReadFailure retry={home.retry}>Couldn’t check page access.</ReadFailure>
      ) : !target && !home.data ? (
        <p role="status">Checking page access…</p>
      ) : !target && !home.data?.editDocument ? (
        <p role="alert">You need permission to edit forms on this page.</p>
      ) : (
        <>
          <div className="folio-form-notice" ref={notice} tabIndex={-1} role="status">
            <Info />
            <span>
              {reviewing && <strong>Collection settings changed. Your answers are still here. </strong>}
              {reviewing && current.error ? (
                <>
                  {current.error}{" "}
                  <button type="button" className="button small" onClick={current.retry}>
                    Check again
                  </button>
                </>
              ) : reviewing && !current.data ? (
                "Checking who can read your response…"
              ) : changed ? (
                <>The questions changed. Copy your answers before opening the new version.</>
              ) : shared ? (
                <>
                  <strong>
                    {(target ? data?.isPublic : home.data?.isPublic)
                      ? "Your answers will be public."
                      : "Everyone with access to this space can read your answers."}
                  </strong>{" "}
                  Saving shares this form immediately
                  {collection ? (
                    <>
                      {" "}
                      in <strong>{collection.title}</strong>
                    </>
                  ) : null}
                  , even if the page is unpublished or you discard the draft. You can leave questions blank and
                  editors of <strong>{data?.home?.title ?? page.title}</strong> can update the answers later.
                </>
              ) : privateAnswer ? (
                <>
                  Only you and collection managers can read this response. The page will link to{" "}
                  <strong>{collection.title}</strong> on <strong>{data?.home?.title}</strong> without identifying
                  your answer.
                </>
              ) : (
                <>
                  {data?.isPublic && <strong>Your answers will be public. </strong>}
                  Submitting saves your response in <strong>{collection?.title}</strong> and adds it to this draft.{" "}
                  Anyone who can read <strong>{data?.home?.title ?? page.title}</strong> can see it immediately,
                  even if you discard this draft.
                </>
              )}
              {reviewing && current.data && !changed && (
                <p>
                  {shared
                    ? "Page editors can update this form."
                    : collection?.amend === "author"
                      ? "You can amend your response while open."
                      : "You cannot amend after submitting."}{" "}
                  <button type="button" className="button small" onClick={() => accept(revision)}>
                    Use these settings
                  </button>
                </p>
              )}
            </span>
          </div>
          {earlier && (
            <p>
              <a href={"/responses/" + earlier.id} target="_blank" rel="noreferrer">
                Review earlier response <ExternalLink />
              </a>{" "}
              Save again to include your latest answers.
            </p>
          )}
          <div
            onChangeCapture={() => mark(true)}
            onClickCapture={(e) => {
              if ((e.target as Element).closest('button[type="button"]')) mark(true);
            }}
          >
            <Form
              questionnaire={q}
              context={launch(me)}
              response={earlier}
              recoverable
              review={reviewing ? () => null : undefined}
              onSubmit={submit}
              allowIncomplete={shared}
              submitLabel={
                shared
                  ? "Save and insert"
                  : privateAnswer
                    ? "Submit and insert collection link"
                    : earlier
                      ? "Save amendment and insert"
                      : "Submit and insert"
              }
            />
          </div>
        </>
      )}
    </>
  );
}
