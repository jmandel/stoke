import {useLayoutEffect} from "react";
import {pageUrl} from "../../src/wiki/urls";
import type {Page} from "../../src/wiki/model";
import {useWorkspace} from "../workspace";

// Update the address in place without restarting a draft, resetting the
// reader's scroll position or putting obsolete titles in browser history.
export function usePageAddress(page?:Page, homeKey?:string, editing=false) {
  const address = page && (homeKey && page.home && !editing && !location.search && !location.hash
    ? "/s/"+homeKey : pageUrl(page)+(editing?"/edit":""));
  const id = page?.id;
  useLayoutEffect(()=>{
    if (!address || useWorkspace.getState().path !== "/pages/"+id+(editing?"/edit":"")) return;
    if (location.pathname !== address)
      history.replaceState(history.state,"",address+location.search+location.hash);
  }, [address,id,editing]);
}
