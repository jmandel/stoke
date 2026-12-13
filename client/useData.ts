import { useEffect, useState } from "react";
import { useWorkspace } from "./workspace";

export function useData<T>(id: string, fetch: (signal: AbortSignal) => Promise<T>, refreshKey?: string) {
  return useRead(id, fetch, true, refreshKey);
}

// A form opened on one issue version must retain its inputs until submit or
// cancel. Notifications refresh the surrounding issue, not the active form.
export function useSnapshot<T>(id: string, fetch: (signal: AbortSignal) => Promise<T>) {
  return useRead(id, fetch, false);
}

function useRead<T>(id: string, fetch: (signal: AbortSignal) => Promise<T>, live: boolean, refreshKey?: string) {
  const [state, set] = useState<{ id: string; data?: T; error?: string }>({ id: "" });
  const rev = useWorkspace((s) => live ? s.revision : 0),
    me = useWorkspace((s) => s.me);
  const key = JSON.stringify([id,me]);
  useEffect(() => {
    const ctrl = new AbortController();
    if (id)
      fetch(ctrl.signal).then(
        (data) => {
          if (!ctrl.signal.aborted) set({ id: key, data });
        },
        (e) => {
          if (!ctrl.signal.aborted) set({ id: key, error: e.message });
        }
      );
    return () => ctrl.abort();
  }, [key, rev, refreshKey]);
  return state.id === key ? state : { id: key };
}
