import {zoomInvitation} from "./meeting";
import { maxCallMinutes } from "./types";
import type { Call, Change, ChangeResult, Owner, Rule } from "./types";

const EASTERN = "America/New_York";
const MAX_DATES = 104;
const stale = "The schedule changed. Refresh and preview your changes again.";

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

function text(value: unknown, field: string, max: number, required = false) {
  if (value == null && !required) return undefined;
  if (
    typeof value !== "string" ||
    value.length > max ||
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) ||
    (field !== "Notes" && /[\n\r]/.test(value))
  )
    fail(`Check ${field.toLowerCase()} (up to ${max} characters).`);
  if (required && !value.trim()) fail(`Enter a ${field.toLowerCase()}.`);
  return value.trim() || undefined;
}

function local(start: string) {
  return Temporal.Instant.from(start).toZonedDateTimeISO(EASTERN);
}
function parseStart(value: unknown) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.test(
      value
    )
  )
    fail("Specify the start as an instant including a time zone offset.");
  try {
    return local(value);
  } catch {
    fail("Enter a valid start date and time.");
  }
}

// Never let a calendar library silently move an occurrence to a different
// wall time. The organizer can choose another time at a DST boundary.
function at(date: Temporal.PlainDate, time: Temporal.PlainTime) {
  try {
    return date
      .toPlainDateTime(time)
      .toZonedDateTime(EASTERN, { disambiguation: "reject" })
      .toInstant()
      .toString();
  } catch {
    fail(
      `Choose a different time. ${time.toString({
        smallestUnit: "minute",
      })} Eastern is skipped or repeated on ${date.toString()}.`
    );
  }
}

function parseRule(raw: Rule, start: Temporal.PlainDate): Rule {
  if (
    !raw ||
    !["weekly", "fortnightly", "fourweekly", "monthly"].includes(
      raw.frequency
    ) ||
    typeof raw.until !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(raw.until)
  )
    fail("Specify the recurrence and last date.");
  try {
    Temporal.PlainDate.from(raw.until);
  } catch {
    fail("Enter a valid series end date.");
  }
  if (raw.until < start.toString())
    fail("The series end date precedes its first call.");
  return { frequency: raw.frequency, until: raw.until };
}

// The nth weekday of the original month stays fixed. R5's final ordinal is
// "last", so a fifth weekday starts a last-weekday series.
function nextDate(
  anchor: Temporal.PlainDate,
  frequency: Rule["frequency"],
  index: number
) {
  if (frequency === "dates") fail("Listed dates cannot generate new occurrences.");
  if (frequency !== "monthly")
    return anchor.add({
      weeks: index * { weekly: 1, fortnightly: 2, fourweekly: 4 }[frequency],
    });
  const first = anchor.with({ day: 1 }).add({ months: index });
  if (anchor.day > 28) {
    const last = first.with({ day: first.daysInMonth });
    return last.subtract({ days: (last.dayOfWeek - anchor.dayOfWeek + 7) % 7 });
  }
  return first.add({
    days:
      ((anchor.dayOfWeek - first.dayOfWeek + 7) % 7) +
      7 * Math.floor((anchor.day - 1) / 7),
  });
}

function fields(input: Call, host: Owner, owners: Owner[], current?: Call) {
  const title = text(input.title, "Title", 256, true)!;
  const notes = text(input.notes, "Notes", 6000);
  const list = text(input.list, "Mailing list", 256);
  if (
    list &&
    list !== current?.list &&
    host.lists?.length &&
    !host.lists.includes(list)
  )
    fail("Choose a list belonging to the host.");
  // Common list labels repeat across work groups. Only a known pair places
  // the event on another calendar. Access still derives from the host.
  const invited = input.invites ?? [];
  if (!Array.isArray(invited)) fail("Choose invited lists from the directory.");
  const invites: NonNullable<Call["invites"]> = [];
  for (const entry of invited) {
    const target = owners.find((o) => o.id === entry?.owner);
    if (!target || target.id === host.id || !target.lists?.includes(entry.list))
      fail("Choose a mailing list belonging to another group.");
    if (!invites.some((i) => i.owner === target.id && i.list === entry.list))
      invites.push({ owner: target.id, list: entry.list });
  }
  const join = text(input.join, "Meeting URL", 2048);
  if (join) {
    const url = URL.parse(join);
    if (!url || url.protocol !== "https:" || url.username || url.password)
      fail("Use an HTTPS meeting link without embedded credentials.");
    if (
      !zoomInvitation(join) && [...url.searchParams.keys()].some((key) =>
        /^(pwd|pass(word|code)?|access_token|token|secret)$/i.test(key)
      )
    )
      fail("Remove passcodes or tokens from the meeting link.");
  }
  const { minutes, audience } = input;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > maxCallMinutes)
    fail("Duration must be 1 to 1,440 minutes.");
  if (!["public", "members", "chairs"].includes(audience))
    fail("Choose an audience.");
  return {
    title,
    invites: invites.length ? invites : undefined,
    notes,
    list,
    join,
    minutes,
    audience,
  };
}

