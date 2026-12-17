import { compileQuery, issueSearchPath, type QueryContext } from "../query";
import { EXT_PAGE, isDraft, isPageResource, withNarrative } from "../wiki/model";
import { translateJql, type JqlContext } from "./jql";
import { translatedSearch, rewriteJiraSearches, type LinkOutcome, type LinkResolver } from "./links";

/** Only localize a complete search that the native navigator can execute.
 * Resolve groups using the official homes on this import, never a name guess. */
export function jiraSearchResolver(context: JqlContext & Pick<QueryContext, "homes">): LinkResolver {
  const results = new Map<string, ReturnType<NonNullable<LinkResolver["jql"]>>>();
  function resolve(jql: string) {
    const search = translatedSearch(translateJql(jql, context));
    if (!search) return;
    try {
      const compiled = compileQuery(search.query, {
        trackers: context.trackers, homes: context.homes, nativeFilter: true,
        me: "", spaceIdByKey: () => undefined, userByName: () => undefined, issueIdByKey: () => undefined,
      });
      if (issueSearchPath(compiled).length > 8000) return;
      return search;
    } catch { return; }
  }
  return {
    page: () => undefined, issue: () => false,
    tracker: key => context.trackers.some(t => t.key === key),
    jql: q => {
      if (!results.has(q)) results.set(q, resolve(q));
      return results.get(q);
    },
  };
}

export function localizePageSearches(page: any, links: LinkResolver, record?: (o: LinkOutcome) => void) {
  if (!isPageResource(page) || isDraft(page) || !/^cf-/.test(page.id) ||
      !page.extension?.some((e: any) => e.url?.endsWith("/import-source"))) return;
  let changed = false;
  function revise(section: any): any {
    const next = { ...section };
    if (section.extension) next.extension = section.extension.map((e: any) => {
      if (e.url !== EXT_PAGE.markdown || !e.valueMarkdown) return e;
      const text = rewriteJiraSearches(e.valueMarkdown, links, record);
      if (text === e.valueMarkdown) return e;
      changed = true;
      return { ...e, valueMarkdown: text };
    });
    if (section.section) next.section = section.section.map(revise);
    return next;
  }
  const section = page.section?.map(revise);
  if (changed) return withNarrative({ ...page, section });
}
