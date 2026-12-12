// /help/pages: "Writing pages", generated from the syntax registry (src/blocks/syntax.ts). Each
// example is rendered by the real page renderer against small fixed sample data, so what it shows
// is what a page shows. FHIR mappings appear only with "Show FHIR details" on.
import React, { useMemo } from "react";
import { Link } from "../router";
import { useShowFhir } from "../settings";
import { SYNTAX } from "./syntax";
import { PageBody, PropertyRows } from "./PageBody";
import { stampPage } from "./stamp";
import { readProps } from "./properties";
import { CS_WIKI, markdownToSections, pageComposition } from "../wiki/model";
import { SYS_ISSUE_KEY, CS_STATE, CS_ISSUE_TYPE, EXT, joinTracker, type Tracker } from "../model";
import { BASIC } from "../workflow/templates";
// The sample tracker: Stoke's own workflow under the key SIA.
const SAMPLE_TRACKER: Tracker = joinTracker({ id: "sample-tr", key: "SIA", name: "SMART Imaging Access", counter: 16, workflow: BASIC.workflow.id, fieldSet: BASIC.fieldSet.id }, BASIC.workflow, BASIC.fieldSet);
import type { IO, ResolveCtx } from "./resolve";

// ---------- sample data ----------
const USERS = [{ id: "sample-anne", name: "Anne Example", login: "anne" }, { id: "sample-bob", name: "Bob Builder", login: "bob" }, { id: "sample-jm", name: "Josh M.", login: "jmandel" }];
const person = (h: string) => USERS.find((u) => u.login === h.replace(/^@/, "").toLowerCase() || u.name.toLowerCase() === h.toLowerCase())?.id;
const sampleCtx: ResolveCtx = {
  page: { id: "sample-here", space: "sample-sia" },
  spaces: [{ id: "sample-sia", key: "SIA", name: "SMART Imaging Access" }, { id: "sample-ev", key: "EV", name: "Sample event" }],
  trackers: [SAMPLE_TRACKER], users: USERS, me: "sample-anne",
};
function samplePage(id: string, title: string, space: string, md: string, extra: any = {}) {
  const c = pageComposition({ id, title, space, author: "sample-anne", sections: markdownToSections(md), date: "2026-12-10T12:00:00Z", ...extra });
  const schema = extra.fromTemplate ? [
    { label: "Type", key: "type", type: "choice" as const, options: ["Test an IG", "Education"] },
    { label: "Kickoff", key: "kickoff", type: "date-time" as const, within: { start: "2026-12-08", end: "2026-12-18" } },
    { label: "Leads", key: "leads", type: "people" as const },
  ] : undefined;
  return stampPage({ ...c, meta: { versionId: "1", lastUpdated: "2026-12-10T12:00:00Z" } }, { schema, person, links: [], newId: (it) => it.text.slice(0, 12) });
}
const PAGES = [
  samplePage("sample-tpl", "Track page", "sample-ev", "## Properties\n\n- Type: <!-- choice: Test an IG | Education -->", { type: "wiki-template" }),
  samplePage("sample-t1", "SMART Imaging Access", "sample-sia", "## Properties\n\n- Type: Test an IG\n- Kickoff: 2026-12-15 11:00 ET\n- Leads: @jmandel", { fromTemplate: "Composition/sample-tpl/_history/1" }),
  samplePage("sample-t2", "FHIRcast", "sample-ev", "## Properties\n\n- Type: Test an IG\n- Kickoff: 2026-12-07 3:00 pm CST\n- Leads: @bob", { fromTemplate: "Composition/sample-tpl/_history/1" }),
  samplePage("sample-at", "Antitrust statement", "sample-ev", "Participants agree not to discuss pricing or market allocation.\n\n## Scope\n\nThis applies to every call and meeting."),
  samplePage("sample-min", "Minutes Dec 8", "sample-sia", "## Actions\n\n- [ ] @anne Draft the new charter by 2027-01-07\n- [ ] @anne Send the test data by 2026-12-20\n- [x] @bob Book the room"),
];
const TASKS = [
  { id: "s1", key: "SIA-14", summary: "Which version of the IG is under test", owner: "sample-jm", col: "todo" },
  { id: "s2", key: "SIA-15", summary: "Test data: synthetic DICOM or donated", owner: undefined, col: "review" },
  { id: "s3", key: "SIA-16", summary: "Who attests FMM evidence", owner: "sample-bob", col: "todo" },
].map((t) => ({
  resourceType: "Task", id: t.id, status: "ready", intent: "order", priority: "urgent", description: t.summary,
  identifier: [{ system: SYS_ISSUE_KEY, value: t.key }],
  extension: [{ url: EXT.issueTracker, valueReference: { reference: "Basic/sample-tr" } }, { url: EXT.issueSpace, valueReference: { reference: "Group/sample-sia" } }],
  businessStatus: { coding: [{ system: CS_STATE, code: t.col }] }, code: { coding: [{ system: CS_ISSUE_TYPE, code: "decision" }] },
  ...(t.owner ? { owner: { reference: `Practitioner/${t.owner}` } } : {}),
}));
/** Sign-ups: responses whose subject is a track's space. */
const SIGNUPS = [["sample-sia", "sample-anne"], ["sample-sia", "sample-bob"], ["sample-sia", "sample-jm"], ["sample-ev", "sample-bob"]].map(([space, who], n) => ({
  resourceType: "QuestionnaireResponse", id: `sample-qr${n}`, status: "completed", questionnaire: `https://example.org/Questionnaire/${space}-participation`,
  subject: { reference: `Group/${space}` }, author: { reference: `Practitioner/${who}` }, authored: "2026-12-10",
}));
/** Serves the sample data for any search (the lists re-check every condition on each row). */
const sampleIO: IO = {
  async get(path: string) {
    const bundle = (xs: any[]) => ({ resourceType: "Bundle", type: "searchset", total: xs.length, entry: xs.map((resource) => ({ resource })) });
    if (path.startsWith("Task?")) return bundle(TASKS);
    if (path.startsWith("QuestionnaireResponse?")) return bundle(SIGNUPS);
    if (path.startsWith("Composition?")) {
      const q = new URLSearchParams(path.split("?")[1]);
      const title = q.get("title:exact");
      if (title) return bundle(PAGES.filter((p) => title.split(",").some((t) => t.replace(/\\,/g, ",").toLowerCase() === p.title.toLowerCase())));
      const type = q.get("type") ?? "";
      return bundle(PAGES.filter((p) => type.includes(p.type.coding[0].code)));
    }
    return bundle([]);
  },
};

