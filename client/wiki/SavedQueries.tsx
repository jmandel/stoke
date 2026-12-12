import React, { useEffect, useState } from "react";
import { CS_KIND, EXT } from "../../src/model";
import { all } from "../api";
import { columnExt } from "../issues/query";
import { notify, useWorkspace } from "../workspace";
import { liveBody } from "./agenda";

interface Saved {
  id: string;
  title: string;
  q: string;
  columns: string[];
  owner?: string;
}

/** Copy the query and column choice. The results stay live and editing the
 * original saved view later cannot silently change a published agenda. */
export function SavedQueries({ pick }: { pick: (body: string) => void }) {
  const [items, set] = useState<Saved[]>([]);
  const me = useWorkspace((s) => s.me);
  const pins = useWorkspace((s) => s.pins);
  useEffect(() => {
    const c = new AbortController();
    all("Basic?code=" + encodeURIComponent(CS_KIND + "|filter") + "&_count=200", c.signal).then(
      (resources) => {
        if (c.signal.aborted) return;
        const list: Saved[] = resources
          .map((r) => ({
            id: r.id,
            title: r.code?.text || r.id,
            owner: r.author?.reference?.split("/")[1],
            q: r.extension?.find((e: any) => e.url === EXT.query)?.valueString || "",
            columns: (r.extension || []).filter((e: any) => e.url === columnExt).map((e: any) => e.valueString),
          }))
          .filter((r) => r.q);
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
          const item = items.find((x) => x.id === e.target.value);
          if (!item) return;
          try {
            pick(liveBody(item.q, item.columns));
          } catch (e) {
            notify((e as Error).message, "error");
          }
        }}
      >
        <option value="">Copy query and columns…</option>
        {items.map((item) => (
          <option value={item.id} key={item.id}>
            {item.title}
          </option>
        ))}
      </select>
    </label>
  );
}
