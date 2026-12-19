import { useEffect, useMemo, useState } from "react";
import { useWorkspace } from "./workspace";
import { ApiError } from "./api";

// Only transport and temporary server failures qualify. Authentication,
// disappeared records and filtered-out search hits invalidate the old read.
export function transientRead(error: unknown) {
  return error instanceof TypeError || (error instanceof ApiError &&
    (error.status === 408 || error.status === 429 || error.status >= 500));
}

export interface UseDataOptions {
  /** Refetch when workspace.revision increments (default true for useData, false for useStaticData). */
  live?: boolean;
  /** Extra key whose change forces a refetch. */
  refreshKey?: string;
  /** Serve cached data without re-fetching while younger than staleMs (default 30s live, Infinity static). */
  staleMs?: number;
}

export interface CacheEntry {
  data: unknown;
  fetchedAt: number;
  rev: number;
  refreshKey?: string;
}

const MAX_CACHE_ENTRIES = 128;
const DEFAULT_LIVE_STALE_MS = 30_000;

/** Lightweight key-scoped LRU cache for SWR and instant tab-switch re-mounts. */
export class DataLruCache {
  private map = new Map<string, CacheEntry>();
  constructor(private readonly maxEntries = MAX_CACHE_ENTRIES) {}

  get(key: string): CacheEntry | undefined {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    // Refresh recency for LRU eviction.
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  peek(key: string): CacheEntry | undefined {
    return this.map.get(key);
  }

  set(key: string, entry: CacheEntry) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, entry);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
  }

  delete(key: string) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }

  isFresh(
    entry: CacheEntry | undefined,
    opts: { live: boolean; rev: number; refreshKey?: string; staleMs: number; now?: number },
  ): boolean {
    if (!entry) return false;
    if (entry.refreshKey !== opts.refreshKey) return false;
    if (opts.live && entry.rev !== opts.rev) return false;
    if (opts.staleMs === Infinity) return true;
    if (opts.staleMs <= 0) return false;
    return (opts.now ?? Date.now()) - entry.fetchedAt < opts.staleMs;
  }
}

const dataCache = new DataLruCache();

export function clearDataCache() {
  dataCache.clear();
}

export function peekDataCache<T>(id: string, me?: string): T | undefined {
  if (!id) return undefined;
  const viewer = me ?? useWorkspace.getState().me;
  const hit = dataCache.peek(JSON.stringify([id, viewer]));
  return hit ? (hit.data as T) : undefined;
}

export function seedDataCache<T>(id: string, data: T, me?: string, rev?: number, refreshKey?: string) {
  if (!id) return;
  const state = useWorkspace.getState();
  const viewer = me ?? state.me;
  dataCache.set(JSON.stringify([id, viewer]), {
    data,
    fetchedAt: Date.now(),
    rev: rev ?? state.revision,
    refreshKey,
  });
}

// A live detail may host unsent form inputs. Preserve the last successful
// result for this exact identity and record on a failed background refresh.
export function useLiveDetail<T>(id: string, fetch: (signal: AbortSignal) => Promise<T>) {
  return useRead(id, fetch, true, undefined, true, 0);
}

export function useData<T>(
  id: string,
  fetch: (signal: AbortSignal) => Promise<T>,
  refreshKeyOrOpts?: string | UseDataOptions,
) {
  const opts: UseDataOptions = typeof refreshKeyOrOpts === "string"
    ? { refreshKey: refreshKeyOrOpts }
    : refreshKeyOrOpts ?? {};
  const live = opts.live ?? true;
  const staleMs = opts.staleMs ?? (live ? DEFAULT_LIVE_STALE_MS : Infinity);
  return useRead(id, fetch, live, opts.refreshKey, false, staleMs);
}

/** Cached query for static/archive data (meetings, profiles) that ignores unrelated workspace.revision ticks. */
export function useStaticData<T>(
  id: string,
  fetch: (signal: AbortSignal) => Promise<T>,
  refreshKey?: string,
) {
  return useRead(id, fetch, false, refreshKey, false, Infinity);
}

// A form opened on one issue version must retain its inputs until submit or
// cancel. Notifications refresh the surrounding issue, not the active form.
type Read<T> = (signal: AbortSignal, publish: (partial: NoInfer<T>) => void) => Promise<T>;
export function useSnapshot<T>(id: string, fetch: Read<T>) {
  return useRead(id, fetch, false, undefined, false, 0);
}

function useRead<T>(
  id: string,
  fetch: Read<T>,
  live: boolean,
  refreshKey?: string,
  retain = false,
  staleMs = DEFAULT_LIVE_STALE_MS,
) {
  const rev = useWorkspace((s) => (live ? s.revision : 0)),
    me = useWorkspace((s) => s.me);
  const key = JSON.stringify([id, me]);
  const [state, set] = useState<{ id: string; data?: T; error?: string }>(() => {
    const cached = id ? dataCache.peek(key) : undefined;
    return cached ? { id: key, data: cached.data as T } : { id: "" };
  });
  const [attempt, repeat] = useState(0);

  useEffect(() => {
    if (!id) return;
    const cached = dataCache.get(key);
    if (attempt === 0 && dataCache.isFresh(cached, { live, rev, refreshKey, staleMs })) {
      set((previous) => (previous.id === key && previous.data === cached!.data && !previous.error
        ? previous
        : { id: key, data: cached!.data as T }));
      return;
    }
    const ctrl = new AbortController();
    const publish = (data: T) => {
      if (ctrl.signal.aborted) return;
      dataCache.set(key, { data, fetchedAt: Date.now(), rev, refreshKey });
      set({ id: key, data });
    };
    fetch(ctrl.signal, publish).then(
      publish,
      (e) => {
        if (ctrl.signal.aborted) return;
        const keepData = retain && transientRead(e);
        if (!keepData) dataCache.delete(key);
        set((previous) => ({
          id: key,
          error: e.message,
          data: keepData
            ? (previous.id === key ? previous.data : (cached?.data as T | undefined))
            : undefined,
        }));
      },
    );
    return () => ctrl.abort();
  }, [id, key, rev, refreshKey, attempt, live, staleMs, retain]);

  // Retry this read alone. Refreshing the whole workspace here could
  // replace a form or other unrelated work the user is still editing.
  return useMemo(() => {
    let view: { id: string; data?: T; error?: string };
    if (state.id === key) {
      view = state;
    } else if (id) {
      const cached = dataCache.peek(key);
      view = cached ? { id: key, data: cached.data as T } : { id: key };
    } else {
      view = { id: key };
    }
    return {
      ...view,
      retry() {
        dataCache.delete(key);
        set((previous) => ({ ...previous, error: undefined }));
        repeat((n) => n + 1);
      },
    };
  }, [state, key, id]);
}
