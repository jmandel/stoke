// Offline review only. The import reads session-pages.json, never this report.
import { Database } from "bun:sqlite";
import mappings from "./session-pages.json";
import { reviewedTracks } from "./sessions";

type Page = { id: number; parent: number | null; title: string; space: string };
type Decision = { event: number; kind: "event" | "capture" | "track" | "cancelled" | "excluded" };
const cancelled = (title: string) => /\[\s*cancell?ed\s*\]/i.test(title);
const month = (title: string) => {
  const match = /\b(20\d\d)\s*-\s*(\d{2})\b/.exec(title);
  return match ? Number(match[1] + match[2]) : 0;
};

export function reviewTracks(file: string) {
  const db = new Database(file, { readonly: true });
  let rows: Page[];
  try {
    rows = db.query<Page, []>(
      "select id, parent_id as parent, title, space_key as space from pages where is_deleted=0 order by id",
    ).all();
  } finally {
    db.close();
  }
  const pages = new Map(rows.map(page => [page.id, page]));
  const children = Map.groupBy(rows, page => page.parent);
  const reviewed = new Map<number, Decision>();
  const current = new Map<number, number>();
  const roots = new Set(Object.values(mappings).map(review => review.event));
  const events = Object.entries(mappings).map(([id, { event, exclude }]) => {
    const capture = Number(id);
    const { number, tracks } = reviewedTracks(capture);
    const register = (page: number, kind: Decision["kind"]) => {
      if (reviewed.has(page)) throw Error("Conflicting track decisions for page " + page);
      reviewed.set(page, { event, kind });
    };
    register(event, "event");
    // Some capture pages are descendants explicitly excluded from the track list.
    if (!(exclude as number[]).includes(capture)) register(capture, "capture");
    for (const track of tracks) register(Number(track.id.slice(3)), track.cancelled ? "cancelled" : "track");
    for (const page of exclude) register(page, "excluded");

    const queue = [...(children.get(event) ?? [])];
    for (const page of queue) {
      if (current.has(page.id)) throw Error("Cyclic event tree at page " + page.id);
      current.set(page.id, event);
      if (!roots.has(page.id)) queue.push(...(children.get(page.id) ?? []));
    }
    const inactive = tracks.filter(track => track.cancelled).length;
    return { number, event, capture, descendants: queue.length, tracks: tracks.length - inactive,
      cancelled: inactive, excluded: exclude.length };
  });

  const added = [];
  const missing = [];
  const moved = [];
  const cancellation = [];
  for (const [id, { event, kind }] of reviewed) {
    const page = pages.get(id);
    if (!page) {
      missing.push({ id, event, kind });
      continue;
    }
    // Event roots and standalone captures can move between archive folders.
    // Track pages are direct children. Supporting pages may be nested.
    const owner = current.get(id) ?? null;
    const expected = kind === "event" || kind === "capture" ? null : event;
    const track = kind === "track" || kind === "cancelled";
    if (owner !== expected || (track && page.parent !== event)) {
      moved.push({ ...page, kind, event, currentEvent: owner });
    }
    if (track && cancelled(page.title) !== (kind === "cancelled")) {
      cancellation.push({ ...page, event, cancelled: cancelled(page.title) });
    }
  }

  const captures = [];
  const newEvents = [];
  const highest = Math.max(0, ...events.map(e => Number(e.number) || 0));
  const latest = Math.max(0, ...events.map(e => month(pages.get(e.event)?.title ?? "")));
  for (const page of rows) {
    if (reviewed.has(page.id)) continue;
    const event = current.get(page.id);
    if (event) added.push({ ...page, event, cancelled: cancelled(page.title) });
    if (page.space !== "FHIR") continue;
    if (/\bconnectathon\s+session\s+capture\b/i.test(page.title)) captures.push(page);
    else if (!event && /\bconnectathon\b/i.test(page.title)) {
      const number = /\bconnectathon\s*#?\s*(\d{1,3})\b/i.exec(page.title);
      if ((number && Number(number[1]) > highest) || (latest && month(page.title) > latest)) newEvents.push(page);
    }
  }
  return {
    counts: {
      events: events.length,
      tracks: events.reduce((n, e) => n + e.tracks, 0),
      cancelled: events.reduce((n, e) => n + e.cancelled, 0),
      excluded: events.reduce((n, e) => n + e.excluded, 0),
      added: added.length, missing: missing.length, moved: moved.length, cancellation: cancellation.length,
      candidateCaptures: captures.length, candidateEvents: newEvents.length,
    },
    events,
    changes: { added, missing, moved, cancellation },
    candidates: { captures, events: newEvents },
  };
}

if (import.meta.main) {
  const [file, ...extra] = process.argv.slice(2);
  if (!file || extra.length) throw Error("Usage: bun scripts/confiforms/review-tracks.ts confluence/data.db");
  const report = reviewTracks(file);
  console.error(report.counts);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}
