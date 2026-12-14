import { expect, test } from "bun:test";
import { manage } from "./manage";
import type { Call, Change, Owner } from "./types";

const host: Owner = {
  id: "147",
  name: "FHIR Infrastructure",
  space: "FHIRI",
  canManage: true,
  lists: ["Workflow"],
};
const hosts: Owner[] = [host, { id: "153", name: "FMG" }];
const call: Call = {
  id: "",
  version: "",
  owner: host.id,
  ownerName: host.name,
  title: "Workflow review",
  minutes: 60,
  start: "2050-03-01T15:00:00Z",
  cancelled: false,
  audience: "public",
};
const change: Change = { action: "create", scope: "one", preview: true, call };
const noWrites = async (): Promise<Call[]> => {
  throw Error("Unexpected write");
};
const save = async (rows: Call[]) =>
  rows.map((row) => ({ ...row, version: String(Number(row.version) + 1) }));
const preview = (patch: Partial<Call> = {}, calls: Call[] = []) =>
  manage({ ...change, call: { ...call, ...patch } }, calls, hosts, noWrites);
async function series() {
  const { calls } = await preview({
    rule: { frequency: "weekly", until: "2050-03-22" },
  });
  return save(calls);
}
const starts = (calls: Call[]) => calls.map((c) => c.start);

test("series preview has unique IDs, stable recurrence positions and inclusive Eastern dates through DST", async () => {
  const calls = await series();
  expect(starts(calls)).toEqual([
    "2050-03-01T15:00:00Z",
    "2050-03-08T15:00:00Z",
    "2050-03-15T14:00:00Z",
    "2050-03-22T14:00:00Z",
  ]);
  expect(new Set(calls.map((c) => c.id)).size).toBe(4);
  expect(
    calls.every(
      (c) => c.series && c.series === calls[0].series && c.series !== c.id
    )
  ).toBeTrue();
  expect(calls.map((c) => c.recurrenceId)).toEqual([1, 2, 3, 4]);
  expect(calls.filter((c) => c.rule)).toHaveLength(0);
  expect(
    starts(
      (
        await preview({
          rule: { frequency: "fortnightly", until: "2050-03-22" },
        })
      ).calls
    )
  ).toEqual([calls[0].start, calls[2].start]);
  expect(
    starts(
      (
        await preview({
          start: "2050-10-11T14:00:00Z",
          rule: { frequency: "fourweekly", until: "2050-11-08" },
        })
      ).calls
    )
  ).toEqual(["2050-10-11T14:00:00Z", "2050-11-08T15:00:00Z"]);
  expect(
    starts(
      (
        await preview({
          start: "2050-03-02T04:00:00Z",
          rule: { frequency: "weekly", until: "2050-03-08" },
        })
      ).calls
    )
  ).toEqual(["2050-03-02T04:00:00Z", "2050-03-09T04:00:00Z"]);
});

async function storedSeries() {
  const rule = { frequency: "weekly" as const, until: "2050-03-22" };
  let stored: Call[] = [];
  const result = await manage(
    { ...change, preview: false, call: { ...call, rule } },
    [],
    hosts,
    async (rows) => (stored = await save(rows))
  );
  const [template, ...dates] = stored;
  expect(template).toMatchObject({ isTemplate: true, rule, start: call.start });
  expect(template.series).toBeUndefined();
  expect(template.recurrenceId).toBeUndefined();
  expect(result.calls).toEqual(dates);
  expect(dates).toHaveLength(4);
  expect(
    dates.every((d) => d.series === template.id && !d.rule && !d.isTemplate)
  ).toBeTrue();
  return { stored, template, dates, rule };
}

test("the first date can move, cancel or return independently of the template", async () => {
  const { stored, template, dates, rule } = await storedSeries();
  const first = dates[0];
  const edit: Change = {
    ...change,
    action: "edit",
    preview: false,
    call: { ...first, start: "2050-03-02T15:00:00Z", rule },
  };
  const moved = await manage(edit, stored, hosts, save);
  expect(moved.calls).toHaveLength(1);
  expect(moved.calls[0]).toMatchObject({
    id: first.id,
    changed: true,
    recurrenceId: 1,
    series: template.id,
    start: edit.call.start,
  });
  expect(moved.calls[0].rule).toBeUndefined();
  await expect(
    manage(
      {
        ...edit,
        call: { ...edit.call, rule: { ...rule, until: "2050-03-29" } },
      },
      stored,
      hosts,
      noWrites
    )
  ).rejects.toThrow(/recurrence/);
  await expect(
    manage(
      { ...edit, call: { ...template, title: "Changed" } },
      stored,
      hosts,
      noWrites
    )
  ).rejects.toMatchObject({ status: 404 });
  const cancelled = await manage(
    {
      ...change,
      action: "cancel",
      preview: false,
      call: { ...first, reason: "Conflict" },
    },
    stored,
    hosts,
    save
  );
  expect(cancelled.calls).toHaveLength(1);
  expect(cancelled.calls[0]).toMatchObject({ cancelled: true, id: first.id });
  const restored = await manage(
    { ...change, action: "restore", preview: false, call: cancelled.calls[0] },
    [template, ...cancelled.calls, ...dates.slice(1)],
    hosts,
    save
  );
  expect(restored.warnings).toEqual([]);
  expect(restored.calls[0]).toMatchObject({
    cancelled: false,
    id: first.id,
    version: "3",
  });
});