function create(input: Call, host: Owner, owners: Owner[]): Call[] {
  const data = fields(input, host, owners);
  const start = parseStart(input.start);
  const anchor = start.toPlainDate();
  const rule = input.rule == null ? undefined : parseRule(input.rule, anchor);
  const base = {
    ...data,
    version: "",
    owner: host.id,
    ownerName: host.name,
    space: host.space,
    start: at(anchor, start.toPlainTime()),
    cancelled: false,
  };
  const id = "call-" + crypto.randomUUID();
  if (!rule) return [{ ...base, id }];
  const result: Call[] = [{ ...base, id, isTemplate: true, rule }];
  for (let index = 0; ; index++) {
    const date = nextDate(anchor, rule.frequency, index);
    if (date.toString() > rule.until) break;
    if (index >= MAX_DATES) fail(`Schedule up to ${MAX_DATES} dates at once.`);
    result.push({
      ...base,
      id: "call-" + crypto.randomUUID(),
      start: at(date, start.toPlainTime()),
      series: id,
      recurrenceId: index + 1,
    });
  }
  return result;
}

function edit(
  change: Change,
  current: Call,
  host: Owner,
  owners: Owner[],
  rule?: Rule
) {
  const input = change.call;
  const original = local(current.start);
  const start = parseStart(input.start);
  const proposed = fields(input, host, owners, current);
  if (
    input.rule &&
    (!rule ||
      input.rule.frequency !== rule.frequency ||
      input.rule.until !== rule.until)
  )
    fail(
      "Changing recurrence requires a new series. Cancel the replaced dates first."
    );
  const one = change.scope === "one";
  const moved = !start.toPlainDate().equals(original.toPlainDate());
  if (moved && !one)
    fail("Keep the series dates or move one occurrence individually.");
  // Apply only the explicit differences. A moved exception cannot become
  // the default for all occurrences through an unrelated title edit.
  const patch: Partial<Call> = {};
  for (const [name, value] of Object.entries(proposed)) {
    const prior = current[name as keyof Call];
    if (JSON.stringify(prior) !== JSON.stringify(value))
      Object.assign(patch, { [name]: value });
  }
  const timeChanged = !start.toPlainTime().equals(original.toPlainTime());
  if (!moved && !timeChanged && !Object.keys(patch).length)
    fail("Change at least one field.");
  return (row: Call): Call => ({
    ...row,
    ...patch,
    start:
      moved || timeChanged
        ? at(
            one ? start.toPlainDate() : local(row.start).toPlainDate(),
            start.toPlainTime()
          )
        : row.start,
  });
}

