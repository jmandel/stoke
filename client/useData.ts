import { useEffect, useState } from "react";
import { useWorkspace } from "./workspace";

export function useData<T>(id: string, fetch: (signal: AbortSignal) => Promise<T>) {
  const [state, set] = useState<{ id: string; data?: T; error?: string }>({ id: "" });
  const rev = useWorkspace((s) => s.revision),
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
  }, [key, rev]);
  return state.id === key ? state : { id: key };
}
