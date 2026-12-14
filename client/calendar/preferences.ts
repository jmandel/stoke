import { createStore } from "zustand/vanilla";
import type { Personal, Preference } from "../../src/calendar/types";
import type { Amend } from "./Controls";

function apply(state: Personal, change: Preference): Personal {
  if (!("kind" in change) || change.kind === "space") return state;
  const field = change.kind === "date" ? "dates" : change.kind === "owner" ? "owners" : "series";
  const ids = new Set(state[field]);
  if (change.action === "add") ids.add(change.id);
  else ids.delete(change.id);
  return { ...state, [field]: [...ids] };
}

// One queue per signed-in calendar. Rebase pending intentions on each FHIR acknowledgement.
export function preferences(write: Amend) {
  let saved: Personal;
  let epoch = 0;
  const pending: Preference[] = [];
  const store = createStore<{ personal?: Personal; pending: boolean }>(() => ({ pending: false }));
  const render = () => store.setState({ personal: pending.reduce(apply, saved), pending: !!pending.length });
  let tail = Promise.resolve();
  const change: Amend = (p) => {
    pending.push(p);
    render();
    const next = tail.then(async () => {
      try {
        const result = await write({ ...p, version: saved.version });
        saved = result.personal;
        return result;
      } finally {
        epoch++;
        pending.shift();
        render();
      }
    });
    tail = next.then(
      () => {},
      () => {}
    );
    return next;
  };
  return {
    store,
    change,
    beginRead() {
      const token = epoch;
      return (data: Personal) => {
        if (token !== epoch || pending.length) return;
        saved = data;
        render();
      };
    },
  };
}
