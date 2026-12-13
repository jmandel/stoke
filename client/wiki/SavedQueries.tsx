import React, { useEffect, useState } from "react";
import { activeViews, filterSearch, type Saved } from "../../src/views";
import { all } from "../api";
import { notify, useWorkspace } from "../workspace";
import { liveBody } from "./agenda";

export function SavedQueries({ pick }: { pick: (body: string) => void }) {
  const [items, set] = useState<Saved[]>([]);
  const me = useWorkspace((s) => s.me);
  const pins = useWorkspace((s) => s.pins);
  useEffect(() => {
    const c = new AbortController();
    all(filterSearch, c.signal).then(
      (resources) => {
        if (c.signal.aborted) return;
        const list = activeViews(resources);
        const rank = (x: Saved) => (pins.includes("filter:" + x.id) ? 0 : x.owner === me ? 1 : 2);
        set(list.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title)));
      },
      () => {},
    );
    return () => c.abort();
  }, [me, pins]);
  if (!items.length) return null;
  return (
    <label>
      Use a saved issue view
      <select
        className="input"
        value=""
        onChange={(e) => {
          const [mode, id] = e.target.value.split(":");
          const item = items.find((x) => x.id === id);
          if (!item) return;
          try {
            pick(mode === "follow" ? "follow Basic/" + item.id : liveBody(item.q, item.columns));
          } catch (e) {
            notify((e as Error).message, "error");
          }
        }}
      >
        <option value="">Choose how to use a view…</option>
        <optgroup label="Copy the query and columns">
          {items.map((item) => <option value={"copy:" + item.id} key={item.id}>{item.title}</option>)}
        </optgroup>
        <optgroup label="Follow future changes by the owner">
          {items.map((item) => <option value={"follow:" + item.id} key={item.id}>{item.title}</option>)}
        </optgroup>
      </select>
      <small>Both show live results. Only Follow picks up edits to the saved view.</small>
    </label>
  );
}
