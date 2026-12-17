import { recordedProfileRoles, request, scopedWorkspace } from "./api";
import { useSnapshot } from "./useData";

// A GitHub session can be present without a saved demo selection. The hint
// enables the UI only. Every FHIR request still checks the actual viewer.
export function useProfileReader(me: string) {
  const enabled = scopedWorkspace && recordedProfileRoles;
  const session = useSnapshot(enabled && !me ? "profile-reader" : "", async signal => {
    const result = await request<{ user?: { practitioner: string } }>("GET", "/auth/me", undefined, {}, signal);
    return !!result.user?.practitioner;
  });
  return enabled && (!!me || session.data === true);
}
