// The block is part of the versioned Composition, just like the rest of the minutes.
export const roles = { chair: "Chair", cochair: "Co-chair", member: "Member", exofficio: "Ex officio", guest: "Guest" };
export const marks = {
  unmarked: "Unmarked",
  present: "Present",
  partial: "Partial",
  regrets: "Regrets",
  absent: "Absent",
};
export const quorum = { unrecorded: "Not recorded", met: "Met", unmet: "Not met" };
export type Attendee = { role: keyof typeof roles; name: string; mark: keyof typeof marks; note: string };
export type Attendance = { decision: keyof typeof quorum; rule: string; note: string; people: Attendee[] };
export const emptyAttendance = (): Attendance => ({ decision: "unrecorded", rule: "", note: "", people: [] });
export function summary(a: Attendance) {
  const totals = new Map<string, number>();
  for (const p of a.people) totals.set(p.mark, (totals.get(p.mark) ?? 0) + 1);
  return (
    ["present", "partial", "regrets", "absent", "unmarked"]
      .flatMap((mark) => (totals.has(mark) ? [marks[mark as Attendee["mark"]] + " " + totals.get(mark)] : []))
      .join(" · ") || "Add people and record attendance"
  );
}
function line(fields: string[]) {
  return fields
    .map((x) =>
      x
        .trim()
        .replace(/\\/g, "\\\\")
        .replace(/\|/g, "\\|")
        .replace(/[\r\n]+/g, " "),
    )
    .join(" | ")
    .trimEnd();
}
export function attendanceText(a: Attendance) {
  return [
    "```attendance",
    line(["quorum", a.decision, a.rule, a.note]),
    ...a.people.map((p) => line([p.role, p.name, p.mark, p.note])),
    "```",
  ].join("\n");
}
export function parseAttendance(raw: string): Attendance | undefined {
  if (!raw.startsWith("```attendance\n") || !raw.endsWith("\n```")) return;
  const rows = raw
    .split("\n")
    .slice(1, -1)
    .map((r) => {
      const fields = [""];
      for (let i = 0; i < r.length; i++) {
        if (r[i] === "|") fields.push("");
        else {
          if (r[i] === "\\" && (r[i + 1] === "|" || r[i + 1] === "\\")) i++;
          fields[fields.length - 1] += r[i];
        }
      }
      return fields.map((x) => x.trim());
    });
  if (!rows.length || rows.some((r) => r.length !== 4)) return;
  const [[kind, decision, rule, note], ...people] = rows;
  if (kind !== "quorum" || !Object.hasOwn(quorum, decision)) return;
  const out: Attendance = { decision: decision as Attendance["decision"], rule, note, people: [] };
  for (const [role, name, mark, detail] of people) {
    if (!Object.hasOwn(roles, role) || !Object.hasOwn(marks, mark) || !name) return;
    out.people.push({ role: role as Attendee["role"], name, mark: mark as Attendee["mark"], note: detail });
  }
  return out;
}

// Only recognize standalone, complete blocks. Leave examples inside other fences alone.
export function attendanceBlocks(text: string) {
  const blocks: { from: number; to: number; attendance: Attendance }[] = [];
  if (!text.includes("```attendance")) return blocks;
  let fence = "",
    start = 0;
  for (const m of text.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
    if (!fence) {
      fence = m[1];
      start = m.index;
      continue;
    }
    if (!m[1].startsWith(fence) || m[2].trim()) continue;
    fence = "";
    const to = m.index + m[0].length;
    const attendance = parseAttendance(text.slice(start, to));
    if (attendance) blocks.push({ from: start, to, attendance });
  }
  return blocks;
}

export function nextAttendance(a: Attendance): Attendance {
  return {
    ...emptyAttendance(),
    rule: a.rule,
    people: a.people.filter((p) => p.role !== "guest").map((p) => ({ ...p, mark: "unmarked", note: "" })),
  };
}
