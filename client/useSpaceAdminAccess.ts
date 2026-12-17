import { request, searchEngine } from "./api";
import { useSnapshot } from "./useData";
import { useWorkspace } from "./workspace";

export function useSpaceAdminAccess(open = true) {
  const me = useWorkspace(s => s.me);
  const enabled = open && me && searchEngine === "native-postgres";
  const { data, error, retry } = useSnapshot(enabled ? "space-admin-link" : "", signal =>
    request<{ allowed: boolean; trackerRules?: boolean }>("GET", "/api/admin/spaces?capability", undefined, {}, signal));
  return { spaces: data?.allowed === true, trackerRules: data?.trackerRules === true, error, retry };
}