test("all dates also updates template defaults, following dates does not", async () => {
  const { stored, template, dates, rule } = await storedSeries();
  template.start = "2020-01-01T15:00:00Z";
  for (const scope of ["all", "future"] as const) {
    const edit: Change = {
      ...change,
      action: "edit",
      scope,
      call: {
        ...dates[1],
        title: "New title",
        start: "2050-03-08T16:00:00Z",
        rule,
      },
    };
    const plan = await manage(edit, stored, hosts, noWrites);
    expect(plan.calls).toHaveLength(scope === "all" ? 4 : 3);
    const versions = Object.fromEntries(
      plan.calls.map((d) => [d.id, d.version])
    );
    const result = await manage(
      { ...edit, preview: false, versions },
      stored,
      hosts,
      async (rows) => {
        if (scope === "all")
          expect(rows[0]).toEqual({
            ...template,
            title: "New title",
            start: "2020-01-01T16:00:00Z",
          });
        else expect(rows.some((c) => c.isTemplate)).toBeFalse();
        return save(rows);
      }
    );
    expect(result.calls).toEqual(await save(plan.calls));
  }
});

test("monthly calls retain their ordinal weekday, including the last Monday across short February", async () => {
  const rule = { frequency: "monthly" as const, until: "2050-04-30" };
  expect(
    starts((await preview({ start: "2050-01-31T15:00:00Z", rule })).calls)
  ).toEqual([
    "2050-01-31T15:00:00Z",
    "2050-02-28T15:00:00Z",
    "2050-03-28T14:00:00Z",
    "2050-04-25T14:00:00Z",
  ]);
  expect(
    starts((await preview({ start: "2050-03-15T14:00:00Z", rule })).calls)
  ).toEqual(["2050-03-15T14:00:00Z", "2050-04-19T14:00:00Z"]);
});

test("a skipped or repeated Eastern time fails the whole request before commit", async () => {
  for (const start of ["2050-03-06T07:30:00Z", "2050-10-30T05:30:00Z"]) {
    await expect(
      manage(
        {
          ...change,
          preview: false,
          call: {
            ...call,
            start,
            rule: { frequency: "weekly", until: "2050-11-10" },
          },
        },
        [],
        hosts,
        noWrites
      )
    ).rejects.toThrow(/skipped or repeated/);
  }
});

test("host identity and ownership come from the directory and the stored record", async () => {
  const spoof = await preview({
    canManage: true,
    ownerName: "Not the host",
    id: "taken",
    series: "other",
    space: "OTHER",
    source: 5,
    cancelled: true,
  });
  const row = spoof.calls[0];
  expect(row).toMatchObject({
    ownerName: host.name,
    space: host.space,
    cancelled: false,
  });
  expect(row.id).not.toBe("taken");
  expect(row.series).toBeUndefined();
  expect(row.source).toBeUndefined();
  await expect(
    preview({ owner: "153", canManage: true })
  ).rejects.toMatchObject({ status: 403 });
  const other = { ...row, version: "1", owner: "153" };
  await expect(
    manage(
      {
        ...change,
        action: "cancel",
        call: { ...other, owner: host.id, reason: "test" },
      },
      [other],
      hosts,
      noWrites
    )
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    manage({ ...change, action: "edit", call: other }, [other], hosts, noWrites)
  ).rejects.toMatchObject({ status: 403 });
});

test("invalid links, dates, host lists and spoofed inputs are rejected", async () => {
  for (const patch of [
    { minutes: 0 },
    { minutes: 1.2 },
    { minutes: 1441 },
    { title: "  " },
    { title: "X\r\nURL:" },
    { join: "javascript:alert(1)" },
    { join: "https://example.org/?pwd=x" },
    { join: "https://a:b@example.org/" },
    { join: "http://example.org" },
    { list: "Another list" },
    { start: "2050-02-31T15:00Z" },
    { start: "2050-02-07T15:00" },
    { start: "2020-01-01T00:00Z" },
    { rule: { frequency: "weekly", until: "2050-01-01" } },
    { rule: { frequency: "weekly", until: "2060-01-01" } },
    { rule: { frequency: "fortnightly", until: "2050-02-30" } },
    { audience: "open" },
  ] as Partial<Call>[])
    await expect(preview(patch)).rejects.toMatchObject({ status: 400 });
  await expect(
    manage({ ...change, preview: undefined as any }, [], hosts, noWrites)
  ).rejects.toMatchObject({ status: 400 });
});

