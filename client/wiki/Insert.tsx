import { codeBlock, indentJson, jsonDocument } from "../../src/wiki/format";
import { FormInsert } from "./FormInsert";
import { CreationFields } from "./CreationFields";
import { creationMarkdown } from "../../src/wiki/creation";
import {QuarterInsert,insertRoll} from "./QuarterInsert";
import {parseQuarterBlock} from "../../src/wiki/quarters";
import type {Questionnaire} from "../../src/forms/model";
import { AttendanceEdit } from "./Attendance";
import { attendanceText,emptyAttendance,parseAttendance } from "../../src/wiki/attendance";
import React, { useEffect, useState } from "react";
import {
  AtSign,
  CalendarDays,
  ClipboardList,
  FileText,
  FilePlus2,
  Paperclip,
  ImagePlus,
  Info,
  Link2,
  ListTodo,
  Minus,
  PanelRight,
  Radio,
  Search,
  SquareCode,
  SquareStack,
  Table2,
  Ticket,
  Vote,
  Users,
  type LucideIcon,
} from "lucide-react";
import { imageMarkdown, isImageType, MAX_IMAGE_BYTES, MAX_IMAGE_SIDE } from "../../src/binary/model";
import { EMBED_KINDS, embedsOf } from "../../src/blocks/model";
import { issueKey, linkDestination, type InsertionPoint } from "../../src/wiki/format";
import { blankTable } from "../../src/wiki/table";
import { motionText,parseMotion,issueList,outcomes,type Motion } from "../../src/wiki/motion";
import type { Page } from "../../src/wiki/model";
import { useWorkspace } from "../workspace";
import { useTree } from "../tree";
import { SYS_ISSUE_KEY, statusLabel, taskToIssue, type Issue } from "../../src/model";
import { SavedQueries } from "./SavedQueries";
import { LiveTable } from "./Document";
import { read, write } from "../api";
import { Attachments } from "../Attachments";
import { Overlay } from "./Overlay";
import type { Slot } from "./PageTools";

