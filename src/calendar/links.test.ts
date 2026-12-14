import { test, expect } from "bun:test";
import { approvedLinks } from "../../scripts/calendar-links";
const source = { id: 1, group_id: 32, start_et: "2030-03-01T12:00" };
const link = {
  id: 1,
  owner: "32",
  start: source.start_et,
  join: "https://example.zoom.us/j/123456789",
  invites: [{ owner: "147", list: "Primary List" }],
};
test("an exact approved date admits the meeting URL and invite pair only", () => {
  const result = approvedLinks([source], new Set([1]), [
    { ...link, notes: "private" } as typeof link,
  ]);
  expect(result.get(1)).toEqual({ join: link.join, invites: link.invites });
  expect(approvedLinks([source], new Set(), [link]).size).toBe(0);
  for (const patch of [
    { id: 2 },
    { owner: "99" },
    { start: "2030-03-02T12:00" },
  ]) {
    expect(
      approvedLinks([source], new Set([1]), [{ ...link, ...patch }]).size
    ).toBe(0);
  }
  for (const join of [
    link.join + "?pwd=abc&host_token=bad",
    link.join + "?pwd=abc#other",
    "https://zoom.us.example.org/j/123456789",
    "https://example.org",
  ]) {
    expect(
      approvedLinks([source], new Set([1]), [{ ...link, join }]).get(1)?.join
    ).toBeUndefined();
  }
});
test("only an approved occurrence receives its own details, never the template or sibling", async () => {
  const { prepare } = await import("../../scripts/import-calls");
  const { fromAppointment } = await import("./model");
  const row = {
    ...source,
    group_name: "Security",
    listserv: "Primary List",
    title: "Weekly",
    minutes: 60,
    status: "",
  };
  const { resources } = prepare(
    [row, { ...row, id: 2, start_et: "2030-03-08T12:00" }],
    new Set([1, 2]),
    new Map(),
    new Map(),
    {},
    [{ ids: [1, 2], frequency: "weekly", until: "2030-03-08" }],
    [link]
  );
  const calls = resources.map((r) => fromAppointment(r, "")!);
  const first = calls.find((c) => c.source === 1)!;
  expect(first.join).toBe(link.join);
  expect(first.invites).toEqual(link.invites);
  expect(first.series).toBe(calls.find((c) => c.isTemplate)!.id);
  expect(calls.filter((c) => c.join || c.invites)).toHaveLength(1);
});
