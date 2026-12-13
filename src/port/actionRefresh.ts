import { EXT_PAGE, withNarrative } from "../wiki/model";

// Replace only the original report blocks on unedited imported pages. Keep
// local identity links and action IDs even if account matching has changed.
export function refreshActionReports(current: any, incoming: any, count: number) {
  const pattern = /^```actions\n[\s\S]*?\n```$|^\*\*Action report unavailable\.\*\*[^\n]*/gm;
  function fields(page: any) {
    const walk = (sections: any[]): any[] =>
      sections.flatMap((s) => [
        ...(s.extension ?? []).filter((x: any) => x.url === EXT_PAGE.markdown),
        ...walk(s.section ?? []),
      ]);
    return walk(page.section ?? []);
  }
  const next = structuredClone(current);
  const source = fields(incoming);
  const target = fields(next);
  const blocks = (items: any[]) => items.flatMap((e) => e.valueMarkdown.match(pattern) ?? []);
  const updates = blocks(source);
  if (!count || updates.length !== count || blocks(target).length !== count)
    throw Error("Check the report layout on " + current.id);
  const hint = /^<!-- Ported from Confluence .*? -->/;
  const origin = source[0]?.valueMarkdown.match(hint)?.[0];
  if (!origin || !hint.test(target[0].valueMarkdown)) throw Error("Expected an imported page " + current.id);
  let i = 0;
  for (const e of target) e.valueMarkdown = e.valueMarkdown.replace(pattern, () => updates[i++]);
  delete next.meta;
  return withNarrative(next);
}