function update(
  change: Change,
  calls: Call[],
  host: Owner,
  owners: Owner[],
  warnings: string[],
  now: number
) {
  const { action, scope, call: input } = change;
  const current = calls.find(
    (c) => !c.isTemplate && c.id === input.id && c.owner === host.id
  );
  if (!current) fail("Call not found.", 404);
  if (!input.version || input.version !== current.version) fail(stale, 409);
  if (Date.parse(current.start) <= now)
    fail("Only upcoming calls can be changed.");
  if (scope !== "one" && !current.series)
    fail("This date has no confirmed series.");
  const reason =
    action === "cancel"
      ? text(input.reason, "Cancellation reason", 512, true)
      : undefined;
  const template = current.series
    ? calls.find(
        (c) => c.isTemplate && c.id === current.series && c.owner === host.id
      )
    : undefined;
  const apply =
    action === "edit"
      ? edit(change, current, host, owners, template?.rule)
      : (row: Call) => ({ ...row, cancelled: action === "cancel", reason });
  const result: Call[] = [];
  let skipped = 0;
  for (const row of calls) {
    if (row.isTemplate) continue;
    if (row.id !== current.id) {
      if (
        scope === "one" ||
        row.owner !== host.id ||
        row.series !== current.series ||
        Date.parse(row.start) <= now
      )
        continue;
      if (
        scope === "future" &&
        (row.recurrenceId ?? Date.parse(row.start)) <
          (current.recurrenceId ?? Date.parse(current.start))
      )
        continue;
      if (row.changed) {
        skipped++;
        continue;
      }
    }
    if (
      (action === "cancel" && row.cancelled) ||
      (action === "restore" && !row.cancelled)
    )
      continue;
    const updated = apply(row);
    if (scope === "one" && row.series) updated.changed = true;
    result.push(updated);
  }
  if (skipped)
    warnings.push(
      `Kept ${skipped} individually changed date${
        skipped === 1 ? "" : "s"
      }. Edit those dates separately.`
    );
  if (!result.length)
    fail(
      action === "restore"
        ? "These calls are already scheduled."
        : "These calls are already cancelled.",
      409
    );
  if (scope !== "one" && !change.preview) {
    const v = change.versions;
    if (
      !v ||
      Object.keys(v).length !== result.length ||
      result.some((row) => v[row.id] !== row.version)
    )
      fail(stale, 409);
  }
  result.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  // Preview versions cover dated calls. The transaction also checks the
  // stored template version when updating series defaults.
  if (template && scope === "all" && action === "edit")
    result.unshift(apply(template));
  return result;
}

function conflicts(
  changes: Call[],
  calls: Call[],
  wgm: string[],
  warnings: string[]
) {
  const replacing = new Set(changes.map((c) => c.id));
  const daySet = new Set(wgm);
  const blocks = calls
    .filter(
      (c) =>
        !c.isTemplate &&
        !c.cancelled &&
        c.owner === changes[0].owner &&
        !replacing.has(c.id)
    )
    .map((c) => [Date.parse(c.start), Date.parse(c.start) + 60000 * c.minutes]);
  const conflicts = new Set<string>();
  const meeting = new Set<string>();
  for (const row of changes) {
    if (row.cancelled) continue;
    const start = Date.parse(row.start),
      end = start + row.minutes * 60000;
    const day = local(row.start).toPlainDate().toString();
    const until = Temporal.Instant.fromEpochMilliseconds(end - 1)
      .toZonedDateTimeISO(EASTERN)
      .toPlainDate()
      .toString();
    if (daySet.has(day) || daySet.has(until)) meeting.add(day);
    if (blocks.some(([a, b]) => start < b && end > a)) conflicts.add(day);
    blocks.push([start, end]);
  }
  if (meeting.size)
    warnings.push(
      "Overlaps a Working Group Meeting on " +
        [...meeting].join(", ") +
        " (Eastern)."
    );
  if (conflicts.size)
    warnings.push(
      "Overlaps another call for this host on " +
        [...conflicts].join(", ") +
        " (Eastern)."
    );
}

export async function manage(
  change: Change,
  calls: Call[],
  owners: Owner[],
  commit: (changes: Call[]) => Promise<Call[]>,
  wgm: string[] = []
): Promise<ChangeResult> {
  if (
    typeof change?.preview !== "boolean" ||
    !change.call ||
    !["create", "edit", "cancel", "restore"].includes(change.action) ||
    !["all", "future", "one"].includes(change.scope)
  )
    fail("Invalid schedule request.");
  const host = owners.find((o) => o.id === change.call.owner);
  if (!host?.canManage)
    fail("Only an authorized host can change this schedule.", 403);
  const warnings: string[] = [];
  const now = Date.now();
  const changes =
    change.action === "create"
      ? create(change.call, host, owners)
      : update(change, calls, host, owners, warnings, now);
  const dates = changes.filter((c) => !c.isTemplate);
  if (dates.some((c) => !(Date.parse(c.start) > now)))
    fail("Schedule calls in the future.");
  conflicts(dates, calls, wgm, warnings);
  return {
    calls: change.preview
      ? dates
      : (await commit(changes)).filter((c) => !c.isTemplate),
    warnings,
  };
}
