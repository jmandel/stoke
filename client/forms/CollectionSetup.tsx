import { useState, useEffect } from "react";
import { Check, CalendarClock, ArrowRight, Globe2 } from "lucide-react";
import { type Collection, effectiveStatus, isSharedDocument } from "../../src/forms/collection";
import { canonicalOf, formTitle, type Questionnaire } from "../../src/forms/model";
import { isPageQuestionnaire } from "../../src/forms/pageEligibility";
import { pageUrl } from "../../src/wiki/urls";
import { read } from "../api";
import { useData } from "../useData";
import { Link, useWorkspace, go, notify } from "../workspace";
import { Wait } from "../process/common";
import { loadPageForms } from "../wiki/formChoices";
import { type Home, homeOf, loadHome, saveCollection, collectionPath, loadCollection } from "./collections";
import { Questions } from "./Questions";

export const localTime = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const localField = (date?: string) => {
  if (!date) return "";
  const d = new Date(date);
  return new Date(+d - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
export function periodError(c: Collection) {
  if (c.start === "") return "Enter an opening time.";
  if (c.start && c.end && Date.parse(c.start) >= Date.parse(c.end))
    return "Choose a closing time after the opening time.";
  if (c.status === "open" && c.end && Date.parse(c.end) <= Date.now())
    return "Remove the past closing time or choose a future date before reopening.";
}
export function Timing({ c, change }: { c: Collection; change: (patch: Partial<Collection>) => void }) {
  const [scheduled, schedule] = useState(!!c.start && Date.parse(c.start) > Date.now());
  const mode = c.status === "closed" ? "closed" : scheduled ? "schedule" : "open";
  return (
    <fieldset className="fc-group">
      <legend>Timing</legend>
      <div className="fm-tools">
        {(
          [
            ["open", "Open now"],
            ["schedule", "Schedule"],
            ["closed", "Keep closed"],
          ] as const
        ).map(([key, label]) => (
          <label key={key}>
            <input
              type="radio"
              name={"timing-" + c.id}
              checked={mode === key}
              onChange={() => {
                schedule(key === "schedule");
                change({
                  status: key === "closed" ? "closed" : "open",
                  start:
                    key === "schedule"
                      ? new Date(Math.ceil((Date.now() + 3600000) / 60000) * 60000).toISOString()
                      : undefined,
                });
              }}
            />
            {label}
          </label>
        ))}
      </div>
      <div className="fc-fields">
        {(["start", "end"] as const).map((k) =>
          k === "start" && mode !== "schedule" ? null : (
            <label key={k} className="fm-field">
              {k === "start" ? "Open at" : "Close at (optional)"}
              <input
                className="input"
                type="datetime-local"
                value={localField(c[k])}
                onChange={(e) =>
                  change({
                    [k]: e.target.value ? new Date(e.target.value).toISOString() : k === "start" ? "" : undefined,
                  })
                }
              />
            </label>
          ),
        )}
      </div>
      <small>
        <CalendarClock size={13} /> {Intl.DateTimeFormat().resolvedOptions().timeZone} · {periodLabel(c)}
      </small>
    </fieldset>
  );
}
export function periodLabel(c: Pick<Collection, "start" | "end">) {
  return (
    [c.start && "Opens " + localTime(c.start), c.end && "Closes " + localTime(c.end)].filter(Boolean).join(" · ") ||
    "No scheduled dates"
  );
}
export function Policy({
  c,
  change,
  isPublic,
  locked = false,
}: {
  locked?: boolean;
  c: Collection;
  change: (patch: Partial<Collection>) => void;
  isPublic: boolean;
}) {
  const shared = isSharedDocument(c);
  return (
    <fieldset className="fc-group">
      <legend>Participation</legend>
      {(isPublic || shared) && (
        <label className="fm-field">
          How should people work?
          <select
            className="input"
            value={shared ? "shared" : "formal"}
            disabled={locked}
            onChange={(e) =>
              change(e.target.value === "shared" ? { amend: "editors", visibility: "readers" } : { amend: "author" })
            }
          >
            <option value="formal">Individual submissions</option>
            <option value="shared">Shared register</option>
          </select>
        </label>
      )}
      {shared ? (
        <p className="fm-notice">
          <Globe2 size={15} /> Anyone can read saved entries immediately. While open, page editors can update any
          entry, including unfinished work. Each save records the editor.
        </p>
      ) : (
        <>
          <label className="fm-field">
            Who can read responses?
            <select
              className="input"
              disabled={locked}
              value={c.visibility}
              onChange={(e) => change({ visibility: e.target.value as Collection["visibility"] })}
            >
              <option value="private">Response author and collection managers</option>
              <option value="readers">Everyone who can read the owning space (default)</option>
            </select>
          </label>
          {isPublic && c.visibility === "readers" && (
            <p className="fm-notice">
              <Globe2 size={15} /> This space is public. Anyone can read submitted answers.
            </p>
          )}
        </>
      )}
      {locked && <small>Access and editing mode are fixed after the first save.</small>}
      <label>
        <input
          type="checkbox"
          checked={c.submit === "signed-in-readers"}
          onChange={(e) => change({ submit: e.target.checked ? "signed-in-readers" : "disabled" })}
        />
        {shared ? "Signed-in readers can add entries" : "Signed-in readers can submit responses"}
      </label>
      {!shared && (
        <label>
          <input
            type="checkbox"
            checked={c.amend === "author"}
            onChange={(e) => change({ amend: e.target.checked ? "author" : "disabled" })}
          />
          Authors can amend their own responses while open
        </label>
      )}
      <small>The creator and space administrators manage the collection.</small>
    </fieldset>
  );
}
function ChooseHome({ change, space }: { change: (h: Home) => void; space?: string }) {
  const [q, set] = useState(""),
    [term, search] = useState("");
  const spaces = useWorkspace((s) => s.spaces);
  useEffect(() => {
    const id = setTimeout(() => search(q.trim()), 220);
    return () => clearTimeout(id);
  }, [q]);
  const [selected, select] = useState(space || "");
  const scoped = spaces.find((s) => s.key === selected);
  const path =
    "Composition?type=wiki-page&status=amended,final&category:not=archived&_elements=title,subject&_sort=-date&_count=12" +
    (term ? "&title:contains=" + encodeURIComponent(term) : "") +
    (scoped ? "&subject=Group/" + scoped.id : "");
  const { data, error } = useData(path, (signal) => read(path, signal));
  return (
    <>
      <label className="fm-field">
        Owning space
        <select className="input" value={selected} onChange={(e) => select(e.target.value)}>
          <option value="">Find a page across all spaces</option>
          {spaces.map((s) => (
            <option key={s.id} value={s.key}>
              {s.name} · {s.key}
            </option>
          ))}
        </select>
      </label>
      <label className="fm-field">
        Collection page{scoped ? " in " + scoped.name : ""}
        <input
          className="input"
          type="search"
          placeholder="Find a published page by title"
          value={q}
          onChange={(e) => set(e.target.value)}
        />
      </label>
      {!data ? (
        <Wait error={error} />
      ) : !data.entry?.length ? (
        <p>No published pages found. Try a different title or space.</p>
      ) : (
        <div className="fc-choices">
          {data.entry.map((entry: any) => {
            const h = homeOf(entry.resource);
            return (
              <button key={h.id} className="fm-row" onClick={() => change(h)}>
                <strong>{h.title}</strong>
                <span>{spaces.find((s) => s.id === h.space)?.key}</span>
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
export function useHomeActions(id?: string) {
  return useData(id ? "home:" + id : "", async (signal) => {
    const parameters = await read("Composition/" + id + "/$collection-actions", signal);
    const allowed = (key: string) =>
      parameters.parameter?.some((p: any) => p.name === key && p.valueBoolean === true);
    return { manage: allowed("manage"), isPublic: allowed("public"), editDocument: allowed("editDocument") };
  });
}
export function OwningSpace({ home }: { home: Home }) {
  const space = useWorkspace((s) => s.spaces.find((x) => x.id === home.space));
  return (
    <>
      {space?.name || space?.key || "Collection page"} · <Link to={pageUrl(home)}>{home.title}</Link>
    </>
  );
}
export function Review({ c, home, template }: { c: Collection; home: Home; template?: Questionnaire }) {
  const shared = isSharedDocument(c);
  return (
    <div className="fc-review">
      <h3>{c.title}</h3>
      <p>
        <OwningSpace home={home} /> <br />
        {formTitle(template)} · v{template?.version}
      </p>
      {shared ? (
        <p>
          {c.submit === "disabled"
            ? "Shared document · New entries disabled"
            : "Shared register · Signed-in readers can add entries"}
          . Anyone can read saved work. Page editors can update unfinished and completed entries while open.
        </p>
      ) : (
        <>
          <p>
            {c.visibility === "readers" ? "All readers of the owning space" : "Only the author and managers"} can read
            each response.
          </p>
          <p>
            {c.submit === "disabled" ? "Submissions disabled" : "Signed-in readers can submit"} ·{" "}
            {c.amend === "author" ? "Authors can amend" : "Amendments disabled"}
          </p>
        </>
      )}
      <p>
        <strong>{effectiveStatus(c)}</strong> · {periodLabel(c)}
      </p>
    </div>
  );
}
export function CollectionSetup({
  template,
  home,
  onCreated,
  onCancel,
  initial,
  space,
  onBusy,
  restrictHome,
}: {
  onBusy?: (busy: boolean) => void;
  restrictHome?: boolean;
  template: Questionnaire;
  home?: Home;
  onCreated: (id: string) => void;
  onCancel: () => void;
  initial?: Collection;
  space?: string;
}) {
  const [chosen, choose] = useState(home);
  const [c, set] = useState<Collection>(() => ({
    id: "fc-" + crypto.randomUUID(),
    title: initial ? "" : formTitle(template),
    home: home?.id || "",
    questionnaire: canonicalOf(template),
    status: "open",
    submit: initial?.submit ?? "signed-in-readers",
    amend: initial?.amend ?? "author",
    visibility: initial?.visibility ?? "readers",
  }));
  const change = (patch: Partial<Collection>) => set((old) => ({ ...old, ...patch }));
  const { data, error } = useHomeActions(chosen?.id);
  const [review, confirm] = useState(false),
    [busy, wait] = useState(false),
    [failure, fail] = useState("");
  const reason = !isPageQuestionnaire(template)
    ? "Choose a published template."
    : !c.title.trim()
      ? "Enter a collection name."
      : !chosen
        ? "Choose a page in the space that manages this collection."
        : !data?.manage
          ? data
            ? "Choose a published page in a space you can access."
            : "Checking access…"
          : isSharedDocument(c) && !data.isPublic
            ? "Choose a public space or switch to individual submissions."
            : periodError(c);
  async function create() {
    if (reason || busy) return;
    wait(true);
    onBusy?.(true);
    fail("");
    try {
      await saveCollection({ ...c, title: c.title.trim() });
      notify("Collection created");
      onCreated(c.id);
    } catch (e: any) {
      fail(e.message);
      wait(false);
    } finally {
      onBusy?.(false);
    }
  }
  return (
    <section className="fc-setup">
      <details>
        <summary>
          Preview {formTitle(template)} · v{template.version}
        </summary>
        <Questions items={template.item} />
      </details>
      {review && chosen ? (
        <>
          <Review c={c} home={chosen} template={template} />
          <p className="fm-notice">
            {data?.isPublic && c.visibility === "readers" && <strong>Responses will be public. </strong>}These
            settings take effect immediately. You can find the collection in Forms even if you discard the page draft.
          </p>
        </>
      ) : (
        <>
          <label className="fm-field">
            Collection name
            <input
              className="input"
              value={c.title}
              placeholder="January session proposals"
              onChange={(e) => change({ title: e.target.value })}
            />
          </label>
          <p className="muted">
            Choose a published page such as the team’s instructions. Its space controls access even when people fill
            out the form on other pages.
          </p>
          {chosen ? (
            <div className="fm-line">
              <div>
                <small>Owning space and collection page</small>
                <div>
                  <OwningSpace home={chosen} />
                </div>
              </div>
              {!restrictHome && (
                <button
                  className="button small"
                  onClick={() => {
                    choose(undefined);
                    change({ home: "" });
                  }}
                >
                  Change page
                </button>
              )}
            </div>
          ) : (
            <ChooseHome
              space={space}
              change={(h) => {
                choose(h);
                change({ home: h.id });
              }}
            />
          )}
          <Policy c={c} change={change} isPublic={data?.isPublic ?? false} />
          <Timing c={c} change={change} />
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {reason && <p className="muted">{reason}</p>}
      {failure && <p role="alert">{failure}</p>}
      <div className="fm-line">
        <button className="button" disabled={busy} onClick={() => (review ? confirm(false) : onCancel())}>
          {review ? "Back" : "Cancel"}
        </button>
        <button
          className="button primary"
          disabled={busy || !!reason}
          onClick={() => (review ? create() : confirm(true))}
        >
          {review ? (
            <>
              <Check size={15} />
              Create collection
            </>
          ) : (
            <>
              Review collection
              <ArrowRight size={15} />
            </>
          )}
        </button>
      </div>
    </section>
  );
}
export function NewCollection({ params }: { params: URLSearchParams }) {
  const spaces = useWorkspace((s) => s.spaces),
    [text, set] = useState("");
  const template = params.get("template"),
    home = params.get("home"),
    source = params.get("from"),
    space = params.get("space") || undefined;
  const { data, error } = useData("create:" + params, async (signal) => {
    for (const id of [source, home, template]) {
      if (id && (!/^[a-zA-Z0-9.-]{1,64}$/.test(id) || /^\.+$/.test(id)))
        throw Error("Invalid form or page identifier.");
    }
    const initial = source ? (await loadCollection(source, signal)).c : undefined;
    const h = home || initial?.home;
    const [chosen, q, options] = await Promise.all([
      h ? loadHome(h, signal) : undefined,
      template ? read<Questionnaire>("Questionnaire/" + template, signal) : undefined,
      template ? [] : loadPageForms(signal, spaces),
    ]);
    return { chosen, q, options, initial };
  });
  return (
    <>
      <Link to="/forms?tab=collections">Forms</Link>
      <h1>{source ? "Start another collection" : "New collection"}</h1>
      {!data ? (
        <Wait error={error} />
      ) : data.q ? (
        <CollectionSetup
          key={template}
          template={data.q}
          initial={data.initial}
          home={data.chosen}
          space={space}
          onCreated={(id) => {
            useWorkspace.getState().refresh();
            go(collectionPath(id), true);
          }}
          onCancel={() => go("/forms?tab=collections")}
        />
      ) : (
        <>
          <p>Choose a published template for a fresh set of answers.</p>
          <div className="fm-line">
            <input
              type="search"
              className="input"
              aria-label="Find templates"
              placeholder="Find a template"
              value={text}
              onChange={(e) => set(e.target.value)}
            />
            <div className="fm-tools">
              <Link className="button" to="/forms?tab=collections">
                Use existing collection
              </Link>
              <Link
                className="button"
                to={
                  "/forms/new?from=collection" +
                  (home ? "&home=" + encodeURIComponent(home) : "") +
                  (space ? "&space=" + encodeURIComponent(space) : "")
                }
              >
                New template
              </Link>
            </div>
          </div>
          {data.options
            .filter((q) => formTitle(q).toLowerCase().includes(text.trim().toLowerCase()))
            .map((q) => (
              <Link
                key={q.id}
                className="fm-row"
                to={
                  collectionPath("new") + "?" + new URLSearchParams({ ...Object.fromEntries(params), template: q.id })
                }
              >
                <div>
                  <strong>{formTitle(q)}</strong>
                  <small>{q.publisher}</small>
                </div>
                Version {q.version}
                <ArrowRight size={16} />
              </Link>
            ))}
          {!data.options.length && <p>Publish a template first to start collecting responses.</p>}
        </>
      )}
    </>
  );
}
