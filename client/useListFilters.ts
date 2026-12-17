import { useState } from "react";
import { contactQuery, filterPath } from "./filterParams";
import { useWorkspace } from "./workspace";

// Merge at commit time so a delayed text field cannot undo a newer facet.
export function replaceFilters(values: Record<string, string>) {
  const path = filterPath(location.href, values);
  if (path === location.pathname + location.search + location.hash) return;
  // A home page may display /s/KEY while the workspace holds /pages/id.
  // Keep its resolved path, scroll and hash. Re-routing would unmount the reader.
  history.replaceState(history.state, "", path);
  useWorkspace.setState(({ path }) => ({ href: path + location.search }));
}

export function useListFilters(scope = "", field = "q") {
  const href = useWorkspace((s) => s.href);
  const me = useWorkspace((s) => s.me);
  const params = new URL(href, location.origin).searchParams;
  // Keep contact-like searches ephemeral, even when a facet changes.
  const [local, setLocal] = useState<{ me: string; scope: string; value: string }>();
  const text = params.get(field) ?? (local?.me === me && local.scope === scope ? local.value : "");
  function search(value: string, facets: Record<string, string> = {}) {
    const privateText = contactQuery(value);
    setLocal(privateText ? { me, scope, value } : undefined);
    replaceFilters({ ...facets, [field]: privateText ? "" : value });
  }
  return { params, text, search };
}
