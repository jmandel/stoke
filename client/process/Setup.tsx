import { useId, useState } from "react";
import { CalendarPlus } from "lucide-react";
import type { Page } from "../../src/wiki/model";
import { pageUrl } from "../../src/wiki/urls";
import { write } from "../api";
import { loadTree } from "../tree";
import { replaceFilters } from "../useListFilters";
import { Overlay } from "../wiki/Overlay";
import { go, identify, useWorkspace } from "../workspace";

type Props = { page: Page; parent: string; params: URLSearchParams };

export function Setup(props: Props) {
  return (
    <>
      <button type="button" className="button small quiet" onClick={() => replaceFilters({ setupConnectathon: "new" })}>
        <CalendarPlus aria-hidden size={15} /> Set up another event
      </button>
      {props.params.has("setupConnectathon") && <SetupDialog {...props} />}
    </>
  );
}

function SetupDialog({ page, parent, params }: Props) {
  const me = useWorkspace((s) => s.me);
  const zones = useId();
  const initial = params.get("setupConnectathon");
  const [number, setNumber] = useState(initial === "new" ? "" : initial || "");
  const [zone, setZone] = useState(params.get("zone") ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [name, setName] = useState(params.get("eventTitle"));
  const title = name ?? (number ? "Connectathon " + number : "");
  const [choosing, setChoosing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const close = () => replaceFilters({ setupConnectathon: "", zone: "", eventTitle: "" });

  async function choose() {
    // Choosing a demo account reloads the workspace. Keep the proposal for
    // review, but never submit it as a side effect of selecting an identity.
    replaceFilters({ setupConnectathon: number || "new", zone, eventTitle: title });
    setChoosing(true);
    try {
      await identify();
    } finally {
      setChoosing(false);
    }
  }

  async function create() {
    if (!me || saving) return;
    if (!/^\d+$/.test(number) || Number(number) < 1 || Number(number) > 99999)
      return setError("Enter a whole event number from 1 to 99,999.");
    if (!title.trim() || title.trim().length > 200) return setError("Enter a title up to 200 characters.");
    try {
      if (/^[+-]/.test(zone.trim())) throw new RangeError();
      new Intl.DateTimeFormat("en", { timeZone: zone.trim() });
    } catch {
      return setError("Choose a time zone such as America/New_York or UTC.");
    }
    setError("");
    setSaving(true);
    try {
      const event = await write("POST", "Composition/" + parent + "/$start-connectathon", {
        resourceType: "Parameters",
        parameter: [
          { name: "number", valueInteger: Number(number) },
          { name: "zone", valueString: zone.trim() },
          { name: "title", valueString: title.trim() },
        ],
      });
      close();
      useWorkspace.getState().refresh();
      if (page.space) void loadTree(page.space, true).catch(() => {});
      go(pageUrl(event));
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  }

  if (choosing) return null;
  return (
    <Overlay heading="Set up another event" close={close} busy={saving}>
      <form
        className="ct-setup"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <p>
          This creates a public page alongside <strong>{page.title}</strong>.
        </p>
        <div className="ct-setup-fields">
          <label>
            Event number
            <input
              className="input"
              data-initial
              type="number"
              min={1}
              max={99999}
              step={1}
              required
              value={number}
              disabled={saving}
              onChange={(e) => setNumber(e.target.value)}
            />
          </label>
          <label>
            Time zone
            <input
              className="input"
              required
              list={zones}
              value={zone}
              disabled={saving}
              placeholder="America/New_York"
              onChange={(e) => setZone(e.target.value)}
            />
            <datalist id={zones}>
              <option value="UTC" />
              {Intl.supportedValuesOf("timeZone").map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
          </label>
        </div>
        <label>
          Event title
          <input
            className="input"
            required
            maxLength={200}
            value={title}
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <p>
          The new event includes a track template, an empty directory that updates as tracks are published, and a
          schedule open for session proposals. No previous answers are copied.
        </p>
        {error && <div role="alert">{error}</div>}
        <footer>
          <button type="button" className="button quiet" disabled={saving} onClick={close}>
            Cancel
          </button>
          {me ? (
            <button type="submit" className="button primary" disabled={saving}>
              {saving ? "Creating…" : "Create event"}
            </button>
          ) : (
            <button type="button" className="button primary" onClick={choose}>
              Choose account to continue
            </button>
          )}
        </footer>
      </form>
    </Overlay>
  );
}
