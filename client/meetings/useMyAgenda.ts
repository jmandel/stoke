// React binding for the My agenda store (see myAgenda.ts).

import { useEffect, useSyncExternalStore } from "react";
import { notify, useWorkspace } from "../workspace";
import { createAgendaStore, LOCAL_KEY, mirrorKey } from "./myAgenda";

export const agendaStore = createAgendaStore(undefined, (m, k) => notify(m, k));

if (typeof window !== "undefined") {
  // Another tab changed the browser copy.
  window.addEventListener("storage", (e) => {
    const s = agendaStore.get();
    if (e.key === (s.owner ? mirrorKey(s.owner) : LOCAL_KEY)) agendaStore.refreshLocal();
  });
}

const EMPTY: string[] = [];

/** The viewer's planned sessions for one meeting, and a toggle. */
export function useMyAgenda(meetingId: string) {
  const me = useWorkspace((s) => (s.loading ? undefined : s.me));
  useEffect(() => {
    if (me !== undefined) void agendaStore.attach(me);
  }, [me]);
  const state = useSyncExternalStore(agendaStore.subscribe, agendaStore.get, agendaStore.get);
  const ids = state.picks[meetingId] ?? EMPTY;
  return {
    ids,
    planned: (sessionId: string) => ids.includes(sessionId),
    toggle: (sessionId: string, planned: boolean) => agendaStore.toggle({ meeting: meetingId, session: sessionId, planned }),
    mode: state.mode,
    ready: state.ready,
    all: state.picks,
  };
}
