import { createHash } from "node:crypto";
import { attendanceText, emptyAttendance, type Attendee } from "../wiki/attendance";
import { pageRolls, responseFor } from "../wiki/attendance-fhir";
import { EXT_PAGE, withNarrative } from "../wiki/model";
import { gridOf } from "../wiki/table";

// A matched pair of tables, including the blank cells introduced as colspan
// placeholders by the Confluence port. A single unknown cell keeps both tables.
export function fmgRoll(head: string, body: string) {
  const values = (table: string) =>
    gridOf(table)?.rows.map((row) => row.map((c) => c.value.replace(/^\*\*([^*]+)\*\*$/, "$1").trim()));
  const a = values(head),
    b = values(body);
  if (!a || !b || a.length !== 3 || a[0].length !== 7 || b[0].length !== 8) return;
  const [[rule, , , decision], chairs, ex] = a;
  if (!/^Quorum\s*=\s*chair\s*\+\s*4$/i.test(rule) || a[0].some((x, i) => i !== 0 && i !== 3 && x)) return;
  if (!/^(yes\/no|yes|no)?$/i.test(decision) || !/^Co chairs$/i.test(chairs[0]) || !/^ex-officio$/i.test(ex[0])) return;
  if (chairs.slice(5).some(Boolean) || ex.slice(3).some(Boolean)) return;
  if (b[0].join("|").toLowerCase() !== "members||members||members||observers/guests|") return;
  const roll = emptyAttendance();
  roll.rule = rule.replace(/^quorum\s*=\s*/i, "");
  roll.decision = /^yes$/i.test(decision) ? "met" : /^no$/i.test(decision) ? "unmet" : "unrecorded";
  const add = (role: Attendee["role"], mark: string, name: string) => {
    if (!name) return !mark;
    if (!/^(x|regrets)?$/i.test(mark) || /[<>\[\]*`|\\@~]/.test(name)) return false;
    roll.people.push({ role, name, mark: !mark ? "unmarked" : /^x$/i.test(mark) ? "present" : "regrets", note: "" });
    return true;
  };
  if (!add("cochair", chairs[1], chairs[2]) || !add("cochair", chairs[3], chairs[4]) || !add("exofficio", ex[1], ex[2]))
    return;
  for (const r of b.slice(1))
    for (let i = 0; i < 8; i += 2) if (!add(i === 6 ? "guest" : "member", r[i], r[i + 1])) return;
  if (roll.people.length) return roll;
}

export function upgradeRoll(page: any, importer: string) {
  if (
    page.subject?.reference !== "Group/cf-fmg" ||
    !/^cf-\d+$/.test(page.id) ||
    pageRolls(page, EXT_PAGE.markdown).length
  )
    return;
  const next = structuredClone(page);
  let count = 0;
  function walk(sections: any[]) {
    for (const s of sections) {
      walk(s.section ?? []);
      const field = s.extension?.find((e: any) => e.url === EXT_PAGE.markdown);
      const md = field?.valueMarkdown;
      if (!md || !md.toLowerCase().includes("quorum")) continue;
      const parts = md.split("\n\n");
      let fence = "";
      for (let i = 0; i < parts.length - 1; i++) {
        for (const line of parts[i].split("\n")) {
          const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
          if (m && !fence) fence = m[1];
          else if (m && m[1].startsWith(fence) && !m[2].trim()) fence = "";
        }
        if (fence || !parts[i].startsWith("|")) continue;
        const roll = fmgRoll(parts[i], parts[i + 1]);
        if (!roll) continue;
        parts.splice(i, 2, attendanceText(roll));
        count++;
      }
      field.valueMarkdown = parts.join("\n\n");
    }
  }
  walk(next.section ?? []);
  if (count !== 1) return;
  const [roll] = pageRolls(next, EXT_PAGE.markdown);
  if (!roll) return;
  // Content-derived, so corrections produce a new immutable response and
  // repeat seeding never rewrites a previous publication's evidence.
  const hash = createHash("sha256")
    .update(next.id + "\n" + roll.text)
    .digest("hex")
    .slice(0, 32);
  const id =
    "roll-" + [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20)].join("-");
  (roll.section.entry ??= []).push({ reference: "QuestionnaireResponse/" + id });
  const response = {
    ...responseFor(roll.block.attendance, id, false),
    subject: { reference: "Composition/" + next.id },
    author: { reference: "Practitioner/" + importer },
  };
  delete next.meta;
  return { page: withNarrative(next), response };
}
