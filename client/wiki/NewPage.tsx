import { startDocument, structuredTemplate, supportsDocument } from "../../src/wiki/structured";
import { formTitle } from "../../src/forms/model";
import { loadPageForms } from "./formChoices";
import {pageUrl} from "../../src/wiki/urls";
import { suggestedTitle } from "../../src/wiki/creation";
import {useRoster,fetchRoster} from "./Membership";
import {expectedRoll} from "../../src/wiki/membership";
import { igIndex, igTemplate } from "../../src/wiki/igProposal";
import React, { useEffect, useState } from "react";
import { ArrowRight, CalendarDays, File, LayoutTemplate } from "lucide-react";
import { fromTemplate, getPage, startPage } from "../../src/wiki/api";
import { type NewPage as InitialPage } from "../../src/wiki/model";
import { dayAt, meetingId, seriesKey, issueAgenda } from "../../src/wiki/minutes";
import { fixedAgenda } from "./agenda";
import { SavedQueries } from "./SavedQueries";
import { Overlay } from "./Overlay";
import { useTree } from "../tree";
import { useData } from "../useData";
import { priorQueries, seedMinutes, existingMeeting, meetingsIn, seriesTitle } from "./meetings";
import { go, identify, Link, useWorkspace } from "../workspace";

const choices = [
  { label: "Blank page", icon: File },
  { label: "Meeting minutes", icon: CalendarDays },
  { label: "From a template", icon: LayoutTemplate },
];
export function NewPage({ query }: { query: URLSearchParams }) {
  const me = useWorkspace((s) => s.me);
  const spaces = useWorkspace((s) => s.spaces);
  const [key] = useState(query.get("space") || useWorkspace.getState().activeSpace || spaces.find(s=>!s.restricted)?.key);
  const selected=spaces.find(s=>s.key===key);
  if (!selected || selected.restricted) return (
    <div className="folio-empty">
      <h1>{selected ? "Pages are read-only in " + selected.name : "Space unavailable"}</h1>
      <p>Choose a public space to create a page or meeting minutes.</p>
      <div className="flex">
        {selected && <Link className="button" to={"/s/"+selected.key+"/pages"}>View pages</Link>}
        <Link className="button" to="/spaces">Browse spaces</Link>
      </div>
    </div>
  );
  if (!me) return (
    <div className="folio-empty">
      <h1>Start a page in {selected.name}</h1>
      <button className="button primary" onClick={() => void identify()}>Choose account to create</button>
    </div>
  );
  return <StartPage key={me} query={query} initial={selected.key}/>;
}

