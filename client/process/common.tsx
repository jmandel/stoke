import { useEffect, useState } from "react";
import { selectUser, useWorkspace } from "../workspace";
import { UserRound } from "lucide-react";
export function useData<T>(id: string, fetch: (signal: AbortSignal) => Promise<T>) {
  const [state, set] = useState<{ id: string; data?: T; error?: string }>({ id: "" });
  const rev = useWorkspace((s) => s.revision),
    me = useWorkspace((s) => s.me);
  const key = id + "|" + me;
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
export function Wait({ error }: { error?: string }) {
  const refresh = useWorkspace((s) => s.refresh);
  return error ? (
    <div role="alert" className="pc-call">
      {error}{" "}
      <button className="button small" onClick={refresh}>
        Retry
      </button>
    </div>
  ) : (
    <span role="status" aria-label="Loading" className="spinner" />
  );
}
export function Account({ options }: { options: string[][] }) {
  const me = useWorkspace((s) => s.me),
    users = useWorkspace((s) => s.users);
  return (
    <label className="pc-account">
      <UserRound size={15} />
      Local exercise
      <select value={me} onChange={(e) => selectUser(e.target.value)} aria-label="Act as">
        {!options.some(([id]) => id === me) && <option value={me}>{users.get(me)?.name || "Choose role"}</option>}
        {options.map(([id, name]) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}
export function Field({
  name,
  title,
  short = false,
  optional = false,
  hint = "",
  max = 4000,
  value,
}: {
  name: string;
  title: string;
  short?: boolean;
  optional?: boolean;
  hint?: string;
  max?: number;
  value?: string;
}) {
  const attrs = { className: "input", name, maxLength: max, defaultValue: value, required: !optional };
  return (
    <label className="pc-field">
      {title}
      {optional && " · optional"}
      {hint && <small className="muted">{hint}</small>}
      {short ? <input {...attrs} /> : <textarea {...attrs} rows={3} />}
    </label>
  );
}
export function date(s: string) {
  return s ? new Date(s).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
}
