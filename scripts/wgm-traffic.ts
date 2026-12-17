import { content } from "../src/port/contentPolicy";
// Only aggregate activity leaves this process. See docs/wgm-traffic.md for the calendar and limitations.
import { Database } from "bun:sqlite";
import { jiraSelection } from "../src/port/jiraExport";

const root = process.env.STOKE_EXPORTS ?? process.env.HOME + "/hobby/fhir-community-search/exports";
const weekMs = 7 * 86400000;
const calendar = [
  ["Atlanta", "2024-09-23", "-04:00"],
  ["Virtual 2025", "2025-01-27", "-05:00"],
  ["Madrid", "2025-05-12", "+02:00"],
  ["Pittsburgh", "2025-09-15", "-04:00"],
  ["Virtual 2026", "2026-01-26", "-05:00"],
  ["Rotterdam", "2026-05-18", "+02:00"],
  ["Rockville", "2026-09-21", "-04:00"],
];
const weeks = calendar.flatMap(([event, date, offset]) =>
  [-3, -2, 0, 2, 3].map((delta) => ({
    event,
    date,
    delta,
    start: Date.parse(date + "T00:00:00" + offset) + delta * weekMs,
    jiraPeople: new Set<string>(),
    wikiPeople: new Set<string>(),
    issues: new Set<string>(),
    pages: new Set<string>(),
    spaces: new Set<string>(),
    counts: {
      created: 0,
      changes: 0,
      comments: 0,
      status: 0,
      pagesCreated: 0,
      lastEdits: 0,
      pageComments: 0,
      attachments: 0,
    },
    resolutions: new Uint32Array(7200),
    jira: new Uint32Array(7200),
    wiki: new Uint32Array(7200),
    wikiByMinute: new Map<number, Set<string>>(),
    jiraByMinute: new Map<number, Map<string, number>>(),
    editors: new Map<number, Set<string>>(),
  })),
);
type Week = (typeof weeks)[number];
function within(iso: string, apply: (week: Week, minute: number) => void) {
  if (!iso || iso < "2024-08") return;
  const t = Date.parse(iso);
  for (const week of weeks) {
    const minute = Math.floor((t - week.start) / 60000);
    if (minute >= 0 && minute < 7200) apply(week, minute);
  }
}
const jira = new Database(root + "/community.db", { readonly: true });
const source = jiraSelection();
source.include(jira);
jira.close();
for (const [key, i] of source.byKey) {
  const event = (iso: string, kind: "created" | "changes" | "comments", user?: string, status = false) =>
    within(iso, (w, minute) => {
      w.counts[kind]++;
      w.jira[minute]++;
      if (status) w.counts.status++;
      w.issues.add(key);
      if (user) {
        w.jiraPeople.add(user);
        if (!w.jiraByMinute.has(minute)) w.jiraByMinute.set(minute, new Map());
        const actors = w.jiraByMinute.get(minute)!;
        actors.set(user, (actors.get(user) ?? 0) + 1);
        const bucket = Math.floor(minute / 15);
        if (!w.editors.has(bucket)) w.editors.set(bucket, new Set());
        w.editors.get(bucket)!.add(user);
      }
    });
  event(i.created_at, "created", i.creator?.username);
  for (const h of i.changelog?.histories ?? []) {
    if (
      key.startsWith("FHIR-") &&
      h.items.some(
        (v: any) =>
          v.field === "status" &&
          /^resolved - (change required|no change)$/i.test(v.toString) &&
          /^(submitted|triaged|waiting for input)$/i.test(v.fromString),
      )
    )
      within(h.created, (w, minute) => {
        w.resolutions[minute]++;
      });
    event(
      h.created,
      "changes",
      h.author?.username,
      h.items.some((v: any) => v.field === "status"),
    );
  }
  for (const c of i.comments ?? []) event(c.created_at, "comments", c.author?.username);
}
const wiki = new Database(root + "/community.db", { readonly: true });
wiki.exec("pragma temp_store=memory");
const excluded = JSON.stringify(content.confluence.excludedSpaces);
const permitted =
  " FROM pages p join spaces s using(space_key) WHERE p.is_deleted=0 and p.status='current' and p.space_key collate nocase not in (select value from json_each(?1)) and s.excluded_reason is null and not exists(select 1 from excluded_pages e where e.id=p.id)";
