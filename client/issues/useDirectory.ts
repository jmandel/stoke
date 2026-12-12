import { useShallow } from "zustand/react/shallow";
import { useWorkspace } from "../workspace";
/** Only account and lookup data. Opening a modal or receiving a notice does
 * not invalidate the directory, a page of rows, or the running query. */
export function useDirectory() {
  return useWorkspace(useShallow(({ me, users, spaces, trackers, refresh }) => ({ me, users, spaces, trackers, refresh })));
}