const blocks: [Slot, string, LucideIcon][] = [
  ["list", "Live list", Radio],
  ["table", "Table", Table2],
  ["action", "Action item", ListTodo],
  ["form", "Add a form", ClipboardList],
  ["attendance","Attendance",Users],
  ["motion", "Motion", Vote],
  ["issue", "Issue reference", Ticket],
  ["page", "Page link", FileText],
  ["creation", "Template link", FilePlus2],
  ["link", "Web link", Link2],
  ["image", "Image", ImagePlus],
  ["file", "Attachment", Paperclip],
  ["mention", "Mention", AtSign],
  ["date", "Date", CalendarDays],
  ["include", "Live section", SquareStack],
  ["callout", "Callout", Info],
  ["code", "Code, JSON or Markdown", SquareCode],
  ["rule", "Divider", Minus],
  ["properties", "Side column", PanelRight],
];
async function upload(file: File, page: Page) {
  if (!isImageType(file.type)) throw Error("Choose a PNG, JPEG, WebP or GIF.");
  const bitmap = await createImageBitmap(file);
  const ratio = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
  canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.94));
  if (!blob || blob.size > MAX_IMAGE_BYTES) throw Error("Use an image under 5 MB.");
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve((reader.result as string).split(",")[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  const raw = await write("POST", "Binary", {
    resourceType: "Binary",
    contentType: blob.type,
    securityContext: { reference: "Composition/" + page.id },
    data,
  });
  return raw.id as string;
}

export function Insert({
  kind,
  passage,
  point,
  page,
  image,
  close,
}: {
  kind: Slot;
  passage?: boolean;
  point: InsertionPoint;
  page: Page;
  image?: File;
  close: () => void;
}) {
  // These blocks act on a whole page, not on an individual answer.
  const catalog = passage ? blocks.filter(([k])=>!["form","attendance","properties"].includes(k)) : blocks;
  const priorWeek=parseQuarterBlock(point.source||"");
  const [weekly,setWeekly]=useState(!!priorWeek);
  const [created,remember]=useState<Questionnaire>();
  const priorMotion=parseMotion(point.source||"");
  const [roll,setRoll]=useState(()=>parseAttendance(point.source||"")??emptyAttendance());
  const [syntax, setSyntax] = useState(() => jsonDocument(point.selected) ? "json" : "");
  const example = React.useRef<HTMLTextAreaElement>(null);
  const [slot, choose] = useState(kind);
  const [search, find] = useState("");
  const [preview, setPreview] = useState(false);
  const [key, setKey] = useState(point.url || point.selected);
  const [problem, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [file, select] = useState(image);
  const users = useWorkspace((s) => s.users);
  const tree = useTree(slot === "page" || slot === "include" ? page.space : undefined);
  const initial = embedsOf(point.source || "")[0];
  const [list, setList] = useState(initial?.kind || "issues");
  const [body, change] = useState(initial?.body ?? "in this space");
  const source = "~~~" + list + "\n" + body + "\n~~~";
  const sample = preview ? embedsOf(source)[0] : undefined;
  const title = catalog.find((x) => x[0] === slot)?.[1] || "Insert";
  const label = (s: string) => s.replace(/[[\]\\]/g, "\\$&");
  const send = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    const data = new FormData(e.currentTarget);
    const val = (key: string) => String(data.get(key) || "").trim();
    const text = val("text"),
      url = val("url"),
      who = val("owner").replace(/^@/, ""),
      day = val("day");
    const block = !["issue", "page", "link", "mention", "date"].includes(slot);
    let result = "";
    setBusy(true);
    try {
      if (who && ![...users.values()].some((user) => (user.login || user.id) === who)) {
        throw Error("Choose a person from the directory or leave the owner blank.");
      }
      switch (slot) {
        case "list":
          if (/^\s*(?:```|~~~)/m.test(body)) throw Error("Use query lines only.");
          result = "```" + list + "\n" + body.trim() + "\n```";
          break;
        case "table":
          result = blankTable(+val("columns"), +val("rows"));
          break;
        case "action":
          result = "- [ ] " + (who ? "@" + who + " " : "Unassigned: ") + text + (day ? " due " + day : "");
          break;
        case "mention":
          result = "@" + who;
          break;
        case "attendance":
          if(weekly&&page.space){result=await insertRoll(data,page.space,created,remember);break;}
          if (val("pendingParticipant"))throw Error("Add the participant with + or clear the name before saving.");
          if (roll.people.some(p=>!p.name.trim()))throw Error("Enter a name for each participant.");
          result=attendanceText(roll);
          break;
        case "motion":
          result = motionText({
            id:priorMotion?.id??crypto.randomUUID(),
            question: text,
            moved: val("moved"),
            seconded: val("seconded"),
            outcome: val("outcome") as Motion["outcome"],
            ...(["yes","no","abstain"].some(k=>val(k))&&{tally:["yes","no","abstain"].map(k=>val(k)?Number(val(k)):NaN) as Motion["tally"]}),
            issues:issueList(val("keys")),
            withdrawn:issueList(val("withdrawn")),
          });
          break;
        case "issue": {
          const key = issueKey(text) || text.toUpperCase();
          if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(key)) throw Error("Enter an issue key or link.");
          result = "[" + key + "](/browse/" + key + ")";
          break;
        }
        case "include":
        case "page":
          result = (slot === "include" ? "!" : "") + "[[" + text + "]]";
          break;
        case "date":
          result = day;
          break;
        case "creation":
          result = creationMarkdown(text, {
            space: val("space"), parent: val("parent"), template: val("template"), title: val("suggestion"),
          });
          break;
        case "link": {
          const destination = linkDestination(url);
          if (!destination) throw Error("Use a web address, email link or local path.");
          result = "[" + label(text || url) + "](" + destination + ")";
          break;
        }
        case "image": {
          const id = file ? await upload(file, page) : point.url?.split("/").pop();
          if (!id) throw Error("Choose a file.");
          result = imageMarkdown(text, id);
          break;
        }
        case "callout":
          result = "> [!" + val("style") + "]\n> " + text.replaceAll("\n", "\n> ");
          break;
        case "rule":
          result = "---";
          break;
        case "code":
          {
            const raw = String(data.get("text") || "");
            if (!raw.trim()) throw Error("Enter some content first.");
            if (syntax === "json") JSON.parse(raw);
            result = syntax === "render" ? raw : codeBlock(raw, syntax);
          }
          break;
        case "properties":
          result = "## " + text + " {aside}\n\n" + val("content");
          break;
      }
      const wrap = point.selected && (slot === "code" || slot === "callout");
      if (!result || !point.apply(wrap ? "\n\n" + result + "\n\n" : result, wrap ? false : block))
        throw Error(slot==="attendance" ? "The roster changed while you were editing. Reopen attendance to review the latest marks." : "The selection changed. Close this dialog and try again.");
      close();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const [handle, setHandle] = useState("");
  const person = (slot === "mention" || slot === "action") && (
    <label>
      {slot === "action" ? "Owner (optional)" : "Person"}
      <input
        className="input"
        name="owner"
        list="folio-people"
        value={handle}
        onChange={(e) => setHandle(e.target.value)}
        placeholder="Search by name or handle"
        required={slot === "mention"}
      />
      <datalist id="folio-people">
        {[...users.values()]
          .filter((u) => (u.name + " " + (u.login || u.id)).toLowerCase().includes(handle.toLowerCase().replace(/^@/, "")))
          .slice(0, 40)
          .map((u) => (
            <option key={u.id} value={u.login || u.id}>
              {u.name}
            </option>
          ))}
      </datalist>
    </label>
  );
  const field = (key: string, name: string, example = "", value = "", required = true) => (
    <label>
      {name}
      <input className="input" required={required} name={key} defaultValue={value} placeholder={example} />
    </label>
  );
  const digit = (key: string, name: string, value = 0) => (
    <label>
      {name}
      <input
        className="input"
        name={key}
        type="number"
        required
        min={value ? 1 : 0}
        max={value ? 24 : 99999}
        defaultValue={value}
      />
    </label>
  );
  if (slot === "form") return <FormInsert page={page} point={point} close={close} />;
  const heading = point.source ? "Edit " + title.toLowerCase() : title;
  return (
    <Overlay
      heading={heading}
      close={() => {
        if (!busy) close();
      }}
    >
      {slot === "choose" ? (
        <>
          <label className="folio-filter">
            <Search />
            <input
              data-initial
              placeholder="Find a block"
              value={search}
              onChange={(e) => find(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const first = catalog.find((x) => x[1].toLowerCase().includes(search.toLowerCase()));
                  if (first) choose(first[0]);
                }
              }}
            />
          </label>
          <div className="folio-palette">
            {catalog
              .filter((x) => x[1].toLowerCase().includes(search.toLowerCase()))
              .map(([id, title, Icon]) => (
                <button key={id} onClick={() => choose(id)}>
                  <Icon />
                  {title}
                </button>
              ))}
          </div>
        </>
      ) : slot === "file" ? (
        <>
          <p className="muted">Files attach immediately. Insert a link to include one in the draft.</p>
          <Attachments subject={"Composition/" + page.id} insert={(name, url) => {
            const caption = point.selected.trim() || name;
            if (!point.apply("[" + label(caption) + "](" + url + ")")) {
              fail("The selected text changed. Close this dialog and choose the insertion point again.");
              return;
            }
            close();
          }}/>
          {problem && <p role="alert">{problem}</p>}
        </>
      ) : (
        <form onSubmit={send}>
          {slot==="attendance" && page.space&&!point.source&&<div className="wgm-line">
            <button type="button" aria-pressed={!weekly} onClick={()=>setWeekly(false)}>Single roll</button>
            <button type="button" aria-pressed={weekly} onClick={()=>setWeekly(true)}>Working group meeting</button>
          </div>}
          {slot==="attendance" && weekly&&page.space&&<QuarterInsert space={page.space} prior={priorWeek} created={created}/>}
          {slot === "attendance" && !weekly && <AttendanceEdit value={roll} change={a => { fail(""); setRoll(a); }} />}
          {slot === "list" && (
            <>
              <label>
                Show
                <select
                  className="input"
                  value={list}
                  onChange={(e) => {
                    setPreview(false);
                    setList(e.target.value as typeof list);
                  }}
                >
                  {EMBED_KINDS.map((k) => (
                    <option key={k}>{k}</option>
                  ))}
                </select>
              </label>
              {list === "issues" && (
                <SavedQueries
                  pick={(value) => {
                    setPreview(false);
                    change(value);
                  }}
                />
              )}
              <label>
                Query
                <textarea
                  className="input mono"
                  rows={5}
                  value={body}
                  onChange={(e) => {
                    setPreview(false);
                    change(e.target.value);
                  }}
                />
              </label>
              <div className="folio-presets">
                <button
                  type="button"
                  className="button small"
                  onClick={() => {
                    change("in this space");
                    setPreview(false);
                  }}
                >
                  In this space
                </button>
                {["issues", "actions"].includes(list) && (
                  <button
                    type="button"
                    className="button small"
                    onClick={() => {
                      change(body.trim() + "\ndone = false");
                      setPreview(false);
                    }}
                  >
                    Only open
                  </button>
                )}
                {list === "issues" && (
                  <button
                    type="button"
                    className="button small"
                    onClick={() => {
                      change(body.trim() + "\nshow key, summary, status, assignee");
                      setPreview(false);
                    }}
                  >
                    Issue columns
                  </button>
                )}
                <button type="button" className="button small" onClick={() => setPreview(!preview)}>
                  {preview ? "Hide results" : "Test query"}
                </button>
              </div>
              {sample && <LiveTable embed={sample} page={page} />}
              <small>Use one condition per line. Add a final “show” line to choose columns.</small>
            </>
          )}
          {slot === "table" && (
            <div className="folio-fields">
              {digit("columns", "Columns", 3)}
              {digit("rows", "Rows", 3)}
            </div>
          )}
          {slot === "action" && (
            <>
              {field("text", "Action", "Follow up with the work group", point.selected)}
              {person}
            </>
          )}
          {slot === "mention" && person}
          {(slot === "action" || slot === "date") && (
            <label>
              {slot === "action" ? "Due date (optional)" : "Date"}
              <input type="date" required={slot === "date"} name="day" className="input" />
            </label>
          )}
          {slot === "motion" && (
            <>
              <label>Motion
                <textarea data-initial name="text" className="input" required rows={3} placeholder="What was proposed?" defaultValue={priorMotion?.question??point.selected}/>
              </label>
              <div className="folio-fields">
                {field("moved", "Moved by","",priorMotion?.moved,false)}
                {field("seconded", "Seconded by","",priorMotion?.seconded,false)}
              </div>
              <label>Outcome
                <select className="input" name="outcome" defaultValue={priorMotion?.outcome??"Proposed"}>
                  {outcomes.map(o=><option key={o}>{o}</option>)}
                </select>
              </label>
              <div className="folio-fields">
                {["For","Against","Abstain"].map((label,i)=><label key={label}>{label}
                  <input type="number" min={0} name={["yes","no","abstain"][i]} className="input" defaultValue={priorMotion?.tally?.[i]}/>
                </label>)}
              </div>
              <label>Included issues
                <textarea className="input" name="keys" placeholder="Keys or browse links" defaultValue={priorMotion?.issues.join(", ")}/>
              </label>
              <label>Withdrawn issues
                <input className="input" name="withdrawn" placeholder="Keys excluded from the decision" defaultValue={priorMotion?.withdrawn.join(", ")}/>
              </label>
              <small>This records the vote in the minutes. Issue states stay unchanged.</small>
            </>
          )}
          {slot === "creation" && <CreationFields page={page} source={point.source} />}
          {slot === "link" && (
            <>
              {field("url", "Address", "https://…", point.url)}
              {field("text", "Label (optional)", "", point.selected, false)}
            </>
          )}
          {slot === "issue" && (
            <>
              <label>
                Issue key or link
                <input
                  data-initial
                  className="input"
                  required
                  name="text"
                  value={key}
                  placeholder="FHIR-1234"
                  onChange={(e) => setKey(e.target.value)}
                />
              </label>
              <IssueInfo value={key} />
              {point.url && (
                <button type="button" className="button small" onClick={() => choose("link")}>
                  Use a plain link
                </button>
              )}
            </>
          )}
          {(slot === "page" || slot === "include") && (
            <label>
              Page or section
              <input
                name="text"
                className="input"
                required
                list="folio-pages"
                placeholder="Page title or Page title#Heading"
                defaultValue={point.source?.slice(3, -2) || point.selected}
              />
              <datalist id="folio-pages">
                {tree?.latest.map((p) => (
                  <option key={p.id} value={p.title} />
                ))}
              </datalist>
            </label>
          )}
          {slot === "image" && (
            <>
              {!point.url && (
                <label>
                  Still image
                  <input
                    type="file"
                    className="input"
                    accept="image/png,image/webp,image/jpeg,image/gif"
                    onChange={(e) => select(e.target.files?.[0])}
                  />
                  {file?.name}
                </label>
              )}
              {field("text", "Image description", "", point.source?.match(/^!\[(.*?)\]/)?.[1])}
            </>
          )}
          {slot === "callout" && (
            <label>
              Style
              <select name="style" className="input">
                <option>NOTE</option>
                <option>WARNING</option>
                <option>TIP</option>
              </select>
            </label>
          )}
          {slot === "properties" && field("text", "Section title")}
          {slot === "code" && (
            <>
              <label>
                Insert as
                <select className="input" value={syntax} onChange={e => { setSyntax(e.target.value); fail(""); }}>
                  <option value="">Plain code</option>
                  <option value="json">JSON</option>
                  <option value="xml">XML</option>
                  <option value="sql">SQL</option>
                  <option value="markdown">Markdown example (literal)</option>
                  <option value="render">Markdown (render on page)</option>
                </select>
              </label>
              <label>
                Content
                <textarea ref={example} name="text" className="input folio-example" rows={9}
                  autoFocus required defaultValue={point.selected} spellCheck={false} autoCapitalize="off"
                  autoCorrect="off" onInput={() => fail("")} />
              </label>
              {syntax === "json" && (
                <button type="button" className="button small" onClick={() => {
                  const field = example.current!;
                  try { field.value = indentJson(field.value); fail(""); }
                  catch (error) { fail((error as Error).message); }
                }}>Format JSON</button>
              )}
            </>
          )}
          {["callout", "properties"].includes(slot) && (
            <label>
              Content
              <textarea
                className="input"
                rows={5}
                name={slot === "properties" ? "content" : "text"}
                defaultValue={point.selected}
                required
              />
            </label>
          )}
          {problem && <p role="alert">{problem}</p>}
          <footer>
            <button className="button quiet" type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="button primary" disabled={busy}>
              {busy ? "Working…" : point.source ? "Update" : "Insert"}
            </button>
          </footer>
        </form>
      )}
    </Overlay>
  );
}

function IssueInfo({ value }: { value: string }) {
  const key = issueKey(value.trim()) || value.trim().toUpperCase();
  const [issue, show] = useState<Issue | null>();
  const tracker = useWorkspace((s) => s.trackers.find((t) => t.id === issue?.tracker));
  useEffect(() => {
    show(undefined);
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(key)) return;
    const c = new AbortController();
    const timer = setTimeout(() => {
      read("Task?identifier=" + encodeURIComponent(SYS_ISSUE_KEY + "|" + key) + "&_count=1", c.signal).then(
        (bundle) => {
          const raw = bundle.entry?.[0]?.resource;
          if (!c.signal.aborted) show(raw ? taskToIssue(raw) : null);
        },
        () => {
          if (!c.signal.aborted) show(null);
        },
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      c.abort();
    };
  }, [key]);
  if (issue === null) return <small>Could not find that issue in this workspace. You can still insert the link.</small>;
  if (!issue) return null;
  return (
    <p className="folio-issue">
      <span className="mono">{issue.key}</span> {issue.summary} <strong>{statusLabel(tracker, issue)}</strong>
    </p>
  );
}
