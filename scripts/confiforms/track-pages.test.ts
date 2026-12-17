import { test, expect } from "bun:test";
import { projectTrackPage } from "./install";
import { reviewedTracks } from "./sessions";
import mappings from "./session-pages.json";
import { compositionToPage, pageComposition } from "../../src/wiki/model";
import { stampPage } from "../../src/blocks/stamp";
import { directoryEntry } from "../../src/connectathon/directory";
import { TRACK_LIST } from "../../src/connectathon/pages";

test("reviewed tracks are unique by event and independent of proposals", () => {
  const ids = new Set<string>();
  for (const key of Object.keys(mappings)) {
    for (const track of reviewedTracks(Number(key)).tracks) {
      expect(ids.has(track.id)).toBe(false);
      ids.add(track.id);
    }
  }
  expect(ids.has("cf-288074788")).toBe(true);
  expect(ids.has("cf-413255255")).toBe(true);
  expect(reviewedTracks(510234559).tracks.find((t) => t.id === "cf-498545271")?.cancelled).toBe(true);
});

test("track replay preserves content, links without template ancestry, normalizes labels, and is idempotent", () => {
  const source = pageComposition({
    id: "abc",
    title: "My track",
    space: "FHIR",
    sections: [
      { title: "Properties", code: "properties", markdown: "- Track Lead(s): Alex\n- Track Kick Off Call: Friday" },
      { title: "Scenarios", markdown: "Test all the things." },
    ],
  });
  const track = { event: "Composition/meeting", cancelled: true };
  const stamped = stampPage(source, { person: () => undefined, links: [] });
  const updated = projectTrackPage(stamped, track);
  expect(directoryEntry(updated, "meeting")).toMatchObject({ leads: "Alex", kickoff: "Friday", cancelled: true });
  expect(compositionToPage(updated).sections[1].markdown).toBe("Test all the things.");
  expect(projectTrackPage(updated, track)).toBeUndefined();
  expect(() => projectTrackPage(updated, { ...track, event: "Composition/other" })).toThrow();
});

test("remove only the old generated list on the event page", () => {
  const source = pageComposition({
    id: "meeting",
    space: "FHIR",
    title: "Event",
    sections: [
      { title: "Tracks", markdown: TRACK_LIST },
      { title: "Tracks", markdown: "Curated text." },
    ],
  });
  const next = projectTrackPage(source, undefined, "43");
  expect(compositionToPage(next).sections.map((s) => s.markdown)).toEqual([
    "Curated text.",
    "- Connectathon number: 43",
  ]);
  expect(projectTrackPage(next, undefined, "43")).toBeUndefined();
});
