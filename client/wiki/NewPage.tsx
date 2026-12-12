import React, { useEffect, useState } from "react";
import { ArrowRight, CalendarDays, File, LayoutTemplate } from "lucide-react";
import { fromTemplate, getPage, startPage } from "../../src/wiki/api";
import { type NewPage as InitialPage } from "../../src/wiki/model";
import { dayAt, meetingId, seriesKey, agendaReferences, issueAgenda } from "../../src/wiki/minutes";
import { Overlay } from "./Overlay";
import { useTree } from "../tree";
import { seedMinutes, existingMeeting } from "./meetings";
import { go, identify, Link, useWorkspace } from "../workspace";

const choices = [
  { label: "Blank page", icon: File },
  { label: "Meeting minutes", icon: CalendarDays },
  { label: "From a template", icon: LayoutTemplate },
];
export function NewPage({ query }: { query: URLSearchParams }) {
  const spaces = useWorkspace((s) => s.spaces);
  const [key, setKey] = useState(query.get("space") || useWorkspace.getState().activeSpace || spaces[0]?.key);
  const space = spaces.find((s) => s.key === key);
  const [tpl, select] = useState(query.get("template") || "");
  const templateMode = query.get("type") === "wiki-template";
  const [choice, choose] = useState(query.has("minutes") || query.get("type") === "minutes" ? 1 : tpl ? 2 : 0);
  const tree = useTree(space?.id);
  const templates = tree?.templates || [];
  const [title, name] = useState(query.get("series") || "");
  const [zone, setZone] = useState(() => query.get("zone") || Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [day, date] = useState(() => query.get("day") || dayAt(Intl.DateTimeFormat().resolvedOptions().timeZone));
  const [nameOverride, rename] = useState("");
  const [parent, under] = useState(query.get("parent") || "");
  const [locating, pickLocation] = useState(false);
  const [needle, find] = useState("");
  const [showZones, setShowZones] = useState(false);
  const matches = locating
    ? tree?.latest.filter((r) => r.title.toLowerCase().includes(needle.toLowerCase())).slice(0, 40)
    : [];
  const setParent = (id: string) => {
    under(id);
    pickLocation(false);
    find("");
  };
  const [agenda, setAgenda] = useState("");
  const [live, setLive] = useState(false);
  const [busy, wait] = useState(false);
  const [problem, fail] = useState("");

  const minutes = choice === 1;

  const prior =
    minutes &&
    tree?.latest
      .filter((row) => row.meeting && seriesKey(row.meeting.series) === seriesKey(title) && row.meeting.day < day)
      .sort((a, b) => b.meeting!.day.localeCompare(a.meeting!.day))[0];
  useEffect(() => {
    if (space) useWorkspace.getState().focusSpace(space.key);
  }, [space?.key]);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!space || busy || !title.trim()) return;
    const me = await identify();
    if (!me) return;
    wait(true);
    fail("");
    try {
      if (minutes) dayAt(zone);
      const meeting = minutes ? { series: title.trim(), day, zone } : undefined;
      const id = meeting && meetingId(space.id, meeting);
      if (meeting) {
        const old = await existingMeeting(space.id, meeting);
        if (old) {
          go("/pages/" + old.id + "/edit", true);
          return;
        }
      }
      const previous = prior ? await getPage(prior.id) : undefined;
      const source = (choice === 2 || minutes) && tpl ? await getPage(tpl) : undefined;
      if (source && (source.type !== "wiki-template" || source.status === "preliminary"))
        throw Error("Choose a published template.");
      const topics = [agendaReferences(agenda), live ? issueAgenda : ""].filter(Boolean).join("\n\n");
      const data: InitialPage = {
        title: meeting ? nameOverride.trim() || day + " · " + meeting.series : title.trim(),
        space: space.id,
        author: me,
        parent: parent || undefined,
        id,
        meeting,
        type: templateMode ? "wiki-template" : "wiki-page",
        ...(source ? fromTemplate(source) : { sections: [] }),
      };
      if (meeting) data.sections = seedMinutes(meeting, topics, previous, source);
      const page = await startPage(data).catch(async (e) => {
        // A co-chair may have reserved the same series and day since the read.
        if (meeting && [403, 409, 412].includes(e.status)) {
          const other = await existingMeeting(space.id, meeting);
          if (other) return other;
        }
        throw e;
      });
      useWorkspace.getState().refresh();
      go("/pages/" + page.id + "/edit", true);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  };
  return (
    <div className="folio">
      <form className="folio-new" onSubmit={save}>
        <span className="eyebrow">Shared draft</span>
        <h1>{templateMode ? "Create a template" : "Start a page"}</h1>
        {!templateMode && (
          <div className="folio-choices">
            {choices.map(({ label, icon: Icon }, i) => (
              <button key={label} type="button" onClick={() => choose(i)} aria-pressed={choice === i}>
                <Icon />
                {label}
              </button>
            ))}
          </div>
        )}
        <label>
          Space
          <select
            className="input"
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              select("");
              under("");
            }}
          >
            {spaces.map((s) => (
              <option value={s.key} key={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        {!templateMode && (
          <>
            <label>
              Under
              <button
                type="button"
                className="input folio-location"
                aria-haspopup="dialog"
                onClick={() => pickLocation(true)}
              >
                {tree?.byId.get(parent)?.title || parent || "Top level"}
                <span>Change</span>
              </button>
            </label>
            {locating && (
              <Overlay heading="Choose a parent page" close={() => pickLocation(false)}>
                <label>
                  Page title
                  <input
                    className="input"
                    data-initial
                    value={needle}
                    onChange={(e) => find(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (needle && matches?.length) setParent(matches[0].id);
                      }
                    }}
                  />
                </label>
                <button type="button" className="folio-jump" onClick={() => setParent("")}>
                  Top level
                </button>
                {matches?.map((p) => (
                  <button className="folio-jump" type="button" key={p.id} onClick={() => setParent(p.id)}>
                    {p.title}
                  </button>
                ))}
                {matches?.length === 40 && <small>Showing the first 40 pages. Type to narrow the list.</small>}
              </Overlay>
            )}
          </>
        )}
        {(choice === 2 || minutes) && (
          <label>
            Template
            <select className="input" required={!minutes} value={tpl} onChange={(e) => select(e.target.value)}>
              <option value="">{minutes ? "Standard minutes" : "Choose a template"}</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
              {tpl && !templates.some((t) => t.id === tpl) && <option value={tpl}>{tpl}</option>}
            </select>
          </label>
        )}
        <label>
          {minutes ? "Meeting series" : "Title"}
          <input
            className="input"
            placeholder={minutes ? "Weekly work group call" : "Give the page a name"}
            list={minutes ? "folio-series" : undefined}
            autoFocus
            required
            value={title}
            onChange={(e) => name(e.target.value)}
          />
        </label>
        {minutes && (
          <>
            <datalist id="folio-series">
              {[...new Set(tree?.latest.flatMap((r) => (r.meeting ? [r.meeting.series] : [])))].map((series) => (
                <option key={series} value={series} />
              ))}
            </datalist>
            <label>
              Meeting date · {zone}
              <input type="date" required className="input" value={day} onChange={(e) => date(e.target.value)} />
            </label>
            <details onToggle={(e) => setShowZones(e.currentTarget.open)}>
              <summary>Title and time zone</summary>
              <label>
                Page title
                <input
                  className="input"
                  placeholder={day + " · " + title}
                  value={nameOverride}
                  onChange={(e) => rename(e.target.value)}
                />
              </label>
              <label>
                Time zone
                <input
                  className="input"
                  list="meeting-zones"
                  required
                  value={zone}
                  onChange={(e) => setZone(e.target.value)}
                />
              </label>
              <datalist id="meeting-zones">
                {showZones && Intl.supportedValuesOf("timeZone").map((z) => <option key={z} value={z} />)}
              </datalist>
            </details>
            {prior && (
              <small>
                Includes the published version of <Link to={"/pages/" + prior.id}>{prior.title}</Link> for approval.
              </small>
            )}
            <label>
              Agenda
              <textarea
                className="input"
                rows={3}
                placeholder="Paste topics or issue links, one per line"
                value={agenda}
                onChange={(e) => setAgenda(e.target.value)}
              />
            </label>
            <label>
              <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> Include open FHIR issues
              for this space
            </label>
          </>
        )}
        {problem && <p role="alert">{problem}</p>}
        <footer>
          <Link to={space ? "/s/" + space.key + "/pages" : "/"}>Cancel</Link>
          <button className="button primary" disabled={busy || !space || !title.trim()}>
            {minutes ? "Start or join minutes" : "Create draft"}
            <ArrowRight />
          </button>
        </footer>
      </form>
    </div>
  );
}