test("preview warns on WGM and overlap, ignoring adjacency, unrelated groups and cancelled events", async () => {
  const row = { ...call, id: "prior", version: "1" };
  const safe = [
    { ...row, start: "2050-03-01T16:00:00Z" },
    { ...row, start: "2050-03-01T14:00:00Z" },
    { ...row, cancelled: true },
    { ...row, owner: "153" },
  ];
  expect((await preview({}, safe)).warnings).toEqual([]);
  const { warnings } = await manage(change, [...safe, row], hosts, noWrites, [
    "2050-03-01",
  ]);
  expect(warnings).toHaveLength(2);
  expect(warnings.join(" ")).toContain("Working Group Meeting");
  expect(warnings.join(" ")).toContain("another call");
});

test("edit one date, retain its exception through a bulk change, reject stale or incomplete bulk previews", async () => {
  const calls = await series();
  const moved = { ...calls[2], start: "2050-03-17T13:00:00Z" };
  const one = await manage(
    { action: "edit", preview: false, scope: "one", call: moved },
    calls,
    hosts,
    save
  );
  expect(one.calls[0]).toMatchObject({
    changed: true,
    id: calls[2].id,
    recurrenceId: 3,
    version: "2",
    start: moved.start,
  });
  expect(calls[2].changed).toBeUndefined();
  calls[2] = one.calls[0];
  const future: Change = {
    action: "edit",
    preview: true,
    scope: "future",
    call: { ...calls[1], start: "2050-03-08T17:00:00Z", title: "Revised" },
  };
  const planned = await manage(future, calls, hosts, noWrites);
  expect(starts(planned.calls)).toEqual([
    "2050-03-08T17:00:00Z",
    "2050-03-22T16:00:00Z",
  ]);
  expect(planned.warnings[0]).toContain("individually changed");
  const versions = Object.fromEntries(
    planned.calls.map((c) => [c.id, c.version])
  );
  const commit = { ...future, preview: false, versions };
  const done = await manage(commit, calls, hosts, save);
  expect(done.calls.map((c) => c.id)).toEqual([calls[1].id, calls[3].id]);
  expect(done.calls.every((c) => c.title === "Revised")).toBeTrue();
  for (const changed of [
    [...calls.slice(0, 3)],
    calls.map((row, i) => (i === 3 ? { ...row, version: "3" } : row)),
  ])
    await expect(
      manage(commit, changed, hosts, noWrites)
    ).rejects.toMatchObject({ status: 409 });
  await expect(
    manage({ ...commit, versions: undefined }, calls, hosts, noWrites)
  ).rejects.toMatchObject({ status: 409 });
});

test("bulk cancellation and restore preserve past dates and individually cancelled dates", async () => {
  const calls = await series();
  calls[0] = { ...calls[0], start: "2020-01-01T00:00:00Z" };
  calls[1] = { ...calls[1], cancelled: true, changed: true, reason: "Hold" };
  const cancel: Change = {
    action: "cancel",
    scope: "all",
    preview: true,
    call: { ...calls[3], reason: "WGM" },
  };
  const plan = await manage(cancel, calls, hosts, noWrites);
  expect(plan.calls.map((c) => c.id)).toEqual([calls[2].id, calls[3].id]);
  expect(plan.calls.every((c) => c.cancelled && c.reason === "WGM")).toBeTrue();
  const restore = {
    ...cancel,
    action: "restore" as const,
    call: plan.calls[1],
  };
  const restored = await manage(
    restore,
    [...calls.slice(0, 2), ...plan.calls],
    hosts,
    noWrites
  );
  expect(restored.calls).toHaveLength(2);
  expect(restored.calls.every((c) => !c.cancelled && !c.reason)).toBeTrue();
  await expect(
    manage({ ...cancel, call: calls[0] }, calls, hosts, noWrites)
  ).rejects.toThrow("upcoming");
  await expect(
    manage({ ...cancel, call: calls[3] }, calls, hosts, noWrites)
  ).rejects.toThrow("cancellation reason");
  await expect(
    manage(
      { ...cancel, call: { ...calls[3], version: "old" } },
      calls,
      hosts,
      noWrites
    )
  ).rejects.toMatchObject({ status: 409 });
});

test("an invited list cross-lists one appointment without changing ownership", async () => {
  const { matches } = await import("./filter");
  const { toAppointment, fromAppointment } = await import("./model");
  const { decodePreferences } = await import("./preferences");
  const directory = [
    host,
    { id: "153", name: "FMG", lists: ["Primary List"] },
    { id: "32", name: "Security", lists: ["Primary List"] },
  ];
  const invite = { owner: "32", list: "Primary List" };
  const result = await manage(
    { ...change, call: { ...call, invites: [invite, invite] } },
    [],
    directory,
    noWrites
  );
  expect(result.calls).toHaveLength(1);
  const stored = fromAppointment(toAppointment(result.calls[0], ""), "")!;
  expect(stored.owner).toBe(host.id);
  expect(stored.invites).toEqual([invite]);
  const p = decodePreferences("test", null, "secret");
  p.owners = ["32"];
  expect(matches(stored, { mine: true, owners: ["32"] }, p)).toBe(true);
  expect(matches(stored, { owners: ["153"] }, p)).toBe(false);
  expect(matches(stored, { owners: ["147"] }, p)).toBe(true);
  await expect(preview({ invites: [invite] })).rejects.toThrow(/mailing list/);
});