type Activity = {
  id: string;
  space_key: string;
  created_at: string;
  creator_key: string;
  version_by_key: string;
  version_when: string;
  version_number: number;
};
function record(row: Activity, kind: "pagesCreated" | "lastEdits" | "pageComments" | "attachments") {
  const edit = kind === "lastEdits";
  within(edit ? row.version_when : row.created_at, (w, minute) => {
    w.counts[kind]++;
    w.spaces.add(row.space_key);
    if (!w.wikiByMinute.has(minute)) w.wikiByMinute.set(minute, new Set());
    w.wikiByMinute.get(minute)!.add(row.space_key);
    w.pages.add(row.id);
    w.wiki[minute]++;
    const user = edit ? row.version_by_key : row.creator_key;
    if (user) w.wikiPeople.add(user);
  });
}
const spaces = new Set<string>();
let pages = 0;
for (const row of wiki
  .query<Activity, [string]>(
    "SELECT p.id,p.space_key,p.created_at,p.creator_key,p.version_when,p.version_by_key,p.version_number" + permitted,
  )
  .iterate(excluded)) {
  pages++;
  spaces.add(row.space_key);
  record(row, "pagesCreated");
  if (row.version_number > 1 && row.version_when !== row.created_at) record(row, "lastEdits");
}
for (const table of ["comments", "attachments"]) {
  const field = table === "comments" ? "author_key" : "creator_key";
  for (const row of wiki
    .query<Activity, [string]>(
      "SELECT c.page_id as id,c.space_key,c.created_at,c." +
        field +
        " as creator_key FROM " +
        table +
        " c WHERE c.space_key collate nocase not in (select value from json_each(?1)) and c.page_id IN (SELECT p.id" +
        permitted +
        ")",
    )
    .iterate(excluded))
    record(row, table === "comments" ? "pageComments" : "attachments");
}
wiki.close();
function peak(a: Uint32Array, width: number) {
  let max = 0,
    window = 0;
  a.forEach((n, i) => {
    window += n - (a[i - width] ?? 0);
    max = Math.max(max, window);
  });
  return max;
}
function metrics(w: Week) {
  const busiest = w.jiraByMinute.get(w.jira.indexOf(peak(w.jira, 1)));
  let peakSpaces90 = 0;
  for (const minute of w.wikiByMinute.keys()) {
    const active = new Set<string>();
    for (let i = minute; i < minute + 90; i++) w.wikiByMinute.get(i)?.forEach((space) => active.add(space));
    peakSpaces90 = Math.max(peakSpaces90, active.size);
  }
  return {
    ...w.counts,
    peakSpaces90,
    peakMinuteTopActorEvents: Math.max(0, ...(busiest?.values() ?? [])),
    jiraEvents: w.counts.created + w.counts.changes + w.counts.comments,
    wikiEvents: w.counts.pagesCreated + w.counts.lastEdits + w.counts.pageComments + w.counts.attachments,
    spaces: w.spaces.size,
    pages: w.pages.size,
    jiraAuthors: w.jiraPeople.size,
    wikiAuthors: w.wikiPeople.size,
    distinctIssues: w.issues.size,
    fhirResolutionPeakHour: peak(w.resolutions, 60),
    fhirResolutions: w.resolutions.reduce((sum, n) => sum + n, 0),
    jiraPeakMinute: peak(w.jira, 1),
    jiraPeak5: peak(w.jira, 5),
    jiraPeakHour: peak(w.jira, 60),
    wikiPeakMinute: peak(w.wiki, 1),
    peakJiraAuthors15: Math.max(0, ...[...w.editors.values()].map((s) => s.size)),
  };
}
console.log(JSON.stringify({ pages, spaces: spaces.size, issues: source.byKey.size }));
for (const w of weeks.filter((x) => !x.delta)) {
  const adjacent = weeks.filter((x) => x.event === w.event && x.delta).map(metrics);
  const middle = (k: keyof ReturnType<typeof metrics>) => {
    const v = adjacent.map((x) => x[k]).sort((a, b) => a - b);
    return (v[1] + v[2]) / 2;
  };
  console.log(
    JSON.stringify({
      event: w.event,
      monday: w.date,
      ...metrics(w),
      baselineJira: middle("jiraEvents"),
      baselineWiki: middle("wikiEvents"),
    }),
  );
}
