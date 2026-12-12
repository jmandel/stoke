import {useWorkspace} from "../workspace";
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
export function date(s: string) {
  return s ? new Date(s).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
}