function StartPage({query,initial}:{query:URLSearchParams;initial:string}) {
  const spaces = useWorkspace((s) => s.spaces).filter(s=>!s.restricted);
  const [key, setKey] = useState(initial);
  const space = spaces.find((s) => s.key === key);
  const [tpl, select] = useState(query.has("questionnaire")?"q:"+query.get("questionnaire"):query.get("template") || "");
  const templateMode = query.get("type") === "wiki-template";
  const [choice, choose] = useState(query.has("minutes") || query.get("type") === "minutes" ? 1 : tpl || query.get("start")==="template" ? 2 : 0);
  const tree = useTree(space?.id);
  const templates = tree?.templates || [];
  const forms = useData(choice===2&&!templateMode?"page-templates/"+spaces.length:"",async signal=>
    (await loadPageForms(signal,spaces,true)).filter(supportsDocument).sort((a,b)=>formTitle(a).localeCompare(formTitle(b))));
  const questionnaire = choice===2 && tpl.startsWith("q:") ? forms.data?.find(q=>q.id===tpl.slice(2)) : undefined;
  const [title, name] = useState(() => query.get("series") || suggestedTitle(query.get("title") || "", dayAt(Intl.DateTimeFormat().resolvedOptions().timeZone), space));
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
  const [carry, setCarry] = useState<"space"|"none"|"previous">();
  const [live, setLive] = useState(false);
  const [busy, wait] = useState(false);
  const [problem, fail] = useState("");

  const minutes = choice === 1;
  const roster=useRoster(minutes?space?.id:undefined);
  const [useTerms,includeTerms]=useState<boolean>();
  const userName=(id:string)=>useWorkspace.getState().users.get(id)?.name||id;
  const expected=expectedRoll(roster.data?.terms??[],day,userName);
  const withTerms=useTerms??(!tpl&&!!roster.data?.terms.length);
  const proposal = choice === 2 && !templateMode && key === "FHIR" && tpl === igTemplate;
  const location = proposal ? igIndex : parent;

  const [body, setBody] = useState(() => issueAgenda.split("\n").slice(1, -1).join("\n"));
  const index = minutes ? meetingsIn(tree) : undefined;
  const series = index?.bySeries.get(seriesKey(title));
  const prior = series?.find((r) => r.day < day && !r.cancelled);
  const same = series?.filter((r) => r.day === day) ?? [];
  const priorId = prior && !same.length ? prior.id : "";
  const {data:queries}=useData(priorId && live ? "prior-queries/"+priorId : "",async()=>priorQueries(await getPage(priorId)));
  const actions=carry==="previous" && !priorId ? "none" : carry ?? (tpl ? "none" : "space");
  const suggested = seriesTitle(title, day, series);
  const chooseSeries = (next: string) => {
    name(next);
    const match = index?.bySeries.get(seriesKey(next))?.[0];
    if (!match) return;
    if (!tpl && match.template) select(match.template);
    if (!parent && match.parent) under(match.parent);
    if (match.zone) setZone(match.zone);
  };
  useEffect(() => {
    if (space) useWorkspace.getState().focusSpace(space.key);
  }, [space?.key]);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!space || busy || !title.trim()) return;
    if (minutes && (!tree || same.length)) return;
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
      if((minutes||choice===2)&&tpl.startsWith("q:")&&!questionnaire)throw Error("Choose an available page template.");
      const source = (choice === 2 || minutes) && tpl && !questionnaire ? await getPage(tpl) : undefined;
      if (source && (source.type !== "wiki-template" || source.status === "preliminary" || !spaces.some(s=>s.id===source.space)))
        throw Error("Choose a published template.");
      if (minutes && live && (!body.trim() || /^\s*`{3,}/m.test(body))) throw Error("Enter a query without a code fence.");
      const topics = [fixedAgenda(agenda), live ? "```issues\n" + body.trim() + "\n```" : ""].filter(Boolean).join("\n\n");
      const data: InitialPage = {
        title: meeting ? nameOverride.trim() || suggested : title.trim(),
        space: space.id,
        author: me,
        parent: location || undefined,
        id,
        meeting,
        type: templateMode ? "wiki-template" : "wiki-page",
        ...(source ? fromTemplate(source) : { sections: [] }),
      };
      if(choice===2 && source)Object.assign(data,structuredTemplate(source,data.title));
      if(questionnaire)Object.assign(data,startDocument(questionnaire));
      if (meeting) {
        const fresh=await fetchRoster(space.id);
        if(fresh.version!==roster.data?.version) {
          useWorkspace.getState().refresh();
          throw Error("Membership changed. Check the meeting roster and try again.");
        }
        data.sections=seedMinutes(meeting,topics,previous,source,actions==="previous" ? "previous" : actions==="space",withTerms?expectedRoll(fresh.terms,day,userName):undefined);
      }
      const page = await startPage(data).catch(async (e) => {
        // A co-chair may have reserved the same series and day since the read.
        if (meeting && [403, 409, 412].includes(e.status)) {
          const other = await existingMeeting(space.id, meeting);
          if (other) return other;
        }
        throw e;
      });
      useWorkspace.getState().refresh();
      go(pageUrl(page) + "/edit", true);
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
        <h1>{templateMode ? "Create a template" : proposal ? "Start an IG proposal" : "Start a page"}</h1>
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
              {proposal ? (
                <Link className="input folio-location" to={"/pages/" + igIndex}>IG Proposals <ArrowRight /></Link>
              ) : <button
                type="button"
                className="input folio-location"
                aria-haspopup="dialog"
                onClick={() => pickLocation(true)}
              >
                {tree?.byId.get(parent)?.title || parent || "Top level"}
                <span>Change</span>
              </button>}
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
            <select
              className="input"
              required={!minutes}
              value={tpl}
              onChange={(e) => {
                select(e.target.value);
                const t = templates.find((t) => t.id === e.target.value);
                if (t && !title.trim() && index?.bySeries.get(seriesKey(t.title))?.some((x) => x.template === t.id))
                  chooseSeries(t.title);
              }}
            >
              <option value="">{minutes ? "Standard minutes" : "Choose a template"}</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
              {!minutes && !!forms.data?.length && <optgroup label="Structured pages">
                {forms.data.map(q=><option key={q.id} value={"q:"+q.id}>{formTitle(q)}</option>)}
              </optgroup>}
              {tpl && !questionnaire && !templates.some((t) => t.id === tpl) && <option value={tpl}>{tpl}</option>}
            </select>
            {!minutes && (questionnaire || proposal || /^template-.+-track$/.test(tpl)) && <small>Start with shared fields. You can convert to freeform at any time.</small>}
            {!minutes && forms.error && <small role="alert">Could not load form templates. {forms.error}</small>}
          </label>
        )}
        <label>
          {minutes ? "Meeting series" : proposal ? "Proposed IG title" : "Title"}
          <input
            className="input"
            placeholder={minutes ? "Weekly work group call" : "Give the page a name"}
            list={minutes ? "folio-series" : undefined}
            autoFocus
            required
            value={title}
            onChange={(e) => chooseSeries(e.target.value)}
          />
        </label>
        {proposal && (
          <small>
            Your shared draft includes the FHIR IG Proposal sections. Describe the scope, realm and code, then
            publish for sponsor review. Record the approval date before you request FMG review.
          </small>
        )}
        {minutes && (
          <>
            <datalist id="folio-series">
              {[...(index?.bySeries.values() || [])]
                .map((group) => group[0].series)
                .map((series) => (
                  <option key={series} value={series} />
                ))}
            </datalist>
            <label>
              Meeting date · {zone}
              <input type="date" required className="input" value={day} onChange={(e) => date(e.target.value)} />
            </label>
            {roster.error&&<p role="alert">{roster.error}</p>}
            {!!roster.data?.terms.length&&<label className="folio-check"><input type="checkbox" checked={withTerms} onChange={e=>includeTerms(e.target.checked)}/> Start the roll from group terms · {expected.length} on this date</label>}
            <details onToggle={(e) => setShowZones(e.currentTarget.open)}>
              <summary>Title and time zone</summary>
              <label>
                Page title
                <input
                  className="input"
                  placeholder={suggested}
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
            {same.length > 0 && (
              <div role="status">
                Minutes already exist on this date.
                {same.map((r) => (
                  <p key={r.id}>
                    <Link to={pageUrl(r)}>Open {r.title}</Link>
                  </p>
                ))}
              </div>
            )}
            {!same.length && prior && (
              <small>
                Includes the published version of <Link to={pageUrl(prior)}>{prior.title}</Link> for approval.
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
              <input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} /> Include a live issue list
            </label>
            <label>
              Open actions
              <select className="input" value={actions} onChange={e=>setCarry(e.target.value as typeof carry)}>
                <option value="none">{tpl ? "Use template settings" : "None"}</option>
                {priorId && <option value="previous">Previous minutes only</option>}
                <option value="space">All pages in this space</option>
              </select>
            </label>
            {actions==="previous" && <small>Shows unfinished items from the previous minutes. Checking an item updates the original checklist.</small>}
            {live && (
              <>
                {!!queries?.length && <label>
                  Reuse a list from the previous minutes
                  <select className="input" value={queries.indexOf(body)} onChange={e=>setBody(queries[Number(e.target.value)])}>
                    <option value="-1" disabled>Choose a query</option>
                    {queries.map((q,n)=><option key={q} value={n}>{q.replace(/\s+/g," ")}</option>)}
                  </select>
                </label>}
                <SavedQueries pick={setBody} />
                <label>
                  Query
                  <textarea
                    required
                    className="input mono"
                    rows={5}
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                  />
                </label>
                <small>The list updates as issues change. Keep the keys you discuss in your notes.</small>
              </>
            )}
          </>
        )}
        {problem && <p role="alert">{problem}</p>}
        <footer>
          <Link to={space ? "/s/" + space.key + "/pages" : "/"}>Cancel</Link>
          <button
            className="button primary"
            disabled={busy || !space || !title.trim() || (minutes && (!tree || !roster.data || same.length > 0))}
          >
            Create draft
            <ArrowRight />
          </button>
        </footer>
      </form>
    </div>
  );
}
