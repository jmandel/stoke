// Read back affected pages from HAPI. Only print aggregate counts and failing IDs.
import { demoBase } from "./demo-target";
import { compositionToPage } from "../src/wiki/model";
import { toText } from "../src/wiki/draft";
import { actionsOf, checklistItems } from "../src/blocks/checklist";

const report = await Bun.file(process.argv[2]).json();
if (report.base.replace(/\/$/, "") !== demoBase || report.dryRun)
  throw Error("Use a written port report from the selected demo");
const pages = report.perPage.filter((p: any) => /table:nested|task:in-table-cell/.test(p.notes));
let tables = 0,
  checklists = 0,
  boxes = 0,
  assignedOnPages = 0;
const failures: string[] = [];
for (let start = 0; start < pages.length; start += 25) {
  const batch = pages.slice(start, start + 25);
  const ids = batch.map((p: any) => "cf-" + p.id);
  const r = await fetch(demoBase + "/Composition?_count=25&_id=" + encodeURIComponent(ids.join(",")), {
    redirect: "error",
  });
  if (!r.ok) throw Error("HAPI " + r.status);
  const bundle = await r.json();
  for (const p of batch) {
    const id = "cf-" + p.id;
    const resource = bundle.entry?.find((e: any) => e.resource.id === id)?.resource;
    if (!resource) {
      failures.push(id);
      continue;
    }
    // A table inside an info callout is valid quoted Markdown.
    const md = toText(compositionToPage(resource)).replace(/^> ?/gm, "");
    const count = (type: string) => {
      const m = p.notes.match(new RegExp(type + "(?: ×([0-9]+))?"));
      return m ? Number(m[1] || 1) : 0;
    };
    const nested = count("table:nested"),
      tasks = count("task:in-table-cell");
    const tablesInPage = [...md.matchAll(/^\*\*Table (\d+)\*\*\s*\n\s*\|.*\|\n\|(?: --- \|)+/gm)];
    const tasksInPage = [...md.matchAll(/^\*\*Checklist (\d+)\*\*\s*\n\s*- \[[ x]\]/gm)];
    if (
      tablesInPage.length !== nested ||
      tasksInPage.length !== tasks ||
      tablesInPage.some((m) => !md.includes("See table " + m[1] + " below")) ||
      tasksInPage.some((m) => !md.includes("See checklist " + m[1] + " below"))
    )
      failures.push(id);
    tables += tablesInPage.length;
    checklists += tasksInPage.length;
    boxes += checklistItems(md, () => undefined).length;
    assignedOnPages += actionsOf(resource).filter((i) => i.owner).length;
  }
}
console.log({
  pages: pages.length,
  tables,
  checklists,
  boxes,
  assignedOnPages,
  failures: failures.length,
  examples: failures.slice(0, 6),
});
if (failures.length || !tables || !checklists) process.exitCode = 1;