function Example({ md }: { md: string }) {
  const props = /^## Properties\n\n((?:- .*\n?)+)$/.exec(md);
  const declared = props && /<!--/.test(md);
  return (
    <div className="help-example">
      <div className="help-type"><div className="help-label">You type</div><pre><code>{md}</code></pre></div>
      <div className="help-see"><div className="help-label">Readers see</div>
        {props && !declared
          ? <dl className="cat-facts"><PropertyRows values={readProps(props[1], undefined, { person }).values} /></dl>
          : declared ? <p className="muted small">Nothing: in a template, the Properties section declares keys for the pages made from it. Pages show their values as rows.</p>
          : <PageBody markdown={md} page={{ id: "sample-here", space: "sample-sia", raw: { id: "sample-here", subject: { reference: "Group/sample-sia" } } }} className="wiki-prose" interactive={false} sample={{ io: sampleIO, ctx: sampleCtx }} />}
      </div>
    </div>
  );
}

/** Inline `code` and line breaks in the registry's plain text. */
function Text({ text }: { text: string }) {
  return <>{text.split("\n").map((line, i) => <p key={i}>{line.split(/(`[^`]+`)/).map((part, k) => (part.startsWith("`") ? <code key={k}>{part.slice(1, -1)}</code> : part))}</p>)}</>;
}

export function HelpPages() {
  const showFhir = useShowFhir();
  const toc = useMemo(() => SYNTAX.map((s) => ({ id: s.id, title: s.title })), []);
  return (
    <div className="page w-prose help-page">
      <div className="page-head"><h1>Writing pages</h1></div>
      <p className="muted">Everything here is plain Markdown in the page: it reads well anywhere, and the editor checks it as you type. Examples below use sample data.</p>
      <nav className="help-toc" aria-label="Sections">{toc.map((t, i) => <React.Fragment key={t.id}>{i > 0 && " · "}<a href={`#${t.id}`}>{t.title}</a></React.Fragment>)}</nav>
      {SYNTAX.map((s) => (
        <section key={s.id} id={s.id} className="help-section">
          <h2>{s.title}</h2>
          {s.items.map((it) => (
            <div key={it.id} id={it.id} className="help-item">
              <h3>{it.title}</h3>
              <Text text={it.text} />
              {it.example && <Example md={it.example} />}
              {showFhir && it.fhir && <p className="help-fhir small"><b>FHIR:</b> {it.fhir}</p>}
            </div>
          ))}
        </section>
      ))}
      <p className="muted small">Agents: the same, in agent terms, at <a href="/llms-full.txt?section=pages-syntax">/llms-full.txt?section=pages-syntax</a>. <Link to="/about">How it works</Link></p>
    </div>
  );
}
export const HELP_SAMPLE = { PAGES, TASKS, CS_WIKI };
