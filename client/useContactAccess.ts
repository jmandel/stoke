import { request, scopedWorkspace, searchEngine } from "./api";
import { useSnapshot } from "./useData";
import { useWorkspace } from "./workspace";

type StewardAccess = { practitioner: string; identity: boolean; cases: boolean; units: boolean; memberships: boolean };

// The menu checks capabilities for this account. Every operation rechecks
// the browser identity and its own current roster on the server.
export function useStewardAccess(open = true) {
  const me = useWorkspace(s => s.me);
  const enabled = open && me && scopedWorkspace && searchEngine === "native-postgres";
  const access = useSnapshot(enabled ? "steward-access" : "", async signal => {
    const session = await request<{ steward?: StewardAccess }>("GET", "/auth/me", undefined, {}, signal);
    return session.steward?.practitioner === me ? session.steward : null;
  });
  return enabled && !access.error ? access.data : null;
}

export function useContactAccess(open = true) {
  const access = useStewardAccess(open);
  return access === undefined ? undefined : !!access?.identity;
}

// Contacts and reviews are separate capabilities. A workspace may have
// provisioned the steward roster without installing case definitions.
export function useReviewForm(steward: boolean | undefined) {
  const result = useSnapshot(steward ? "identity-review-form" : "", async signal => {
    const { loadReviewForm } = await import("./identityReview");
    return loadReviewForm(signal);
  });
  return steward === false || result.error ? null : result.data;
}
