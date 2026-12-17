import { useEffect, useMemo, useState } from "react";
import { useWorkspace } from "./workspace";
import { ApiError } from "./api";

// Only transport and temporary server failures qualify. Authentication,
// disappeared records and filtered-out search hits invalidate the old read.
export function transientRead(error: unknown) {
  return error instanceof TypeError || (error instanceof ApiError &&
    (error.status === 408 || error.status === 429 || error.status >= 500));
}

// A live detail may host unsent form inputs. Preserve the last successful
// result for this exact identity and record on a failed background refresh.
export function useLiveDetail<T>(id: string, fetch: (signal: AbortSignal) => Promise<T>) {
  return useRead(id, fetch, true, undefined, true);
}

export function useData<T>(id: string, fetch: (signal: AbortSignal) => Promise<T>, refreshKey?: string) {
  return useRead(id, fetch, true, refreshKey);
}

// A form opened on one issue version must retain its inputs until submit or
// cancel. Notifications refresh the surrounding issue, not the active form.
type Read<T> = (signal: AbortSignal, publish: (partial: NoInfer<T>) => void) => Promise<T>;
export function useSnapshot<T>(id: string, fetch: Read<T>) {
  return useRead(id, fetch, false);
}

function useRead<T>(id: string, fetch: Read<T>, live: boolean, refreshKey?: string, retain = false) {
  const [state, set] = useState<{ id: string; data?: T; error?: string }>({ id: "" });
  const [attempt, repeat] = useState(0);
  const rev = useWorkspace((s) => live ? s.revision : 0),
    me = useWorkspace((s) => s.me);
  const key = JSON.stringify([id,me]);
  useEffect(() => {
    const ctrl = new AbortController();
    const publish = (data: T) => {
      if (!ctrl.signal.aborted) set({ id: key, data });
    };
    if (id)
      fetch(ctrl.signal, publish).then(
        publish,
        (e) => {
          if (ctrl.signal.aborted) return;
          set(previous => ({
            id: key,
            error: e.message,
            data: retain && previous.id === key && transientRead(e) ? previous.data : undefined,
          }));
        }
      );
    return () => ctrl.abort();
  }, [key, rev, refreshKey, attempt]);
  // Retry this read alone. Refreshing the whole workspace here could
  // replace a form or other unrelated work the user is still editing.
  return useMemo(() => ({
    ...(state.id === key ? state : { id: key }),
    retry() {
      set(previous => ({ ...previous, error: undefined }));
      repeat(n => n + 1);
    }
  }), [state, key]);
}
