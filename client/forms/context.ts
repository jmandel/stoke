import { useWorkspace } from "../workspace";
export const match = (r: any) => ({ "If-Match": 'W/"' + r.meta.versionId + '"' });
export function launch(me: string) {
  const u = useWorkspace.getState().users.get(me);
  return u ? { user: { resourceType: "Practitioner", id: me, name: [{ text: u.name }] } } : {};
}
